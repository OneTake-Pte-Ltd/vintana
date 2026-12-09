import { query, execute, transaction } from './db.js';
import { currentMonth, expenseMonthlyValues, forecastEnd, chargeFromMonthly, monthlyShare, generateMonthRange, MULTI_CHARGE } from './utils.js';
import { loadBudgetLines, isComputed, recomputeComputedExpenses, hasOwnSchedule, budgetLineStatements } from './budget.js';
import { getBaseScenarioId } from './schema.js';

export const RECURRENCE_OPTIONS = [
  { value: 'weekly', label: 'Weekly' },
  { value: 'threshold', label: 'Billed at a threshold' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'quarterly', label: 'Quarterly' },
  { value: 'annual', label: 'Annual' },
  { value: 'one_time', label: 'One-time' },
];
export const recurrenceLabel = r => RECURRENCE_OPTIONS.find(o => o.value === r)?.label || r || '';

// Categories and sub-categories. Sub-categories may be missing on a database a read-only token can't upgrade.
export async function loadCategoryLookups() {
  const categories = await query('SELECT * FROM expense_categories ORDER BY sort_order, name');
  let subcategories = [];
  try {
    subcategories = await query(`SELECT s.*, c.name AS category_name FROM expense_subcategories s
      JOIN expense_categories c ON c.id = s.category_id ORDER BY c.sort_order, s.sort_order, s.name`);
  } catch { /* table not created yet */ }
  return { categories, subcategories };
}

export const categoryOptions = categories => categories.map(c => ({ value: c.id, label: c.name }));

export const subcategoryOptions = (subcategories, categoryId) => [
  { value: null, label: 'None' },
  ...subcategories.filter(s => s.category_id === Number(categoryId)).map(s => ({ value: s.id, label: s.name })),
];

// Rewrites an expense's forecast for a scenario from this month on (or its start month, if later) so that
// each charge is `chargeCents` on `recurrence`. Past months and actuals read from bank statements are kept.
export async function respreadExpense(itemId, scenarioId, chargeCents, recurrence, startMonth, endMonth, rangeEnd) {
  const from = startMonth && startMonth > currentMonth() ? startMonth : currentMonth();
  const end = endMonth || forecastEnd(rangeEnd);
  await execute('DELETE FROM expense_values WHERE expense_item_id = ? AND scenario_id = ? AND is_actual = 0 AND month >= ?',
    [itemId, scenarioId, from]);
  if (end < from) return;
  const vals = recurrence === 'one_time'
    ? (startMonth && startMonth >= from ? expenseMonthlyValues(chargeCents, recurrence, startMonth, end) : [])
    : expenseMonthlyValues(chargeCents, recurrence, from, end);
  for (const v of vals) {
    await execute('INSERT OR IGNORE INTO expense_values (expense_item_id, scenario_id, month, amount, is_actual) VALUES (?,?,?,?,0)',
      [itemId, scenarioId, v.month, v.amount]);
  }
}

// Makes an expense's forecast follow its period, in every scenario (the start and end months are shared by all
// scenarios). Forecast values outside [start, end] are removed; actuals read from bank statements are kept. When the
// period grew (from `oldStart`/`oldEnd`), the months it gained, from this month on, are filled without replacing values
// already there: in `scenarioId` with `chargeCents` on `recurrence` (in the base scenario instead when `scenarioId` has
// no values of its own, as it then shows the base values), and in each other scenario with values of its own, with its
// latest monthly value.
export async function applyExpensePeriod(itemId, { start, end, oldStart = null, oldEnd = null, scenarioId = null, chargeCents = null, recurrence, rangeEnd }) {
  const bounds = [start, end].filter(Boolean);
  if (bounds.length) {
    await execute(`DELETE FROM expense_values WHERE expense_item_id = ? AND is_actual = 0
      AND (${start ? 'month < ?' : '0'} OR ${end ? 'month > ?' : '0'})`, [itemId, ...bounds]);
  }
  // Months the period gained, from this month on (a one-time expense has only its own month)
  if (recurrence === 'one_time' || (!oldStart && !oldEnd)) return;
  const from = start && start > currentMonth() ? start : currentMonth();
  const to = end || forecastEnd(rangeEnd);
  if (to < from) return;
  const gained = generateMonthRange(from, to).filter(m => (oldStart && m < oldStart) || (oldEnd && m > oldEnd));
  if (!gained.length) return;
  const baseId = await getBaseScenarioId();
  const owners = (await query('SELECT DISTINCT scenario_id AS id FROM expense_values WHERE expense_item_id = ?', [itemId])).map(r => r.id);
  const target = scenarioId && owners.includes(scenarioId) ? scenarioId : baseId;
  const fill = async (sid, monthly) => {
    for (const m of gained) {
      await execute('INSERT OR IGNORE INTO expense_values (expense_item_id, scenario_id, month, amount, is_actual) VALUES (?,?,?,?,0)',
        [itemId, sid, m, monthly]);
    }
  };
  if (chargeCents) await fill(target, monthlyShare(chargeCents, recurrence));
  for (const sid of owners.filter(id => id !== target || !chargeCents)) {
    const last = (await query(`SELECT amount FROM expense_values WHERE expense_item_id = ? AND scenario_id = ? AND amount <> 0
      ORDER BY month DESC LIMIT 1`, [itemId, sid]))[0];
    if (last) await fill(sid, last.amount);
  }
}

