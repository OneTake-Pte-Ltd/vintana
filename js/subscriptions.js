// Subscription cash: active subscriptions and recent charges from Paddle, Hotmart and Airwallex, read through the
// Vintana relay (edge-scripts/assistant-relay.ts, /v1/subscriptions) and cached in the database (sub_subscriptions,
// sub_charges). Pages never call the platforms: they read the cache, and payouts.js turns it into settlements.
//
// A sync runs once a day when Vintana is opened, or from Settings > Subscription platforms. It replaces each
// platform's subscriptions, and tops up its charges from the last sync. Only the charges that settlements after the
// last closed month still need are kept: older settlements are in the bank statements already.
import { query, batch, getCredentials } from './db.js';
import { getBaseScenarioId, getSettings, updateSettings } from './schema.js';
import { getRate } from './bank.js';
import { currentMonth, nextMonth, addMonths, getReportingCurrency } from './utils.js';
import {
  PLATFORMS, PLATFORM_LABELS, CYCLES, DEFAULT_CHURN, payoutSettings, chargesNeededFrom, projectCharges, groupSettlements,
  settle, addDays, localToday, dayToDate, settlementDay,
} from './payouts.js';

const DEFAULT_RELAY_URL = 'https://assistant.vintana.onetake.ai';
const MAX_PAGES = 100;
const PADDLE_AMOUNTS_BATCH = 25;
const MAX_HISTORY_MONTHS = 13; // charges are never read further back than this

export class SubscriptionsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const MESSAGES = {
  UNAUTHORIZED: 'The relay does not recognise this database token. In Settings > Assistant, show the token fingerprint and add it to the relay secrets.',
  ORIGIN_NOT_ALLOWED: 'The relay does not accept requests from this address.',
  METHOD_NOT_ALLOWED: 'The relay does not have the subscriptions route yet. Deploy the latest relay script.',
};

