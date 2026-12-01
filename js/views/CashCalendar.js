import { query } from '../db.js';
import { formatCents, monthLabel, monthLabelFull, currentMonth, addMonths } from '../utils.js';
import { loadScenarioEmployees } from '../payroll.js';
import {
  loadExpenseValues, computeUpcomingCharges, computePayrollCharges, horizonMonth, undatedReason, attachLineSchedules,
} from '../charges.js';
import {
  loadCategoryLookups, categoryOptions, subcategoryOptions, RECURRENCE_OPTIONS, recurrenceLabel, updateExpenseField,
} from '../expenses.js';
import { loadSubscriptionCash, payoutLine, settlementDetail } from '../subscriptions.js';
import { PLATFORMS, PLATFORM_LABELS, localToday, daysInMonth } from '../payouts.js';

const CHART_MONTHS = 12;
const PLATFORM_COLORS = { paddle: '#6366f1', hotmart: '#f59e0b', airwallex: '#10b981' };
import ExpenseModal from '../../components/ExpenseModal.js';

// Cash Calendar: what leaves the bank (expenses, payroll) and what comes in (settlements from Paddle, Hotmart and
// Airwallex, subscriptions.js) over the next days, in date order.

// 'month' = the rest of the current month; numbers are days from today
const WINDOWS = ['month', 30, 60, 90];
const windowDays = (w, now = new Date()) => w === 'month'
  ? new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate() - now.getDate()
  : w;
const readWindow = v => (v === 'month' ? v : WINDOWS.includes(Number(v)) ? Number(v) : 30);
const pref = (key, fallback) => { try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; } };
const savePref = (key, v) => { try { localStorage.setItem(key, String(v)); } catch { /* storage unavailable */ } };

