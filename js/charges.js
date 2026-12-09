import { query } from './db.js';
import { getBaseScenarioId } from './schema.js';
import { employeeCost, isPaidIn, workMonthOf, payrollCategory, loadScenarioEmployees } from './payroll.js';
import { chargeFromMonthly, generateMonthRange, isChargeMonth, weeklyAnchor, weeklyChargeDates, thresholdCharges, monthLabelFull } from './utils.js';
import { loadUpcomingPayouts } from './subscriptions.js';
import { confidential, MASK } from './confidential.js';
import { loadPayables, runwayPayables } from './payables.js';
import { loadBudgetLines, hasLineSchedules, lineSchedule, lineMonthlyValue, formulaContexts } from './budget.js';

const pad = n => String(n).padStart(2, '0');
export const monthOf = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
const daysIn = (y, m) => new Date(y, m, 0).getDate();

// Expense values for the given months, a scenario value replacing the base value: { "itemId:month": cents }
export async function loadExpenseValues(scenarioId, startMonth, endMonth) {
  const baseId = await getBaseScenarioId();
  const rows = await query(`
    SELECT expense_item_id, month, amount, scenario_id FROM expense_values
    WHERE scenario_id IN (?, ?) AND month >= ? AND month <= ?
  `, [scenarioId, baseId, startMonth, endMonth]);
  const byKey = {};
  rows.forEach(r => {
    const k = `${r.expense_item_id}:${r.month}`;
    if (!(k in byKey) || r.scenario_id === scenarioId) byKey[k] = r.amount;
  });
  return byKey;
}

// Gives each expense whose budget lines have their own billing schedule (a merged expense) its lines, as `_lines`, so
// computeUpcomingCharges and undatedReason handle each line on its own schedule. Formula lines are weighed with this
// month's figures (`ctx`, loaded when needed). Returns the same items.
export async function attachLineSchedules(items, scenarioId = null) {
  const linesBy = await loadBudgetLines();
  const scheduled = items.filter(i => hasLineSchedules(linesBy[i.id]));
  if (!scheduled.length) return items;
  let ctx = {};
  if (scenarioId && scheduled.some(i => linesBy[i.id].some(l => l.formula))) {
    const now = monthOf(new Date());
    ctx = (await formulaContexts(scenarioId, now, now).catch(() => ({})))[now] || {};
  }
  scheduled.forEach(i => { i._lines = linesBy[i.id]; i._ctx = ctx; });
  return items;
}

// One calendar item per budget line of an expense with line schedules: the line's schedule, the expense's name, the
// line's name as the charge label, and a month's value split between the lines in proportion to their budgets
function expandLineSchedules(items, values) {
  const out = [];
  for (const item of items) {
    if (!item._lines) { out.push(item); continue; }
    const weights = month => item._lines.map(l => lineMonthlyValue(item, l, item._ctx || {}, month));
    item._lines.forEach((l, idx) => {
      const s = lineSchedule(item, l);
      out.push({
        ...item, ...s, _lines: undefined, line_id: l.id, line_name: l.name, charge_label: l.name,
        // A threshold line's last charge can't be told apart from the other lines' charges: estimate from today
        last_charge_date: s.recurrence === 'threshold' ? null : item.last_charge_date,
        _value: month => {
          const w = weights(month);
          const sum = w.reduce((a, b) => a + b, 0);
          return sum > 0 ? Math.round((values[`${item.id}:${month}`] || 0) * w[idx] / sum) : 0;
        },
      });
    });
  }
  return out;
}