// Amount of one charge this month (scenario value, else base value), in cents
export async function currentChargeAmount(item, scenarioId) {
  const rows = await query(`
    SELECT ev.amount FROM expense_values ev JOIN scenarios s ON s.id = ev.scenario_id
    WHERE ev.expense_item_id = ? AND ev.month = ? AND (ev.scenario_id = ? OR s.is_base = 1)
    ORDER BY (ev.scenario_id = ?) DESC LIMIT 1`, [item.id, currentMonth(), scenarioId, scenarioId]);
  return rows.length ? chargeFromMonthly(rows[0].amount, item.recurrence) : 0;
}

const EDITABLE = ['name', 'company', 'charge_label', 'category_id', 'subcategory_id', 'recurrence'];
const NUMERIC = ['category_id', 'subcategory_id'];

// Saves one field of an expense. Moving an expense to another category clears a sub-category that
// belongs to the old one. Changing the recurrence keeps the amount of each charge (a 688.99 monthly
// charge becomes a 688.99 quarterly charge) by rewriting the scenario's forecast from this month on.
// Switching to or from weekly or threshold billing keeps the monthly cost instead: a 2,000 monthly budget becomes
// about 461.54 a week, not 2,000 a week, since a weekly and a monthly bill of the same amount are very different budgets.
export async function updateExpenseField(item, field, value, subcategories = [], scenarioId = null) {
  if (!EDITABLE.includes(field)) throw new Error(`Field ${field} can't be edited here`);
  const v = NUMERIC.includes(field) ? (value === null || value === '' ? null : Number(value)) : value;
  // A computed expense (formula, budget lines): its forecast is recomputed with the new recurrence
  if (field === 'recurrence' && v !== item.recurrence && isComputed(item, (await loadBudgetLines())[item.id])) {
    await execute('UPDATE expense_items SET recurrence = ? WHERE id = ?', [v, item.id]);
    await recomputeComputedExpenses([item.id]);
    return;
  }
  const weeklySwitch = field === 'recurrence' && (MULTI_CHARGE.includes(v) || MULTI_CHARGE.includes(item.recurrence));
  if (field === 'recurrence' && scenarioId && v !== item.recurrence && !item.formula && !weeklySwitch) {
    const charge = await currentChargeAmount(item, scenarioId);
    await execute('UPDATE expense_items SET recurrence = ? WHERE id = ?', [v, item.id]);
    if (charge) await respreadExpense(item.id, scenarioId, charge, v, item.start_month, item.end_month);
    return;
  }
  if (field === 'category_id') {
    const sub = subcategories.find(s => s.id === item.subcategory_id);
    if (sub && sub.category_id !== v) {
      await execute('UPDATE expense_items SET category_id = ?, subcategory_id = NULL WHERE id = ?', [v, item.id]);
      return;
    }
  }
  await execute(`UPDATE expense_items SET ${field} = ? WHERE id = ?`, [v, item.id]);
}

