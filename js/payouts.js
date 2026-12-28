// Subscription cash: when customers are charged, and when each platform pays us. Pure functions, no database:
// subscriptions.js loads the data and calls them. Dates are 'YYYY-MM-DD' strings (calendar days, no time zone).
//
// Each platform's settlement rule is set in Settings > Subscription platforms:
//   monthly: on day `day` of each month, a settlement for every sale charged more than `delay` days before that
//            day and not paid by the previous settlement (Paddle: day 5, 4 days, so the 5th pays the previous
//            month; Hotmart: day 23, 15 days, so Nov 23 pays Oct 8 to Nov 7)
//   each:    a settlement for each sale, `delay` days after it was charged (Airwallex: 7 days)
// A settlement that falls on a weekend or a Singapore public holiday arrives on the next business day; the window
// it covers stays based on its nominal day.
// Fees: `pct` % of the amount excl. VAT plus `fixed` EUR per sale, taken from the settlement.

export const PLATFORMS = ['paddle', 'hotmart', 'airwallex'];
export const PLATFORM_LABELS = { paddle: 'Paddle', hotmart: 'Hotmart', airwallex: 'Airwallex' };
export const CYCLES = ['monthly', 'quarterly', 'yearly'];
export const CYCLE_LABELS = { monthly: 'Monthly', quarterly: 'Quarterly', yearly: 'Yearly' };
const CYCLE_MONTHS = { monthly: 1, quarterly: 3, yearly: 12 };

export const DEFAULT_PAYOUT_SETTINGS = {
  paddle: { mode: 'monthly', day: 5, delay: 4, pct: 5, fixed: 0.5 },
  hotmart: { mode: 'monthly', day: 23, delay: 15, pct: 6, fixed: 0.5 },
  airwallex: { mode: 'each', delay: 7, pct: 5.2, fixed: 0 },
};

// Revenue churn per renewal, in %: 4% a month, the same over a quarter (1 - 0.96^3), 30% a year
export const DEFAULT_CHURN = {
  monthly: 4,
  quarterly: Math.round((1 - 0.96 ** 3) * 1000) / 10,
  yearly: 30,
};

// Saved settings over the defaults, field by field, so a setting added later gets its default
export function payoutSettings(saved) {
  let s = saved;
  if (typeof s === 'string') { try { s = JSON.parse(s); } catch { s = null; } }
  const out = {};
  for (const p of PLATFORMS) {
    out[p] = { ...DEFAULT_PAYOUT_SETTINGS[p] };
    for (const [k, v] of Object.entries(s?.[p] || {})) {
      if (k === 'mode') continue; // fixed per platform
      if (typeof v === 'number' && isFinite(v) && v >= 0) out[p][k] = v;
    }
    if (out[p].day !== undefined) out[p].day = Math.min(31, Math.max(1, Math.round(out[p].day)));
    out[p].delay = Math.round(out[p].delay);
  }
  return out;
}

// --- Calendar days ---------------------------------------------------------------------------------------------

const pad = n => String(n).padStart(2, '0');
const parts = iso => iso.split('-').map(Number);
const fromUtc = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
export const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
export function addDays(iso, n) {
  const [y, m, d] = parts(iso);
  return fromUtc(new Date(Date.UTC(y, m - 1, d + n)));
}
// Adds whole months, keeping the day of `iso` (Jan 31 + 1 month = Feb 28)
export function addMonthsKeepDay(iso, n) {
  const [y, m, d] = parts(iso);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(Math.min(d, daysInMonth(t.getUTCFullYear(), t.getUTCMonth() + 1)))}`;
}
export const dayDiff = (a, b) => Math.round((Date.UTC(...toArgs(b)) - Date.UTC(...toArgs(a))) / 864e5);
function toArgs(iso) { const [y, m, d] = parts(iso); return [y, m - 1, d]; }
export const monthOfDay = iso => iso.slice(0, 7);
export const localToday = (now = new Date()) => `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
export const dayToDate = iso => { const [y, m, d] = parts(iso); return new Date(y, m - 1, d); };

// Singapore public holidays (Ministry of Manpower), with the Monday off when one falls on a Sunday.
// Add each new year when MOM publishes it (usually in June for the following year); weekends are always skipped.
export const SG_HOLIDAYS = new Set([
  // 2026
  '2026-01-01', '2026-02-17', '2026-02-18', '2026-03-21', '2026-04-03', '2026-05-01', '2026-05-27', '2026-06-01',
  '2026-08-10', '2026-11-09', '2026-12-25',
  // 2027
  '2027-01-01', '2027-02-06', '2027-02-08', '2027-03-10', '2027-03-26', '2027-05-01', '2027-05-17', '2027-05-20',
  '2027-08-09', '2027-10-28', '2027-12-25',
]);
export const SG_HOLIDAYS_UNTIL = 2027;

