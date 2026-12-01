import { clearCredentials, getCredentials, query, execute, batch } from '../db.js';
import { CURRENCIES, monthLabelFull, currentMonth, prevMonth } from '../utils.js';
import { PLATFORMS, PLATFORM_LABELS, payoutSettings, describeWindow, localToday } from '../payouts.js';
import { syncSubscriptions, syncState, cacheSummary, diagnosePlatform, airwallexToProfitwell } from '../subscriptions.js';
import { loadCategoryLookups, categoryOptions } from '../expenses.js';
import { PROVIDERS, DEFAULT_MODEL, DEFAULT_RELAY_URL, sha256Hex, fetchModels, relayHealth } from '../assistant.js';
import { getSettings, updateSettings, resetAllData } from '../schema.js';
import { DEFAULT_DEPT_MAPPING } from '../payroll.js';
import {
  EXPENSE_COLUMNS, PAYROLL_COLUMNS,
  exportExpensesCsv, importExpensesCsv, exportPayrollCsv, importPayrollCsv,
} from '../csvTransfer.js';
import { downloadCsv } from '../csv.js';
import { cachedLiveBalances, loadLiveBalances, matchLiveBalances, liveBalanceLabel, LIVE_SOURCES } from '../liveBalances.js';
import ProductsSettings from '../../components/ProductsSettings.js';

// One collapsible block of the Settings page. The header shows a summary while it is closed.
const SettingsSection = {
  name: 'SettingsSection',
  props: {
    id: { type: String, required: true },
    title: { type: String, required: true },
    summary: { type: String, default: '' },
    open: { type: Boolean, default: false },
    dirty: { type: Boolean, default: false },
    saved: { type: Boolean, default: false },
    danger: { type: Boolean, default: false },
  },
  emits: ['toggle'],
  template: `
    <section :id="'settings-' + id" :class="['rounded-xl border scroll-mt-20', danger ? 'bg-red-50 border-red-200' : 'bg-white border-gray-200']">
      <button type="button" @click="$emit('toggle')" :aria-expanded="open" :aria-controls="'settings-body-' + id"
        :class="['w-full flex items-center gap-3 px-6 py-4 text-left rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500', danger ? 'hover:bg-red-100/50' : 'hover:bg-gray-50']">
        <div class="flex-1 min-w-0">
          <div class="flex items-center gap-2 flex-wrap">
            <h2 :class="['text-base font-semibold', danger ? 'text-red-900' : 'text-gray-900']">{{ title }}</h2>
            <span v-if="dirty" class="text-xs font-medium px-2 py-0.5 rounded-full bg-amber-100 text-amber-800">Unsaved changes</span>
            <span v-else-if="saved" class="text-xs font-medium px-2 py-0.5 rounded-full bg-green-100 text-green-800">Saved</span>
          </div>
          <p v-if="!open && summary" class="text-sm text-gray-500 truncate mt-0.5">{{ summary }}</p>
        </div>
        <svg :class="['w-5 h-5 flex-shrink-0 transition-transform', danger ? 'text-red-400' : 'text-gray-400', open ? 'rotate-180' : '']"
          viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>
      </button>
      <div v-show="open" :id="'settings-body-' + id" class="px-6 pb-6">
        <slot></slot>
      </div>
    </section>
  `,
};

// Save and Discard buttons at the bottom of a section whose changes wait for Save
const SaveBar = {
  name: 'SaveBar',
  props: { dirty: Boolean, saving: Boolean },
  emits: ['save', 'discard'],
  template: `
    <div class="flex items-center justify-end gap-3 mt-6 pt-4 border-t border-gray-100">
      <button v-if="dirty" type="button" @click="$emit('discard')" :disabled="saving" class="px-4 py-2 text-sm text-gray-600 hover:text-gray-900 disabled:opacity-50">Discard changes</button>
      <button type="button" @click="$emit('save')" :disabled="!dirty || saving" class="px-5 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 disabled:opacity-40 transition-colors">
        {{ saving ? 'Saving...' : 'Save Settings' }}
      </button>
    </div>
  `,
};

