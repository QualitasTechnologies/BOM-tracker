'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildCosting, sumExpenses, completionChange, istDate, isRealDate } = require('./projectCosting.cjs');

const people = [{ id: 1, email: 'Anil@qualitastech.com', name: 'Anil' }, { id: 2, email: 'b@qualitastech.com', name: 'Bela' }, { id: 3, email: null, name: 'NoMail' }];
const sheet = (entries, extra = {}) => ({ through: '2026-12-31', people, holidays: [], leave: [], entries: entries.map(([person_id, date, project_id, hours]) => ({ person_id, date, project_id, minutes: hours * 60 })), ...extra });
const pay = (monthlyCosts, hourlyRate = 0) => [{ email: 'anil@qualitastech.com', name: 'Anil', hourlyRate, monthlyCosts }];
const week = { weekStart: '2026-11-02', weekEnd: '2026-11-08' };
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);

test('splits the full salary by share of all hours, including internal time', () => {
  const c = buildCosting(sheet([[1, '2026-11-02', 10, 60], [1, '2026-11-10', 20, 30], [1, '2026-11-12', null, 30]]), pay([{ from: '2026-01', amount: 100000 }], 500));
  const a = c.projectTime(10, week).totals;
  near(a.cost, 50000); near(a.costThisWeek, 50000); near(a.hourlyRateCost, 30000);
  near(c.projectTime(20, week).totals.cost, 25000);
  const nov = c.allocation(new Set([10])).months.find(m => m.month === '2026-11');
  near(nov.salary, 100000); near(nov.linkedProjects, 50000); near(nov.otherProjects, 25000); near(nov.internal, 25000); near(nov.unallocated, 0);
});

test('a raise leaves earlier months alone', () => {
  const c = buildCosting(sheet([[1, '2026-10-05', 10, 8], [1, '2026-11-05', 10, 8]]), pay([{ from: '2026-11', amount: 200 }, { from: '2026-01', amount: 100 }]));
  near(c.projectTime(10, week).totals.cost, 300);
});

test('current month accrues only elapsed working days, honouring holidays', () => {
  // December 2026: 23 weekdays, minus the 25th = 22; 1st to 11th = 9 elapsed.
  const c = buildCosting(sheet([[1, '2026-12-02', 10, 8]], { through: '2026-12-11', holidays: ['2026-12-25'] }), pay([{ from: '2026-12', amount: 22000 }]));
  near(c.projectTime(10, week).totals.cost, 9000);
});

test('months before the first monthly cost keep the hourly rate and are flagged', () => {
  const c = buildCosting(sheet([[1, '2026-10-05', 10, 10], [1, '2026-11-05', 10, 10]]), pay([{ from: '2026-11', amount: 1000 }], 50));
  const r = c.projectTime(10, week);
  near(r.totals.cost, 1500);
  assert.equal(r.byPerson[0].rateSource, 'mixed');
  assert.ok(r.warnings.some(w => /still use the hourly rate/.test(w)));
  assert.deepEqual(c.allocation(new Set()).missingMonthlyCost, ['Anil']);
});

test('project rate is the last fallback; no rate at all warns', () => {
  const c = buildCosting(sheet([[2, '2026-11-05', 10, 10]]), []);
  near(c.projectTime(10, { ...week, projectRate: 7 }).totals.cost, 70);
  assert.match(c.projectTime(10, week).warnings[0], /No monthly cost or hourly rate/);
});

test('an explicit zero stops cost after someone leaves', () => {
  const c = buildCosting(sheet([[1, '2026-11-05', 10, 10]]), pay([{ from: '2026-01', amount: 1000 }, { from: '2026-11', amount: 0 }], 50));
  near(c.projectTime(10, week).totals.cost, 0);
});

test('a month with salary but no time is unallocated', () => {
  const c = buildCosting(sheet([[1, '2026-10-05', 10, 10]], { through: '2026-11-30' }), pay([{ from: '2026-01', amount: 1000 }]));
  const months = c.allocation(new Set([10])).months;
  assert.deepEqual(months.map(m => m.month), ['2026-11', '2026-10'], 'months before tracking began are not reported');
  near(months[0].unallocated, 1000);
  for (const m of months) near(m.salary, m.linkedProjects + m.otherProjects + m.internal + m.unallocated);
});

test('flags low logging, allowing for leave but not work from home', () => {
  // November 2026 has 21 weekdays (168h); 70% is 117.6h.
  const pays = pay([{ from: '2026-11', amount: 1000 }]);
  const flagged = (hours, leave = []) => buildCosting(sheet([[1, '2026-11-05', 10, hours]], { through: '2026-11-30', leave }), pays).allocation(new Set([10])).lowLogging.length;
  assert.equal(flagged(117), 1); assert.equal(flagged(118), 0);
  const leave = kind => [{ person_id: 1, start_date: '2026-11-02', end_date: '2026-11-13', kind }];
  assert.equal(flagged(80, leave('leave')), 0);
  assert.equal(flagged(80, leave('wfh')), 1);
  assert.match(buildCosting(sheet([[1, '2026-11-05', 10, 40]]), pays).projectTime(10, week).warnings.join(), /Anil logged 40 of about 168 hours in 2026-11/);
});

test('counts time after the completion date, not on it', () => {
  const c = buildCosting(sheet([[1, '2026-11-05', 10, 10], [1, '2026-11-06', 10, 30]]), pay([{ from: '2026-01', amount: 4000 }]));
  const t = c.projectTime(10, { ...week, completedOn: '2026-11-05' }).totals;
  near(t.hoursAfter, 30); near(t.costAfter, 3000);
});

test('time from people without an email is reported, not costed', () => {
  const r = buildCosting(sheet([[3, '2026-11-05', 10, 10]]), []).projectTime(10, { ...week, projectRate: 5 });
  near(r.totals.cost, 0); assert.match(r.warnings[0], /NoMail has no email/);
});

test('a malformed timesheet throws instead of costing zero', () => {
  assert.throws(() => buildCosting({ ok: true }, []), /invalid timesheet/);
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