async function relayCall(relayUrl, body) {
  const base = (relayUrl || DEFAULT_RELAY_URL).replace(/\/+$/, '');
  let resp;
  try {
    resp = await fetch(`${base}/v1/subscriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${getCredentials().token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new SubscriptionsError('NETWORK', `Could not reach the relay at ${base}.`);
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const code = data.error || 'HTTP';
    throw new SubscriptionsError(code, (code === 'UPSTREAM' && data.message) || MESSAGES[code] || data.message || `The relay answered with HTTP ${resp.status}.`);
  }
  return data;
}

// Every page of a list: [...items]
async function allPages(relayUrl, body) {
  const items = [];
  let cursor = null;
  const seen = new Set();
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await relayCall(relayUrl, { ...body, cursor });
    const fresh = (page.items || []).filter(it => !seen.has(it.id));
    fresh.forEach(it => seen.add(it.id));
    items.push(...fresh);
    cursor = page.next || null;
    // A platform that ignores the paging parameter returns the same page again: stop rather than loop
    if (!cursor || !fresh.length) break;
  }
  return items;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const cents = v => (v === null || v === undefined || !isFinite(Number(v)) ? null : Math.round(Number(v) * 100));
const day = iso => (typeof iso === 'string' && iso.length >= 10 ? iso.slice(0, 10) : null);
async function inChunks(stmts, size = 300) {
  for (let i = 0; i < stmts.length; i += size) await batch(stmts.slice(i, i + size));
}

// --- Settings and state ----------------------------------------------------------------------------------------

export function syncState(settings) {
  try { return JSON.parse(settings?.subs_sync || '{}') || {}; } catch { return {}; }
}

// First day whose settlements are not in a closed month: the 1st after "Last closed month of Actuals" (the 1st of
// this month when it isn't set), never more than MAX_HISTORY_MONTHS back
export function firstOpenDay(settings) {
  const floor = addMonths(currentMonth(), -MAX_HISTORY_MONTHS);
  const at = settings?.actuals_through;
  const month = at ? nextMonth(at) : currentMonth();
  return `${month < floor ? floor : month}-01`;
}

// --- Sync ------------------------------------------------------------------------------------------------------

// Platforms whose list doesn't give the amount: it is fetched separately ("amounts") for new or changed
// subscriptions, by key (Paddle: the subscription, again when it is updated; Airwallex: its latest invoice)
const AMOUNTS_BY = { paddle: s => s.id, airwallex: s => s.amount_key };

async function syncSubscriptionList(relayUrl, platform) {
  const items = await allPages(relayUrl, { platform, kind: 'subscriptions' });
  const existing = Object.fromEntries((await query('SELECT ext_id, amount, currency, amount_key FROM sub_subscriptions WHERE platform = ?', [platform]))
    .map(r => [r.ext_id, r]));
  const separate = AMOUNTS_BY[platform];
  const rows = items.filter(s => s.id).map(s => {
    const old = existing[s.id];
    // Keep a known amount (and its currency) while its key hasn't changed
    const keep = separate && old && old.amount !== null && old.amount_key && old.amount_key === s.amount_key;
    return { ...s, amountCents: keep ? old.amount : separate ? null : cents(s.amount), currency: (keep ? old.currency : s.currency) || '' };
  });
  const stmts = [{ sql: 'DELETE FROM sub_subscriptions WHERE platform = ?', args: [platform] }];
  for (const s of rows) {
    stmts.push({
      sql: `INSERT OR REPLACE INTO sub_subscriptions (platform, ext_id, status, plan, currency, amount, interval_unit, interval_count,
            next_charge_on, ends_on, updated_at, amount_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [platform, s.id, s.status || null, s.plan || null, s.currency.toUpperCase(), s.amountCents,
        String(s.interval?.unit || 'month').toLowerCase(), Math.max(1, Math.round(s.interval?.count || 1)),
        day(s.next_charge_at), day(s.ends_at), s.updated_at || null, s.amount_key || null],
    });
  }
  await inChunks(stmts);

  // Amounts of new or changed subscriptions, a batch at a time (saved as it goes, so an interrupted sync resumes
  // where it stopped), paced on a first sync to stay under the platform's rate limit. Not for subscriptions that
  // won't be charged again.
  if (separate) {
    const renews = s => day(s.next_charge_at) && !(s.ends_at && day(s.ends_at) <= day(s.next_charge_at));
    const byKey = new Map();
    rows.filter(s => s.amountCents === null && renews(s) && separate(s)).forEach(s => {
      const k = separate(s);
      byKey.set(k, [...(byKey.get(k) || []), s.id]);
    });
    const keys = [...byKey.keys()];
    for (let i = 0; i < keys.length; i += PADDLE_AMOUNTS_BATCH) {
      if (i > 0 && keys.length > 200) await sleep(7000);
      const { items: amounts = [] } = await relayCall(relayUrl, { platform, kind: 'amounts', ids: keys.slice(i, i + PADDLE_AMOUNTS_BATCH) });
      await batch(amounts.filter(a => a.amount !== null && a.currency).flatMap(a => (byKey.get(a.id) || []).map(id => ({
        sql: 'UPDATE sub_subscriptions SET amount = ?, currency = ? WHERE platform = ? AND ext_id = ?',
        args: [cents(a.amount), a.currency.toUpperCase(), platform, id],
      }))));
    }
  }

  // What was received and why some of it isn't projected, shown in Settings
  const [c] = await query(`SELECT
      SUM(CASE WHEN ends_on IS NOT NULL AND (next_charge_on IS NULL OR ends_on <= next_charge_on) THEN 1 ELSE 0 END) AS ending,
      SUM(CASE WHEN next_charge_on IS NULL AND ends_on IS NULL THEN 1 ELSE 0 END) AS no_date,
      SUM(CASE WHEN next_charge_on IS NOT NULL AND (ends_on IS NULL OR ends_on > next_charge_on)
               AND (amount IS NULL OR amount <= 0 OR currency = '') THEN 1 ELSE 0 END) AS no_amount
    FROM sub_subscriptions WHERE platform = ?`, [platform]);
  const skipped = {
    'end before their next charge (cancellation scheduled)': c?.ending || 0,
    'have no next charge date': c?.no_date || 0,
    'have no known amount yet': c?.no_amount || 0,
  };
  return { received: items.length, kept: rows.length, skipped: Object.fromEntries(Object.entries(skipped).filter(([, n]) => n)) };
}