// An alias no other expense uses, from a name (e.g. "anthropic", "anthropic_2")
export const uniqueAlias = async (name) => {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'expense';
  const used = new Set((await query('SELECT alias FROM expense_items WHERE alias IS NOT NULL')).map(r => r.alias));
  let alias = base;
  for (let n = 2; used.has(alias); n++) alias = `${base}_${n}`;
  return alias;
};

// --- Merging expenses billed by one company ---
// Several expenses from one supplier (e.g. Anthropic: Claude.ai and the API) become one expense, so a statement line
// from that supplier has one expense to be matched to. Each original expense becomes a budget line of the new one and
// keeps its billing schedule (recurrence, renewal day, period, threshold), so the Cash Calendar still shows each
// charge on its own date. The new expense takes over their history: monthly values (summed, per scenario) and bank
// transactions. Then the originals are deleted. The new expense has one category and sub-category.

const SCHEDULE_KEYS = ['recurrence', 'renewal_day', 'start_month', 'end_month', 'billing_threshold'];
const scheduleOf = src => Object.fromEntries(SCHEDULE_KEYS.map(k => [k, src[k] ?? null]));
// Last month a schedule can charge (a one-time charge: its own month); null = ongoing
const lastMonthOf = s => (s.recurrence === 'one_time' ? s.start_month : s.end_month);

// One charge of a manual expense, in cents, from its base-scenario values: a one-time expense's value in its month;
// otherwise its next forecast value from this month on, else its latest value
function chargeOf(item, rows) {
  const nonZero = rows.filter(r => r.amount);
  if (item.recurrence === 'one_time') {
    const v = rows.find(r => r.month === item.start_month) || nonZero[nonZero.length - 1];
    return v ? v.amount : 0;
  }
  const now = currentMonth();
  const v = nonZero.find(r => !r.is_actual && r.month >= now) || nonZero[nonZero.length - 1];
  return v ? chargeFromMonthly(v.amount, item.recurrence) : 0;
}

// The budget lines the merged expense gets, one per original expense (or one per budget line of an original that
// had them), each with its schedule: [{ name, amount | formula, charge_label, recurrence, ... }]
export async function mergedLines(items, baseId) {
  const linesBy = await loadBudgetLines();
  const out = [];
  for (const it of items) {
    const own = linesBy[it.id] || [];
    if (own.length) {
      own.forEach(l => out.push({
        name: `${it.name}: ${l.name}`, amount: l.formula ? null : l.amount, formula: l.formula || null,
        charge_label: l.charge_label || it.charge_label || null, ...scheduleOf(hasOwnSchedule(l) ? l : it),
      }));
      continue;
    }
    const line = { name: it.name, charge_label: it.charge_label || null, ...scheduleOf(it) };
    if (it.formula && it.formula.trim()) {
      line.formula = it.formula.trim();
    } else {
      const rows = await query('SELECT month, amount, is_actual FROM expense_values WHERE expense_item_id = ? AND scenario_id = ? ORDER BY month',
        [it.id, baseId]);
      line.amount = chargeOf(it, rows);
    }
    out.push(line);
  }
  return out;
}

// The merged expense's schedule: the lines' common schedule when they all share one (the lines then follow it), else
// monthly over the union of their periods (each line keeps its own)
export function mergedSchedule(lines) {
  const key = l => JSON.stringify(scheduleOf(l));
  if (lines.every(l => key(l) === key(lines[0]))) return { shared: true, ...scheduleOf(lines[0]) };
  const starts = lines.map(l => l.start_month);
  const ends = lines.map(lastMonthOf);
  return {
    shared: false, recurrence: 'monthly', renewal_day: null, billing_threshold: null,
    start_month: starts.every(Boolean) ? starts.sort()[0] : null,
    end_month: ends.every(Boolean) ? ends.sort()[ends.length - 1] : null,
  };
}

