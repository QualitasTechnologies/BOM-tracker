import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { assertFails, assertSucceeds, initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteDoc, doc, getDoc, setDoc, updateDoc } from 'firebase/firestore';

const emulator = new URL(`http://${process.env.FIRESTORE_EMULATOR_HOST}`);
assert.equal(emulator.hostname, '127.0.0.1');
let env;

before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-bom-native-security',
    firestore: {
      host: emulator.hostname,
      port: Number(emulator.port),
      rules: await readFile(new URL('../../firestore.rules', import.meta.url), 'utf8'),
    },
  });
});
after(async () => env?.cleanup());

const actor = (pulse, role = 'admin') =>
  env.authenticatedContext('alice', {
    role,
    status: 'approved',
    ...(pulse ? { bomPulseSession: true } : {}),
  }).firestore();

test('the same approved admin can read in both apps but write only from Pulse while the boundary is on', async () => {
  await env.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    await setDoc(doc(db, 'pulseRuntimeControl/cutover'), { standaloneBomReadOnly: true });
    await setDoc(doc(db, 'projects/standaloneBoundary'), { projectName: 'Project', status: 'Planning', memberIds: ['alice'] });
    await setDoc(doc(db, 'projects/standaloneBoundary/bom/data'), { categories: [] });
    await setDoc(doc(db, 'projectDocuments/standaloneBoundary'), { projectId: 'standaloneBoundary', name: 'Original' });
    await setDoc(doc(db, 'clients/standaloneBoundary'), { company: 'Client' });
    await setDoc(doc(db, 'vendors/standaloneBoundary'), { name: 'Vendor' });
  });

  const standalone = actor(false);
  const pulse = actor(true);
  for (const [path, patch] of [
    ['projects/standaloneBoundary', { projectName: 'Updated' }],
    ['projects/standaloneBoundary/bom/data', { categories: [{ name: 'Parts', items: [] }] }],
    ['projectDocuments/standaloneBoundary', { name: 'Updated' }],
    ['clients/standaloneBoundary', { company: 'Updated' }],
    ['vendors/standaloneBoundary', { name: 'Updated' }],
  ]) {
    await assertSucceeds(getDoc(doc(standalone, path)));
    await assertFails(updateDoc(doc(standalone, path), patch));
    await assertSucceeds(updateDoc(doc(pulse, path), patch));
    const saved = await getDoc(doc(standalone, path));
    for (const [field, value] of Object.entries(patch)) assert.deepEqual(saved.get(field), value);
  }

  await assertFails(setDoc(doc(standalone, 'vendors/standaloneBoundaryNew'), { name: 'New' }));
  await assertFails(deleteDoc(doc(standalone, 'vendors/standaloneBoundary')));
  await assertFails(updateDoc(doc(actor(true, 'user'), 'clients/standaloneBoundary'), { company: 'Forbidden' }));
  await assertFails(updateDoc(doc(pulse, 'pulseRuntimeControl/cutover'), { standaloneBomReadOnly: false }));

  await env.withSecurityRulesDisabled(async context => {
    await deleteDoc(doc(context.firestore(), 'pulseRuntimeControl/cutover'));
  });
  await assertSucceeds(updateDoc(doc(standalone, 'vendors/standaloneBoundary'), { name: 'Restored' }));
});
