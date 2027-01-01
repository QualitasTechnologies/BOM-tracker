'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const costing = require('./projectCosting.cjs');
const { costFromPulse, sumMaterial, sumExpenses, completionChange, istDate, isRealDate } = costing;

const totals = { hoursThisWeek: 8, costThisWeek: 1000, hours: 24, cost: 3000, hoursAfter: 4, costAfter: 500 };
const answer = (extra = {}) => ({ ok: true, overheads: 40, allocation: { months: [], lowLogging: [], missingMonthlyCost: [] },
  projects: [{ id: 7, completedOn: null, totals: { ...totals, costAfter: 0, hoursAfter: 0 }, warnings: ['Low'] }, { id: 7, completedOn: '2026-11-30', totals, warnings: [] }], ...extra });

test('overheads go on top of the finished costs, and hours stay as they are', () => {
  const read = costFromPulse(answer());
  assert.deepEqual(read.projectTime(7, '2026-11-30').totals, { hoursThisWeek: 8, costThisWeek: 1400, hours: 24, cost: 4200, salaryCost: 3000, hoursAfter: 4, costAfter: 700 });
  assert.deepEqual([read.projectTime(7).totals.costAfter, read.projectTime(7).warnings, read.overheads], [0, ['Low'], 40]);
});

test('other overheads change only the last step', () => {
  const cost = overheads => costFromPulse(answer({ overheads })).projectTime(7).totals;
  assert.deepEqual([cost(0).cost, cost(50).cost], [3000, 4500]);
  assert.equal(cost(0).salaryCost, cost(50).salaryCost);
});

test('an answer with a gap is refused, and never read as zero', () => {
  const broken = [null, {}, answer({ ok: false }), answer({ overheads: undefined }), answer({ overheads: null }), answer({ projects: undefined }), answer({ allocation: undefined }),
    answer({ projects: [{ id: 7, totals: { ...totals, cost: null }, warnings: [] }] }), answer({ projects: [{ id: 7, warnings: [] }] })];
  for (const bad of broken) assert.throws(() => costFromPulse(bad), /invalid project costs/);
  assert.throws(() => costFromPulse(answer()).projectTime(8), /missing/);
});

test('there is no second calculation and no pay here', () => {
  assert.equal(costing.buildCosting, undefined);
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, 'index.js'), 'utf8');
  assert.doesNotMatch(source, /engineerRates|monthlyCosts|time-allocation/);
});

test('material follows the rule of the BOM page', () => {
  const total = (...items) => sumMaterial([{ items }]).cumulative;
  // Foreign items at the rate stored on them, and rupees when there is no rate.
  assert.equal(total({ price: 100, currency: 'USD', fxRate: 85, quantity: 10 }), 85000);
  assert.equal(total({ price: 100, currency: 'INR', fxRate: 85, quantity: 10 }, { price: 100, currency: 'USD', quantity: 1 }, { price: 100, currency: 'USD', fxRate: 0, quantity: 1 }), 1200);
  // A stored quantity of 0 is none, and a missing one is 1.
  assert.equal(total({ price: 100, quantity: 0 }), 0);
  assert.equal(total({ price: 100 }, { price: 100, quantity: null }), 200);
  assert.equal(total({ price: -100, quantity: 2 }, { quantity: 2 }, { price: null, quantity: 2 }), 0);
  assert.deepEqual([sumMaterial(undefined), sumMaterial([{}, { items: null }])], [{ cumulative: 0, inRange: 0, after: 0 }, { cumulative: 0, inRange: 0, after: 0 }]);
});

test('material is split by the date of the order', () => {
  const items = [{ price: 1, currency: 'EUR', fxRate: 90, orderDate: '2026-11-02T10:00:00Z' }, { price: 10, orderDate: '2026-11-08' }, { price: 100, orderDate: '2026-11-09' }, { price: 1000 }];
  assert.deepEqual(sumMaterial([{ items }], { from: '2026-11-02', to: '2026-11-08', completedOn: '2026-11-05' }), { cumulative: 1200, inRange: 100, after: 110 });
  assert.deepEqual(sumMaterial([{ items }], { from: '2026-11-02', to: '2026-11-08' }).after, 0);
});

test('expenses count approved travel and other entries, split at completion', () => {
  assert.deepEqual(sumExpenses({ travelVisits: [
    { reimbursementStatus: 'approved', totalCost: 100, startDate: '2026-11-01', endDate: '2026-11-10' },
    { reimbursementStatus: 'pending', totalCost: 999, endDate: '2026-11-10' },
  ], otherEntries: [{ amount: 10, date: '2026-11-01' }, { amount: 5, date: '2026-11-20' }] }, '2026-11-05'), { total: 115, after: 105 });
  assert.deepEqual(sumExpenses(undefined), { total: 0, after: 0 });
});

test('completion date lifecycle', () => {
  const s = status => ({ status });
  assert.equal(completionChange(s('Ongoing'), s('Completed')), 'set-if-missing');
  assert.equal(completionChange(s('Archived'), s('Completed')), 'set-if-missing');
  assert.equal(completionChange(s('Completed'), s('Archived')), null);
  assert.equal(completionChange(s('Completed'), s('Ongoing')), 'clear');
  assert.equal(completionChange(s('Completed'), s('Completed')), null);
  assert.equal(completionChange(undefined, s('Completed')), null);
  assert.equal(completionChange(s('Completed'), undefined), 'clear');
  assert.equal(istDate('2026-11-05T19:00:00Z'), '2026-11-06');
  assert.equal(isRealDate('2026-02-30'), false);
});