// Merges the expenses `ids` into a new expense. fields: { name, company, category_id, subcategory_id }. All or nothing:
// on an error nothing is changed. Returns the new expense's id.
export async function mergeExpenses(ids, fields) {
  if (ids.length < 2) throw new Error('Select at least two expenses to merge');
  const name = (fields.name || '').trim();
  if (!name || !fields.category_id) throw new Error('The merged expense needs a name and a category');
  const marks = ids.map(() => '?').join(',');
  const baseId = await getBaseScenarioId();
  const [items, values, lastLabel] = await Promise.all([
    query(`SELECT * FROM expense_items WHERE id IN (${marks}) ORDER BY name`, ids),
    query(`SELECT expense_item_id AS id, scenario_id AS sid, month, amount, is_actual FROM expense_values WHERE expense_item_id IN (${marks})`, ids),
    query(`SELECT ei.charge_label FROM bank_transactions bt JOIN expense_items ei ON ei.id = bt.expense_item_id
      WHERE bt.expense_item_id IN (${marks}) AND ei.charge_label IS NOT NULL ORDER BY bt.date DESC LIMIT 1`, ids),
  ]);
  if (items.length !== ids.length) throw new Error('Some of these expenses no longer exist. Reload the page and try again.');

  const lines = await mergedLines(items, baseId);
  const sched = mergedSchedule(lines);
  if (!sched.shared) lines.forEach(l => { if (!l.recurrence) l.recurrence = 'monthly'; });
  else lines.forEach(l => SCHEDULE_KEYS.forEach(k => { l[k] = null; })); // they follow the expense's schedule

  const label = lastLabel[0]?.charge_label || items.find(i => i.charge_label)?.charge_label || null;
  const notes = [`Merged on ${new Date().toISOString().slice(0, 10)} from: ${items.map(i => i.name + (i.company ? ` (${i.company})` : '')).join(', ')}.`,
    ...items.filter(i => i.notes && i.notes.trim()).map(i => `${i.name}: ${i.notes.trim()}`)].join('\n');

  const ins = await execute(`INSERT INTO expense_items (name, alias, company, charge_label, category_id, subcategory_id,
      recurrence, renewal_day, start_month, end_month, billing_threshold, notes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [name, await uniqueAlias(name), (fields.company || '').trim() || null, label, Number(fields.category_id),
     fields.subcategory_id ? Number(fields.subcategory_id) : null, sched.recurrence, sched.renewal_day,
     sched.start_month, sched.end_month, sched.billing_threshold, notes]);
  const newId = ins.lastInsertRowid;

  // Monthly values, summed. The base scenario: every month any original has, an actual when one of them is.
  // Another scenario: the months where one of them has a value of its own; an original without one counts with its
  // base value, as that scenario shows it.
  const at = new Map(values.map(v => [`${v.sid}:${v.id}:${v.month}`, v]));
  const merged = new Map(); // `${sid}:${month}` -> { amount, actual }
  for (const v of values) {
    const k = `${v.sid}:${v.month}`;
    if (merged.has(k)) continue;
    let amount = 0, actual = 0;
    for (const it of items) {
      const own = at.get(`${v.sid}:${it.id}:${v.month}`);
      const row = own || (v.sid !== baseId ? at.get(`${baseId}:${it.id}:${v.month}`) : null);
      if (!row) continue;
      amount += row.amount;
      if (v.sid === baseId && row.is_actual) actual = 1;
    }
    merged.set(k, { sid: v.sid, month: v.month, amount, actual });
  }

  const stmts = [
    ...[...merged.values()].map(m => ({
      sql: 'INSERT INTO expense_values (expense_item_id, scenario_id, month, amount, is_actual) VALUES (?,?,?,?,?)',
      args: [newId, m.sid, m.month, m.amount, m.actual],
    })),
    { sql: `UPDATE bank_transactions SET expense_item_id = ? WHERE expense_item_id IN (${marks})`, args: [newId, ...ids] },
    { sql: `UPDATE payables SET expense_item_id = ? WHERE expense_item_id IN (${marks})`, args: [newId, ...ids] },
    ...budgetLineStatements(newId, lines),
    { sql: `DELETE FROM expense_values WHERE expense_item_id IN (${marks})`, args: ids },
    { sql: `DELETE FROM expense_budget_lines WHERE expense_item_id IN (${marks})`, args: ids },
    { sql: `DELETE FROM expense_items WHERE id IN (${marks})`, args: ids },
  ];
  try {
    await transaction(stmts);
  } catch (e) {
    await execute('DELETE FROM expense_items WHERE id = ?', [newId]).catch(() => {});
    throw e;
  }
  // The forecast, from this month on, becomes the sum of the lines in every scenario (past months and actuals are kept)
  await recomputeComputedExpenses([newId]);
  return newId;
}
