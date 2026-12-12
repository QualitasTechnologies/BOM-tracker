import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteDoc, doc, setDoc } from 'firebase/firestore';
import { deleteObject, getMetadata, ref, uploadBytes } from 'firebase/storage';

function emulator(name) {
  const url = new URL(`http://${process.env[name]}`);
  assert.equal(url.hostname, '127.0.0.1');
  return { host: url.hostname, port: Number(url.port) };
}

let env;

before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-bom-native-security',
    firestore: {
      ...emulator('FIRESTORE_EMULATOR_HOST'),
      rules: await readFile(new URL('../../firestore.rules', import.meta.url), 'utf8'),
    },
    storage: {
      ...emulator('FIREBASE_STORAGE_EMULATOR_HOST'),
      rules: await readFile(new URL('../../storage.rules', import.meta.url), 'utf8'),
    },
  });
});
after(async () => env?.cleanup());

const image = new Uint8Array([255, 216, 255, 217]);
const upload = file => uploadBytes(file, image, { contentType: 'image/jpeg' });
const switchBoundary = enabled => env.withSecurityRulesDisabled(context =>
  setDoc(doc(context.firestore(), 'pulseRuntimeControl/cutover'), { standaloneBomReadOnly: enabled })
);

test('Pulse can replace client logos while standalone can only read, and rollback restores writes', async () => {
  const claims = { role: 'admin', status: 'approved' };
  const standalone = ref(env.authenticatedContext('alice', claims).storage(), 'client-logos/client.jpg');
  const pulse = ref(env.authenticatedContext('alice', { ...claims, bomPulseSession: true }).storage(), 'client-logos/client.jpg');

  await switchBoundary(true);
  await assertSucceeds(upload(pulse));
  await assertSucceeds(getMetadata(standalone));
  await assertFails(upload(standalone));
  await assertFails(deleteObject(standalone));

  await env.withSecurityRulesDisabled(context => deleteDoc(doc(context.firestore(), 'pulseRuntimeControl/cutover')));
  await assertSucceeds(upload(standalone));
  await assertSucceeds(deleteObject(standalone));
});