export function isBusinessDay(iso) {
  const [y, m, d] = parts(iso);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return wd !== 0 && wd !== 6 && !SG_HOLIDAYS.has(iso);
}
export function nextBusinessDay(iso) {
  let d = iso;
  for (let i = 0; i < 10 && !isBusinessDay(d); i++) d = addDays(d, 1);
  return d;
}

// --- Settlements -----------------------------------------------------------------------------------------------

// Day `day` of a month, or its last day when the month is shorter
const payoutDayOf = (y, m, day) => `${y}-${pad(m)}-${pad(Math.min(day, daysInMonth(y, m)))}`;

// Nominal settlement day (before moving to a business day) of a sale charged on `charge`
export function settlementDay(cfg, charge) {
  if (cfg.mode === 'each') return addDays(charge, cfg.delay);
  const earliest = addDays(charge, cfg.delay + 1); // charged *more than* `delay` days before the settlement
  const [y, m] = parts(earliest);
  const here = payoutDayOf(y, m, cfg.day);
  if (earliest <= here) return here;
  const next = new Date(Date.UTC(y, m, 1));
  return payoutDayOf(next.getUTCFullYear(), next.getUTCMonth() + 1, cfg.day);
}

// First nominal settlement day on or after `iso` (monthly rule)
export function nextSettlementDay(cfg, iso) {
  if (cfg.mode === 'each') return iso;
  const [y, m] = parts(iso);
  const here = payoutDayOf(y, m, cfg.day);
  if (here >= iso) return here;
  const next = new Date(Date.UTC(y, m, 1));
  return payoutDayOf(next.getUTCFullYear(), next.getUTCMonth() + 1, cfg.day);
}

// Sales covered by the monthly settlement of nominal day `nominal`: { from, to }
export function settlementWindow(cfg, nominal) {
  if (cfg.mode === 'each') { const d = addDays(nominal, -cfg.delay); return { from: d, to: d }; }
  const [y, m] = parts(nominal);
  const prev = new Date(Date.UTC(y, m - 2, 1));
  const prevDay = payoutDayOf(prev.getUTCFullYear(), prev.getUTCMonth() + 1, cfg.day);
  return { from: addDays(prevDay, -cfg.delay), to: addDays(nominal, -(cfg.delay + 1)) };
}

// First day whose sales can be paid on or after `firstDay` (arrival date): settlements are at most a few days late
// (weekends, holidays), so this starts a week earlier to be safe
export function chargesNeededFrom(cfg, firstDay) {
  const nominalFrom = addDays(firstDay, -7);
  if (cfg.mode === 'each') return addDays(nominalFrom, -cfg.delay);
  return settlementWindow(cfg, nextSettlementDay(cfg, nominalFrom)).from;
}

// --- Billing cycles and churn ----------------------------------------------------------------------------------

// A platform's billing interval as { months } or { days }. Hotmart gives days (30, 90, 365): those near a whole
// number of months become months, so renewals keep their day of the month.
export function normaliseInterval(unit, count) {
  const u = String(unit || '').toLowerCase().replace(/s$/, '');
  const n = Math.max(1, Number(count) || 1);
  let out;
  if (u === 'year') out = { months: 12 * n };
  else if (u === 'month') out = { months: n };
  else if (u === 'week') out = { days: 7 * n };
  else {
    const near = [[28, 31, 1], [56, 62, 2], [84, 93, 3], [180, 184, 6], [360, 366, 12]].find(([a, b]) => n >= a && n <= b);
    out = near ? { months: near[2] } : { days: n };
  }
  return out;
}

export const intervalMonths = iv => (iv.months ?? iv.days / (365.25 / 12));
// Churn bucket: under 2 months is monthly, under 9 quarterly (a semester uses the quarterly rate over 6 months),
// otherwise yearly
export const cycleOf = iv => { const m = intervalMonths(iv); return m < 2 ? 'monthly' : m < 9 ? 'quarterly' : 'yearly'; };
export function intervalLabel(iv) {
  if (iv.months === 1) return 'Monthly';
  if (iv.months === 3) return 'Quarterly';
  if (iv.months === 6) return 'Every 6 months';
  if (iv.months === 12) return 'Yearly';
  if (iv.months) return `Every ${iv.months} months`;
  return iv.days % 7 === 0 ? `Every ${iv.days / 7} weeks` : `Every ${iv.days} days`;
}

