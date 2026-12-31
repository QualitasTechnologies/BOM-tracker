'use strict';

// Pure functions for project costs: no Firestore, no network.
//
// Pulse prices the time, from the pay in People & Pay. There is no pay and no
// second calculation here. Overheads are the last step: they go on top of a
// finished cost, so a change of them prices no time again.

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const money = value => Number.isFinite(Number(value)) ? Number(value) : 0;

function isRealDate(value) {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const TOTALS = ['hoursThisWeek', 'costThisWeek', 'hours', 'cost', 'hoursAfter', 'costAfter'];
const isNumber = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;

// Reads the answer of Pulse POST /api/project-costing. Anything unexpected is refused: a gap must not look like a cheap project.
function costFromPulse(answer) {
  const { overheads, projects, allocation } = answer || {};
  if (answer?.ok !== true || !isNumber(overheads) || !Array.isArray(projects) || !Array.isArray(allocation?.months)) throw new Error('invalid project costs from Pulse');
  const keyOf = (id, completedOn) => `${id}|${completedOn || ''}`;
  const byKey = new Map();
  for (const { id, completedOn, totals, warnings } of projects) {
    if (!totals || !TOTALS.every(field => isNumber(totals[field])) || !Array.isArray(warnings)) throw new Error('invalid project costs from Pulse');
    byKey.set(keyOf(id, completedOn), { totals, warnings });
  }
  const full = amount => amount * (1 + overheads / 100);
  return {
    overheads,
    allocation,
    none: () => ({ totals: { hoursThisWeek: 0, costThisWeek: 0, hours: 0, cost: 0, salaryCost: 0, hoursAfter: 0, costAfter: 0 }, warnings: [] }),
    projectTime(id, completedOn = null) {
      const found = byKey.get(keyOf(id, completedOn));
      if (!found) throw new Error('project missing in the costs from Pulse');
      const { totals, warnings } = found;
      return { totals: { ...totals, cost: full(totals.cost), costThisWeek: full(totals.costThisWeek), costAfter: full(totals.costAfter), salaryCost: totals.cost }, warnings: [...warnings] };
    },
  };
}

// Material of a BOM, in rupees: the same rule as the BOM and Cost Analysis pages in Pulse (itemUnitPriceINR in apps/bom/src/utils/fx.ts and getTotalBOMCost in projectFirestore.ts), so that both show one figure.
// A foreign item uses the rate stored on it. A stored quantity of 0 is none, and a missing one is 1. inRange and after go by the day of the order.
function sumMaterial(categories, { from, to, completedOn = null } = {}) {
  const sums = { cumulative: 0, inRange: 0, after: 0 };
  for (const item of (Array.isArray(categories) ? categories : []).flatMap(category => (Array.isArray(category?.items) ? category.items : []))) {
    const price = money(item.price);
    if (!(price > 0)) continue;
    const isForeign = item.currency && item.currency !== 'INR' && typeof item.fxRate === 'number' && item.fxRate > 0;
    const cost = (isForeign ? price * item.fxRate : price) * (item.quantity === 0 ? 0 : money(item.quantity || 1));
    const ordered = item.orderDate ? String(item.orderDate).slice(0, 10) : null;
    sums.cumulative += cost;
    if (ordered && from && to && ordered >= from && ordered <= to) sums.inRange += cost;
    if (ordered && completedOn && ordered > completedOn) sums.after += cost;
  }
  return sums;
}

// Approved travel plus every other overhead entry, matching the Running costs table.
function sumExpenses(overheads, after = null) {
  let total = 0, afterTotal = 0;
  const add = (amount, date) => {
    total += amount;
    if (after && date && String(date).slice(0, 10) > after) afterTotal += amount;
  };
  for (const visit of overheads?.travelVisits || []) {
    if (visit.reimbursementStatus === 'approved') add(money(visit.totalCost), visit.endDate || visit.startDate || visit.date);
  }
  for (const entry of overheads?.otherEntries || []) add(money(entry.amount), entry.date);
  return { total, after: afterTotal };
}

const istDate = time => new Date(new Date(time).getTime() + 330 * 60000).toISOString().slice(0, 10);

// What a project status change means for its stored completion date.
function completionChange(before, after) {
  if (!after) return before ? 'clear' : null;
  if (!before || before.status === after.status) return null;
  if (after.status === 'Completed') return 'set-if-missing';
  return after.status === 'Archived' ? null : 'clear';
}

module.exports = { costFromPulse, sumMaterial, sumExpenses, completionChange, istDate, isRealDate };
