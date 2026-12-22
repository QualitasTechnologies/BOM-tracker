'use strict';

// Salary-based engineering cost. Pure functions: no Firestore, no network.
//
// A salary is a fixed monthly payout, so each month's payout is split across
// everything the person logged that month:
//   entry cost = monthly cost x (entry minutes / all minutes logged that month)
// Internal, sales and admin time keeps its own share. A month with a salary but
// no logged time is reported as unallocated, so every rupee is accounted for.
//
// Months not covered by a monthly cost still use the old hourly rate and are
// flagged, so entering salaries person by person never drops anyone to zero.

const HOURS_PER_DAY = 8;
const LOW_LOGGING_RATIO = 0.7;
const MIN_DAYS_TO_FLAG = 5; // too early in the month to judge logging before this
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

const money = value => Number.isFinite(Number(value)) ? Number(value) : 0;
const emailKey = value => String(value || '').trim().toLowerCase();
const monthOf = date => date.slice(0, 7);
const pad = n => String(n).padStart(2, '0');

function isRealDate(value) {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function nextMonth(month) {
  const [y, m] = month.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${pad(m + 1)}`;
}

function nextDay(date) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// Monday to Friday, minus company holidays.
function workingDays(month, holidays) {
  const [y, m] = month.split('-').map(Number);
  const days = [];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  for (let day = 1; day <= last; day++) {
    const dow = new Date(Date.UTC(y, m - 1, day)).getUTCDay();
    const date = `${month}-${pad(day)}`;
    if (dow !== 0 && dow !== 6 && !holidays.has(date)) days.push(date);
  }
  return days;
}

// Returns a sorted copy; malformed rows are ignored rather than priced.
function cleanMonthlyCosts(value) {
  return (Array.isArray(value) ? value : [])
    .filter(row => row && ISO_MONTH.test(row.from) && typeof row.amount === 'number' && Number.isFinite(row.amount) && row.amount >= 0)
    .map(row => ({ from: row.from, amount: row.amount }))
    .sort((a, b) => a.from.localeCompare(b.from));
}

// null means "no monthly cost covers this month"; 0 is a real value (e.g. after someone leaves).
function monthlyCostFor(monthlyCosts, month) {
  let amount = null;
  for (const row of monthlyCosts) {
    if (row.from > month) break;
    amount = row.amount;
  }
  return amount;
}

/**
 * @param {object} timesheet Pulse GET /api/people/time-allocation response
 * @param {Array} pay engineerRates documents ({ email, name, hourlyRate, monthlyCosts })
 */
function buildCosting(timesheet, pay) {
  const through = timesheet.through;
  if (!isRealDate(through) || !Array.isArray(timesheet.people) || !Array.isArray(timesheet.entries)) {
    throw new Error('invalid timesheet response');
  }
  const currentMonth = monthOf(through);
  const holidays = new Set(timesheet.holidays || []);
  const calendar = new Map();
  const daysIn = month => {
    if (!calendar.has(month)) {
      const all = workingDays(month, holidays);
      calendar.set(month, { all, elapsed: month < currentMonth ? all : all.filter(d => d <= through) });
    }
    return calendar.get(month);
  };

  const keyByPersonId = new Map();
  const nameByKey = new Map();
  for (const person of timesheet.people) {
    const key = emailKey(person.email) || `id:${person.id}`;
    keyByPersonId.set(person.id, key);
    nameByKey.set(key, person.name);
  }
  const payByKey = new Map();
  for (const row of pay) {
    const key = emailKey(row.email);
    if (!key) continue;
    if (!nameByKey.has(key)) nameByKey.set(key, row.name || row.email);
    payByKey.set(key, { hourlyRate: money(row.hourlyRate), monthlyCosts: cleanMonthlyCosts(row.monthlyCosts) });
  }

  // Leave only lowers the hours expected when judging low logging, never the cost.
  const leaveDays = new Map(); // key|date -> fraction
  for (const row of timesheet.leave || []) {
    const key = keyByPersonId.get(row.person_id);
    if (!key || row.kind === 'wfh' || !isRealDate(row.start_date) || !isRealDate(row.end_date)) continue;
    const fraction = row.kind === 'half-day' ? 0.5 : 1;
    const end = row.end_date < through ? row.end_date : through;
    for (let d = row.start_date; d <= end; d = nextDay(d)) {
      leaveDays.set(`${key}|${d}`, Math.max(fraction, leaveDays.get(`${key}|${d}`) || 0));
    }
  }

  const entries = [];
  const minutesByPersonMonth = new Map();
  let firstMonth = null;
  for (const row of timesheet.entries) {
    const minutes = Number(row.minutes);
    if (!(minutes > 0) || !isRealDate(row.date) || row.date > through) continue;
    const key = keyByPersonId.get(row.person_id) || `id:${row.person_id}`;
    const month = monthOf(row.date);
    const slot = `${key}|${month}`;
    entries.push({ key, month, slot, date: row.date, minutes, projectId: row.project_id ?? null });
    minutesByPersonMonth.set(slot, (minutesByPersonMonth.get(slot) || 0) + minutes);
    if (!firstMonth || month < firstMonth) firstMonth = month;
  }

  const payoutFor = (key, month) => {
    const amount = monthlyCostFor(payByKey.get(key)?.monthlyCosts || [], month);
    if (amount === null) return null;
    const { all, elapsed } = daysIn(month);
    if (month < currentMonth) return amount;
    return all.length ? amount * (elapsed.length / all.length) : 0;
  };

  const loggingFor = (key, month) => {
    const { elapsed } = daysIn(month);
    const days = elapsed.reduce((sum, d) => sum + 1 - (leaveDays.get(`${key}|${d}`) || 0), 0);
    const loggedHours = (minutesByPersonMonth.get(`${key}|${month}`) || 0) / 60;
    const expectedHours = days * HOURS_PER_DAY;
    return { loggedHours, expectedHours, low: days >= MIN_DAYS_TO_FLAG && loggedHours < expectedHours * LOW_LOGGING_RATIO };
  };

  const priced = entries.map(entry => {
    const payout = payoutFor(entry.key, entry.month);
    return payout === null
      ? { ...entry, cost: null }
      : { ...entry, cost: payout * (entry.minutes / minutesByPersonMonth.get(entry.slot)) };
  });

  const byProject = new Map();
  for (const entry of priced) {
    if (entry.projectId === null) continue;
    if (!byProject.has(entry.projectId)) byProject.set(entry.projectId, []);
    byProject.get(entry.projectId).push(entry);
  }

  const hourlyRateFor = (key, projectRate) => {
    const rate = payByKey.get(key)?.hourlyRate || 0;
    if (rate > 0) return { rate, source: 'engineer' };
    return projectRate > 0 ? { rate: projectRate, source: 'project_fallback' } : { rate: 0, source: 'none' };
  };

  function projectTime(pulseProjectId, { projectRate = 0, weekStart, weekEnd, completedOn = null }) {
    const people = new Map();
    const totals = { hoursThisWeek: 0, costThisWeek: 0, hours: 0, cost: 0, hourlyRateCost: 0, hoursAfter: 0, costAfter: 0 };
    const lowMonths = new Map();
    const noEmail = new Set();
    for (const entry of byProject.get(pulseProjectId) || []) {
      const name = nameByKey.get(entry.key) || 'Unknown';
      if (entry.key.startsWith('id:')) { noEmail.add(name); continue; }
      const hours = entry.minutes / 60;
      const hourly = hourlyRateFor(entry.key, projectRate);
      const cost = entry.cost === null ? hours * hourly.rate : entry.cost;
      const source = entry.cost === null ? hourly.source : 'monthly';
      const row = people.get(entry.key) || { email: entry.key, name, hoursThisWeek: 0, hoursCumulative: 0, costThisWeek: 0, costCumulative: 0, sources: new Set() };
      row.hoursCumulative += hours; row.costCumulative += cost; row.sources.add(source);
      totals.hours += hours; totals.cost += cost; totals.hourlyRateCost += hours * hourly.rate;
      if (entry.date >= weekStart && entry.date <= weekEnd) {
        row.hoursThisWeek += hours; row.costThisWeek += cost;
        totals.hoursThisWeek += hours; totals.costThisWeek += cost;
      }
      if (completedOn && entry.date > completedOn) { totals.hoursAfter += hours; totals.costAfter += cost; }
      if (entry.cost !== null) {
        const logging = loggingFor(entry.key, entry.month);
        if (logging.low) lowMonths.set(entry.slot, { name, month: entry.month, ...logging });
      }
      people.set(entry.key, row);
    }

    const byPerson = [...people.values()].map(({ sources, ...row }) => ({
      ...row,
      rateUsed: row.hoursCumulative > 0 ? row.costCumulative / row.hoursCumulative : 0,
      rateSource: sources.size === 1 ? [...sources][0] : 'mixed',
    })).sort((a, b) => b.hoursCumulative - a.hoursCumulative);

    const warnings = [];
    for (const row of byPerson) {
      const sources = people.get(row.email).sources;
      if (sources.has('none')) warnings.push(`No monthly cost or hourly rate set for ${row.name}; some time is costed at zero`);
      else if (sources.has('engineer') || sources.has('project_fallback')) warnings.push(`${row.name} has months without a monthly cost; those still use the hourly rate`);
    }
    for (const name of noEmail) warnings.push(`${name} has no email in Pulse, so their time is not costed`);
    for (const low of [...lowMonths.values()].sort((a, b) => a.month.localeCompare(b.month) || a.name.localeCompare(b.name))) {
      warnings.push(`Low time logging: ${low.name} logged ${Math.round(low.loggedHours)} of about ${Math.round(low.expectedHours)} hours in ${low.month}, so this project may carry more of their salary than it should`);
    }
    return { totals, byPerson, warnings };
  }

  // Company view: where each month's salary went.
  function allocation(linkedProjectIds) {
    const months = new Map();
    const lowLogging = [];
    const missingMonthlyCost = new Set();
    const slot = month => {
      if (!months.has(month)) months.set(month, { month, salary: 0, linkedProjects: 0, otherProjects: 0, internal: 0, unallocated: 0 });
      return months.get(month);
    };
    for (const entry of priced) {
      if (entry.cost === null) { missingMonthlyCost.add(nameByKey.get(entry.key) || 'Unknown'); continue; }
      const kind = entry.projectId === null ? 'internal' : linkedProjectIds.has(entry.projectId) ? 'linkedProjects' : 'otherProjects';
      slot(entry.month)[kind] += entry.cost;
    }
    if (firstMonth) {
      for (const [key, { monthlyCosts }] of payByKey) {
        if (!monthlyCosts.length) continue;
        for (let month = monthlyCosts[0].from > firstMonth ? monthlyCosts[0].from : firstMonth; month <= currentMonth; month = nextMonth(month)) {
          const payout = payoutFor(key, month);
          if (!payout) continue;
          const target = slot(month);
          target.salary += payout;
          const logging = loggingFor(key, month);
          if (logging.loggedHours === 0) target.unallocated += payout;
          if (logging.low) lowLogging.push({ name: nameByKey.get(key), month, loggedHours: logging.loggedHours, expectedHours: logging.expectedHours, cost: payout });
        }
      }
    }
    return {
      months: [...months.values()].sort((a, b) => b.month.localeCompare(a.month)),
      lowLogging: lowLogging.sort((a, b) => b.month.localeCompare(a.month) || a.name.localeCompare(b.name)),
      missingMonthlyCost: [...missingMonthlyCost].sort(),
    };
  }

  return { projectTime, allocation };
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

module.exports = { buildCosting, sumExpenses, completionChange, istDate, isRealDate, cleanMonthlyCosts, monthlyCostFor };
