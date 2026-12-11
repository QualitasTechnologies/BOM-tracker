const assert = require('node:assert/strict');
const test = require('node:test');
const { guardBomCallableWrite, guardBomHttpWrite } = require('./standaloneBomWriteBoundary.cjs');

class CallableError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function fixture(control) {
  const seen = [];
  const files = [];
  const db = {
    doc(path) {
      files.push(path);
      return { get: async () => ({ get: field => control?.[field] }) };
    },
  };
  const invoke = guardBomCallableWrite({
    db,
    ErrorType: CallableError,
    handler: async request => { seen.push(request); return { ok: true }; },
  });
  return { invoke, seen, files };
}

test('blocks cached standalone writes, permits Pulse and preserves the handler request', async () => {
  const { invoke, seen, files } = fixture({ standaloneBomReadOnly: true });
  const legacy = { auth: { uid: 'same-user', token: { role: 'admin' } } };
  await assert.rejects(invoke(legacy), { code: 'permission-denied' });
  await assert.rejects(invoke({ auth: { uid: 'same-user', token: { bomPulseSession: 'true' } } }), { code: 'permission-denied' });
  await assert.rejects(invoke({}), { code: 'unauthenticated' });
  const pulse = { auth: { uid: 'same-user', token: { bomPulseSession: true, role: 'admin' } }, data: { id: 'P' } };
  assert.deepEqual(await invoke(pulse), { ok: true });
  assert.deepEqual(seen, [pulse]);
  assert.deepEqual(files, ['pulseRuntimeControl/cutover', 'pulseRuntimeControl/cutover']);
});

test('permits legacy saves during coexistence and after rollback', async () => {
  for (const control of [undefined, { standaloneBomReadOnly: false }]) {
    const { invoke } = fixture(control);
    assert.deepEqual(await invoke({ auth: { uid: 'author', token: {} } }), { ok: true });
  }
});

test('HTTP quote writes require the Pulse session and project scope during read-only', async () => {
  const request = { method: 'POST', get: () => 'Bearer session', body: { projectId: 'P' } };
  const response = { set() {}, status(code) { this.code = code; return this; }, json() {} };
  let calls = 0;
  let actor = { uid: 'alice', status: 'approved', role: 'user' };
  const handler = guardBomHttpWrite({
    db: {
      doc: () => ({ get: async () => ({ get: () => true }) }),
      collection: () => ({ doc: () => ({ get: async () => ({ exists: true, get: () => ['alice'] }) }) }),
    },
    auth: { verifyIdToken: async (token, checkRevoked) => {
      assert.equal(token, 'session');
      assert.equal(checkRevoked, true);
      return actor;
    } },
    handler: async () => { calls++; },
  });
  await handler(request, response);
  assert.equal(response.code, 403);
  assert.equal(calls, 0);
  actor = { ...actor, bomPulseSession: true, uid: 'outsider' };
  await handler(request, response);
  assert.equal(calls, 0);
  actor.uid = 'alice';
  await handler(request, response);
  await handler({ method: 'OPTIONS' }, response);
  assert.equal(calls, 2);
});
