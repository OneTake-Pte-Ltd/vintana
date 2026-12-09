// Payables: invoices to pay once, to a known vendor (an expense) or person (an employee or contractor). A payable is
// late when it is unpaid past its due date; one due later is a known one-off payment to come. Payables are shared by
// every scenario. Unpaid ones count in the runway (charges.js): late ones are taken off the cash, the others are paid
// on their due date. Upcoming ones also show on the Cash Calendar and in the Cashflow; never in the Profit & Loss.
// Amounts are converted into the reporting currency at the latest exchange rate (`reporting`, cents).
import { query } from './db.js';
import { currentMonth, getReportingCurrency, formatCents } from './utils.js';
import { getRate, convert } from './bank.js';
import { payrollCategory } from './payroll.js';

const pad = n => String(n).padStart(2, '0');
export const isoDay = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export const isLate = (p, today = isoDay()) => !p.paid_date && p.due_date < today;
export const payeeName = p => p.expense_name || p.employee_name || 'Unknown payee';
// The payee as a <select> value: 'e:<expense id>' or 'p:<employee id>'
export const payeeKey = p => (p.expense_item_id ? `e:${p.expense_item_id}` : p.employee_id ? `p:${p.employee_id}` : '');

const SELECT = `SELECT p.*, ei.name AS expense_name, ei.company AS expense_company, ec.name AS category_name,
    e.name AS employee_name, e.role AS employee_role, e.department AS employee_department
  FROM payables p
  LEFT JOIN expense_items ei ON ei.id = p.expense_item_id
  LEFT JOIN expense_categories ec ON ec.id = ei.category_id
  LEFT JOIN employees e ON e.id = p.employee_id`;

// Payables with their amount in the reporting currency. [] when the table isn't there (a database a read-only
// token can't upgrade).
export async function loadPayables({ unpaid = false } = {}) {
  let rows;
  try {
    rows = await query(`${SELECT}${unpaid ? ' WHERE p.paid_date IS NULL' : ''} ORDER BY p.due_date, p.id`);
  } catch {
    return [];
  }
  await attachReporting(rows);
  return rows;
}

// The latest rate saved in the database, when the rate source can't be reached
async function savedRate(base, quote) {
  const rows = await query('SELECT rate FROM fx_rates WHERE base = ? AND quote = ? ORDER BY month DESC LIMIT 1', [base, quote]).catch(() => []);
  return rows[0]?.rate ?? null;
}

// Sets `reporting` on each payable: its amount in the reporting currency, or null when no rate is known
export async function attachReporting(rows) {
  const quote = getReportingCurrency();
  const month = currentMonth();
  const rates = {};
  await Promise.all([...new Set(rows.map(r => r.currency))].map(async c => {
    rates[c] = await getRate(month, c, quote).catch(() => savedRate(c, quote));
  }));
  rows.forEach(r => {
    const rate = rates[r.currency];
    r.reporting = typeof rate === 'number' ? convert(r.amount, rate) : null;
  });
  return rows;
}

// A payable as a Cash Calendar line, paid on its due date
export function payableLine(p, deptMapping) {
  return {
    kind: 'payable', key: `b:${p.id}`, payable: p,
    name: payeeName(p),
    company: p.expense_item_id ? p.expense_company : p.employee_role,
    charge_label: p.reference ? `Invoice ${p.reference}` : 'One-off payment',
    category_name: p.expense_item_id ? p.category_name : payrollCategory(p.employee_department, deptMapping),
    recurrence: 'payable',
    date: new Date(p.due_date + 'T00:00:00'), month: p.due_date.slice(0, 7), amount: p.reporting,
  };
}

// What the runway needs from the payables: the total of the late ones, and the unpaid ones due from today, as lines.
// Payables with no known exchange rate are left out.
export function runwayPayables(rows, deptMapping, now = new Date()) {
  const today = isoDay(now);
  const unpaid = rows.filter(p => !p.paid_date && p.reporting !== null);
  return {
    late: unpaid.filter(p => p.due_date < today).reduce((s, p) => s + p.reporting, 0),
    upcoming: unpaid.filter(p => p.due_date >= today).map(p => payableLine(p, deptMapping)),
  };
}

// The amber reminder shown on every page while payables are late, or ''
export function lateReminder(rows) {
  const late = rows.filter(p => isLate(p));
  if (!late.length) return '';
  const total = late.reduce((s, p) => s + (p.reporting || 0), 0);
  return `${late.length} payable${late.length !== 1 ? 's are' : ' is'} late, ${formatCents(total)} in total. Pay ${late.length !== 1 ? 'them' : 'it'}, then mark ${late.length !== 1 ? 'them' : 'it'} paid.`;
}