// Charges falling between today and today + `days` (inclusive), soonest first.
// Recurring expenses need a renewal day to have a date, and quarterly or annual ones also need a start month
// (their first charge); weekly ones are charged every 7 days from their start month and renewal day (their first
// charge); threshold-billed ones are estimated from their spending rate (estimated: true), starting from their last
// charge in an imported statement (`last_charge_date`) or from today; one-time expenses are charged in their start month
// (on their renewal day, or the 1st when none is set). The amount is one full charge, not the monthly share.
// An expense with line schedules (attachLineSchedules) gives one set of charges per budget line, each with `line_id`.
export function computeUpcomingCharges(allItems, values, days, now = new Date()) {
  const items = expandLineSchedules(allItems, values);
  const valueOf = (item, month) => (item._value ? item._value(month) : values[`${item.id}:${month}`] || 0);
  const keyOf = item => (item.line_id ? `${item.id}.${item.line_id}` : item.id);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const until = new Date(today.getTime());
  until.setDate(until.getDate() + days);
  const months = generateMonthRange(monthOf(today), monthOf(until));
  const charges = [];

  for (const item of items) {
    const inPeriod = m => (!item.start_month || m >= item.start_month) && (!item.end_month || m <= item.end_month);
    if (item.recurrence === 'threshold') {
      // Billed each time spend reaches the threshold: the dates follow the monthly spend
      const last = item.last_charge_date ? new Date(item.last_charge_date + 'T00:00:00') : null;
      const start = last && last < today ? last : new Date(today.getTime() - 864e5);
      // Months before this one (since the last charge) are not loaded: they spend at this month's rate
      const value = month => (!inPeriod(month) ? 0
        : valueOf(item, month < monthOf(today) ? monthOf(today) : month));
      for (const c of thresholdCharges(item, value, start, until)) {
        if (c.date < today) continue; // due before today: not upcoming any more
        const n = charges.filter(x => x.id === item.id && x.line_id === item.line_id && x.date - c.date === 0).length;
        const day = String(c.date.getDate()).padStart(2, '0');
        charges.push({ ...item, kind: 'expense', key: `e:${keyOf(item)}:${c.month}-${day}${n ? '-' + n : ''}`,
          date: c.date, month: c.month, amount: c.amount, estimated: true });
      }
      continue;
    }
    if (item.recurrence === 'weekly') {
      // One charge a week: the weekly amount, from the month's value (the monthly average)
      for (const date of weeklyChargeDates(weeklyAnchor(item), today, until)) {
        const month = monthOf(date);
        if (!inPeriod(month)) continue;
        const amount = chargeFromMonthly(valueOf(item, month), 'weekly');
        if (!amount) continue;
        const day = String(date.getDate()).padStart(2, '0');
        charges.push({ ...item, kind: 'expense', key: `e:${keyOf(item)}:${month}-${day}`, date, month, amount });
      }
      continue;
    }
    let candidates = [];
    if (item.recurrence === 'one_time') {
      if (item.start_month && months.includes(item.start_month)) candidates = [item.start_month];
    } else if (item.renewal_day && (item.recurrence === 'monthly' || item.start_month)) {
      // Quarterly and annual expenses are charged only in their start month and every 3 or 12 months after it
      candidates = months.filter(m => inPeriod(m) && isChargeMonth(item.recurrence, item.start_month, m));
    }

    for (const month of candidates) {
      const [y, m] = month.split('-').map(Number);
      const date = new Date(y, m - 1, Math.min(item.renewal_day || 1, daysIn(y, m)));
      if (date < today || date > until) continue;
      const monthly = valueOf(item, month);
      const amount = item.recurrence === 'one_time' ? monthly : chargeFromMonthly(monthly, item.recurrence);
      if (!amount) continue;
      charges.push({ ...item, kind: 'expense', key: `e:${keyOf(item)}:${month}`, date, month, amount });
    }
  }
  return charges.sort((a, b) => a.date - b.date || b.amount - a.amount);
}

// --- Runway: how long today's cash covers the upcoming charges ----------------------------------------------------

export const RUNWAY_DAYS = 30;
// Visible expenses, each with the date of its last charge seen in an imported statement (threshold billing starts there)
export const ITEMS_WITH_LAST_CHARGE_SQL = `SELECT ei.*, (SELECT MAX(bt.date) FROM bank_transactions bt
  WHERE bt.expense_item_id = ei.id AND bt.kind = 'expense') AS last_charge_date FROM expense_items ei WHERE ei.visible = 1`;

// Walks the next RUNWAY_DAYS days in date order from `cash`: charges (expenses and payroll) are paid from it, and
// expected settlements from the subscription platforms (kind 'payout') are added to it; on the same day, charges
// go first. If cash can't cover a charge: { unit: 'days', value, runsOutOn, blockedBy } (days until that charge).
// If it covers all of them, the regular runway from the monthly `burn`: { unit: 'weeks' | 'months', value, months }
// (weeks under 2 months), or { unit: 'positive' } when the company isn't burning cash.
// { unit: 'none' } when the cash balance is unknown. Amounts in cents.
// Payables (payables.js): `late` (already owed) is taken off the cash first; `bills` (unpaid, due from today, also
// among `charges` when due in the next RUNWAY_DAYS days) are paid on top of the monthly burn, each on its due date.
// The result carries `late`.
export function computeRunway(args) {
  const r = runwayOf(args);
  return args.late ? { ...r, late: args.late } : r;
}
function runwayOf({ cash, charges, burn, late = 0, bills = [], now = new Date() }) {
  if (cash === null || cash === undefined) return { unit: 'none' };
  cash -= late;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const isIn = c => c.kind === 'payout';
  const sorted = [...charges].sort((a, b) => a.date - b.date || isIn(a) - isIn(b) || b.amount - a.amount);
  const out = sorted.filter(c => !isIn(c));
  const stop = c => ({ unit: 'days', value: Math.max(0, Math.round((c.date - today) / 864e5)), runsOutOn: c.date, blockedBy: c });
  if (cash <= 0) {
    return out[0] ? { ...stop(out[0]), value: 0, runsOutOn: today } : { unit: 'days', value: 0, runsOutOn: today, blockedBy: null };
  }
  let left = cash;
  for (const c of sorted) {
    if (isIn(c)) { left += c.amount; continue; }
    if (left < c.amount) return stop(c);
    left -= c.amount;
  }
  if (!(burn > 0)) return { unit: 'positive' };
  // Each payable due before the cash runs out is paid from it; if it can't be, the cash runs out on its due date
  let rest = cash;
  let months = cash / burn;
  for (const b of [...bills].sort((x, y) => x.date - y.date)) {
    const at = Math.max(0, (b.date - today) / (864e5 * 365.25 / 12));
    if (at >= months) break;
    rest -= b.amount;
    months = Math.max(at, rest / burn);
  }
  return months < 2 ? { unit: 'weeks', value: months * 52 / 12, months } : { unit: 'months', value: months, months };
}