export default {
  name: 'SettingsView',
  components: { SettingsSection, SaveBar, ProductsSettings },
  setup() {
    const { ref, computed, onMounted, onBeforeUnmount, inject, nextTick } = Vue;
    const router = VueRouter.useRouter();
    const route = VueRouter.useRoute();
    const toast = inject('toast');
    const dateRange = inject('dateRange');
    const reloadAppSettings = inject('loadSettings');

    const settings = ref(null);
    const loading = ref(true);
    const saving = ref(''); // id of the section being saved
    const showResetConfirm = ref(false);

    const months = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December',
    ];


    const categories = [
      'Cost of Goods Sold (COGS)',
      'Research & Development',
      'Sales & Marketing',
      'General & Administrative',
      'Uncategorized / Other',
    ];

    const deptEntries = ref([]);

    onMounted(async () => {
      try {
        settings.value = await getSettings();
        if (settings.value) {
          settings.value.assistant_relay_url ||= DEFAULT_RELAY_URL;
          settings.value.assistant_model ||= DEFAULT_MODEL;
          settings.value.assistant_provider = settings.value.assistant_provider === 'openai' ? 'openai' : 'claude';
          settings.value.assistant_openai_model ||= null;
          settings.value.company_context ||= '';
          settings.value.payroll_pay_day ??= null;
          platformForm.value = payoutSettings(settings.value.payout_settings);
        }
        await Promise.all([loadSubcategories(), loadBankAccounts(), loadProductsSummary(), loadLive(), loadPlatforms()]);
        const mapping = settings.value?.dept_mapping || {};
        const entries = Object.keys(mapping).length > 0
          ? Object.entries(mapping)
          : Object.entries(DEFAULT_DEPT_MAPPING);
        deptEntries.value = entries.map(([dept, cat]) => ({ dept, cat }));
        if (settings.value) Object.keys(SNAPSHOTS).forEach(markSaved);
      } catch (e) {
        toast('Failed to load settings: ' + e.message, 'error');
      } finally {
        loading.value = false;
      }
      // ?section=company opens that section (links from the close reminder and the Cash Calendar)
      const wanted = String(route.query.section || '');
      if (wanted) {
        await nextTick();
        if (document.getElementById('settings-' + wanted)) toggleSection(wanted);
      }
    });

    // --- Sections whose changes wait for Save: Company, Department mapping, Assistant ---
    const SECTION_TITLES = { company: 'Company', mapping: 'Department mapping', assistant: 'Assistant', platforms: 'Subscription platforms' };
    const COMPANY_FIELDS = ['company_name', 'currency', 'fiscal_year_start', 'actuals_through', 'payroll_pay_day'];
    const ASSISTANT_FIELDS = ['company_context', 'assistant_provider', 'assistant_model', 'assistant_openai_model', 'assistant_relay_url'];
    const pick = (obj, keys) => Object.fromEntries(keys.map(k => [k, obj?.[k] ?? null]));
    const SNAPSHOTS = {
      company: () => JSON.stringify(pick(settings.value, COMPANY_FIELDS)),
      mapping: () => JSON.stringify(deptEntries.value.map(e => ({ dept: e.dept, cat: e.cat }))),
      assistant: () => JSON.stringify(pick(settings.value, ASSISTANT_FIELDS)),
      platforms: () => JSON.stringify(platformForm.value),
    };
    const savedState = ref({}); // section id -> snapshot of what is in the database
    const markSaved = id => { savedState.value = { ...savedState.value, [id]: SNAPSHOTS[id]() }; };
    const isDirty = id => !!settings.value && id in savedState.value && savedState.value[id] !== SNAPSHOTS[id]();
    const dirtySection = computed(() => Object.keys(SNAPSHOTS).find(isDirty) || null);
    const savedValues = id => JSON.parse(savedState.value[id] || 'null');

    const discard = (id) => {
      const before = savedValues(id);
      if (!before) return;
      if (id === 'mapping') deptEntries.value = before;
      else if (id === 'platforms') platformForm.value = before;
      else Object.assign(settings.value, before);
    };

    // Saves one section. Returns false if it failed, so the caller can keep the page open.
    const saveSection = async (id) => {
      saving.value = id;
      try {
        if (id === 'company') {
          const fields = pick(settings.value, COMPANY_FIELDS);
          fields.actuals_through ||= null;
          fields.payroll_pay_day ||= null;
          await updateSettings(fields);
          Object.assign(settings.value, fields);
        } else if (id === 'mapping') {
          const mapping = {};
          deptEntries.value.forEach(e => { if (e.dept.trim()) mapping[e.dept.trim()] = e.cat; });
          await updateSettings({ dept_mapping: mapping });
          deptEntries.value = Object.entries(mapping).map(([dept, cat]) => ({ dept, cat }));
        } else if (id === 'platforms') {
          const clean = payoutSettings(platformForm.value);
          await updateSettings({ payout_settings: clean });
          settings.value.payout_settings = JSON.stringify(clean);
          platformForm.value = clean;
        } else if (id === 'assistant') {
          const fields = {
            assistant_relay_url: (settings.value.assistant_relay_url || '').trim() || DEFAULT_RELAY_URL,
            assistant_provider: settings.value.assistant_provider,
            assistant_model: settings.value.assistant_model || DEFAULT_MODEL,
            assistant_openai_model: settings.value.assistant_openai_model || null,
            company_context: settings.value.company_context || null,
          };
          await updateSettings(fields);
          Object.assign(settings.value, { ...fields, company_context: fields.company_context || '' });
        }
        markSaved(id);
        await reloadAppSettings();
        toast(`${SECTION_TITLES[id]} settings saved`, 'success');
        return true;
      } catch (e) {
        toast('Failed to save: ' + e.message, 'error');
        return false;
      } finally {
        saving.value = '';
      }
    };

    // Leaving a section with unsaved changes (closing it, opening another, or leaving the page) asks first
    const leaveDialog = ref(null); // { section, resolve }
    const confirmLeave = () => {
      const id = dirtySection.value;
      if (!id) return Promise.resolve(true);
      return new Promise(resolve => { leaveDialog.value = { section: id, title: SECTION_TITLES[id], resolve }; });
    };
    const answerLeave = async (choice) => {
      const d = leaveDialog.value;
      if (!d) return;
      let leave = choice !== 'stay';
      if (choice === 'save') leave = await saveSection(d.section);
      if (choice === 'discard') discard(d.section);
      leaveDialog.value = null;
      d.resolve(leave);
    };
    VueRouter.onBeforeRouteLeave(() => confirmLeave());

    const onBeforeUnload = (e) => {
      if (!dirtySection.value) return;
      e.preventDefault();
      e.returnValue = ''; // the browser shows its own "Leave site?" message
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    onBeforeUnmount(() => window.removeEventListener('beforeunload', onBeforeUnload));

    // --- Accordion: every section starts closed and one is open at a time ---
    const openSection = ref(null);
    const toggleSection = async (id) => {
      if (!(await confirmLeave())) return;
      openSection.value = openSection.value === id ? null : id;
      if (openSection.value === 'assistant') loadHealth();
      await nextTick();
      if (window.lucide) lucide.createIcons();
      if (openSection.value) document.getElementById('settings-' + id)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    };

    // Sections that save each change at once show "Saved" in their header for a moment
    const justSaved = ref('');
    let savedTimer = null;
    const flashSaved = (id) => {
      justSaved.value = id;
      clearTimeout(savedTimer);
      savedTimer = setTimeout(() => { justSaved.value = ''; }, 2500);
    };
    onBeforeUnmount(() => clearTimeout(savedTimer));

    // One-line summaries for closed sections, from what is saved
    // Settings > Products keeps its own state; the summary only needs counts
    const productsSummary = ref('');
    const loadProductsSummary = async () => {
      try {
        const [r] = await query(`SELECT (SELECT COUNT(*) FROM pw_plans) AS plans, (SELECT COUNT(*) FROM product_lines) AS lines,
          (SELECT profitwell_last_sync FROM settings WHERE id = 1) AS last_sync`);
        productsSummary.value = [`${r.plans} ProfitWell plan${r.plans === 1 ? '' : 's'}`, `${r.lines} product line${r.lines === 1 ? '' : 's'}`,
          r.last_sync ? `Synced ${new Date(r.last_sync).toLocaleDateString()}` : 'Never synced'].join(' · ');
      } catch { productsSummary.value = 'ProfitWell sync and product lines'; }
    };
    const productsSaved = () => { loadProductsSummary(); flashSaved('products'); };

    const summaries = computed(() => {
      const company = savedValues('company') || {};
      const mapping = savedValues('mapping') || [];
      const assistant = savedValues('assistant') || {};
      const providerLabel = PROVIDERS.find(p => p.id === assistant.assistant_provider)?.label || PROVIDERS[0].label;
      const model = (assistant.assistant_provider === 'openai' ? assistant.assistant_openai_model : assistant.assistant_model) || 'no model chosen';
      const nSubs = subcategories.value.length;
      return {
        company: [company.company_name, company.currency,
          `Fiscal year starts in ${months[(company.fiscal_year_start || 1) - 1]}`,
          `Last closed month: ${company.actuals_through ? monthLabelFull(company.actuals_through) : 'not set'}`].filter(Boolean).join(' · '),
        platforms: platformsSummary.value,
        bank: bankAccounts.value.map(a => `${a.bank_name} (${a.currency})`).join(', '),
        subcategories: `${nSubs} sub-categor${nSubs === 1 ? 'y' : 'ies'} across ${expCategories.value.length} categories`,
        products: productsSummary.value,
        mapping: `${mapping.length} department${mapping.length === 1 ? '' : 's'} mapped to P&L categories`,
        assistant: [providerLabel, model, assistant.company_context ? 'Company description set' : 'No company description yet'].filter(Boolean).join(' · '),
        csv: 'Import or export expenses and payroll as CSV files',
        data: 'Back up or restore all data as a JSON file',
        danger: 'Reset all data or disconnect this browser',
      };
    });

    const addDeptEntry = () => {
      deptEntries.value.push({ dept: '', cat: 'General & Administrative' });
    };

    const removeDeptEntry = (idx) => {
      deptEntries.value.splice(idx, 1);
    };

    const exportData = async () => {
      try {
        const { query } = await import('../db.js');
        const tables = ['settings', 'scenarios', 'expense_categories', 'expense_subcategories', 'expense_items',
          'expense_values', 'revenue_products', 'revenue_values', 'employees',
          'employee_overrides', 'scenario_employees', 'cash_actuals', 'funding_events',
          'bank_accounts', 'bank_balances', 'statement_imports', 'bank_transactions', 'fx_rates',
          'product_families', 'product_lines', 'pw_plans', 'pw_mrr', 'line_growth', 'runway_history',
          'sub_subscriptions', 'sub_charges', 'sub_churn'];
        const dump = {};
        const rows = await Promise.all(tables.map(t => query(`SELECT * FROM ${t}`).catch(() => [])));
        tables.forEach((t, i) => { dump[t] = rows[i]; });
        const blob = new Blob([JSON.stringify(dump, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `vintana-backup-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        URL.revokeObjectURL(url);
        toast('Export complete', 'success');
      } catch (e) {
        toast('Export failed: ' + e.message, 'error');
      }
    };

    const importData = () => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.json';
      input.onchange = async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        try {
          const text = await file.text();
          const dump = JSON.parse(text);
          const { batch, execute } = await import('../db.js');
          const { runMigrations } = await import('../schema.js');
          const tables = ['bank_transactions', 'statement_imports', 'bank_balances', 'bank_accounts', 'fx_rates', 'runway_history',
            'sub_subscriptions', 'sub_charges', 'sub_churn', 'line_growth', 'pw_mrr', 'pw_plans', 'product_lines', 'product_families',
            'funding_events', 'cash_actuals', 'scenario_employees',
            'employee_overrides', 'employees', 'revenue_values', 'revenue_products',
            'expense_values', 'expense_items', 'expense_subcategories', 'expense_categories', 'scenarios', 'settings'];
          // The backup may predate some upgrades: run them again on the next load
          await batch([...tables.map(t => `DELETE FROM ${t}`), "DELETE FROM _meta WHERE key = 'upgrades'"]);
          for (const [table, rows] of Object.entries(dump)) {
            if (!rows || rows.length === 0) continue;
            for (const row of rows) {
              const cols = Object.keys(row);
              const placeholders = cols.map(() => '?').join(', ');
              await execute(
                `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`,
                cols.map(c => row[c])
              );
            }
          }
          toast('Import complete; reloading...', 'success');
          setTimeout(() => location.reload(), 1000);
        } catch (e) {
          toast('Import failed: ' + e.message, 'error');
        }
      };
      input.click();
    };

    const csvKinds = {
      expenses: { label: 'Expenses', columns: EXPENSE_COLUMNS, exporter: exportExpensesCsv,
        importer: text => importExpensesCsv(text, dateRange.value) },
      payroll: { label: 'Payroll', columns: PAYROLL_COLUMNS, exporter: exportPayrollCsv,
        importer: importPayrollCsv },
    };
    const csvBusy = ref('');
    const csvErrors = ref({ kind: '', list: [] });

    const exportCsv = async (kind) => {
      csvBusy.value = kind;
      try {
        downloadCsv(`vintana-${kind}-${new Date().toISOString().slice(0, 10)}.csv`, await csvKinds[kind].exporter());
      } catch (e) {
        toast('Export failed: ' + e.message, 'error');
      } finally {
        csvBusy.value = '';
      }
    };

    const importCsv = (kind) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.csv,text/csv';
      input.onchange = async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        csvBusy.value = kind;
        csvErrors.value = { kind: '', list: [] };
        try {
          const result = await csvKinds[kind].importer(await file.text());
          if (result.errors.length) {
            csvErrors.value = { kind, list: result.errors };
            toast(`Nothing imported: fix the ${result.errors.length} problem(s) listed below`, 'error');
          } else {
            toast(`${csvKinds[kind].label}: ${result.created} added, ${result.updated} updated`, 'success');
          }
        } catch (e) {
          toast('Import failed: ' + e.message, 'error');
        } finally {
          csvBusy.value = '';
        }
      };
      input.click();
    };

    const doReset = async () => {
      try {
        await resetAllData();
        showResetConfirm.value = false;
        toast('All data reset', 'success');
        setTimeout(() => location.reload(), 500);
      } catch (e) {
        toast('Reset failed: ' + e.message, 'error');
      }
    };

    // --- Bank accounts: one per bank, at least one. Saved as soon as they change ---
    const bankAccounts = ref([]);
    const accountUsage = ref({});
    const newAccount = ref({ bank_name: '', label: '', currency: 'EUR' });
    const loadBankAccounts = async () => {
      try {
        bankAccounts.value = await query('SELECT * FROM bank_accounts ORDER BY sort_order, id');
        const used = await query(`SELECT account_id AS id, COUNT(*) AS n FROM (
          SELECT account_id FROM bank_balances UNION ALL SELECT account_id FROM statement_imports) GROUP BY account_id`);
        accountUsage.value = Object.fromEntries(used.map(u => [u.id, u.n]));
        newAccount.value.currency = settings.value?.currency || 'EUR';
      } catch { bankAccounts.value = []; }
    };
    const currencyOptions = CURRENCIES.map(c => ({ value: c, label: c }));
    const addAccount = async () => {
      const a = newAccount.value;
      if (!a.bank_name.trim()) return;
      try {
        const order = Math.max(0, ...bankAccounts.value.map(x => x.sort_order || 0)) + 1;
        await execute('INSERT INTO bank_accounts (bank_name, label, currency, sort_order) VALUES (?,?,?,?)', [a.bank_name.trim(), a.label.trim() || null, a.currency, order]);
        newAccount.value = { bank_name: '', label: '', currency: settings.value?.currency || 'EUR' };
        await loadBankAccounts();
        toast('Account added', 'success');
        flashSaved('bank');
      } catch (e) { toast('Add failed: ' + e.message, 'error'); }
    };
    const updateAccount = async (acc, field, value) => {
      try {
        await execute(`UPDATE bank_accounts SET ${field} = ? WHERE id = ?`, [value || null, acc.id]);
        await loadBankAccounts();
        toast('Saved', 'success');
        flashSaved('bank');
      } catch (e) { toast('Save failed: ' + e.message, 'error'); }
    };
    // --- "Last closed month of Actuals": after the 5th, last month should be closed ---
    const closeWarning = computed(() => {
      if (!settings.value || new Date().getDate() <= 5) return '';
      const last = prevMonth(currentMonth());
      const at = savedValues('company')?.actuals_through;
      return at && at >= last ? '' : `${monthLabelFull(last)} is not closed yet: import its bank statements for every account, then set this to ${monthLabelFull(last)}.`;
    });

    // --- Subscription platforms: settlement rules and fees (saved with Save), sync status (subscriptions.js) ---
    const platformForm = ref(payoutSettings(null));
    const platformHealth = ref(null); // { paddle, hotmart, airwallex }: set up in the relay, null until known
    const platformCounts = ref({});
    const platformSyncing = ref(false);
    const loadPlatforms = async () => {
      platformCounts.value = await cacheSummary().catch(() => ({}));
      try {
        const base = (settings.value?.assistant_relay_url || DEFAULT_RELAY_URL).replace(/\/+$/, '');
        const h = await (await fetch(base + '/health')).json();
        platformHealth.value = h.subscriptions || { paddle: false, hotmart: false, airwallex: false };
      } catch { platformHealth.value = null; }
    };
    const platformState = computed(() => syncState(settings.value).platforms || {});
    const syncPlatforms = async () => {
      platformSyncing.value = true;
      try {
        const result = await syncSubscriptions();
        settings.value.subs_sync = (await getSettings())?.subs_sync ?? settings.value.subs_sync;
        await loadPlatforms();
        await reloadAppSettings();
        const failed = Object.entries(result).filter(([, r]) => r.error).map(([p]) => PLATFORM_LABELS[p]);
        toast(failed.length ? `Sync failed for ${failed.join(', ')}` : 'Subscriptions synced', failed.length ? 'error' : 'success');
      } catch (e) {
        toast('Sync failed: ' + e.message, 'error');
      } finally {
        platformSyncing.value = false;
      }
    };
    // Diagnosis: what a platform's API returns, without values, to copy into a support request
    const diagnosis = ref({}); // platform -> { loading, text, error }
    const diagnose = async p => {
      diagnosis.value = { ...diagnosis.value, [p]: { loading: true } };
      try {
        const d = await diagnosePlatform(p);
        diagnosis.value = { ...diagnosis.value, [p]: { text: JSON.stringify(d, null, 2) } };
      } catch (e) {
        diagnosis.value = { ...diagnosis.value, [p]: { error: e.message } };
      }
    };
    const copyDiagnosis = async p => {
      try { await navigator.clipboard.writeText(diagnosis.value[p].text); toast('Copied', 'success'); }
      catch { toast('Copy failed; select the text and copy it by hand', 'error'); }
    };
    // TEMPORARY: add the Airwallex subscriptions to ProfitWell once (remove with the next PR)
    const pwRows = ref(null);   // preview, then results: [{ id, email, plan, interval, currency, value, start, existing, problems, result?, error? }]
    const pwBusy = ref('');     // 'preview' | 'add'
    const pwError = ref('');
    const pwReady = computed(() => (pwRows.value || []).filter(r => !r.problems?.length && !r.result));
    const pwRun = async kind => {
      if (kind === 'profitwell_add' && !confirm(`Add ${pwReady.value.length} Airwallex subscription${pwReady.value.length === 1 ? '' : 's'} to ProfitWell? This can't be undone from Vintana.`)) return;
      pwBusy.value = kind === 'profitwell_add' ? 'add' : 'preview';
      pwError.value = '';
      try { pwRows.value = await airwallexToProfitwell(kind); }
      catch (e) { pwError.value = e.message; }
      finally { pwBusy.value = ''; }
    };
    const pwAmount = (cents, cur) => `${(cents / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${String(cur || '').toUpperCase()}`;
    // What ProfitWell records, per month or year; the charge itself when it was converted
    const pwMoney = r => (r.value === null || r.value === undefined ? '' : `${pwAmount(r.value, r.currency)} / ${r.interval === 'year' ? 'yr' : 'mo'}`);
    const pwCharge = r => (r.charge && r.charge.amount !== r.value ? `charged ${pwAmount(r.charge.amount, r.currency)} every ${r.charge.cycle.toLowerCase()}` : '');
    const pwDay = iso => (iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
    const skippedText = st => Object.entries(st?.skipped || {}).map(([why, n]) => `${n} ${why}`).join('; ');
    const fmtDay = iso => new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    const fmtDayLong = iso => new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
    // "The Dec 23 settlement covers the sales charged from Nov 8 to Dec 7", from the values being edited
    const windowHelp = p => {
      const cfg = payoutSettings({ [p]: platformForm.value[p] })[p];
      if (cfg.mode === 'each') {
        const d = describeWindow(cfg, localToday());
        return `A sale charged today (${fmtDay(d.from)}) is paid on ${fmtDay(d.nominal)}${d.arrival !== d.nominal ? ', which is not a business day, so it arrives on ' + fmtDayLong(d.arrival) : ''}.`;
      }
      const d = describeWindow(cfg, localToday());
      const moved = d.arrival !== d.nominal ? ` It falls on a weekend or a Singapore public holiday, so it arrives on ${fmtDayLong(d.arrival)}.` : '';
      return `The next settlement, on ${fmtDay(d.nominal)}, covers the sales charged from ${fmtDay(d.from)} to ${fmtDay(d.to)}. Each settlement covers about a month of sales; the exact days shift slightly with the length of the month.${moved}`;
    };
    const platformsSummary = computed(() => {
      const st = platformState.value;
      const on = PLATFORMS.filter(p => st[p]?.configured);
      if (!on.length) return 'Paddle, Hotmart and Airwallex: settlement rules, fees and sync';
      const at = syncState(settings.value).at;
      const errors = on.filter(p => st[p]?.error);
      return [on.map(p => PLATFORM_LABELS[p]).join(', '), at ? `Synced ${new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}` : 'Never synced',
        errors.length ? `Sync failed: ${errors.map(p => PLATFORM_LABELS[p]).join(', ')}` : ''].filter(Boolean).join(' · ');
    });

    // --- Live balances (Wise, Airwallex through the relay; cached for a day) ---
    const liveRows = ref([]);
    const liveConfigured = ref(null); // { wise, airwallex } from the relay's /health, null until known
    const liveError = ref('');
    const liveRefreshing = ref(false);
    const loadLive = async () => {
      liveRows.value = await cachedLiveBalances();
      try {
        const base = (settings.value?.assistant_relay_url || DEFAULT_RELAY_URL).replace(/\/+$/, '');
        const h = await (await fetch(base + '/health')).json();
        liveConfigured.value = { wise: !!h.wise, airwallex: !!h.airwallex };
      } catch { liveConfigured.value = null; }
    };
    const refreshLive = async () => {
      liveRefreshing.value = true;
      const { rows, error } = await loadLiveBalances(settings.value, { force: true });
      liveRows.value = rows;
      liveError.value = error || '';
      liveRefreshing.value = false;
      if (!error) toast('Balances refreshed', 'success');
    };
    const liveMatched = computed(() => matchLiveBalances(bankAccounts.value, liveRows.value));
    const liveLastFetch = computed(() => {
      const t = liveRows.value.reduce((m, r) => (!m || r.fetched_at > m ? r.fetched_at : m), null);
      return t ? new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : null;
    });
    const fmtLive = b => `${liveBalanceLabel(b)}: ${(b.amount / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    // Choices for an account: automatic (saying what it matched), each fetched balance, or none
    const liveOptions = a => [
      { value: '', label: a.live_source ? 'Automatic' : `Automatic${liveMatched.value[a.id] ? ': ' + fmtLive(liveMatched.value[a.id]) : ' (no match)'}` },
      ...liveRows.value.map(b => ({ value: `${b.source}:${b.ref}`, label: fmtLive(b) })),
      { value: 'none', label: 'None (use statements only)' },
    ];
    const liveDisplay = a => {
      if (a.live_source === 'none') return 'Live balance: none';
      const b = liveMatched.value[a.id];
      return b ? 'Live: ' + fmtLive(b) : a.live_source ? 'Live: chosen balance not fetched yet' : 'Live balance: none matched';
    };

    const deleteAccount = async (acc) => {
      if (bankAccounts.value.length <= 1) return;
      try {
        await execute('DELETE FROM bank_accounts WHERE id = ?', [acc.id]);
        await loadBankAccounts();
        toast('Account removed', 'success');
        flashSaved('bank');
      } catch (e) { toast('Delete failed: ' + e.message, 'error'); }
    };

    // --- Expense sub-categories: saved as soon as they change ---
    const expCategories = ref([]);
    const subcategories = ref([]);
    const subUsage = ref({});
    const newSub = ref({ name: '', category_id: null });
    const loadSubcategories = async () => {
      try {
        const l = await loadCategoryLookups();
        expCategories.value = l.categories;
        subcategories.value = l.subcategories;
        newSub.value.category_id ??= l.categories[0]?.id ?? null;
        const usage = await query('SELECT subcategory_id AS id, COUNT(*) AS n FROM expense_items WHERE subcategory_id IS NOT NULL GROUP BY subcategory_id');
        subUsage.value = Object.fromEntries(usage.map(u => [u.id, u.n]));
      } catch { /* sub-categories not set up on this database yet */ }
    };
    const expCategoryOptions = computed(() => categoryOptions(expCategories.value));
    const subsOf = catId => subcategories.value.filter(sc => sc.category_id === catId);
    const addSubcategory = async () => {
      const name = newSub.value.name.trim();
      if (!name || !newSub.value.category_id) return;
      try {
        const max = Math.max(0, ...subsOf(newSub.value.category_id).map(sc => sc.sort_order || 0));
        await execute('INSERT INTO expense_subcategories (category_id, name, sort_order) VALUES (?, ?, ?)', [newSub.value.category_id, name, max + 1]);
        newSub.value.name = '';
        await loadSubcategories();
        toast('Sub-category added', 'success');
        flashSaved('subcategories');
      } catch (e) {
        toast(/UNIQUE/.test(e.message) ? 'That sub-category already exists in this category' : 'Add failed: ' + e.message, 'error');
      }
    };
    const updateSubcategory = async (sc, field, value) => {
      try {
        if (field === 'category_id') {
          // Expenses using it move along, so they never point to a sub-category of another category
          await batch([
            { sql: 'UPDATE expense_subcategories SET category_id = ? WHERE id = ?', args: [Number(value), sc.id] },
            { sql: 'UPDATE expense_items SET category_id = ? WHERE subcategory_id = ?', args: [Number(value), sc.id] },
          ]);
        } else {
          await execute('UPDATE expense_subcategories SET name = ? WHERE id = ?', [value, sc.id]);
        }
        await loadSubcategories();
        toast('Saved', 'success');
        flashSaved('subcategories');
      } catch (e) {
        toast(/UNIQUE/.test(e.message) ? 'That sub-category already exists in this category' : 'Save failed: ' + e.message, 'error');
      }
    };
    const deleteSubcategory = async (sc) => {
      const n = subUsage.value[sc.id] || 0;
      if (!window.confirm(`Delete "${sc.name}"?` + (n ? ` ${n} expense${n > 1 ? 's' : ''} will keep their category and have no sub-category.` : ''))) return;
      try {
        await execute('UPDATE expense_items SET subcategory_id = NULL WHERE subcategory_id = ?', [sc.id]);
        await execute('DELETE FROM expense_subcategories WHERE id = ?', [sc.id]);
        await loadSubcategories();
        toast('Sub-category deleted', 'success');
        flashSaved('subcategories');
      } catch (e) { toast('Delete failed: ' + e.message, 'error'); }
    };

    // --- Assistant provider and model. The model list comes from the provider itself, only when asked for ---
    const modelField = computed(() => settings.value?.assistant_provider === 'openai' ? 'assistant_openai_model' : 'assistant_model');
    const currentModel = computed(() => settings.value?.[modelField.value] || '');
    const picker = ref({ open: false, loading: false, error: '', models: [], filter: '', provider: '' });
    const providerHealth = ref(null);   // what the relay reports it has keys for
    const healthError = ref('');

    const loadHealth = async () => {
      healthError.value = '';
      try { providerHealth.value = await relayHealth(settings.value?.assistant_relay_url); }
      catch (e) { providerHealth.value = null; healthError.value = e.message; }
    };
    const providerReady = computed(() => {
      const h = providerHealth.value;
      if (!h) return null; // unknown
      return settings.value?.assistant_provider === 'openai' ? !!h.openai?.configured : !!h.claude;
    });

    const setProvider = (id) => {
      if (settings.value.assistant_provider === id) return;
      settings.value.assistant_provider = id;
      picker.value = { open: false, loading: false, error: '', models: [], filter: '', provider: '' };
    };
    const openPicker = async () => {
      const provider = settings.value.assistant_provider;
      picker.value = { open: true, loading: true, error: '', models: [], filter: '', provider };
      try {
        const models = await fetchModels({ relayUrl: settings.value.assistant_relay_url, token: getCredentials().token, provider });
        if (picker.value.provider === provider) picker.value.models = models;
      } catch (e) {
        if (picker.value.provider === provider) picker.value.error = e.message;
      } finally {
        if (picker.value.provider === provider) picker.value.loading = false;
      }
    };
    const closePicker = () => { picker.value.open = false; };
    const pickModel = (id) => {
      settings.value[modelField.value] = id;
      picker.value.open = false;
    };
    const filteredModels = computed(() => {
      const f = picker.value.filter.trim().toLowerCase();
      return f ? picker.value.models.filter(m => m.id.toLowerCase().includes(f) || m.name.toLowerCase().includes(f)) : picker.value.models;
    });
    // Only known once the list has been fetched: the chosen model is no longer offered
    const modelMissing = computed(() => picker.value.provider === settings.value?.assistant_provider && !picker.value.loading
      && !picker.value.error && picker.value.models.length > 0 && !!currentModel.value
      && !picker.value.models.some(m => m.id === currentModel.value));
    const currentModelName = computed(() => picker.value.models.find(m => m.id === currentModel.value)?.name || '');

    // Fingerprint of this browser's database token, for the relay secrets. Only computed when asked for.
    const tokenHash = ref('');
    const showTokenHash = async () => {
      try { tokenHash.value = await sha256Hex(getCredentials().token); }
      catch (e) { toast('Could not compute the fingerprint: ' + e.message, 'error'); }
    };
    const copyTokenHash = async () => {
      try { await navigator.clipboard.writeText(tokenHash.value); toast('Fingerprint copied', 'success'); }
      catch { toast('Copy failed; select the text and copy it by hand', 'error'); }
    };

    const disconnect = () => {
      clearCredentials();
      router.push('/login');
    };

    return {
      settings, loading, saving, months, categories,
      isDirty, dirtySection, discard, saveSection, leaveDialog, answerLeave,
      openSection, toggleSection, justSaved, summaries, productsSaved,
      deptEntries, addDeptEntry, removeDeptEntry,
      exportData, importData,
      csvKinds, csvBusy, csvErrors, exportCsv, importCsv,
      showResetConfirm, doReset, disconnect,
      CURRENCIES, PROVIDERS, tokenHash,
      currentModel, currentModelName, picker, providerHealth, healthError, providerReady, setProvider,
      openPicker, closePicker, pickModel, filteredModels, modelMissing,
      bankAccounts, accountUsage, newAccount, currencyOptions, addAccount, updateAccount, deleteAccount,
      liveRows, liveConfigured, liveError, liveRefreshing, refreshLive, liveLastFetch, liveOptions, liveDisplay, LIVE_SOURCES, showTokenHash, copyTokenHash,
      expCategories, subcategories, subUsage, newSub, expCategoryOptions, subsOf, closeWarning,
      PLATFORMS, PLATFORM_LABELS, platformForm, platformHealth, platformCounts, platformState, platformSyncing, syncPlatforms, windowHelp,
      diagnosis, diagnose, copyDiagnosis, skippedText, pwRows, pwBusy, pwError, pwReady, pwRun, pwMoney, pwCharge, pwDay,
      addSubcategory, updateSubcategory, deleteSubcategory,
    };
  },
  template: `
    <div class="max-w-3xl mx-auto">
      <h1 class="text-2xl font-bold text-gray-900 mb-6">Settings</h1>

      <div v-if="loading" class="text-gray-400 py-12 text-center">Loading...</div>

      <div v-else-if="settings" class="space-y-4">
        <p class="text-sm text-gray-500">Open a section to see or change its settings.</p>

        <settings-section id="company" title="Company" :summary="summaries.company" :open="openSection === 'company'" :dirty="isDirty('company')" @toggle="toggleSection('company')">
          <div class="grid grid-cols-2 gap-4">
            <div>
              <label class="block text-sm font-medium text-gray-700 mb-1">Company Name</label>
              <input v-model="settings.company_name" type="text" class="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
            </div>
            <div>
              <label class="block text-sm font-medium text-gray-700 mb-1">Fiscal Year Start</label>
              <select v-model.number="settings.fiscal_year_start" class="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500">
                <option v-for="(m, i) in months" :value="i + 1">{{ m }}</option>
              </select>
            </div>
            <div>
              <label for="reporting-currency" class="block text-sm font-medium text-gray-700 mb-1">Reporting Currency</label>
              <select id="reporting-currency" v-model="settings.currency" class="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500">
                <option v-for="c in CURRENCIES" :key="c" :value="c">{{ c }}</option>
              </select>
              <p class="text-xs text-gray-400 mt-1">Bank accounts in other currencies are converted into it. Changing it relabels existing amounts; it does not convert them.</p>
            </div>
            <div>
              <label class="block text-sm font-medium text-gray-700 mb-1">Last closed month of Actuals</label>
              <month-picker v-model="settings.actuals_through" block clearable placeholder="Not set" aria-label="Last closed month of Actuals"/>
              <p class="text-xs text-gray-400 mt-1">Months after this one are forecasts. Close a month once the bank statements of every account are imported for it: its real figures then replace the plan, and the expected settlements start after it.</p>
              <p v-if="closeWarning" class="text-xs text-amber-700 mt-1">{{ closeWarning }}</p>
            </div>
            <div>
              <label for="pay-day" class="block text-sm font-medium text-gray-700 mb-1">Payroll Pay Day</label>
              <select id="pay-day" v-model="settings.payroll_pay_day" class="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500">
                <option :value="null">Last day of the month</option>
                <option v-for="d in 28" :key="d" :value="d">Day {{ d }} of the month</option>
              </select>
              <p class="text-xs text-gray-400 mt-1">Used to date salaries on the Cash Calendar.</p>
            </div>
          </div>
          <save-bar :dirty="isDirty('company')" :saving="saving === 'company'" @save="saveSection('company')" @discard="discard('company')"></save-bar>
        </settings-section>

        <settings-section id="products" title="Products (ProfitWell)" :summary="summaries.products" :open="openSection === 'products'" :saved="justSaved === 'products'" @toggle="toggleSection('products')">
          <products-settings @saved="productsSaved"></products-settings>
        </settings-section>

        <settings-section id="platforms" title="Subscription platforms" :summary="summaries.platforms" :open="openSection === 'platforms'" :dirty="isDirty('platforms')" @toggle="toggleSection('platforms')">
          <p class="text-sm text-gray-500 mb-4">
            Vintana reads the active subscriptions and recent sales of Paddle, Hotmart and Airwallex once a day, then projects when each
            platform pays OneTake: the Cash Calendar, the runway and the Cash Flow forecast use these settlements. Amounts exclude VAT.
            Churn rates are set per scenario on the Cash Flow page.
          </p>
          <div class="flex items-center justify-between gap-3 flex-wrap rounded-lg border border-gray-100 bg-gray-50 px-3 py-3 text-sm mb-6">
            <div class="space-y-1">
              <div v-for="p in PLATFORMS" :key="p" class="text-xs text-gray-600">
                <span class="font-medium text-gray-900">{{ PLATFORM_LABELS[p] + ': ' }}</span>
                <template v-if="platformHealth && !platformHealth[p]"> not set up in the relay</template>
                <template v-else-if="platformState[p] && platformState[p].configured">
                  {{ (platformCounts[p] || {}).subs || 0 }} active subscriptions ({{ (platformCounts[p] || {}).priced || 0 }} with a known amount),
                  {{ (platformCounts[p] || {}).charges || 0 }} recent sales<template v-if="platformState[p].at">, synced {{ new Date(platformState[p].at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) }}</template>
                </template>
                <template v-else> not synced yet</template>
                <span v-if="platformState[p] && platformState[p].received !== undefined" class="block text-gray-500">
                  Last sync received {{ platformState[p].received }} subscription{{ platformState[p].received === 1 ? '' : 's' }}<template v-if="platformState[p].chargesReceived !== undefined"> and {{ platformState[p].chargesReceived }} new sale{{ platformState[p].chargesReceived === 1 ? '' : 's' }}</template>.<template v-if="skippedText(platformState[p])"> Not projected: {{ skippedText(platformState[p]) }}.</template>
                </span>
                <span v-if="platformState[p] && platformState[p].error" class="block text-red-600">Last sync failed: {{ platformState[p].error }}</span>
                <span v-if="!platformHealth || platformHealth[p]" class="block">
                  <button type="button" @click="diagnose(p)" :disabled="diagnosis[p] && diagnosis[p].loading" class="text-indigo-600 hover:text-indigo-800 disabled:opacity-50">{{ diagnosis[p] && diagnosis[p].loading ? 'Checking...' : 'Diagnose' }}</button>
                  <span class="text-gray-400"> shows what {{ PLATFORM_LABELS[p] }} returns: field names, types and statuses, no customer data or amounts.</span>
                </span>
                <span v-if="diagnosis[p] && diagnosis[p].error" class="block text-red-600">{{ diagnosis[p].error }}</span>
                <span v-if="diagnosis[p] && diagnosis[p].text" class="block mt-1">
                  <pre class="max-h-64 overflow-auto rounded border border-gray-200 bg-white p-2 text-[11px] leading-4 text-gray-700 whitespace-pre">{{ diagnosis[p].text }}</pre>
                  <button type="button" @click="copyDiagnosis(p)" class="mt-1 text-indigo-600 hover:text-indigo-800">Copy</button>
                  <button type="button" @click="diagnosis = { ...diagnosis, [p]: null }" class="mt-1 ml-3 text-gray-500 hover:text-gray-800">Hide</button>
                </span>
              </div>
            </div>
            <button @click="syncPlatforms" :disabled="platformSyncing" class="px-3 py-1.5 text-xs rounded-md bg-white border border-gray-200 hover:bg-gray-100 disabled:opacity-50">{{ platformSyncing ? 'Syncing... (the first sync can take a few minutes)' : 'Sync now' }}</button>
          </div>
          <!-- TEMPORARY: one-off, remove with the next PR -->
          <div class="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-3 text-sm text-indigo-950 mb-6">
            <p class="font-medium">Add the Airwallex subscriptions to ProfitWell</p>
            <p class="text-xs mt-1">One-off: Airwallex has no ProfitWell integration. Each subscription is added with the customer's email as its key, the price name as its plan and its first payment as its start date. An email ProfitWell already has gets the subscription added to that customer. Check the preview before sending. Needs the read-write database token.</p>
            <div class="flex gap-2 mt-2 flex-wrap">
              <button type="button" @click="pwRun('profitwell_preview')" :disabled="!!pwBusy" class="px-3 py-1.5 text-xs rounded-md bg-white border border-indigo-300 hover:bg-indigo-100 disabled:opacity-50">{{ pwBusy === 'preview' ? 'Reading Airwallex and ProfitWell...' : 'Preview' }}</button>
              <button v-if="pwRows && pwReady.length" type="button" @click="pwRun('profitwell_add')" :disabled="!!pwBusy" class="px-3 py-1.5 text-xs rounded-md bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">{{ pwBusy === 'add' ? 'Adding...' : 'Add ' + pwReady.length + ' to ProfitWell' }}</button>
            </div>
            <p v-if="pwError" class="text-xs text-red-600 mt-2">{{ pwError }}</p>
            <div v-if="pwRows" class="mt-3 overflow-x-auto">
              <table class="w-full text-xs bg-white rounded border border-indigo-100">
                <thead>
                  <tr class="text-left text-gray-500 border-b border-gray-100">
                    <th class="px-2 py-1.5 font-medium">Email</th><th class="px-2 py-1.5 font-medium">Plan (price name)</th><th class="px-2 py-1.5 font-medium">Interval</th>
                    <th class="px-2 py-1.5 font-medium text-right">Amount</th><th class="px-2 py-1.5 font-medium">Start</th><th class="px-2 py-1.5 font-medium">In ProfitWell</th><th class="px-2 py-1.5 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="r in pwRows" :key="r.id" class="border-b border-gray-50 align-top">
                    <td class="px-2 py-1.5">{{ r.email }}</td>
                    <td class="px-2 py-1.5">{{ r.plan }}</td>
                    <td class="px-2 py-1.5">{{ r.interval }}</td>
                    <td class="px-2 py-1.5 text-right whitespace-nowrap">{{ pwMoney(r) }}<div v-if="pwCharge(r)" class="text-gray-400">{{ pwCharge(r) }}</div></td>
                    <td class="px-2 py-1.5 whitespace-nowrap">{{ pwDay(r.start) }}</td>
                    <td class="px-2 py-1.5">{{ r.existing && r.existing.found ? 'Existing customer' : 'New customer' }}
                      <div v-if="r.existing && r.existing.found" class="text-gray-400 break-all">{{ r.existing.matched }} {{ r.existing.user_id }}<template v-if="r.existing.keys"> · fields: {{ r.existing.keys.join(', ') }}</template></div></td>
                    <td class="px-2 py-1.5">
                      <span v-if="r.result === 'added'" class="text-emerald-700">Added</span>
                      <span v-else-if="r.error" class="text-red-600 break-all">{{ r.error }}<span v-if="r.sent" class="block text-gray-500">Sent: {{ JSON.stringify(r.sent) }}</span></span>
                      <span v-else-if="r.problems && r.problems.length" class="text-amber-700">Not sent: {{ r.problems.join('; ') }}</span>
                      <span v-else class="text-gray-500">Ready</span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <p v-if="platformHealth && PLATFORMS.some(p => !platformHealth[p])" class="text-xs text-gray-500 mb-6">
            To set up a platform, add its keys to the relay secrets in the Bunny dashboard: <code>PADDLE_API_KEY</code> (Paddle);
            <code>HOTMART_CLIENT_ID</code>, <code>HOTMART_CLIENT_SECRET</code> and <code>HOTMART_BASIC</code> (Hotmart);
            <code>AIRWALLEX_CLIENT_ID</code> and <code>AIRWALLEX_API_KEY</code> (Airwallex, already used for the balances).
          </p>

          <div class="space-y-6">
            <div v-for="p in PLATFORMS" :key="p">
              <h3 class="text-sm font-semibold text-gray-900 mb-2">{{ PLATFORM_LABELS[p] }}</h3>
              <p v-if="platformForm[p].mode === 'monthly'" class="text-sm text-gray-700 leading-8">
                We receive on OneTake's bank account, on day
                <input type="number" min="1" max="31" step="1" v-model.number="platformForm[p].day" :aria-label="PLATFORM_LABELS[p] + ': day of the month of the settlement'"
                  class="w-16 mx-1 px-2 py-0.5 text-sm text-right border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
                of the month, a settlement for all the sales that were charged to customers more than
                <input type="number" min="0" max="60" step="1" v-model.number="platformForm[p].delay" :aria-label="PLATFORM_LABELS[p] + ': days between a sale and its settlement'"
                  class="w-16 mx-1 px-2 py-0.5 text-sm text-right border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
                days ago.
              </p>
              <p v-else class="text-sm text-gray-700 leading-8">
                We receive on OneTake's bank account a settlement for each sale,
                <input type="number" min="0" max="60" step="1" v-model.number="platformForm[p].delay" :aria-label="PLATFORM_LABELS[p] + ': days between a sale and its settlement'"
                  class="w-16 mx-1 px-2 py-0.5 text-sm text-right border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
                days after it was charged to the customer.
              </p>
              <p class="text-xs text-gray-400 mt-1">{{ windowHelp(p) }}</p>
              <p class="text-sm text-gray-700 leading-8 mt-2">
                {{ PLATFORM_LABELS[p] }} keeps
                <input type="number" min="0" max="100" step="0.1" v-model.number="platformForm[p].pct" :aria-label="PLATFORM_LABELS[p] + ': fee in percent'"
                  class="w-20 mx-1 px-2 py-0.5 text-sm text-right border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
                % of each sale excl. VAT, plus
                <input type="number" min="0" max="100" step="0.01" v-model.number="platformForm[p].fixed" :aria-label="PLATFORM_LABELS[p] + ': fixed fee per sale in EUR'"
                  class="w-20 mx-1 px-2 py-0.5 text-sm text-right border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
                EUR per sale.
              </p>
            </div>
          </div>
          <p class="text-xs text-gray-400 mt-4">A settlement that falls on a weekend or a Singapore public holiday arrives on the next business day; the sales it covers don't change.</p>
          <save-bar :dirty="isDirty('platforms')" :saving="saving === 'platforms'" @save="saveSection('platforms')" @discard="discard('platforms')"></save-bar>
        </settings-section>

        <settings-section v-if="bankAccounts.length" id="bank" title="Bank accounts" :summary="summaries.bank" :open="openSection === 'bank'" :saved="justSaved === 'bank'" @toggle="toggleSection('bank')">
          <p class="text-sm text-gray-500 mb-4">One account per bank. Total cash is the sum of their month-end balances, converted into the reporting currency. Changes here are saved immediately.</p>
          <div class="divide-y divide-gray-100 border border-gray-100 rounded-lg">
            <div v-for="a in bankAccounts" :key="a.id" class="flex items-center gap-3 px-3 py-2 text-sm flex-wrap">
              <div class="flex-1 min-w-[10rem]">
                <inline-edit :value="a.bank_name" @save="v => updateAccount(a, 'bank_name', v)"><span class="font-medium text-gray-900">{{ a.bank_name }}</span></inline-edit>
                <div class="text-xs text-gray-500"><inline-edit :value="a.label" placeholder="Add a label" @save="v => updateAccount(a, 'label', v)"/></div>
              </div>
              <inline-edit :value="a.currency" :options="currencyOptions" @save="v => updateAccount(a, 'currency', v)"
                :disabled="!!accountUsage[a.id]" disabled-title="This account already has balances or statements in this currency"/>
              <span class="text-xs text-gray-400 whitespace-nowrap">{{ accountUsage[a.id] ? accountUsage[a.id] + ' balance' + (accountUsage[a.id] > 1 ? 's' : '') + ' or statements' : 'No data yet' }}</span>
              <span class="text-xs text-gray-500 basis-full sm:basis-auto">
                <inline-edit :value="a.live_source || ''" :options="liveOptions(a)" :display="liveDisplay(a)" @save="v => updateAccount(a, 'live_source', v)"/>
              </span>
              <button v-if="bankAccounts.length > 1 && !accountUsage[a.id]" @click="deleteAccount(a)" class="text-gray-400 hover:text-red-500" :aria-label="'Remove ' + a.bank_name" title="Remove">
                <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>
              </button>
            </div>
          </div>
          <div class="mt-4 rounded-lg border border-gray-100 bg-gray-50 px-3 py-3 text-sm">
            <div class="flex items-center justify-between gap-3 flex-wrap">
              <div>
                <div class="font-medium text-gray-900">Live balances</div>
                <div class="text-xs text-gray-500">
                  <template v-if="liveConfigured">
                    <span v-for="(label, s) in LIVE_SOURCES" :key="s" class="mr-3">{{ label }}: {{ liveConfigured[s] ? 'connected' : 'not set up' }}</span>
                  </template>
                  <span>{{ liveLastFetch ? 'Last refreshed ' + liveLastFetch : 'Never refreshed' }}. Refreshed automatically once a day.</span>
                </div>
              </div>
              <button @click="refreshLive" :disabled="liveRefreshing" class="px-3 py-1.5 text-xs rounded-md bg-white border border-gray-200 hover:bg-gray-100 disabled:opacity-50">{{ liveRefreshing ? 'Refreshing...' : 'Refresh now' }}</button>
            </div>
            <p v-if="liveError" class="text-xs text-red-600 mt-2">{{ liveError }}</p>
            <p class="text-xs text-gray-500 mt-2">Today's balances from Wise and Airwallex replace the last month-end balance for cash and runway (homepage, Cash Flow). An account whose bank name contains "Wise" or "Airwallex" is matched by currency; click "Live" under an account to choose another balance or none. To connect them, add these secrets to the relay (Bunny): <code>WISE_API_TOKEN</code> (a read-only API token from Wise), and <code>AIRWALLEX_CLIENT_ID</code> with <code>AIRWALLEX_API_KEY</code> (a key restricted to reading balances).</p>
          </div>
          <form @submit.prevent="addAccount" class="flex items-center gap-3 mt-4 flex-wrap">
            <input v-model="newAccount.bank_name" placeholder="Bank (e.g. DBS)" aria-label="Bank name" class="flex-1 min-w-[8rem] px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
            <input v-model="newAccount.label" placeholder="Label (optional)" aria-label="Account label" class="flex-1 min-w-[8rem] px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
            <select v-model="newAccount.currency" aria-label="Account currency" class="px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500">
              <option v-for="c in CURRENCIES" :key="c" :value="c">{{ c }}</option>
            </select>
            <button type="submit" :disabled="!newAccount.bank_name.trim()" class="px-4 py-2 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-40">Add account</button>
          </form>
        </settings-section>

        <settings-section v-if="expCategories.length && (subcategories.length || newSub.category_id)" id="subcategories" title="Expense sub-categories" :summary="summaries.subcategories" :open="openSection === 'subcategories'" :saved="justSaved === 'subcategories'" @toggle="toggleSection('subcategories')">
          <p class="text-sm text-gray-500 mb-4">Group expenses inside each P&L category. Changes here are saved immediately. Click a name or a category to change it.</p>
          <div class="space-y-5">
            <div v-for="c in expCategories" :key="c.id">
              <div class="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">{{ c.name }}</div>
              <div class="divide-y divide-gray-100 border border-gray-100 rounded-lg">
                <div v-for="sc in subsOf(c.id)" :key="sc.id" class="flex items-center gap-3 px-3 py-1.5 text-sm">
                  <div class="flex-1 min-w-0"><inline-edit :value="sc.name" @save="v => updateSubcategory(sc, 'name', v)"/></div>
                  <span class="text-xs text-gray-400 whitespace-nowrap">{{ subUsage[sc.id] || 0 }} expense{{ (subUsage[sc.id] || 0) !== 1 ? 's' : '' }}</span>
                  <inline-edit :value="sc.category_id" :options="expCategoryOptions" display="Move" @save="v => updateSubcategory(sc, 'category_id', v)"/>
                  <button @click="deleteSubcategory(sc)" class="text-gray-400 hover:text-red-500" :aria-label="'Delete ' + sc.name" title="Delete"><svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg></button>
                </div>
                <div v-if="!subsOf(c.id).length" class="px-3 py-1.5 text-sm text-gray-400">None yet</div>
              </div>
            </div>
          </div>
          <form @submit.prevent="addSubcategory" class="flex items-center gap-3 mt-5">
            <input v-model="newSub.name" placeholder="New sub-category" aria-label="New sub-category name" class="flex-1 px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
            <select v-model.number="newSub.category_id" aria-label="Category" class="flex-1 px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500">
              <option v-for="c in expCategories" :key="c.id" :value="c.id">{{ c.name }}</option>
            </select>
            <button type="submit" :disabled="!newSub.name.trim()" class="px-4 py-2 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-40">Add</button>
          </form>
        </settings-section>

        <settings-section id="mapping" title="Department → P&L mapping" :summary="summaries.mapping" :open="openSection === 'mapping'" :dirty="isDirty('mapping')" @toggle="toggleSection('mapping')">
          <div class="flex items-center justify-between gap-4 mb-4">
            <p class="text-sm text-gray-500">Which P&L category each department's payroll goes into.</p>
            <button @click="addDeptEntry" class="text-sm text-indigo-600 hover:text-indigo-700 whitespace-nowrap">+ Add</button>
          </div>
          <div class="space-y-2">
            <div v-for="(entry, idx) in deptEntries" :key="idx" class="flex items-center gap-3">
              <input v-model="entry.dept" placeholder="Department name" class="flex-1 px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
              <i data-lucide="arrow-right" class="w-4 h-4 text-gray-400 flex-shrink-0"></i>
              <select v-model="entry.cat" class="flex-1 px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500">
                <option v-for="c in categories" :value="c">{{ c }}</option>
              </select>
              <button @click="removeDeptEntry(idx)" class="text-gray-400 hover:text-red-500"><i data-lucide="x" class="w-4 h-4"></i></button>
            </div>
          </div>
          <save-bar :dirty="isDirty('mapping')" :saving="saving === 'mapping'" @save="saveSection('mapping')" @discard="discard('mapping')"></save-bar>
        </settings-section>

        <settings-section id="assistant" title="Assistant" :summary="summaries.assistant" :open="openSection === 'assistant'" :dirty="isDirty('assistant')" @toggle="toggleSection('assistant')">
          <p class="text-sm text-gray-500 mb-4">The Ask button on every page sends what the page shows, the description below and this month's cash, burn and revenue to the chosen model through the relay. Bank statements are read by the same model.</p>
          <div class="space-y-4">
            <div>
              <label for="company-context" class="block text-sm font-medium text-gray-700 mb-1">About the company</label>
              <textarea id="company-context" v-model="settings.company_context" rows="6"
                placeholder="What the company sells, to whom, stage and funding, team, goals for this year, anything the assistant should keep in mind..."
                class="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"></textarea>
            </div>

            <div>
              <div id="provider-label" class="text-sm font-medium text-gray-700 mb-1">Provider</div>
              <div role="radiogroup" aria-labelledby="provider-label" class="inline-flex rounded-lg border border-gray-200 p-0.5 bg-gray-50">
                <button v-for="p in PROVIDERS" :key="p.id" type="button" role="radio" :aria-checked="settings.assistant_provider === p.id" @click="setProvider(p.id)"
                  :class="['px-3 py-1.5 text-sm rounded-md transition-colors', settings.assistant_provider === p.id ? 'bg-white shadow-sm text-gray-900 font-medium' : 'text-gray-500 hover:text-gray-800']">{{ p.label }}</button>
              </div>
              <p v-if="settings.assistant_provider === 'openai' && providerHealth?.openai?.host" class="text-xs text-gray-500 mt-1.5">Endpoint: <span class="font-mono">{{ providerHealth.openai.host }}</span> (set in the relay secrets)</p>
              <p v-if="providerReady === false" class="text-xs text-amber-700 mt-1.5">
                <template v-if="settings.assistant_provider === 'openai'">Not set up yet: add <code>OPENAI_COMPAT_BASE_URL</code> and <code>OPENAI_COMPAT_API_KEY</code> to the relay secrets in the Bunny dashboard.</template>
                <template v-else>Not set up yet: add <code>ANTHROPIC_API_KEY</code> to the relay secrets in the Bunny dashboard.</template>
              </p>
              <p v-if="healthError" class="text-xs text-red-600 mt-1.5">Could not check the relay: {{ healthError }}</p>
            </div>

            <div>
              <div class="text-sm font-medium text-gray-700 mb-1">Model</div>
              <div class="flex items-center gap-3 flex-wrap">
                <span v-if="currentModel" class="font-mono text-sm text-gray-900 break-all">{{ currentModel }}</span>
                <span v-else class="text-sm text-amber-700">No model chosen yet</span>
                <span v-if="currentModelName && currentModelName !== currentModel" class="text-sm text-gray-500">{{ currentModelName }}</span>
                <button v-if="!picker.open" type="button" @click="openPicker" class="px-3 py-1.5 text-sm border border-gray-200 rounded-lg hover:bg-gray-50">Change model</button>
              </div>
              <p v-if="modelMissing" class="text-xs text-amber-700 mt-1">No longer offered by the provider. Pick another model.</p>
              <div v-if="picker.open" class="mt-3 border border-gray-200 rounded-lg">
                <div class="flex items-center gap-2 p-2 border-b border-gray-100">
                  <input v-model="picker.filter" type="search" placeholder="Filter models" aria-label="Filter models" :disabled="picker.loading || !!picker.error"
                    class="flex-1 px-3 py-1.5 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
                  <button type="button" @click="closePicker" class="px-3 py-1.5 text-sm text-gray-500 hover:text-gray-900">Cancel</button>
                </div>
                <div v-if="picker.loading" class="flex items-center gap-2 px-3 py-4 text-sm text-gray-500">
                  <span class="inline-block w-2 h-2 rounded-full bg-indigo-400 animate-pulse"></span> Getting the list of models from the provider...
                </div>
                <div v-else-if="picker.error" class="px-3 py-3 text-sm">
                  <p class="text-red-600">{{ picker.error }}</p>
                  <button type="button" @click="openPicker" class="mt-2 px-3 py-1.5 text-sm border border-gray-200 rounded-lg hover:bg-gray-50">Retry</button>
                </div>
                <ul v-else role="listbox" aria-label="Models" class="max-h-64 overflow-y-auto py-1">
                  <li v-for="m in filteredModels" :key="m.id">
                    <button type="button" role="option" :aria-selected="m.id === currentModel" @click="pickModel(m.id)"
                      :class="['w-full text-left px-3 py-1.5 text-sm hover:bg-indigo-50', m.id === currentModel ? 'bg-indigo-50' : '']">
                      <span class="text-gray-900">{{ m.name }}</span>
                      <span v-if="m.name !== m.id" class="ml-2 font-mono text-xs text-gray-400">{{ m.id }}</span>
                    </button>
                  </li>
                  <li v-if="!filteredModels.length" class="px-3 py-3 text-sm text-gray-400">{{ picker.models.length ? 'No model matches this filter' : 'The provider returned no models' }}</li>
                </ul>
              </div>
            </div>

            <div>
              <label for="relay-url" class="block text-sm font-medium text-gray-700 mb-1">Relay address</label>
              <input id="relay-url" v-model="settings.assistant_relay_url" type="url" class="w-full px-3 py-2 text-sm font-mono border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
            </div>
            <div class="pt-2 border-t border-gray-100">
              <div class="text-sm font-medium text-gray-700 mb-1">Relay access</div>
              <p class="text-sm text-gray-500 mb-2">
                The relay accepts this browser if the fingerprint (SHA-256) of its database token is in the relay secrets:
                <code class="text-xs">DB_TOKEN_RW_SHA256</code> for the read-write token, <code class="text-xs">DB_TOKEN_RO_SHA256</code> for the read-only one.
              </p>
              <button v-if="!tokenHash" @click="showTokenHash" class="px-4 py-2 text-sm border border-gray-200 rounded-lg hover:bg-gray-50 transition-colors">Show my token's fingerprint</button>
              <div v-else class="flex items-center gap-2">
                <code class="flex-1 min-w-0 break-all text-xs bg-gray-50 border border-gray-200 rounded-lg px-3 py-2 select-all">{{ tokenHash }}</code>
                <button @click="copyTokenHash" class="px-3 py-2 text-sm border border-gray-200 rounded-lg hover:bg-gray-50">Copy</button>
                <button @click="tokenHash = ''" class="px-3 py-2 text-sm text-gray-500 hover:text-gray-800">Hide</button>
              </div>
            </div>
          </div>
          <save-bar :dirty="isDirty('assistant')" :saving="saving === 'assistant'" @save="saveSection('assistant')" @discard="discard('assistant')"></save-bar>
        </settings-section>

        <settings-section id="csv" title="Expenses and payroll (CSV)" :summary="summaries.csv" :open="openSection === 'csv'" @toggle="toggleSection('csv')">
          <p class="text-sm text-gray-500 mb-4">
            Rows are matched by name: existing ones are updated, new ones are added. Months use the format 2025-01.
            Quarterly and annual amounts are spread evenly over their months. Export with no data to get a template.
          </p>
          <div class="space-y-4">
            <div v-for="(kind, id) in csvKinds" :key="id" class="flex items-start justify-between gap-4">
              <div class="min-w-0">
                <div class="text-sm font-medium text-gray-900">{{ kind.label }}</div>
                <div class="text-xs text-gray-500 font-mono break-words">{{ kind.columns.join(', ') }}</div>
              </div>
              <div class="flex gap-2 flex-shrink-0">
                <button @click="importCsv(id)" :disabled="!!csvBusy" class="px-4 py-2 text-sm border border-gray-200 rounded-lg hover:bg-gray-50 transition-colors disabled:opacity-50">
                  <i data-lucide="upload" class="w-4 h-4 inline mr-1"></i> {{ csvBusy === id ? 'Working...' : 'Import CSV' }}
                </button>
                <button @click="exportCsv(id)" :disabled="!!csvBusy" class="px-4 py-2 text-sm border border-gray-200 rounded-lg hover:bg-gray-50 transition-colors disabled:opacity-50">
                  <i data-lucide="download" class="w-4 h-4 inline mr-1"></i> Export CSV
                </button>
              </div>
            </div>
          </div>
          <div v-if="csvErrors.list.length" class="mt-4 p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">
            <div class="font-medium mb-1">{{ csvKinds[csvErrors.kind].label }} file not imported:</div>
            <ul class="list-disc pl-5 space-y-0.5">
              <li v-for="err in csvErrors.list.slice(0, 20)" :key="err">{{ err }}</li>
            </ul>
            <div v-if="csvErrors.list.length > 20" class="mt-1">and {{ csvErrors.list.length - 20 }} more</div>
          </div>
        </settings-section>

        <settings-section id="data" title="Data management" :summary="summaries.data" :open="openSection === 'data'" @toggle="toggleSection('data')">
          <div class="flex gap-3">
            <button @click="exportData" class="px-4 py-2 text-sm border border-gray-200 rounded-lg hover:bg-gray-50 transition-colors">
              <i data-lucide="download" class="w-4 h-4 inline mr-1"></i> Export JSON
            </button>
            <button @click="importData" class="px-4 py-2 text-sm border border-gray-200 rounded-lg hover:bg-gray-50 transition-colors">
              <i data-lucide="upload" class="w-4 h-4 inline mr-1"></i> Import JSON
            </button>
          </div>
        </settings-section>

        <settings-section id="danger" title="Danger zone" :summary="summaries.danger" :open="openSection === 'danger'" danger @toggle="toggleSection('danger')">
          <div class="flex gap-3">
            <button @click="showResetConfirm = true" class="px-4 py-2 text-sm text-red-600 border border-red-300 rounded-lg hover:bg-red-100 transition-colors">
              Reset All Data
            </button>
            <button @click="disconnect" class="px-4 py-2 text-sm text-red-600 border border-red-300 rounded-lg hover:bg-red-100 transition-colors">
              Disconnect
            </button>
          </div>
        </settings-section>

        <div v-if="leaveDialog" class="fixed inset-0 bg-black/50 flex items-center justify-center z-50" @click.self="answerLeave('stay')">
          <div class="bg-white rounded-xl p-6 w-full max-w-lg mx-4" role="dialog" aria-modal="true" aria-labelledby="leave-title">
            <h3 id="leave-title" class="text-lg font-semibold text-gray-900 mb-2">Save your changes?</h3>
            <p class="text-sm text-gray-600 mb-6">You changed the {{ leaveDialog.title }} settings without saving them.</p>
            <div class="flex justify-end gap-3 flex-wrap">
              <button @click="answerLeave('stay')" class="px-4 py-2 text-sm border border-gray-200 rounded-lg hover:bg-gray-50">Keep editing</button>
              <button @click="answerLeave('discard')" class="px-4 py-2 text-sm text-red-600 border border-red-200 rounded-lg hover:bg-red-50">Discard changes</button>
              <button @click="answerLeave('save')" :disabled="!!saving" class="px-4 py-2 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50">{{ saving ? 'Saving...' : 'Save Settings' }}</button>
            </div>
          </div>
        </div>

        <div v-if="showResetConfirm" class="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div class="bg-white rounded-xl p-6 max-w-sm mx-4">
            <h3 class="text-lg font-semibold text-gray-900 mb-2">Confirm Reset</h3>
            <p class="text-sm text-gray-600 mb-6">This will permanently delete all data and recreate the schema. This cannot be undone.</p>
            <div class="flex justify-end gap-3">
              <button @click="showResetConfirm = false" class="px-4 py-2 text-sm border border-gray-200 rounded-lg hover:bg-gray-50">Cancel</button>
              <button @click="doReset" class="px-4 py-2 text-sm bg-red-600 text-white rounded-lg hover:bg-red-700">Reset Everything</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  `,
};
