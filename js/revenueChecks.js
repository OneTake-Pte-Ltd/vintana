// What keeps revenue received (and cash flow) from being read from the bank, in plain words, with a fix for each.
// Revenue received counts a month only when every open bank account has statements covering all of it, so each
// missing statement leaves a gap in the Revenue chart. Payments from the sales platforms saved as another kind
// (a transfer, other income, ignored) are left out of it.
//
// Each check: { key, kind: 'opened' | 'closed' | 'missing' | 'partial' | 'kind', title, detail, fix?: { label, action, args } }

import { query, execute } from './db.js';
import { loadAccounts, accountLabel, accountOpenIn, accountCovers, monthEnd } from './bank.js';
import { generateMonthRange, currentMonth, prevMonth, monthLabelFull, formatCents } from './utils.js';

// Payment platforms whose payouts are revenue
const PLATFORMS = /paddle|hotmart|stripe|paypal|airwallex|gumroad|systeme/i;
const SUSPECT_KINDS = ['transfer', 'other_income', 'ignore'];
const KIND_WORDS = { transfer: 'a transfer between your own accounts', other_income: 'other income', ignore: 'a line to ignore' };

// The last month whose statements should be in: last month, from the 6th (banks need a few days to issue them)
export const lastExpectedMonth = (now = new Date()) => {
  const m = prevMonth(currentMonth());
  return now.getDate() > 5 ? m : prevMonth(m);
};

const longDate = iso => new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
const shortDate = iso => new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });
// "November 2025", "February to March 2026", "November 2025 to January 2026"
const rangeLabel = (a, b) => {
  if (a === b) return monthLabelFull(a);
  const [ma, ya] = monthLabelFull(a).split(' ');
  return ya === b.slice(0, 4) ? `${ma} to ${monthLabelFull(b)}` : `${monthLabelFull(a)} to ${monthLabelFull(b)}`;
};
// Consecutive months grouped: [['2025-11', '2025-11'], ['2026-02', '2026-03']]
const runs = months => months.reduce((out, m) => {
  const last = out[out.length - 1];
  if (last && generateMonthRange(last[1], m).length === 2) last[1] = m; else out.push([m, m]);
  return out;
}, []);