// Probability a subscription renews at one renewal: the bucket's rate, scaled to the actual cycle length
export function renewalSurvival(iv, rates) {
  const cycle = cycleOf(iv);
  const rate = Math.min(100, Math.max(0, Number(rates?.[cycle]) || 0)) / 100;
  return (1 - rate) ** (intervalMonths(iv) / CYCLE_MONTHS[cycle]);
}

const addInterval = (iso, iv, k) => (iv.months ? addMonthsKeepDay(iso, iv.months * k) : addDays(iso, iv.days * k));

// Future charges of active subscriptions from `from` to `until` (inclusive). Each renewal is weighted by the
// probability the customer is still subscribed: survival^1 at the next renewal, survival^2 at the one after...
// A renewal date already past (the data is a few days old, or the charge is late) counts on `from`, and `overdue_since`
// keeps the original date. Subscriptions stop at `ends_on`.
// subs: [{ platform, ext_id, currency, amount (cents excl. VAT), interval_unit, interval_count, plan, next_charge_on,
// ends_on }]; churn: { platform: { monthly, quarterly, yearly } } in %.
export function projectCharges(subs, churn, from, until) {
  const out = [];
  for (const s of subs) {
    if (!(s.amount > 0) || !s.currency || !s.next_charge_on) continue;
    const iv = normaliseInterval(s.interval_unit, s.interval_count);
    const survival = renewalSurvival(iv, churn?.[s.platform]);
    for (let k = 0; k < 600; k++) {
      let date = addInterval(s.next_charge_on, iv, k);
      if (date > until) break;
      if (s.ends_on && date >= s.ends_on) break;
      let overdue = null;
      if (date < from) { if (k > 0) continue; overdue = date; date = from; }
      out.push({ platform: s.platform, id: s.ext_id, plan: s.plan || null, interval: iv, date, overdue_since: overdue,
        currency: s.currency, amount: s.amount, weight: survival ** (k + 1), projected: true });
    }
  }
  return out;
}

// Groups charges into settlements: [{ platform, currency, nominal, date (arrival), month, gross (cents, in the
// charge currency), count (weighted number of sales), actual (gross of charges already made), from, to, fee,
// renewals (the projected charges in it) }].
// A charge with its own `fee` (Paddle, in its payout currency) adds it to the settlement's `fee`.
export function groupSettlements(charges, settings) {
  const map = new Map();
  for (const c of charges) {
    const cfg = settings[c.platform];
    if (!cfg) continue;
    const nominal = settlementDay(cfg, c.date);
    const key = `${c.platform}|${nominal}|${c.currency}`;
    let p = map.get(key);
    if (!p) {
      const date = nextBusinessDay(nominal);
      const w = settlementWindow(cfg, nominal);
      p = { platform: c.platform, currency: c.currency, nominal, date, month: monthOfDay(date), gross: 0, count: 0, actual: 0, from: w.from, to: w.to, fee: null, renewals: [] };
      map.set(key, p);
    }
    const weight = c.weight ?? 1;
    p.gross += c.amount * weight;
    p.count += weight;
    if (c.fee != null) p.fee = (p.fee || 0) + c.fee * weight;
    if (c.projected) p.renewals.push(c);
    else p.actual += c.amount;
  }
  return [...map.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || a.platform.localeCompare(b.platform));
}

// Fees and net amount of a settlement, in reporting-currency cents. `rate`: 1 unit of the settlement currency in
// the reporting currency; `eurRate`: 1 EUR in the reporting currency (the fixed fee is in EUR). A settlement whose
// charges carry their fee (Paddle) uses it; otherwise the platform's fee rule.
export function settle(p, cfg, rate, eurRate) {
  const gross = Math.round(p.gross * rate);
  const fees = p.fee != null ? Math.round(p.fee * rate) : Math.round(p.gross * rate * cfg.pct / 100 + p.count * cfg.fixed * 100 * eurRate);
  return { ...p, grossReporting: gross, fees, net: gross - fees };
}

// The next settlement and the sales it covers (for "each": a sale charged today), for the settings help text
export function describeWindow(cfg, today) {
  if (cfg.mode === 'each') { const nominal = addDays(today, cfg.delay); return { nominal, arrival: nextBusinessDay(nominal), from: today, to: today }; }
  const nominal = nextSettlementDay(cfg, today);
  return { nominal, arrival: nextBusinessDay(nominal), ...settlementWindow(cfg, nominal) };
}
