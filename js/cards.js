import { query, execute, transaction } from './db.js';
import { currentMonth, monthLabelFull } from './utils.js';

// Payment cards: which card pays each expense, the categories each card is meant for, and replacing a card that
// expires. Only the current state is kept: no record of which card paid an expense before.

// A card is "expiring" from 60 days before the end of the month printed on it
export const EXPIRY_WARNING_DAYS = 60;

// 'MM/YY' (as printed on the card) <-> 'YYYY-MM' (stored)
export function parseExpiry(text) {
  const m = /^\s*(\d{1,2})\s*\/\s*(\d{2}|\d{4})\s*$/.exec(text || '');
  if (!m) return null;
  const month = Number(m[1]);
  if (month < 1 || month > 12) return null;
  const year = m[2].length === 2 ? 2000 + Number(m[2]) : Number(m[2]);
  return `${year}-${String(month).padStart(2, '0')}`;
}
export const formatExpiry = ym => (ym ? `${ym.slice(5, 7)}/${ym.slice(2, 4)}` : '');

// The last day a card works: the end of its expiry month
const expiryEnd = ym => new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0, 23, 59, 59);

// 'expired' | 'expiring' | 'ok', and the days left (negative once expired)
export function expiryStatus(card, today = new Date()) {
  const days = Math.ceil((expiryEnd(card.exp_month) - today) / 86400000);
  return { status: days < 0 ? 'expired' : days <= EXPIRY_WARNING_DAYS ? 'expiring' : 'ok', days };
}

// Active: hasn't ended. A one-time expense is active from its month on; others until their end month.
export function isActiveExpense(e, month = currentMonth()) {
  if (e.recurrence === 'one_time') return !e.start_month || e.start_month >= month;
  return !e.end_month || e.end_month >= month;
}

// Cards with the ids of their categories: [{ id, name, last4, exp_month, replaced_by, category_ids: [] }]
export async function loadCards() {
  const [cards, links] = await Promise.all([
    query('SELECT * FROM payment_cards ORDER BY sort_order, name, id'),
    query('SELECT card_id, category_id FROM payment_card_categories'),
  ]);
  return cards.map(c => ({ ...c, category_ids: links.filter(l => l.card_id === c.id).map(l => l.category_id) }));
}

// Cards in use (not replaced) that expire within 60 days or have expired, soonest first
export function cardsNeedingReplacement(cards) {
  return cards.filter(c => !c.replaced_by && expiryStatus(c).status !== 'ok')
    .sort((a, b) => a.exp_month.localeCompare(b.exp_month));
}

// The reminder shown at the top of every page
export function expiryReminder(cards) {
  const due = cardsNeedingReplacement(cards);
  if (!due.length) return '';
  const one = c => `${c.name} (•••• ${c.last4}) ${expiryStatus(c).status === 'expired' ? 'expired at the end of' : 'expires at the end of'} ${monthLabelFull(c.exp_month)}`;
  if (due.length === 1) return `Your card ${one(due[0])}. Replace it and move its expenses to the new card.`;
  return `${due.length} cards need replacing: ${due.map(one).join('; ')}.`;
}

const cleanCard = ({ name, last4, exp_month }) => {
  const n = (name || '').trim();
  const l = (last4 || '').trim();
  if (!n) throw new Error('Give the card a name');
  if (!/^\d{4}$/.test(l)) throw new Error('Enter the last 4 digits of the card');
  if (!/^\d{4}-\d{2}$/.test(exp_month || '')) throw new Error('Enter the expiry date as MM/YY');
  return [n, l, exp_month];
};
const linkStatements = (cardId, categoryIds) => [
  { sql: 'DELETE FROM payment_card_categories WHERE card_id = ?', args: [cardId] },
  ...[...new Set(categoryIds)].map(cid => ({
    sql: 'INSERT INTO payment_card_categories (card_id, category_id) VALUES (?, ?)', args: [cardId, Number(cid)],
  })),
];

// fields: { name, last4, exp_month (YYYY-MM), category_ids }. Returns the card's id.
export async function saveCard(id, fields) {
  const [name, last4, exp] = cleanCard(fields);
  let cardId = id;
  if (id) {
    await execute('UPDATE payment_cards SET name = ?, last4 = ?, exp_month = ? WHERE id = ?', [name, last4, exp, id]);
  } else {
    const order = (await query('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM payment_cards'))[0].n;
    cardId = (await execute('INSERT INTO payment_cards (name, last4, exp_month, sort_order) VALUES (?,?,?,?)',
      [name, last4, exp, order])).lastInsertRowid;
  }
  await transaction(linkStatements(cardId, fields.category_ids || []));
  return cardId;
}

