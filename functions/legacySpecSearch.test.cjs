const test = require('node:test');
const assert = require('node:assert/strict');
const {fixture} = require('./nativeMilestoneFixture.cjs');
const {createLegacySpecSearch} = require('./legacySpecSearch.cjs');
function setup(duringFetch = () => {}, result = {success: true, specificationUrl: "https://example.com/motor.pdf"}, actor) {
  const f = fixture();
  f.docs.delete('pulseRuntimeControl/cutover');
  f.docs.set('projects/P/bom/data', {categories: [{name: 'Parts', items: [{id: 'motor', name: 'Motor', quantity: 1}]}]});
  const calls = [];
  const handler = createLegacySpecSearch({db: f.db, authenticatePulse: async () => actor, getServerTimestamp: () => 'server-time', fetch: async (...args) => {
    calls.push(args); await duringFetch(f);
    return {ok: true, json: async () => result};
  }});
  const call = async (body = {projectId: 'P', bomItemId: 'motor', itemName: 'Motor'}) => {
    const result = {}; await handler({method: 'POST', body}, {set() {}, status(code) {result.status = code; return this;}, json(body) {result.body = body;}, send() {}}); return result;
  };
  return {...f, calls, call};
}
test('legacy spec search refuses every ownership marker and non-coexist mode before dispatch', async () => {
  for (const marker of [{}, {fence: 'legacy_bom_data_writes', version: 1}, {version: '1'}]) {
    const f = setup(); f.docs.set('pulseMaterialCutovers/P', marker);
    assert.equal((await f.call()).status, 503); assert.equal(f.calls.length, 0);
  }
  for (const mode of ['pulse_only', 'read_only', 'unknown', null]) {
    const f = setup(); f.docs.set('pulseRuntimeControl/cutover', {mode});
    assert.equal((await f.call()).status, 503); assert.equal(f.calls.length, 0);
  }
});
test('an ownership transfer or pause during the provider call cannot save a stale callback', async () => {
  for (const change of [f => f.docs.set('pulseMaterialCutovers/P', {fence: 'legacy_bom_data_writes', version: 1}), f => f.docs.set('pulseRuntimeControl/cutover', {mode: 'read_only'})]) {
    const f = setup(change), before = structuredClone(f.docs.get('projects/P/bom/data'));
    const result = await f.call(); assert.equal(result.status, 503); assert.equal(result.body.success, false);
    assert.deepEqual(f.docs.get('projects/P/bom/data'), before); assert.equal(f.calls.length, 1);
  }
});
test('legacy callback merges the latest unrelated edits and refuses changed or ambiguous target identity', async () => {
  const f = setup(f => {const item = f.docs.get('projects/P/bom/data').categories[0].items[0]; item.quantity = 9;});
  assert.equal((await f.call()).status, 200);
  assert.equal(f.docs.get('projects/P/bom/data').categories[0].items[0].quantity, 9);
  assert.equal(f.docs.get('projects/P/bom/data').categories[0].items[0].specificationUrl, 'https://example.com/motor.pdf');
  for (const change of [f => {f.docs.get('projects/P/bom/data').categories[0].items[0].name = 'Changed';}, f => {f.docs.get('projects/P/bom/data').categories[0].items.push({id: 'motor', name: 'Duplicate'});}]) {
    const g = setup(change); assert.equal((await g.call()).status, 409); assert.equal(g.docs.get('projects/P/bom/data').categories[0].items[0].specificationUrl, undefined);
  }
});
test('missing BOM or item and malformed IDs fail before provider dispatch', async () => {
  for (const change of [f => f.docs.delete('projects/P/bom/data'), f => {f.docs.get('projects/P/bom/data').categories[0].items = [];}]) {
    const f = setup(); change(f); assert.equal((await f.call()).status, 404); assert.equal(f.calls.length, 0);
  }
  const f = setup(); assert.equal((await f.call({projectId: 'P/other', bomItemId: 'motor', itemName: 'Motor'})).status, 400); assert.equal(f.calls.length, 0);
});

test('an unsuccessful provider response cannot claim that an unpersisted specification was saved',async()=>{
 const f=setup(()=>{}, {success:false,specificationUrl:'https://example.com/unaccepted.pdf'});const result=await f.call();
 assert.equal(result.body.success,false);assert.equal(result.body.specificationUrl,undefined);assert.equal(f.docs.get('projects/P/bom/data').categories[0].items[0].specificationUrl,undefined);
});

for (const [beforeDocument, afterDocument] of [[null, 'manual-new'], ['manual-old', 'manual-new'], ['manual-old', null]]) {
  test(`legacy provider callback preserves manual selection ${beforeDocument} to ${afterDocument}`, async () => {
    const f = setup(f => { const item = f.docs.get('projects/P/bom/data').categories[0].items[0]; item.linkedSpecDocumentId = afterDocument; item.quantity = 9; });
    f.docs.get('projects/P/bom/data').categories[0].items[0].linkedSpecDocumentId = beforeDocument;
    const result = await f.call(); assert.equal(result.status, 409); assert.equal(f.calls.length, 1);
    const item = f.docs.get('projects/P/bom/data').categories[0].items[0]; assert.equal(item.specificationUrl, undefined); assert.equal(item.linkedSpecDocumentId, afterDocument); assert.equal(item.quantity, 9);
  });
}

test('standalone read-only rejects a legacy search before dispatch and blocks a late result', async () => {
  const control = { mode: 'coexist', standaloneBomReadOnly: true };
  const before = setup();
  before.docs.set('pulseRuntimeControl/cutover', control);
  assert.equal((await before.call()).status, 503);
  assert.equal(before.calls.length, 0);

  const during = setup(f => f.docs.set('pulseRuntimeControl/cutover', control));
  assert.equal((await during.call()).status, 503);
  assert.equal(during.calls.length, 1);
  assert.equal(during.docs.get('projects/P/bom/data').categories[0].items[0].specificationUrl, undefined);
});

test('read-only standalone keeps authenticated Pulse spec searches available within project and category scope', async () => {
  const actor = {uid: 'pulse-user', role: 'user', status: 'approved', bomPulseSession: true};
  for (const [session, memberIds, categoryScope, expected] of [
    [actor, [actor.uid], ['Parts'], 200],
    [{...actor, bomPulseSession: false}, [actor.uid], ['Parts'], 503],
    [actor, ['other-user'], ['Parts'], 403],
    [actor, [actor.uid], ['Other category'], 403],
    [actor, [actor.uid], 'Parts', 403],
  ]) {
    const f = setup(undefined, undefined, session);
    f.docs.set('pulseRuntimeControl/cutover', {standaloneBomReadOnly: true});
    f.docs.set('projects/P', {memberIds, members: [{userId: actor.uid, categoryScope}]});
    assert.equal((await f.call()).status, expected);
    assert.equal(f.calls.length, expected === 200 ? 1 : 0);
  }
});

test('Pulse spec search refuses to save after project access changes during dispatch', async () => {
  const actor = {uid: 'pulse-user', role: 'user', status: 'approved', bomPulseSession: true};
  const f = setup(state => state.docs.set('projects/P', {memberIds: ['someone-else']}), undefined, actor);
  f.docs.set('pulseRuntimeControl/cutover', {standaloneBomReadOnly: true});
  f.docs.set('projects/P', {memberIds: [actor.uid], members: [{userId: actor.uid, categoryScope: ['Parts']}]});
  assert.equal((await f.call()).status, 403);
  assert.equal(f.calls.length, 1);
  assert.equal(f.docs.get('projects/P/bom/data').categories[0].items[0].specificationUrl, undefined);
});
