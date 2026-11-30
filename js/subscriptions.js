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
import { currentMonth, nextMonth, addMonths } from './utils.js';
import {
  PLATFORMS, PLATFORM_LABELS, CYCLES, DEFAULT_CHURN, payoutSettings, chargesNeededFrom, projectCharges, groupSettlements,
  settle, addDays, localToday, dayToDate,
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
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await relayCall(relayUrl, { ...body, cursor });
    items.push(...(page.items || []));
    cursor = page.next || null;
    if (!cursor) break;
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

async function syncSubscriptionList(relayUrl, platform) {
  const items = await allPages(relayUrl, { platform, kind: 'subscriptions' });
  const existing = Object.fromEntries((await query('SELECT ext_id, amount, currency, updated_at FROM sub_subscriptions WHERE platform = ?', [platform]))
    .map(r => [r.ext_id, r]));
  // What was received and why some of it can't be projected, shown in Settings
  const skipped = {
    'no id': items.filter(s => !s.id).length,
    'no currency': items.filter(s => s.id && !s.currency).length,
  };
  const rows = items.filter(s => s.id && s.currency).map(s => {
    const old = existing[s.id];
    // Paddle's amount comes separately: keep the known one while the subscription hasn't changed
    const keep = platform === 'paddle' && old && old.amount !== null && old.updated_at && old.updated_at === s.updated_at;
    return { ...s, amountCents: keep ? old.amount : cents(s.amount) };
  });
  const stmts = [{ sql: 'DELETE FROM sub_subscriptions WHERE platform = ?', args: [platform] }];
  for (const s of rows) {
    stmts.push({
      sql: `INSERT OR REPLACE INTO sub_subscriptions (platform, ext_id, status, plan, currency, amount, interval_unit, interval_count,
            next_charge_on, ends_on, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [platform, s.id, s.status || null, s.plan || null, s.currency.toUpperCase(), s.amountCents,
        String(s.interval?.unit || 'month').toLowerCase(), Math.max(1, Math.round(s.interval?.count || 1)),
        day(s.next_charge_at), day(s.ends_at), s.updated_at || null],
    });
  }
  await inChunks(stmts);
  skipped['no next charge date'] = rows.filter(s => !day(s.next_charge_at)).length;

  // Paddle: the next charge of new or changed subscriptions, a batch at a time (saved as it goes, so an interrupted
  // sync resumes where it stopped). Paced to stay under Paddle's rate limit on a first sync.
  if (platform === 'paddle') {
    const missing = rows.filter(s => s.amountCents === null && !s.ends_at).map(s => s.id);
    for (let i = 0; i < missing.length; i += PADDLE_AMOUNTS_BATCH) {
      if (i > 0 && missing.length > 200) await sleep(7000);
      const { items: amounts = [] } = await relayCall(relayUrl, { platform, kind: 'amounts', ids: missing.slice(i, i + PADDLE_AMOUNTS_BATCH) });
      await batch(amounts.filter(a => a.amount !== null).map(a => ({
        sql: 'UPDATE sub_subscriptions SET amount = ?, currency = ? WHERE platform = ? AND ext_id = ?',
        args: [cents(a.amount), (a.currency || '').toUpperCase() || 'EUR', platform, a.id],
      })));
    }
  }
  if (platform !== 'paddle') skipped['no amount'] = rows.filter(s => !(s.amountCents > 0)).length;
  return { received: items.length, kept: rows.length, skipped: Object.fromEntries(Object.entries(skipped).filter(([, n]) => n)) };
}

async function syncCharges(relayUrl, platform, cfg, settings, state) {
  const today = localToday();
  const needed = chargesNeededFrom(cfg, firstOpenDay(settings));
  // Top up from the last sync (a few days back, for late charges), unless older charges are now needed
  const from = state?.from && state.from <= needed && state.through ? addDays(state.through, -3) : needed;
  const items = await allPages(relayUrl, { platform, kind: 'charges', since: from });
  const stmts = items.filter(c => c.id && c.currency && day(c.charged_at) && cents(c.amount) > 0).map(c => ({
    sql: 'INSERT OR REPLACE INTO sub_charges (platform, ext_id, charged_on, currency, amount) VALUES (?, ?, ?, ?, ?)',
    args: [platform, c.id, day(c.charged_at), c.currency.toUpperCase(), cents(c.amount)],
  }));
  stmts.push({ sql: 'DELETE FROM sub_charges WHERE platform = ? AND charged_on < ?', args: [platform, needed] });
  await inChunks(stmts);
  return { from: needed, through: today, fetched: items.length, kept: stmts.length - 1 };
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

// What each platform's API returns, described without values (relay "diagnose"), to fix a sync that keeps nothing
export async function diagnosePlatform(platform) {
  const settings = await getSettings();
  return relayCall(settings?.assistant_relay_url, { platform, kind: 'diagnose' });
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
    query('SELECT platform, charged_on AS date, currency, amount FROM sub_charges').catch(() => []),
    loadChurnRates(scenarioId),
  ]);
  const synced = PLATFORMS.some(p => syncState(settings).platforms?.[p]?.configured);
  const projected = projectCharges(subs, rates, today, until);
  const groups = groupSettlements([...charges, ...projected], cfgs).filter(p => p.date >= firstDay && p.date <= until);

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

// Settlements from today to `days` days ahead, as calendar lines next to the charges (charges.js)
export async function loadUpcomingPayouts(scenarioId, days, settings = null) {
  const today = localToday();
  const until = addDays(today, days);
  const { payouts, synced } = await loadSubscriptionCash(scenarioId, until, settings);
  return { synced, payouts: payouts.filter(p => p.date >= today).map(payoutLine) };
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