// Expenses on the card become unassigned; a card it was replacing is no longer marked as replaced
export async function deleteCard(id) {
  await transaction([
    { sql: 'UPDATE expense_items SET card_id = NULL WHERE card_id = ?', args: [id] },
    { sql: 'UPDATE payment_cards SET replaced_by = NULL WHERE replaced_by = ?', args: [id] },
    { sql: 'DELETE FROM payment_card_categories WHERE card_id = ?', args: [id] },
    { sql: 'DELETE FROM payment_cards WHERE id = ?', args: [id] },
  ]);
}

// Deletes the replaced cards no active expense is on any more. Their ended expenses become unassigned: no history is kept.
// Returns the names of the cards deleted.
export async function cleanUpReplacedCards() {
  const replaced = await query('SELECT id, name FROM payment_cards WHERE replaced_by IS NOT NULL');
  if (!replaced.length) return [];
  const marks = replaced.map(() => '?').join(',');
  const items = await query(`SELECT card_id, recurrence, start_month, end_month FROM expense_items
    WHERE visible = 1 AND card_id IN (${marks})`, replaced.map(c => c.id));
  const done = replaced.filter(c => !items.some(e => e.card_id === c.id && isActiveExpense(e)));
  for (const c of done) await deleteCard(c.id);
  return done.map(c => c.name);
}

// Creates the new card, which takes over the old card's categories (or `fields.category_ids`), and marks the old one
// replaced. Its expenses stay on it until they are moved. Returns the new card's id.
export async function replaceCard(oldId, fields) {
  const newId = await saveCard(null, fields);
  await execute('UPDATE payment_cards SET replaced_by = ? WHERE id = ?', [newId, oldId]);
  await cleanUpReplacedCards();
  return newId;
}

// Puts expenses on a card (null: no card). They are no longer marked "not paid by card".
export async function moveExpenses(ids, cardId) {
  if (!ids.length) return [];
  const marks = ids.map(() => '?').join(',');
  await execute(`UPDATE expense_items SET card_id = ?, not_by_card = 0 WHERE id IN (${marks})`, [cardId, ...ids]);
  return cleanUpReplacedCards();
}

// Marks expenses as not paid by card (taking them off their card), or undoes it
export async function setNotByCard(ids, excluded) {
  if (!ids.length) return [];
  const marks = ids.map(() => '?').join(',');
  await execute(`UPDATE expense_items SET not_by_card = ?${excluded ? ', card_id = NULL' : ''} WHERE id IN (${marks})`,
    [excluded ? 1 : 0, ...ids]);
  return excluded ? cleanUpReplacedCards() : [];
}

// The card to suggest for an expense: one in use linked to its category
export const suggestedCard = (cards, categoryId) =>
  cards.find(c => !c.replaced_by && c.category_ids.includes(categoryId)) || null;

// The card is meant for other categories than the expense's
export const categoryMismatch = (card, categoryId) =>
  !!card && card.category_ids.length > 0 && !card.category_ids.includes(categoryId);

// --- "Paid by", one value per expense: 'none' (no card yet), 'exclude' (not paid by card) or 'card:<id>' ---
export const paidByValue = e => (e.not_by_card ? 'exclude' : e.card_id ? `card:${e.card_id}` : 'none');

export function paidByLabel(cards, e) {
  if (e.not_by_card) return 'Not paid by card';
  const c = e.card_id && cards.find(x => x.id === e.card_id);
  return c ? `${c.name} •••• ${c.last4}` : '';
}

// Choices for an expense: the card linked to its category first (★), then the other cards in use. A replaced card is
// offered only to the expenses still on it.
export function paidByOptions(cards, categoryId, currentCardId = null) {
  const s = suggestedCard(cards, categoryId);
  const list = cards.filter(c => !c.replaced_by || c.id === currentCardId);
  const ordered = s ? [s, ...list.filter(c => c.id !== s.id)] : list;
  return [
    { value: 'none', label: 'No card yet' },
    ...ordered.map(c => ({
      value: `card:${c.id}`,
      label: `${c.name} •••• ${c.last4}${s && c.id === s.id ? ' ★' : ''}${c.replaced_by ? ' (replaced)' : ''}`,
    })),
    { value: 'exclude', label: 'Not paid by card' },
  ];
}

// Saves a "Paid by" value on expenses. Returns the names of replaced cards deleted as a result.
export async function setPaidBy(ids, value) {
  if (value === 'exclude') return setNotByCard(ids, true);
  if (value && value.startsWith('card:')) return moveExpenses(ids, Number(value.slice(5)));
  return moveExpenses(ids, null);
}