export async function revenueChecks(now = new Date()) {
  const [accounts, imports] = await Promise.all([
    loadAccounts(),
    query('SELECT account_id, period_start, period_end FROM statement_imports ORDER BY period_start').catch(() => []),
  ]);
  const out = [];
  if (!imports.length) return out;
  const first = imports[0].period_start.slice(0, 7);
  const last = lastExpectedMonth(now);
  if (last < first) return out;
  const months = generateMonthRange(first, last);

  // 1. Statements: accounts that started later, stopped, or have months missing
  for (const a of accounts) {
    const own = imports.filter(i => i.account_id === a.id);
    const name = accountLabel(a);
    const need = months.filter(m => accountOpenIn(a, m));
    if (!need.length) continue;
    if (!own.length) {
      out.push({ key: `none:${a.id}`, kind: 'missing', title: `No statement imported for ${name}`,
        detail: `Revenue can't be shown for any month until ${name} has statements, from ${monthLabelFull(need[0])} to ${monthLabelFull(need[need.length - 1])}. Import them, or if this account was opened later or is no longer used, set its opened or closed month in Settings > Bank accounts.` });
      continue;
    }
    const ownFirst = own[0].period_start.slice(0, 7);
    const ownLast = own.reduce((x, i) => (i.period_end > x ? i.period_end : x), '').slice(0, 7);
    let gaps = need.filter(m => !accountCovers(a, imports, m));
    // Months before its first statement: opened then, or earlier statements to import
    const before = gaps.filter(m => m < ownFirst);
    if (before.length && !a.opened_month) {
      out.push({ key: `opened:${a.id}`, kind: 'opened', title: `${name}: no statement before ${monthLabelFull(ownFirst)}`,
        detail: `Its first statement starts in ${monthLabelFull(ownFirst)}, so ${rangeLabel(before[0], before[before.length - 1])} can't show revenue. If the account was opened in ${monthLabelFull(ownFirst)}, mark it; otherwise import its earlier statements.`,
        fix: { label: `Opened in ${monthLabelFull(ownFirst)}`, action: 'set_opened', args: { accountId: a.id, month: ownFirst } } });
      gaps = gaps.filter(m => m >= ownFirst);
    }
    // Months after its last statement: closed then, or later statements to import
    const after = gaps.filter(m => m > ownLast);
    if (after.length && !a.closed_month) {
      out.push({ key: `closed:${a.id}`, kind: 'closed', title: `${name}: no statement after ${monthLabelFull(ownLast)}`,
        detail: `Its last statement ends in ${monthLabelFull(ownLast)}, so ${rangeLabel(after[0], after[after.length - 1])} can't show revenue. If the account was closed in ${monthLabelFull(ownLast)}, mark it; otherwise import its later statements.`,
        fix: { label: `Closed in ${monthLabelFull(ownLast)}`, action: 'set_closed', args: { accountId: a.id, month: ownLast } } });
      gaps = gaps.filter(m => m <= ownLast);
    }
    // Months in between: no statement at all, or statements that leave some days out
    const partial = gaps.filter(m => own.some(i => i.period_start <= monthEnd(m) && i.period_end >= `${m}-01`));
    for (const m of partial) {
      const inMonth = own.filter(i => i.period_start <= monthEnd(m) && i.period_end >= `${m}-01`);
      const from = inMonth.reduce((x, i) => (i.period_start < x ? i.period_start : x), inMonth[0].period_start);
      const to = inMonth.reduce((x, i) => (i.period_end > x ? i.period_end : x), inMonth[0].period_end);
      const what = from > `${m}-01` && to < monthEnd(m) ? `covers only ${shortDate(from)} to ${shortDate(to)}`
        : from > `${m}-01` ? `starts on ${shortDate(from)}` : to < monthEnd(m) ? `stops on ${shortDate(to)}` : 'leaves some days out';
      out.push({ key: `partial:${a.id}:${m}`, kind: 'partial', month: m, title: `${name}: the ${monthLabelFull(m)} statement ${what}`,
        detail: `A month counts only when its statements cover every day of it. Import a statement with the missing days of ${monthLabelFull(m)}.` });
    }
    for (const [x, y] of runs(gaps.filter(m => !partial.includes(m)))) {
      out.push({ key: `missing:${a.id}:${x}`, kind: 'missing', month: x, title: `${name}: no statement for ${rangeLabel(x, y)}`,
        detail: `Import the ${name} statement${x === y ? '' : 's'} for ${rangeLabel(x, y)}.` });
    }
  }

  // 2. Payouts from the sales platforms saved as another kind
  const lines = await query(`SELECT bt.id, bt.date, bt.month, bt.description, bt.counterparty, bt.amount, bt.amount_reporting, bt.kind, bt.account_id
    FROM bank_transactions bt WHERE bt.amount > 0 AND bt.kind IN (${SUSPECT_KINDS.map(() => '?').join(',')}) ORDER BY bt.date`, SUSPECT_KINDS).catch(() => []);
  const outgoing = lines.length ? await query(`SELECT date, amount_reporting, account_id FROM bank_transactions WHERE kind = 'transfer' AND amount < 0`) : [];
  const days = (a, b) => Math.abs(new Date(a) - new Date(b)) / 864e5;
  for (const l of lines) {
    if (!PLATFORMS.test(`${l.description || ''} ${l.counterparty || ''}`)) continue;
    // Money moved from another of the company's accounts is a real transfer, even from an Airwallex account
    const own = outgoing.some(o => o.account_id !== l.account_id && days(o.date, l.date) <= 5
      && Math.abs(-o.amount_reporting - l.amount_reporting) <= Math.max(100, l.amount_reporting * 0.02));
    if (own) continue;
    const acc = accounts.find(a => a.id === l.account_id);
    const from = l.counterparty || l.description;
    out.push({ key: `kind:${l.id}`, kind: 'kind', month: l.month,
      title: `${formatCents(l.amount_reporting)} from ${from} on ${longDate(l.date)} is not counted as revenue`,
      detail: `It was saved as ${KIND_WORDS[l.kind] || l.kind}${acc ? ` (${accountLabel(acc)})` : ''}: "${l.description || ''}". If it's a payout of your sales, count it as revenue.`,
      fix: { label: 'Count as revenue', action: 'count_revenue', args: { id: l.id } } });
  }

  const order = { opened: 0, closed: 1, missing: 2, partial: 2, kind: 3 };
  return out.sort((x, y) => order[x.kind] - order[y.kind] || (x.month || '').localeCompare(y.month || ''));
}

// Applies a check's fix. Returns a short confirmation.
export async function applyRevenueFix(fix) {
  const a = fix.args;
  if (fix.action === 'set_opened') {
    await execute('UPDATE bank_accounts SET opened_month = ? WHERE id = ?', [a.month, a.accountId]);
    return 'Opening month saved';
  }
  if (fix.action === 'set_closed') {
    await execute('UPDATE bank_accounts SET closed_month = ? WHERE id = ?', [a.month, a.accountId]);
    return 'Closing month saved';
  }
  if (fix.action === 'count_revenue') {
    await execute(`UPDATE bank_transactions SET kind = 'revenue', expense_item_id = NULL, employee_id = NULL, funding_event_id = NULL
      WHERE id = ? AND amount > 0`, [a.id]);
    return 'Counted as revenue';
  }
  throw new Error('Unknown fix');
}