export default {
  name: 'CashCalendarView',
  components: { ExpenseModal },
  setup() {
    const { ref, computed, onMounted, onBeforeUnmount, watch, inject, nextTick } = Vue;
    const router = VueRouter.useRouter();
    const scenarioId = inject('scenarioId');
    const settings = inject('settings');
    const toast = inject('toast');

    const win = ref(readWindow(pref('vintana_upcoming_days')));
    const days = computed(() => windowDays(win.value));
    const windowLabel = w => (w === 'month' ? 'This month' : `${w} days`);
    const periodLabel = computed(() => (win.value === 'month' ? 'rest of this month' : `next ${win.value} days`));
    const includePayroll = ref(pref('vintana_upcoming_payroll', '1') !== '0');
    const includePayouts = ref(pref('vintana_calendar_payouts', '1') !== '0');
    watch(win, w => savePref('vintana_upcoming_days', w));
    watch(includePayroll, v => savePref('vintana_upcoming_payroll', v ? '1' : '0'));
    watch(includePayouts, v => savePref('vintana_calendar_payouts', v ? '1' : '0'));
    const mrrVersion = inject('mrrVersion', ref(0));

    const items = ref([]);
    const values = ref({});
    const employees = ref([]);
    const categories = ref([]);
    const subcategories = ref([]);
    const loading = ref(true);
    const modalItemId = ref(null);
    const payouts = ref([]); // settlements over the longest window, as calendar lines
    const payoutsSynced = ref(true);

    const load = async () => {
      if (!scenarioId.value) return;
      if (!items.value.length) loading.value = true;
      try {
        const [rows, vals, emp, lookups, pay] = await Promise.all([
          query(`
            SELECT ei.*, ec.name AS category_name,
              (SELECT MAX(bt.date) FROM bank_transactions bt WHERE bt.expense_item_id = ei.id AND bt.kind = 'expense') AS last_charge_date
            FROM expense_items ei JOIN expense_categories ec ON ec.id = ei.category_id
            WHERE ei.visible = 1`).then(rows => attachLineSchedules(rows, scenarioId.value)),
          loadExpenseValues(scenarioId.value, currentMonth(), horizonMonth(Math.max(...WINDOWS.map(w => windowDays(w))))),
          loadScenarioEmployees(scenarioId.value),
          loadCategoryLookups(),
          // One projection for the chart's 12 months; the list uses its settlements from today
          loadSubscriptionCash(scenarioId.value, chartEnd(), settings.value).catch(e => {
            toast('Could not compute the settlements: ' + e.message, 'error');
            return { payouts: [], byMonth: {}, synced: true };
          }),
        ]);
        const todayIso = localToday();
        payouts.value = pay.payouts.filter(p => p.date >= todayIso).map(payoutLine);
        byMonth.value = pay.byMonth || {};
        payoutsSynced.value = pay.synced;
        items.value = rows;
        values.value = vals;
        employees.value = emp.employees;
        categories.value = lookups.categories;
        subcategories.value = lookups.subcategories;
      } catch (e) {
        toast('Failed to load the Cash Calendar: ' + e.message, 'error');
      } finally {
        loading.value = false;
      }
    };
    // --- Projected settlements, 12 months from this one, stacked by platform ---
    const byMonth = ref({});
    const chartMonths = computed(() => Array.from({ length: CHART_MONTHS }, (_, i) => addMonths(currentMonth(), i)));
    function chartEnd() {
      const [y, m] = addMonths(currentMonth(), CHART_MONTHS - 1).split('-').map(Number);
      return `${y}-${String(m).padStart(2, '0')}-${String(daysInMonth(y, m)).padStart(2, '0')}`;
    }
    const chartTotal = computed(() => chartMonths.value.reduce((s, m) => s + (byMonth.value[m]?.total || 0), 0));
    const chartRef = ref(null);
    let chart = null;
    const destroyChart = () => { if (chart) { chart.destroy(); chart = null; } };
    function renderChart() {
      destroyChart();
      if (!chartRef.value || !payoutsSynced.value) return;
      const ms = chartMonths.value;
      chart = new Chart(chartRef.value.getContext('2d'), {
        type: 'bar',
        data: {
          labels: ms.map(monthLabel),
          datasets: PLATFORMS.map(p => ({
            label: PLATFORM_LABELS[p], data: ms.map(m => (byMonth.value[m]?.[p] || 0) / 100),
            backgroundColor: PLATFORM_COLORS[p], borderRadius: 3, stack: 'settlements', maxBarThickness: 40,
          })),
        },
        options: {
          responsive: true, maintainAspectRatio: false,
          interaction: { mode: 'index', intersect: false },
          plugins: {
            legend: { position: 'bottom', labels: { usePointStyle: true, boxWidth: 8 } },
            tooltip: {
              callbacks: {
                label: c => `${c.dataset.label}: ${formatCents(Math.round(c.raw * 100))}`,
                footer: items => `Total: ${formatCents(Math.round(items.reduce((s, i) => s + i.raw, 0) * 100))}`,
              },
            },
          },
          scales: {
            x: { stacked: true, grid: { display: false } },
            y: { stacked: true, beginAtZero: true, ticks: { callback: v => formatCents(Math.round(v * 100)), maxTicksLimit: 6 }, grid: { color: '#f3f4f6' } },
          },
        },
      });
    }
    watch(loading, async l => { if (!l) { await nextTick(); renderChart(); } });
    watch(byMonth, async () => { await nextTick(); renderChart(); });
    onBeforeUnmount(destroyChart);

    onMounted(load);
    watch(scenarioId, load);
    watch(mrrVersion, load);

    const expenseCharges = computed(() => computeUpcomingCharges(items.value, values.value, days.value));
    const payrollCharges = computed(() => includePayroll.value
      ? computePayrollCharges(employees.value, days.value, settings.value?.payroll_pay_day, settings.value?.dept_mapping)
      : []);
    const payoutLines = computed(() => {
      if (!includePayouts.value) return [];
      const now = new Date();
      const until = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days.value);
      return payouts.value.filter(p => p.date <= until && p.amount);
    });
    const outgoing = computed(() => [...expenseCharges.value, ...payrollCharges.value]);
    const allCharges = computed(() => [...outgoing.value, ...payoutLines.value]);
    const isIn = c => c.kind === 'payout';
    const signed = c => (isIn(c) ? c.amount : -c.amount);

    // --- Sorting: by date (grouped by month) by default, any column on click ---
    const sortCol = ref('date');
    const sortAsc = ref(true);
    const subName = c => (c.kind === 'expense' && subcategories.value.find(s => s.id === c.subcategory_id)?.name) || '';
    const sortValue = {
      date: c => c.date.getTime(),
      name: c => (c.name || '').toLowerCase(),
      category: c => (c.category_name || '').toLowerCase(),
      subcategory: c => subName(c).toLowerCase(),
      recurrence: c => (isIn(c) ? 6 : { weekly: 0, threshold: 0.5, monthly: 1, quarterly: 2, annual: 3, one_time: 4, payroll: 5 }[c.recurrence] || 9),
      amount: c => signed(c),
    };
    const toggleSort = col => {
      if (sortCol.value === col) sortAsc.value = !sortAsc.value;
      else { sortCol.value = col; sortAsc.value = col !== 'amount'; }
    };
    const charges = computed(() => {
      const get = sortValue[sortCol.value];
      const dir = sortAsc.value ? 1 : -1;
      return [...allCharges.value].sort((a, b) => {
        const va = get(a), vb = get(b);
        if (va === '' && vb !== '') return 1;
        if (vb === '' && va !== '') return -1;
        const cmp = typeof va === 'number' ? va - vb : String(va).localeCompare(String(vb));
        return cmp * dir || a.date - b.date || b.amount - a.amount;
      });
    });
    // Month groups only make sense when the list is in date order
    const groups = computed(() => {
      if (sortCol.value !== 'date') return [{ month: null, charges: charges.value }];
      const out = [];
      for (const c of charges.value) {
        let g = out[out.length - 1];
        if (!g || g.month !== c.month) { g = { month: c.month, charges: [], in: 0, out: 0 }; out.push(g); }
        g.charges.push(c);
        if (isIn(c)) g.in += c.amount; else g.out += c.amount;
      }
      return out;
    });

    const total = computed(() => outgoing.value.reduce((s, c) => s + c.amount, 0));
    const totalIn = computed(() => payoutLines.value.reduce((s, c) => s + c.amount, 0));
    const net = computed(() => totalIn.value - total.value);
    const payrollTotal = computed(() => payrollCharges.value.reduce((s, c) => s + c.amount, 0));
    const nextCharge = computed(() => [...outgoing.value].sort((a, b) => a.date - b.date)[0] || null);
    const nextPayout = computed(() => payoutLines.value[0] || null);

    const undated = computed(() => {
      const r = { 'no renewal day': 0, 'no start month': 0, 'no month': 0, 'no threshold': 0 };
      items.value.forEach(i => { const why = undatedReason(i); if (why) r[why]++; });
      return r;
    });

    // --- Opening and editing ---
    // A settlement: the sales behind it, to check against the platform's statement
    const detail = ref(null); // { line, loading, rows, ... }
    const openSettlement = async c => {
      detail.value = { line: c, loading: true };
      try {
        detail.value = { line: c, loading: false, ...await settlementDetail(c, settings.value) };
      } catch (e) {
        detail.value = null;
        toast('Could not load the sales: ' + e.message, 'error');
      }
    };
    const money = (cents, cur) => formatCents(cents, cur);
    const detailTotals = computed(() => {
      const rows = detail.value?.rows || [];
      return { fee: rows.reduce((s, r) => s + r.fee, 0), net: rows.reduce((s, r) => s + r.net, 0) };
    });
    const open = c => {
      if (isIn(c)) { openSettlement(c); return; }
      if (c.kind === 'expense') { modalItemId.value = c.id; return; }
      const e = c.employee;
      router.push({ path: '/payroll', query: { edit: e._source === 'scenario' ? 's' + e._scenarioEmployeeId : String(e.id) } });
    };
    const catOptions = computed(() => categoryOptions(categories.value));
    const subOptionsFor = c => subcategoryOptions(subcategories.value, c.category_id);
    const saveField = async (c, field, value) => {
      const item = items.value.find(i => i.id === c.id);
      if (!item) return;
      try {
        await updateExpenseField(item, field, value, subcategories.value, scenarioId.value);
        await load();
        toast('Saved', 'success');
      } catch (e) {
        toast('Save failed: ' + e.message, 'error');
      }
    };

    const fmtDate = d => d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
    const daysAway = d => {
      const now = new Date();
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const n = Math.round((d - today) / 864e5);
      return n === 0 ? 'Today' : n === 1 ? 'Tomorrow' : `In ${n} days`;
    };
    const kindLabel = c => c.kind === 'payroll' ? 'Payroll' : isIn(c) ? 'Settlement' : recurrenceLabel(c.recurrence);
    const shortDay = iso => new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    const payoutTitle = c => `Sales charged ${shortDay(c.from)} to ${shortDay(c.to)}: ${formatCents(c.gross)} excl. VAT, minus ${formatCents(c.fees)} fees`
      + (c.projectedShare > 0.001 ? `. ${Math.round(c.projectedShare * 100)}% of it is projected renewals, after churn.` : '. Every sale is already charged.');
    const columns = [
      { key: 'date', label: 'Date' },
      { key: 'name', label: 'Charge' },
      { key: 'category', label: 'Category' },
      { key: 'subcategory', label: 'Sub-category' },
      { key: 'recurrence', label: 'Recurrence' },
      { key: 'amount', label: 'Amount', right: true },
    ];

    return {
      chartRef, chartTotal, CHART_MONTHS, WINDOWS, win, days, windowLabel, periodLabel, includePayroll, includePayouts, payoutsSynced, loading, charges, groups, total, totalIn, net,
      payrollTotal, nextCharge, nextPayout, undated, isIn, payoutTitle, shortDay, detail, detailTotals, money,
      columns, sortCol, sortAsc, toggleSort, modalItemId, categories, subcategories, catOptions, subOptionsFor, subName,
      open, saveField, load, RECURRENCE_OPTIONS, formatCents, monthLabelFull, fmtDate, daysAway, kindLabel, recurrenceLabel,
    };
  },
  template: `
    <div class="space-y-6">
      <div class="flex items-center justify-between flex-wrap gap-3">
        <h1 class="text-2xl font-bold text-gray-900">Cash Calendar</h1>
        <div class="flex items-center gap-4 flex-wrap">
          <button @click="includePayouts = !includePayouts" role="switch" :aria-checked="includePayouts" class="flex items-center gap-2 text-sm text-gray-600">
            <span :class="['relative inline-flex h-5 w-9 rounded-full transition-colors', includePayouts ? 'bg-emerald-600' : 'bg-gray-200']">
              <span :class="['absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform', includePayouts ? 'translate-x-4' : '']"></span>
            </span>
            Include settlements
          </button>
          <button @click="includePayroll = !includePayroll" role="switch" :aria-checked="includePayroll" class="flex items-center gap-2 text-sm text-gray-600">
            <span :class="['relative inline-flex h-5 w-9 rounded-full transition-colors', includePayroll ? 'bg-indigo-600' : 'bg-gray-200']">
              <span :class="['absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform', includePayroll ? 'translate-x-4' : '']"></span>
            </span>
            Include payroll
          </button>
          <div class="inline-flex rounded-lg border border-gray-200 bg-white p-0.5" role="group" aria-label="Time window">
            <button v-for="w in WINDOWS" :key="w" @click="win = w" :aria-pressed="win === w"
              :class="['px-3 py-1.5 text-sm rounded-md transition-colors', win === w ? 'bg-indigo-600 text-white' : 'text-gray-600 hover:bg-gray-50']">
              {{ windowLabel(w) }}
            </button>
          </div>
        </div>
      </div>

      <div v-if="loading" class="text-gray-400 py-12 text-center">Loading...</div>

      <template v-else>
        <p v-if="includePayouts && !payoutsSynced" class="text-sm text-gray-500">
          Settlements from Paddle, Hotmart and Airwallex appear once a platform is set up in the relay and synced
          (<router-link to="/settings?section=platforms" class="text-indigo-600 hover:text-indigo-800">Settings &gt; Subscription platforms</router-link>).
        </p>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div class="bg-white rounded-xl border border-gray-200 p-5">
            <span class="text-xs font-medium text-gray-500 uppercase tracking-wider">Money out ({{ periodLabel }})</span>
            <div class="text-2xl font-bold text-gray-900 mt-2">{{ formatCents(total) }}</div>
            <div class="text-xs text-gray-400 mt-1">{{ charges.filter(c => !isIn(c)).length }} charge{{ charges.filter(c => !isIn(c)).length !== 1 ? 's' : '' }}<template v-if="includePayroll">, incl. {{ formatCents(payrollTotal) }} payroll</template></div>
          </div>
          <div class="bg-white rounded-xl border border-gray-200 p-5">
            <span class="text-xs font-medium text-gray-500 uppercase tracking-wider">Money in ({{ periodLabel }})</span>
            <div class="text-2xl font-bold text-emerald-700 mt-2">{{ includePayouts ? formatCents(totalIn) : 'Hidden' }}</div>
            <div class="text-xs text-gray-400 mt-1">Expected settlements, after fees and churn</div>
          </div>
          <div class="bg-white rounded-xl border border-gray-200 p-5">
            <span class="text-xs font-medium text-gray-500 uppercase tracking-wider">Net ({{ periodLabel }})</span>
            <div :class="['text-2xl font-bold mt-2', net >= 0 ? 'text-emerald-700' : 'text-red-700']">{{ net >= 0 ? '+' : '' }}{{ formatCents(net) }}</div>
            <div class="text-xs text-gray-400 mt-1">Money in minus money out</div>
          </div>
          <div class="bg-white rounded-xl border border-gray-200 p-5">
            <span class="text-xs font-medium text-gray-500 uppercase tracking-wider">Next charge</span>
            <template v-if="nextCharge">
              <div class="text-2xl font-bold text-gray-900 mt-2">{{ formatCents(nextCharge.amount) }}</div>
              <div class="text-xs text-gray-400 mt-1 truncate">{{ nextCharge.name }} · {{ fmtDate(nextCharge.date) }}</div>
            </template>
            <div v-else class="text-sm text-gray-400 mt-3">None</div>
          </div>
        </div>

        <div v-if="payoutsSynced" class="bg-white rounded-xl border border-gray-200 p-5">
          <h2 class="text-sm font-semibold text-gray-700 mb-1">Projected settlements <span class="font-normal text-gray-400">next {{ CHART_MONTHS }} months, by platform</span></h2>
          <p class="text-xs text-gray-400 mb-4">What Paddle, Hotmart and Airwallex are expected to pay into the bank each month, after fees and churn: {{ formatCents(chartTotal) }} in total. This month includes the settlements already received since the 1st.</p>
          <div style="height: 280px"><canvas ref="chartRef" role="img" aria-label="Projected settlements per month for the next 12 months, stacked by platform: Paddle, Hotmart and Airwallex"></canvas></div>
        </div>

        <div class="bg-white rounded-xl border border-gray-200 overflow-x-auto">
          <table class="w-full text-sm">
            <thead>
              <tr class="bg-gray-50 border-b border-gray-200">
                <th v-for="col in columns" :key="col.key"
                  :aria-sort="sortCol === col.key ? (sortAsc ? 'ascending' : 'descending') : 'none'"
                  :class="['px-4 py-3 text-xs font-medium uppercase', col.right ? 'text-right' : 'text-left', col === columns[0] ? 'sticky-col bg-gray-50' : '']">
                  <button @click="toggleSort(col.key)" class="inline-flex items-center gap-1 uppercase select-none hover:text-gray-700"
                    :class="sortCol === col.key ? 'text-gray-900' : 'text-gray-500'">
                    {{ col.label }}<span class="w-3 text-[10px]">{{ sortCol === col.key ? (sortAsc ? '\\u25B2' : '\\u25BC') : '' }}</span>
                  </button>
                </th>
                <th class="px-4 py-3"><span class="sr-only">Open</span></th>
              </tr>
            </thead>
            <tbody>
              <template v-for="g in groups" :key="g.month || 'all'">
                <tr v-if="g.month" class="bg-gray-50/60 border-b border-gray-100">
                  <td colspan="5" class="px-4 py-2 text-xs font-semibold text-gray-700 uppercase tracking-wide">{{ monthLabelFull(g.month) }}</td>
                  <td class="px-4 py-2 text-right text-xs font-semibold text-gray-700 tabular-nums whitespace-nowrap">
                    <span v-if="g.in" class="text-emerald-700">+{{ formatCents(g.in) }}</span><span v-if="g.in && g.out" class="text-gray-300"> · </span><span v-if="g.out">{{ formatCents(g.out) }}</span>
                  </td>
                  <td></td>
                </tr>
                <tr v-for="c in g.charges" :key="c.key" @click="open(c)" :class="['border-b border-gray-100 cursor-pointer', isIn(c) ? 'bg-emerald-50/40 hover:bg-emerald-50' : 'hover:bg-gray-50']">
                  <td class="sticky-col px-4 py-3 whitespace-nowrap">
                    <div class="text-gray-900">{{ fmtDate(c.date) }}</div>
                    <div class="text-xs text-gray-400">{{ daysAway(c.date) }}</div>
                    <span v-if="c.estimated" class="inline-block mt-0.5 px-1.5 py-0.5 rounded text-[11px] bg-gray-100 text-gray-600"
                      title="Billed each time spend reaches the threshold: the date is estimated from the monthly spend">Estimated</span>
                  </td>
                  <td class="px-4 py-3 min-w-[10rem] md:min-w-[15rem]">
                    <div class="flex items-center gap-2 flex-wrap">
                      <inline-edit v-if="c.kind === 'expense'" :value="c.name" @save="v => saveField(c, 'name', v)">
                        <span class="font-medium text-gray-900" :title="c.charge_label ? 'Charge label: ' + c.charge_label : ''">{{ c.name }}</span>
                      </inline-edit>
                      <span v-else class="font-medium text-gray-900" :title="c.charge_label || ''">{{ c.name }}</span>
                      <span v-if="c.company && !isIn(c)" :class="['inline-flex items-center px-2 py-0.5 rounded-full text-xs whitespace-nowrap', c.kind === 'payroll' ? 'bg-indigo-50 text-indigo-700' : 'bg-gray-100 text-gray-600']">{{ c.company }}</span>
                      <span v-if="isIn(c) && c.projectedShare > 0.001" class="inline-flex items-center px-2 py-0.5 rounded-full text-xs whitespace-nowrap bg-emerald-100 text-emerald-800" :title="payoutTitle(c)">{{ c.projectedShare > 0.999 ? 'Projected' : 'Partly projected' }}</span>
                    </div>
                    <div v-if="c.charge_label" class="text-xs text-gray-400 mt-0.5 truncate max-w-[18rem]" :title="c.charge_label">{{ c.charge_label }}</div>
                  </td>
                  <td class="px-4 py-3 text-gray-600 whitespace-nowrap">
                    <inline-edit v-if="c.kind === 'expense'" :value="c.category_id" :options="catOptions" :display="c.category_name" @save="v => saveField(c, 'category_id', v)"/>
                    <span v-else title="Set by the employee's department (Settings, department mapping)">{{ c.category_name }}</span>
                  </td>
                  <td class="px-4 py-3 text-gray-600 whitespace-nowrap">
                    <inline-edit v-if="c.kind === 'expense'" :value="c.subcategory_id" :options="subOptionsFor(c)" :display="subName(c)" placeholder="None"
                      :disabled="!subcategories.length" disabled-title="Sub-categories are not set up on this database yet"
                      @save="v => saveField(c, 'subcategory_id', v)"/>
                    <span v-else-if="isIn(c)" class="text-gray-500">Sales {{ shortDay(c.from) }}{{ c.from !== c.to ? ' to ' + shortDay(c.to) : '' }}</span>
                    <span v-else class="text-gray-400">Salary + employer contributions</span>
                  </td>
                  <td class="px-4 py-3 text-gray-600 whitespace-nowrap">
                    <span v-if="c.kind === 'expense' && c.line_id" title="Billed on this budget line's own schedule: change it in the expense">{{ recurrenceLabel(c.recurrence) }}</span>
                    <inline-edit v-else-if="c.kind === 'expense'" :value="c.recurrence" :options="RECURRENCE_OPTIONS" :display="recurrenceLabel(c.recurrence)" @save="v => saveField(c, 'recurrence', v)"/>
                    <span v-else>{{ kindLabel(c) }}</span>
                  </td>
                  <td v-if="isIn(c)" class="px-4 py-3 text-right text-emerald-700 font-medium tabular-nums whitespace-nowrap" :title="payoutTitle(c)">+{{ formatCents(c.amount) }}</td>
                  <td v-else class="px-4 py-3 text-right text-gray-900 tabular-nums whitespace-nowrap">{{ formatCents(c.amount) }}</td>
                  <td class="px-2 py-3 text-right">
                    <button @click.stop="open(c)" class="text-indigo-600 hover:text-indigo-800 text-xs whitespace-nowrap">{{ isIn(c) ? 'Sales' : c.kind === 'payroll' ? 'Open in Payroll' : 'Open' }}</button>
                  </td>
                </tr>
              </template>
              <tr v-if="!charges.length">
                <td colspan="7" class="px-4 py-8 text-center text-gray-400">Nothing in the {{ periodLabel }}</td>
              </tr>
            </tbody>
            <tfoot v-if="charges.length">
              <tr v-if="totalIn" class="border-t border-gray-200 text-gray-500">
                <td colspan="5" class="px-4 pt-3">Money in</td>
                <td class="px-4 pt-3 text-right text-emerald-700 tabular-nums">+{{ formatCents(totalIn) }}</td>
                <td></td>
              </tr>
              <tr :class="totalIn ? 'text-gray-500' : 'border-t border-gray-200 text-gray-500'">
                <td colspan="5" class="px-4 pt-1">Money out</td>
                <td class="px-4 pt-1 text-right tabular-nums">{{ formatCents(total) }}</td>
                <td></td>
              </tr>
              <tr class="border-t-2 border-gray-300 bg-gray-50">
                <td colspan="5" class="px-4 py-3 font-semibold text-gray-900">Net</td>
                <td :class="['px-4 py-3 text-right font-bold tabular-nums', net >= 0 ? 'text-emerald-700' : 'text-red-700']">{{ net >= 0 ? '+' : '' }}{{ formatCents(net) }}</td>
                <td></td>
              </tr>
            </tfoot>
          </table>
        </div>

        <div v-if="undated['no renewal day'] || undated['no start month'] || undated['no month'] || undated['no threshold']" class="text-xs text-gray-500 space-y-0.5">
          <p>Some expenses are not listed because their charge date is unknown. Open them on the Expenses page to complete them:</p>
          <p v-if="undated['no renewal day']">{{ undated['no renewal day'] }} recurring expense{{ undated['no renewal day'] !== 1 ? 's have' : ' has' }} no renewal day.</p>
          <p v-if="undated['no start month']">{{ undated['no start month'] }} weekly, quarterly or annual expense{{ undated['no start month'] !== 1 ? 's have' : ' has' }} no start month (the month of the first charge).</p>
          <p v-if="undated['no threshold']">{{ undated['no threshold'] }} expense{{ undated['no threshold'] !== 1 ? 's' : '' }} billed at a threshold {{ undated['no threshold'] !== 1 ? 'have' : 'has' }} no threshold amount.</p>
          <p v-if="undated['no month']">{{ undated['no month'] }} one-time expense{{ undated['no month'] !== 1 ? 's have' : ' has' }} no month.</p>
        </div>
      </template>

      <!-- The sales behind a settlement -->
      <div v-if="detail" class="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-2 md:p-4" @click.self="detail = null" @keydown.esc="detail = null">
        <div class="bg-white rounded-xl w-full max-w-2xl max-h-[90vh] overflow-y-auto p-4 md:p-6" role="dialog" aria-modal="true" aria-labelledby="settlement-title">
          <h3 id="settlement-title" class="text-lg font-semibold text-gray-900">{{ detail.line.name }}, {{ fmtDate(detail.line.date) }}</h3>
          <p class="text-sm text-gray-500 mt-1 mb-4">Sales charged {{ shortDay(detail.line.from) }} to {{ shortDay(detail.line.to) }}, as downloaded from {{ detail.line.company }}. Search an id in {{ detail.line.company }} to compare a sale with its statement.</p>
          <div v-if="detail.loading" class="py-8 text-center text-gray-400">Loading...</div>
          <template v-else>
            <div class="overflow-x-auto border border-gray-200 rounded-lg">
              <table class="w-full text-sm">
                <thead>
                  <tr class="bg-gray-50 text-left text-xs text-gray-500 uppercase">
                    <th class="px-3 py-2 font-medium">Date</th>
                    <th class="px-3 py-2 font-medium">{{ detail.line.company }} id</th>
                    <th class="px-3 py-2 font-medium text-right">Customer paid <span class="normal-case font-normal">(excl. VAT)</span></th>
                    <th class="px-3 py-2 font-medium text-right">Fee</th>
                    <th class="px-3 py-2 font-medium text-right">You receive</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-gray-100">
                  <tr v-for="r in detail.rows" :key="r.id">
                    <td class="px-3 py-1.5 whitespace-nowrap text-gray-700">{{ shortDay(r.date) }}</td>
                    <td class="px-3 py-1.5 font-mono text-xs text-gray-600 select-all">{{ r.id }}</td>
                    <td v-if="r.adjustment" class="px-3 py-1.5 text-right text-xs text-red-700" :title="r.adjustment.transaction_id ? 'Of sale ' + r.adjustment.transaction_id : ''">
                      {{ { refund: 'Refund', chargeback: 'Chargeback', chargeback_reverse: 'Chargeback reversed' }[r.adjustment.action] || r.adjustment.action }}{{ r.adjustment.status === 'pending_approval' ? ', awaiting approval' : '' }}
                    </td>
                    <td v-else class="px-3 py-1.5 text-right tabular-nums">{{ money(r.sale_amount, r.sale_currency) }}</td>
                    <td class="px-3 py-1.5 text-right tabular-nums text-gray-500">{{ formatCents(r.fee) }}</td>
                    <td class="px-3 py-1.5 text-right tabular-nums">
                      {{ formatCents(r.net) }}<span v-if="!r.exact && detail.line.platform === 'paddle'" class="ml-1 text-[11px] text-amber-700" title="Not completed in Paddle yet: estimated">est.</span>
                    </td>
                  </tr>
                  <tr v-if="!detail.rows.length"><td colspan="5" class="px-3 py-6 text-center text-gray-400">No sale downloaded for these dates.</td></tr>
                </tbody>
                <tfoot v-if="detail.rows.length">
                  <tr class="border-t border-gray-200 font-semibold">
                    <td class="px-3 py-2" colspan="3">{{ detail.rows.filter(r => !r.adjustment).length }} sale{{ detail.rows.filter(r => !r.adjustment).length !== 1 ? 's' : '' }}<template v-if="detail.rows.some(r => r.adjustment)">, {{ detail.rows.filter(r => r.adjustment).length }} refund{{ detail.rows.filter(r => r.adjustment).length !== 1 ? 's' : '' }} or chargeback{{ detail.rows.filter(r => r.adjustment).length !== 1 ? 's' : '' }}</template></td>
                    <td class="px-3 py-2 text-right tabular-nums">{{ formatCents(detailTotals.fee) }}</td>
                    <td class="px-3 py-2 text-right tabular-nums">{{ formatCents(detailTotals.net) }}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
            <ul class="mt-3 space-y-1 text-xs text-gray-500">
              <template v-if="detail.line.platform === 'paddle'">
                <li v-if="detail.estimated < detail.rows.length">Fee and amount received: {{ detail.line.company }}'s own figures for each completed sale, in {{ detail.currency }}.</li>
                <li v-if="detail.rows.some(r => r.adjustment)">Refunds and chargebacks made in this period are taken from it, as Paddle does: Paddle keeps its fee on a refunded sale.</li>
                <li v-if="detail.estimated">{{ detail.estimated }} sale{{ detail.estimated !== 1 ? 's are' : ' is' }} not completed in Paddle yet (est.): estimated from what Paddle kept on your recent completed sales.</li>
              </template>
              <template v-else>
                <li>Amount of each sale: what the customer paid after discounts, excluding VAT, converted at the European Central Bank rate.</li>
                <li>Fee deducted by Vintana: {{ detail.pct }}% + {{ formatCents(Math.round(detail.fixed * 100), 'EUR') }} per sale (Settings > Subscription platforms).</li>
              </template>
              <li v-if="detail.projected > 0">Plus renewals not charged yet, estimated from active subscriptions: {{ formatCents(detail.projected) }} before fees.</li>
              <li class="text-gray-700">Expected: {{ formatCents(detail.line.gross) }} minus {{ formatCents(detail.line.fees) }} fees = <strong>{{ formatCents(detail.line.amount) }}</strong>.</li>
            </ul>
          </template>
          <div class="flex justify-end mt-5">
            <button @click="detail = null" class="px-4 py-2 text-sm border border-gray-200 rounded-lg hover:bg-gray-50">Close</button>
          </div>
        </div>
      </div>

      <expense-modal v-if="modalItemId !== null" :item-id="modalItemId" :categories="categories" :subcategories="subcategories"
        @close="modalItemId = null" @saved="load" @lookups-changed="load"/>
    </div>
  `,
};