// The runway from data already loaded: expense items (with last_charge_date), their values for the next RUNWAY_DAYS
// days, the scenario's people, the expected settlements (`payouts`, calendar lines), the settings
// and the payables (runwayPayables() in payables.js: { late, upcoming })
export function runwayFromData({ items, values, people, payouts = [], payables = { late: 0, upcoming: [] }, settings, cash, burn, now = new Date() }) {
  const until = new Date(now.getFullYear(), now.getMonth(), now.getDate() + RUNWAY_DAYS);
  const charges = [
    ...computeUpcomingCharges(items, values, RUNWAY_DAYS, now),
    ...computePayrollCharges(people, RUNWAY_DAYS, settings?.payroll_pay_day, settings?.dept_mapping, now),
    ...payables.upcoming.filter(b => b.date <= until),
    ...payouts,
  ];
  return computeRunway({ cash, charges, burn, late: payables.late, bills: payables.upcoming, now });
}

// Loads what the runway needs for a scenario, then computes it
export async function loadRunway(scenarioId, cash, burn, settings) {
  const now = new Date();
  const [items, values, { employees }, { payouts }, bills] = await Promise.all([
    query(ITEMS_WITH_LAST_CHARGE_SQL).then(rows => attachLineSchedules(rows, scenarioId)),
    loadExpenseValues(scenarioId, monthOf(now), horizonMonth(RUNWAY_DAYS, now)),
    loadScenarioEmployees(scenarioId),
    loadUpcomingPayouts(scenarioId, RUNWAY_DAYS, settings).catch(() => ({ payouts: [] })),
    loadPayables({ unpaid: true }),
  ]);
  return runwayFromData({ items, values, people: employees, payouts, payables: runwayPayables(bills, settings?.dept_mapping, now),
    settings, cash, burn, now });
}

// How the runway reads: { value: '9', unit: 'days' }, { value: '6.5', unit: 'weeks' }, { value: '4.2', unit: 'months' }
export function formatRunway(r) {
  if (confidential.value && ['days', 'weeks', 'months'].includes(r.unit)) return { value: MASK, unit: r.unit };
  if (r.unit === 'days') return { value: String(r.value), unit: r.value === 1 ? 'day' : 'days' };
  if (r.unit === 'weeks') return { value: r.value.toFixed(1), unit: 'weeks' };
  if (r.unit === 'months') return { value: r.value > 999 ? '999+' : r.value.toFixed(1), unit: 'months' };
  return { value: '', unit: '' };
}

// Last month that a window of `days` from today can reach
export function horizonMonth(days, now = new Date()) {
  return monthOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days));
}

// Why an expense can't appear on the Cash Calendar page, or null when it can. An expense with line schedules: the
// first line that can't.
export function undatedReason(item, now = new Date()) {
  if (item._lines) {
    for (const l of item._lines) {
      const why = undatedReason({ ...lineSchedule(item, l) }, now);
      if (why) return why;
    }
    return null;
  }
  if (item.end_month && item.end_month < monthOf(now)) return null; // finished: nothing to schedule
  if (item.recurrence === 'one_time') return item.start_month ? null : 'no month';
  if (item.recurrence === 'threshold') return item.billing_threshold > 0 ? null : 'no threshold';
  if (!item.renewal_day) return 'no renewal day';
  if (item.recurrence !== 'monthly' && !item.start_month) return 'no start month';
  return null;
}

// Payroll payments between today and today + `days`: one line per employee and month, salary plus employer
// contributions, paid on `payDay` (null = last day of the month) of the month after the work (payroll.js).
// Uses the scenario's employees.
export function computePayrollCharges(employees, days, payDay, deptMapping, now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const until = new Date(today.getTime());
  until.setDate(until.getDate() + days);
  const out = [];
  for (const month of generateMonthRange(monthOf(today), monthOf(until))) {
    const [y, m] = month.split('-').map(Number);
    const date = new Date(y, m - 1, Math.min(payDay || 31, daysIn(y, m)));
    if (date < today || date > until) continue;
    for (const e of employees) {
      if (!isPaidIn(e, month)) continue; // paid the month after the work
      out.push({
        kind: 'payroll',
        key: `p:${e._source === 'scenario' ? 's' + e._scenarioEmployeeId : e.id}:${month}`,
        employee: e,
        name: e.name,
        company: e.department || null,
        charge_label: `${monthLabelFull(workMonthOf(month))} work${e.role ? ' · ' + e.role : ''}`,
        category_name: payrollCategory(e.department, deptMapping),
        recurrence: 'payroll',
        date, month, amount: employeeCost(e),
      });
    }
  }
  return out;
}
