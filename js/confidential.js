// Confidential mode: hides amounts, runway and business counts (customers) behind "****", so the app can be shown
// to someone without showing the company's numbers. Remembered in this browser. Toggled by the eye in the top bar.
// formatCents() and formatRunway() read it; charts lose their value axis and the values in their tooltips; amount
// fields (v-amount) show "****" and can't be edited. CSV exports are not affected.

export const MASK = '****';
const KEY = 'vintana_confidential';

const read = () => { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } };
export const confidential = Vue.ref(read());
Vue.watch(confidential, on => {
  try { if (on) localStorage.setItem(KEY, '1'); else localStorage.removeItem(KEY); } catch { /* storage unavailable */ }
});
export const toggleConfidential = () => { confidential.value = !confidential.value; };

// A count that would give figures away (paying customers): "****" in confidential mode
export const formatCount = (n, format = v => (v || 0).toLocaleString()) => (confidential.value ? MASK : format(n));

// Free text that may hold figures (the assistant's answers): amounts with a currency, numbers with separators or
// decimals, numbers of 3 digits or more (except years) and counted things ("45 days", "120 customers")
const CURRENCY = '(?:[€$£¥₹]|[A-Z]{1,3}\\$|\\b(?:EUR|USD|SGD|GBP|AUD|CAD|HKD|NZD|JPY|CNY|INR|CHF|MYR|THB|IDR|PHP|BRL)\\b)';
const NUMBER = '\\(?-?\\d[\\d,]*(?:\\.\\d+)?\\)?';
const MONEY = new RegExp(`${CURRENCY}\\s?${NUMBER}|${NUMBER}\\s?${CURRENCY}`, 'g');
const COUNTED = /\b\d[\d,.]*(?=\s*(?:days?|weeks?|months?|mo\b|customers?|subscribers?|users?|people|employees?))/gi;
const BIG = /\b(?!(?:19|20)\d\d\b)\d[\d,]*(?:\.\d+)?\b/g;
export function maskText(text) {
  if (!confidential.value || !text) return text;
  return String(text)
    .replace(MONEY, m => (m.match(new RegExp(CURRENCY))?.[0] || '') + ' ' + MASK)
    .replace(COUNTED, MASK)
    .replace(BIG, m => (m.replace(/\D/g, '').length >= 3 || /[.,]/.test(m) ? MASK : m));
}

// v-amount on an amount field: while confidential mode is on it shows "****" and is read-only, without touching the
// value the form will save. Placed after v-model, so it masks again whenever Vue writes a new value to the field.
const holdReal = el => { if (el.value !== MASK) el._realValue = el.value; };
function applyMask(el) {
  if (confidential.value) {
    if (!el._masked) {
      el._masked = { type: el.type, readOnly: el.readOnly, placeholder: el.placeholder, title: el.title };
      holdReal(el);
      el.type = 'text';
      el.readOnly = true;
      el.placeholder = '';
      el.title = 'Hidden in confidential mode. Turn it off to edit.';
      el.classList.add('confidential-field');
    } else holdReal(el);
    el.value = el._realValue ? MASK : ''; // an empty field stays empty
    el.placeholder = '';
  } else if (el._masked) {
    const m = el._masked;
    el._masked = null;
    el.type = m.type;
    el.readOnly = m.readOnly;
    el.placeholder = m.placeholder;
    el.title = m.title;
    el.classList.remove('confidential-field');
    el.value = el._realValue ?? '';
  }
}
export const amountDirective = {
  mounted(el) { applyMask(el); el._stopMask = Vue.watch(confidential, () => applyMask(el)); },
  updated: applyMask,
  beforeUnmount(el) { el._stopMask?.(); },
};

// Charts: in confidential mode the value axis has no labels and tooltips show "****" in place of values. Each chart
// is set up when it's created; the page is rebuilt when the mode changes (app.js), so every chart is recreated.
const isPlain = v => v && typeof v === 'object' && !Array.isArray(v);
function maskChartConfig(config) {
  if (!confidential.value || !isPlain(config)) return config;
  const options = { ...(config.options || {}) };
  const type = config.type;
  if (type !== 'doughnut' && type !== 'pie' && type !== 'polarArea' && type !== 'radar') {
    const valueAxis = options.indexAxis === 'y' ? 'x' : 'y';
    const scales = { ...(options.scales || {}) };
    if (!Object.keys(scales).some(k => k.startsWith(valueAxis))) scales[valueAxis] = {};
    for (const k of Object.keys(scales)) {
      const s = scales[k] || {};
      if (k.startsWith(valueAxis) || s.type === 'linear' || s.type === 'logarithmic') {
        scales[k] = { ...s, ticks: { ...(s.ticks || {}), display: false }, title: { ...(s.title || {}), display: false } };
      }
    }
    options.scales = scales;
  } else if (options.scales?.r) {
    options.scales = { ...options.scales, r: { ...options.scales.r, ticks: { ...(options.scales.r.ticks || {}), display: false } } };
  }
  const plugins = { ...(options.plugins || {}) };
  const tooltip = { ...(plugins.tooltip || {}) };
  const callbacks = { ...(tooltip.callbacks || {}) };
  const wrap = fn => (typeof fn === 'function' ? function (...args) {
    const out = fn.apply(this, args);
    return Array.isArray(out) ? out.map(maskText) : maskText(out);
  } : fn);
  for (const k of ['beforeTitle', 'afterTitle', 'beforeBody', 'afterBody', 'beforeLabel', 'afterLabel', 'beforeFooter', 'footer', 'afterFooter']) {
    callbacks[k] = wrap(callbacks[k]);
  }
  callbacks.label = c => {
    const name = (type === 'doughnut' || type === 'pie' || type === 'polarArea') ? c.label : c.dataset?.label;
    return name ? `${name}: ${MASK}` : MASK;
  };
  plugins.tooltip = { ...tooltip, callbacks };
  options.plugins = plugins;
  return { ...config, options };
}

// Every chart in the app is made with `new Chart(...)`: this wraps the global so each one goes through the mask
export function installChartMask() {
  const Base = window.Chart;
  if (!Base || Base._confidential) return;
  class ConfidentialChart extends Base {
    constructor(item, config) { super(item, maskChartConfig(config)); }
  }
  ConfidentialChart._confidential = true;
  window.Chart = ConfidentialChart;
}