async function syncCharges(relayUrl, platform, cfg, settings, state) {
  const today = localToday();
  const needed = chargesNeededFrom(cfg, firstOpenDay(settings));
  // Top up from the last sync (a few days back, for late charges), unless older charges are now needed. Paddle:
  // also from the oldest charge without its payout figures yet (paid but not completed when it was read)
  let from = state?.from && state.from <= needed && state.through ? addDays(state.through, -3) : needed;
  if (platform === 'paddle') {
    const open = (await query(`SELECT MIN(charged_on) AS d FROM sub_charges WHERE platform = 'paddle' AND payout_earnings IS NULL
      AND charged_on >= ?`, [needed]).catch(() => []))[0]?.d;
    if (open && open < from) from = open;
  }
  const items = await allPages(relayUrl, { platform, kind: 'charges', since: from });
  const stmts = items.filter(c => c.id && c.currency && day(c.charged_at) && cents(c.amount) > 0).map(c => ({
    sql: `INSERT OR REPLACE INTO sub_charges (platform, ext_id, charged_on, currency, amount, payout_currency, payout_earnings, payout_fee)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [platform, c.id, day(c.charged_at), c.currency.toUpperCase(), cents(c.amount),
      c.payout?.currency ? c.payout.currency.toUpperCase() : null, c.payout ? cents(c.payout.earnings) : null, c.payout ? cents(c.payout.fee) ?? 0 : null],
  }));
  stmts.push({ sql: 'DELETE FROM sub_charges WHERE platform = ? AND charged_on < ?', args: [platform, needed] });
  await inChunks(stmts);
  return { from: needed, through: today, readFrom: from, fetched: items.length, kept: stmts.length - 1 };
}

// Paddle refunds and chargebacks made from `from` on (and again those still awaiting approval, whose status may have
// changed). Kept: approved and awaiting approval; a rejected or reversed one is removed.
const KEEP_ADJUSTMENT = ['approved', 'pending_approval'];
async function syncAdjustments(relayUrl, from, needed) {
  const pending = (await query(`SELECT MIN(created_on) AS d FROM sub_adjustments WHERE platform = 'paddle' AND status = 'pending_approval'`)
    .catch(() => []))[0]?.d;
  const since = pending && pending < from ? pending : from;
  const items = await allPages(relayUrl, { platform: 'paddle', kind: 'adjustments', since });
  const stmts = items.filter(a => a.id && day(a.created_at)).map(a => (KEEP_ADJUSTMENT.includes(a.status) && a.currency && cents(a.amount) !== null
    ? { sql: `INSERT OR REPLACE INTO sub_adjustments (platform, ext_id, transaction_id, action, status, created_on, currency, amount)
        VALUES ('paddle', ?, ?, ?, ?, ?, ?, ?)`, args: [a.id, a.transaction_id || null, a.action, a.status, day(a.created_at), a.currency.toUpperCase(), cents(a.amount)] }
    : { sql: `DELETE FROM sub_adjustments WHERE platform = 'paddle' AND ext_id = ?`, args: [a.id] }));
  stmts.push({ sql: `DELETE FROM sub_adjustments WHERE platform = 'paddle' AND created_on < ?`, args: [needed] });
  await inChunks(stmts);
  return items.length;
}

let running = null;

// Syncs every platform the relay is set up for. Returns { [platform]: { configured, subs, charges, error } }.
export function syncSubscriptions() {
  running ||= doSync().finally(() => { running = null; });
  return running;
}

async function doSync() {
  const settings = await getSettings();
  const relayUrl = settings?.assistant_relay_url;
  const cfgs = payoutSettings(settings?.payout_settings);
  const state = syncState(settings);
  const platforms = { ...(state.platforms || {}) };
  const now = new Date().toISOString();

  await Promise.all(PLATFORMS.map(async platform => {
    const prev = platforms[platform] || {};
    // Subscriptions and charges are separate calls: one failing doesn't stop the other, and each error says which
    const out = { ...prev, configured: true, at: now, errors: [] };
    try {
      const subs = await syncSubscriptionList(relayUrl, platform);
      Object.assign(out, { subs: subs.kept, received: subs.received, skipped: subs.skipped });
    } catch (e) {
      if (e.code === 'NOT_CONFIGURED') { platforms[platform] = { configured: false, at: now }; return; }
      out.errors.push(e.message || String(e));
    }
    try {
      const charges = await syncCharges(relayUrl, platform, cfgs[platform], settings, prev);
      Object.assign(out, { from: charges.from, through: charges.through, chargesReceived: charges.fetched });
      // Paddle: refunds and chargebacks, from the same day as the charges
      if (platform === 'paddle') {
        try {
          out.adjustmentsReceived = await syncAdjustments(relayUrl, charges.readFrom, charges.from);
        } catch (e) {
          out.errors.push(`Refunds: ${e.message || String(e)}. The Paddle API key needs the "Adjustments: read" permission.`);
        }
      }
    } catch (e) {
      out.errors.push(e.message || String(e));
    }
    out.error = out.errors.join(' · ') || null;
    if (out.error) out.errorAt = now;
    platforms[platform] = out;
  }));
  const next = { at: now, platforms };
  await updateSettings({ subs_sync: next });
  return platforms;
}

// True when no sync has run today
export function subsSyncDue(settings) {
  const at = syncState(settings).at;
  return !at || localToday(new Date(at)) < localToday();
}

// Background sync on app load, once a day. Silent when no platform is set up in the relay.
export async function autoSyncSubscriptions(settings, toast) {
  if (!settings || !subsSyncDue(settings)) return false;
  try {
    const result = await syncSubscriptions();
    const failed = Object.entries(result).filter(([, r]) => r.error);
    if (failed.length) toast?.(`Subscription sync failed for ${failed.map(([p]) => PLATFORM_LABELS[p]).join(', ')}. See Settings > Subscription platforms.`, 'error');
    return Object.values(result).some(r => r.configured && !r.error);
  } catch (e) {
    if (!['METHOD_NOT_ALLOWED', 'NOT_CONFIGURED'].includes(e.code)) toast?.('Subscription sync failed: ' + e.message, 'error');
    return false;
  }
}

// Counts for Settings: { [platform]: { subs, projected (with an amount), charges } }
export async function cacheSummary() {
  const [subs, charges] = await Promise.all([
    query('SELECT platform, COUNT(*) AS n, SUM(CASE WHEN amount > 0 THEN 1 ELSE 0 END) AS priced FROM sub_subscriptions GROUP BY platform').catch(() => []),
    query('SELECT platform, COUNT(*) AS n FROM sub_charges GROUP BY platform').catch(() => []),
  ]);
  const out = Object.fromEntries(PLATFORMS.map(p => [p, { subs: 0, priced: 0, charges: 0 }]));
  subs.forEach(r => { if (out[r.platform]) Object.assign(out[r.platform], { subs: r.n, priced: r.priced || 0 }); });
  charges.forEach(r => { if (out[r.platform]) out[r.platform].charges = r.n; });
  return out;
}

// What each platform's API returns, described without values (relay "diagnose"), for when a platform changes its API
export async function diagnosePlatform(platform) {
  const settings = await getSettings();
  return relayCall(settings?.assistant_relay_url, { platform, kind: 'diagnose' });
}

// TEMPORARY (remove with the relay's profitwell_preview/profitwell_add and the Settings button): Airwallex has no
// ProfitWell integration, so its subscriptions are added to ProfitWell once, keyed by the customer's email.
// kind: 'profitwell_preview' (reads only) or 'profitwell_add'. Returns one row per subscription.
export async function airwallexToProfitwell(kind) {
  const settings = await getSettings();
  const ids = (await query("SELECT ext_id FROM sub_subscriptions WHERE platform = 'airwallex' ORDER BY ext_id")).map(r => r.ext_id);
  const out = [];
  for (let i = 0; i < ids.length; i += 5) {
    const { results = [] } = await relayCall(settings?.assistant_relay_url, { platform: 'airwallex', kind, ids: ids.slice(i, i + 5) });
    out.push(...results);
  }
  return out;
}

// --- Churn rates per scenario ----------------------------------------------------------------------------------

// { platform: { monthly, quarterly, yearly } } in %: the scenario's own rates over the base scenario's, over the
// defaults
export async function loadChurnRates(scenarioId) {
  const baseId = await getBaseScenarioId();
  const rows = await query('SELECT scenario_id, platform, cycle, rate_pct FROM sub_churn WHERE scenario_id IN (?, ?)', [scenarioId, baseId]).catch(() => []);
  const out = Object.fromEntries(PLATFORMS.map(p => [p, { ...DEFAULT_CHURN }]));
  const own = Object.fromEntries(PLATFORMS.map(p => [p, {}]));
  for (const r of rows.sort((a, b) => (a.scenario_id === scenarioId) - (b.scenario_id === scenarioId))) {
    if (!out[r.platform] || !CYCLES.includes(r.cycle)) continue;
    out[r.platform][r.cycle] = r.rate_pct;
    if (r.scenario_id === scenarioId) own[r.platform][r.cycle] = true;
  }
  return { rates: out, own };
}

export async function saveChurnRate(scenarioId, platform, cycle, ratePct) {
  await batch([{ sql: 'INSERT OR REPLACE INTO sub_churn (scenario_id, platform, cycle, rate_pct) VALUES (?, ?, ?, ?)', args: [scenarioId, platform, cycle, ratePct] }]);
}

// --- Projection ------------------------------------------------------------------------------------------------

// Settlements arriving from the first open day (see firstOpenDay) to `until` (YYYY-MM-DD), for a scenario:
// charges already made, then renewals of active subscriptions from today, weighted by churn. Amounts in reporting
// cents. Returns { synced, payouts: [{ platform, currency, date (YYYY-MM-DD, arrival), month, nominal, from, to,
// gross, grossReporting, fees, net, count, actual }], byMonth: { month: { total, paddle, hotmart, airwallex } },
// firstDay, fxErrors }
export async function loadSubscriptionCash(scenarioId, until, settingsArg = null) {
  const settings = settingsArg || await getSettings();
  const firstDay = firstOpenDay(settings);
  const today = localToday();
  const cfgs = payoutSettings(settings?.payout_settings);
  const [subs, charges, { rates }] = await Promise.all([
    query('SELECT * FROM sub_subscriptions').catch(() => []),
    Promise.all([loadCharges(), loadAdjustments()]).then(([c, a]) => [...c, ...a]),
    loadChurnRates(scenarioId),
  ]);
  const synced = PLATFORMS.some(p => syncState(settings).platforms?.[p]?.configured);
  const projected = projectCharges(subs, rates, today, until);
  const groups = groupSettlements(await paddleInPayoutCurrency([...charges, ...projected], cfgs.paddle, today), cfgs).filter(p => p.date >= firstDay && p.date <= until);

  // Exchange rates: the settlement month's, or the latest one for future months
  const cm = currentMonth();
  const fxErrors = new Set();
  const rate = (month, cur) => getRate(month > cm ? cm : month, cur).catch(e => { fxErrors.add(e.message); return null; });
  const payouts = [];
  for (const p of groups) {
    const [r, eur] = await Promise.all([rate(p.month, p.currency), rate(p.month, 'EUR')]);
    if (r === null || eur === null) continue;
    payouts.push(settle(p, cfgs[p.platform], r, eur));
  }

  const byMonth = {};
  for (const p of payouts) {
    const m = byMonth[p.month] ||= { total: 0, paddle: 0, hotmart: 0, airwallex: 0 };
    m.total += p.net;
    m[p.platform] += p.net;
  }
  return { synced, payouts, byMonth, firstDay, fxErrors: [...fxErrors] };
}

// Paddle refunds and chargebacks as charges of the settlement of the day they were made, already in the payout
// currency and with no fee of their own (a refund keeps the fee of its sale, see the relay)
const loadAdjustments = () => query(`SELECT platform, ext_id AS id, transaction_id, action, status, created_on AS date, currency, amount
  FROM sub_adjustments`).then(rows => rows.map(r => ({ ...r, adjustment: true }))).catch(() => []);

const loadCharges = () => query(`SELECT platform, ext_id AS id, charged_on AS date, currency, amount, payout_currency, payout_earnings, payout_fee
  FROM sub_charges`).catch(() => query('SELECT platform, ext_id AS id, charged_on AS date, currency, amount FROM sub_charges')).catch(() => []);

// Paddle pays once a month, in its payout currency, what it reports for each completed sale: its earnings after its
// fee, converted at its own rate (payout_earnings, payout_fee). Paddle charges become charges in that currency, with
// that amount (earnings + fee) and fee. A sale not completed yet, or a renewal to come, is converted at the European
// Central Bank rate, and Paddle keeps the same share of it as of the sales it completed over the last 90 days (its
// fee, and its exchange margin); with none yet, the fee rule of Settings. Other platforms' charges are unchanged.
// Each Paddle charge also keeps what the customer paid (`sale_currency`, `sale_amount`) and `exact` (Paddle's figures).
export async function paddleInPayoutCurrency(charges, cfg, today = localToday()) {
  const paddle = charges.filter(c => c.platform === 'paddle');
  if (!paddle.length) return charges;
  const done = paddle.filter(c => c.payout_earnings != null && c.payout_currency);
  const payoutCur = done.length ? done[done.length - 1].payout_currency : getReportingCurrency();
  const cm = currentMonth();
  const rateFor = (date, cur) => getRate(date.slice(0, 7) > cm ? cm : date.slice(0, 7), cur, payoutCur).catch(() => null);
  // Share Paddle keeps of a sale (excl. VAT, at the European Central Bank rate), from its recent completed sales
  let kept = null;
  const recent = done.filter(c => c.payout_currency === payoutCur && c.date >= addDays(today, -90));
  if (recent.length) {
    let sales = 0, earned = 0;
    for (const c of recent) {
      const r = await rateFor(c.date, c.currency);
      if (r === null) continue;
      sales += c.amount * r;
      earned += c.payout_earnings;
    }
    if (sales > 0) kept = 1 - earned / sales;
  }
  const eur = await rateFor(today, 'EUR');
  const out = [];
  for (const c of charges) {
    if (c.platform !== 'paddle') { out.push(c); continue; }
    if (c.adjustment) {
      // A refund or chargeback: its effect on the balance, in the payout currency
      if (c.currency === payoutCur) out.push({ ...c, sale_currency: null, sale_amount: null, fee: 0, exact: true });
      else { const r = await rateFor(c.date, c.currency); if (r !== null) out.push({ ...c, currency: payoutCur, amount: Math.round(c.amount * r), sale_currency: null, sale_amount: null, fee: 0, exact: true }); }
      continue;
    }
    const sale = { sale_currency: c.currency, sale_amount: c.amount };
    if (c.payout_earnings != null && c.payout_currency === payoutCur) {
      out.push({ ...c, ...sale, currency: payoutCur, amount: c.payout_earnings + (c.payout_fee || 0), fee: c.payout_fee || 0, exact: true });
      continue;
    }
    const r = await rateFor(c.date, c.currency);
    if (r === null) continue; // no exchange rate: left out, as for other settlements
    const gross = Math.round(c.amount * r);
    const fee = kept !== null ? Math.round(gross * kept) : Math.round(gross * cfg.pct / 100 + cfg.fixed * 100 * (eur ?? 1));
    out.push({ ...c, ...sale, currency: payoutCur, amount: gross, fee, exact: false });
  }
  return out;
}

// Settlements from today to `days` days ahead, as calendar lines next to the charges (charges.js)
export async function loadUpcomingPayouts(scenarioId, days, settings = null) {
  const today = localToday();
  const until = addDays(today, days);
  const { payouts, synced } = await loadSubscriptionCash(scenarioId, until, settings);
  return { synced, payouts: payouts.filter(p => p.date >= today).map(payoutLine) };
}

// The sales behind a settlement line (payoutLine), to check them against the platform's own statement: each charge
// already made, with its id on the platform, what the customer paid (excl. VAT, in their currency), the fee and what
// the platform pays for it, in the settlement's currency; plus the part of the line that is renewals to come.
// Paddle: its own figures for completed sales (`exact`), else an estimate. Amounts in cents.
// { rows: [{ id, date, sale_currency, sale_amount, gross, fee, net, exact }], currency, rate, pct, fixed, projected, kept }
export async function settlementDetail(line, settingsArg = null) {
  const settings = settingsArg || await getSettings();
  const cfgs = payoutSettings(settings?.payout_settings);
  const cfg = cfgs[line.platform];
  const loaded = [...await loadCharges(), ...(line.platform === 'paddle' ? await loadAdjustments() : [])];
  const charges = (line.platform === 'paddle' ? await paddleInPayoutCurrency(loaded, cfg) : loaded)
    .filter(c => c.platform === line.platform && c.date >= addDays(line.from, -10) && c.date <= addDays(line.to, 10));
  const mine = charges.filter(c => c.currency === line.currency && settlementDay(cfg, c.date) === line.nominal)
    .sort((a, b) => a.date.localeCompare(b.date) || String(a.id).localeCompare(String(b.id)));
  const cm = currentMonth();
  const month = line.month > cm ? cm : line.month; // the rate the line itself was converted at
  const [rate, eur] = await Promise.all([getRate(month, line.currency), getRate(month, 'EUR')]);
  const rows = mine.map(c => {
    const gross = Math.round(c.amount * rate);
    const fee = c.fee != null ? Math.round(c.fee * rate) : Math.round(c.amount * rate * cfg.pct / 100 + cfg.fixed * 100 * eur);
    return { id: c.id, date: c.date, sale_currency: c.adjustment ? null : c.sale_currency || c.currency, sale_amount: c.adjustment ? null : c.sale_amount ?? c.amount,
      gross, fee, net: gross - fee, exact: !!c.exact,
      adjustment: c.adjustment ? { action: c.action, status: c.status, transaction_id: c.transaction_id } : null };
  });
  rows.sort((a, b) => !!a.adjustment - !!b.adjustment); // sales first, then refunds and chargebacks
  const actual = rows.reduce((s, r) => s + r.gross, 0);
  return { rows, currency: line.currency, rate, pct: cfg.pct, fixed: cfg.fixed, projected: Math.max(0, (line.gross || 0) - actual),
    estimated: rows.filter(r => !r.exact).length };
}

// A settlement as a line of the Cash Calendar: money in, so kind 'payout'
export function payoutLine(p) {
  const label = PLATFORM_LABELS[p.platform];
  return {
    kind: 'payout', key: `s:${p.platform}:${p.nominal}:${p.currency}`, platform: p.platform,
    name: `${label} settlement (${p.currency})`, company: label, category_name: 'Revenue',
    date: dayToDate(p.date), month: p.month, amount: p.net, gross: p.grossReporting, fees: p.fees,
    from: p.from, to: p.to, nominal: p.nominal, currency: p.currency, projectedShare: p.gross ? 1 - p.actual / p.gross : 1,
  };
}
