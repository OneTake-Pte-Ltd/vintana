import { query } from '../db.js';
import { confidential, formatCount, MASK } from '../confidential.js';
import { persistentRef } from '../miniCharts.js';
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
import { useSort } from '../sort.js';
import ExpenseModal from '../../components/ExpenseModal.js';
import PayableModal from '../../components/PayableModal.js';
import { loadPayables, runwayPayables } from '../payables.js';

// Cash Calendar: what leaves the bank (expenses, payroll) and what comes in (settlements from Paddle, Hotmart and
// Airwallex, subscriptions.js) over the next days, in date order. Unpaid payables are paid on their due date (late ones
// are not listed: they count in the runway only).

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
  components: { ExpenseModal, PayableModal },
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
    const payables = ref([]); // unpaid payables
    const editingPayable = ref(null);

    const load = async () => {
      if (!scenarioId.value) return;
      if (!items.value.length) loading.value = true;
      try {
        const [rows, vals, emp, lookups, pay, bills] = await Promise.all([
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
          loadPayables({ unpaid: true }),
        ]);
        payables.value = bills;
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
    const payableCharges = computed(() => {
      const now = new Date();
      const until = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days.value);
      return runwayPayables(payables.value, settings.value?.dept_mapping, now).upcoming.filter(b => b.date <= until);
    });
    const outgoing = computed(() => [...expenseCharges.value, ...payrollCharges.value, ...payableCharges.value]);
    const allCharges = computed(() => [...outgoing.value, ...payoutLines.value]);
    const isIn = c => c.kind === 'payout';
    const signed = c => (isIn(c) ? c.amount : -c.amount);

    // --- Sorting: by date (grouped by month) by default, any column on click ---
    const sort = useSort('calendar.charges', { col: 'date', asc: true });
    const subName = c => (c.kind === 'expense' && subcategories.value.find(s => s.id === c.subcategory_id)?.name) || '';
    const sortValue = {
      date: c => c.date.getTime(),
      name: c => (c.name || '').toLowerCase(),
      category: c => (c.category_name || '').toLowerCase(),
      subcategory: c => subName(c).toLowerCase(),
      recurrence: c => (isIn(c) ? 6 : { weekly: 0, threshold: 0.5, monthly: 1, quarterly: 2, annual: 3, one_time: 4, payable: 4.5, payroll: 5 }[c.recurrence] || 9),
      amount: c => signed(c),
    };
    // Ties stay in date order, the larger amount first
    const charges = computed(() => sort.apply([...allCharges.value].sort((a, b) => a.date - b.date || b.amount - a.amount), sortValue));
    // Month groups only make sense when the list is in date order
    const groups = computed(() => {
      if (sort.col && sort.col !== 'date') return [{ month: null, charges: charges.value }];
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
    // A settlement: the sales behind it, to check against the platform's statement, and the renewals it counts on
    const detail = ref(null); // { line, loading, rows, ... }
    const openSettlement = async c => {
      detail.value = { line: c, loading: true };
      renewalSearch.value = '';
      try {
        detail.value = { line: c, loading: false, ...await settlementDetail(c, settings.value) };
      } catch (e) {
        detail.value = null;
        toast('Could not load the sales: ' + e.message, 'error');
      }
    };
    const money = (cents, cur) => formatCents(cents, cur);
    const salesSort = useSort('calendar.sales', { col: null, asc: true });
    const salesShown = computed(() => salesSort.apply(detail.value?.rows || [], {
      date: r => r.date || '',
      id: r => String(r.id ?? '').toLowerCase(),
      paid: r => r.sale_amount,
      fee: r => r.fee,
      net: r => r.net,
    }));
    // Both tables start collapsed; the choice is then remembered
    const salesOpen = persistentRef('vintana_settlement_sales_open', '0');
    const renewalsOpen = persistentRef('vintana_settlement_renewals_open', '0');
    const renewalSearch = ref('');
    const renewalSort = useSort('calendar.renewals', { col: 'date', asc: true });
    const renewalsShown = computed(() => {
      const q = renewalSearch.value.trim().toLowerCase();
      const list = (detail.value?.renewals || []).filter(r => !q || `${r.id} ${r.plan || ''}`.toLowerCase().includes(q));
      return renewalSort.apply(list, {
        date: r => r.overdue_since || r.date,
        id: r => String(r.id ?? '').toLowerCase(),
        plan: r => (r.plan || '').toLowerCase(),
        cycle: r => r.cycle_months,
        paid: r => r.sale_amount,
        chance: r => r.chance,
        fee: r => r.fee,
        net: r => r.net,
      });
    });
    const overdueCount = computed(() => (detail.value?.renewals || []).filter(r => r.overdue_since).length);
    // Rounded as the settlement line is (gross, then fees), so the totals add up to the cent
    const renewalTotals = rows => {
      const gross = Math.round(rows.reduce((s, r) => s + r.gross, 0));
      const fee = Math.round(rows.reduce((s, r) => s + r.fee, 0));
      return { gross, fee, net: gross - fee };
    };
    // Churn rates have one decimal: 88.5%, 96%
    const chanceLabel = c => (confidential.value ? MASK : `${Math.round(c * 1000) / 10}%`);
    const detailTitle = computed(() => (detail.value ? `${detail.value.line.name}, ${fmtDate(detail.value.line.date)}` : ''));
    const detailTotals = computed(() => {
      const rows = detail.value?.rows || [];
      return { fee: rows.reduce((s, r) => s + r.fee, 0), net: rows.reduce((s, r) => s + r.net, 0) };
    });
    const open = c => {
      if (isIn(c)) { openSettlement(c); return; }
      if (c.kind === 'expense') { modalItemId.value = c.id; return; }
      if (c.kind === 'payable') { editingPayable.value = c.payable; return; }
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
    const kindLabel = c => c.kind === 'payroll' ? 'Payroll' : c.kind === 'payable' ? 'Payable' : isIn(c) ? 'Settlement' : recurrenceLabel(c.recurrence);
    const shortDay = iso => new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    const payoutTitle = c => `Sales charged ${shortDay(c.from)} to ${shortDay(c.to)}: ${formatCents(c.gross)} excl. VAT, minus ${formatCents(c.fees)} fees`
      + (c.projectedShare > 0.001 ? `. ${Math.round(c.projectedShare * 100)}% of it is projected renewals, after churn.` : '. Every sale is already charged.');
    const columns = [
      { key: 'date', label: 'Date' },
      { key: 'name', label: 'Charge' },
      { key: 'category', label: 'Category' },
      { key: 'subcategory', label: 'Sub-category' },
      { key: 'recurrence', label: 'Recurrence' },
      { key: 'amount', label: 'Amount', right: true, amount: true },
    ];

    return {
      chartRef, chartTotal, CHART_MONTHS, WINDOWS, win, days, windowLabel, periodLabel, includePayroll, includePayouts, payoutsSynced, loading, charges, groups, total, totalIn, net,
      payrollTotal, nextCharge, nextPayout, undated, isIn, payoutTitle, shortDay, detail, detailTotals, money,
      columns, sort, salesSort, salesShown, salesOpen, renewalsOpen, renewalSearch, renewalSort, renewalsShown, renewalTotals, overdueCount, chanceLabel, formatCount, detailTitle, modalItemId, categories, subcategories, catOptions, subOptionsFor, subName,
      open, saveField, load, editingPayable, RECURRENCE_OPTIONS, formatCents, monthLabelFull, fmtDate, daysAway, kindLabel, recurrenceLabel,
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
          <chart-frame height="280px" :title="'Projected settlements, next ' + CHART_MONTHS + ' months, by platform'"><canvas ref="chartRef" role="img" aria-label="Projected settlements per month for the next 12 months, stacked by platform: Paddle, Hotmart and Airwallex"></canvas></chart-frame>
        </div>

        <div class="bg-white rounded-xl border border-gray-200 overflow-x-auto">
          <table class="w-full text-sm">
            <thead>
              <tr class="bg-gray-50 border-b border-gray-200">
                <sort-th v-for="col in columns" :key="col.key" :sort="sort" :col="col.key" :align="col.right ? 'right' : 'left'" :amount="!!col.amount"
                  :class="['px-4 py-3 text-xs font-medium uppercase text-gray-500', col === columns[0] ? 'sticky-col bg-gray-50' : '']">{{ col.label }}</sort-th>
              </tr>
            </thead>
            <tbody>
              <template v-for="g in groups" :key="g.month || 'all'">
                <tr v-if="g.month" class="bg-gray-50/60 border-b border-gray-100">
                  <td colspan="5" class="px-4 py-2 text-xs font-semibold text-gray-700 uppercase tracking-wide">{{ monthLabelFull(g.month) }}</td>
                  <td class="px-4 py-2 text-right text-xs font-semibold text-gray-700 tabular-nums whitespace-nowrap">
                    <span v-if="g.in" class="text-emerald-700">+{{ formatCents(g.in) }}</span><span v-if="g.in && g.out" class="text-gray-300"> · </span><span v-if="g.out">{{ formatCents(g.out) }}</span>
                  </td>
                </tr>
                <tr v-for="c in g.charges" :key="c.key" @click="open(c)" :class="['group border-b border-gray-100 cursor-pointer', isIn(c) ? 'bg-emerald-50/40 hover:bg-emerald-50' : 'hover:bg-gray-50']">
                  <td class="sticky-col px-4 py-3 whitespace-nowrap">
                    <div class="text-gray-900">{{ fmtDate(c.date) }}</div>
                    <div class="text-xs text-gray-400">{{ daysAway(c.date) }}</div>
                    <span v-if="c.estimated" class="inline-block mt-0.5 px-1.5 py-0.5 rounded text-[11px] bg-gray-100 text-gray-600"
                      title="Billed each time spend reaches the threshold: the date is estimated from the monthly spend">Estimated</span>
                  </td>
                  <td class="px-4 py-3 min-w-[10rem] md:min-w-[15rem]">
                    <div class="flex items-center gap-2 flex-wrap">
                      <button type="button" @click.stop="open(c)" :aria-label="(isIn(c) ? 'Show the sales of ' : 'Edit ') + c.name"
                        class="inline-flex items-center font-medium text-left text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 rounded"
                        :title="c.kind === 'expense' && c.charge_label ? 'Charge label: ' + c.charge_label : (c.charge_label || '')">{{ c.name }}<edit-hint v-if="!isIn(c)"/></button>
                      <span v-if="c.company && !isIn(c)" :class="['inline-flex items-center px-2 py-0.5 rounded-full text-xs whitespace-nowrap', c.kind === 'payroll' ? 'bg-indigo-50 text-indigo-700' : c.kind === 'payable' ? 'bg-amber-50 text-amber-800' : 'bg-gray-100 text-gray-600']">{{ c.company }}</span>
                      <span v-if="isIn(c) && c.projectedShare > 0.001" class="inline-flex items-center px-2 py-0.5 rounded-full text-xs whitespace-nowrap bg-emerald-100 text-emerald-800" :title="payoutTitle(c)">{{ c.projectedShare > 0.999 ? 'Projected' : 'Partly projected' }}</span>
                    </div>
                    <div v-if="c.charge_label" class="text-xs text-gray-400 mt-0.5 truncate max-w-[18rem]" :title="c.charge_label">{{ c.charge_label }}</div>
                  </td>
                  <td class="px-4 py-3 text-gray-600 whitespace-nowrap">
                    <inline-edit v-if="c.kind === 'expense'" :value="c.category_id" :options="catOptions" :display="c.category_name" @save="v => saveField(c, 'category_id', v)"/>
                    <span v-else-if="c.kind === 'payable'">{{ c.category_name }}</span>
                    <span v-else title="Set by the employee's department (Settings, department mapping)">{{ c.category_name }}</span>
                  </td>
                  <td class="px-4 py-3 text-gray-600 whitespace-nowrap">
                    <inline-edit v-if="c.kind === 'expense'" :value="c.subcategory_id" :options="subOptionsFor(c)" :display="subName(c)" placeholder="None"
                      :disabled="!subcategories.length" disabled-title="Sub-categories are not set up on this database yet"
                      @save="v => saveField(c, 'subcategory_id', v)"/>
                    <span v-else-if="isIn(c)" class="text-gray-500">Sales {{ shortDay(c.from) }}{{ c.from !== c.to ? ' to ' + shortDay(c.to) : '' }}</span>
                    <span v-else-if="c.kind === 'payable'" class="text-gray-400">One-off, from Payables</span>
                    <span v-else class="text-gray-400">Salary + employer contributions</span>
                  </td>
                  <td class="px-4 py-3 text-gray-600 whitespace-nowrap">
                    <span v-if="c.kind === 'expense' && c.line_id" title="Billed on this budget line's own schedule: change it in the expense">{{ recurrenceLabel(c.recurrence) }}</span>
                    <inline-edit v-else-if="c.kind === 'expense'" :value="c.recurrence" :options="RECURRENCE_OPTIONS" :display="recurrenceLabel(c.recurrence)" @save="v => saveField(c, 'recurrence', v)"/>
                    <span v-else>{{ kindLabel(c) }}</span>
                  </td>
                  <td v-if="isIn(c)" class="px-4 py-3 text-right text-emerald-700 font-medium tabular-nums whitespace-nowrap" :title="payoutTitle(c)">+{{ formatCents(c.amount) }}</td>
                  <td v-else class="px-4 py-3 text-right text-gray-900 tabular-nums whitespace-nowrap">{{ formatCents(c.amount) }}</td>
                </tr>
              </template>
              <tr v-if="!charges.length">
                <td colspan="6" class="px-4 py-8 text-center text-gray-400">Nothing in the {{ periodLabel }}</td>
              </tr>
            </tbody>
            <tfoot v-if="charges.length">
              <tr v-if="totalIn" class="border-t border-gray-200 text-gray-500">
                <td colspan="5" class="px-4 pt-3">Money in</td>
                <td class="px-4 pt-3 text-right text-emerald-700 tabular-nums">+{{ formatCents(totalIn) }}</td>
              </tr>
              <tr :class="totalIn ? 'text-gray-500' : 'border-t border-gray-200 text-gray-500'">
                <td colspan="5" class="px-4 pt-1">Money out</td>
                <td class="px-4 pt-1 text-right tabular-nums">{{ formatCents(total) }}</td>
              </tr>
              <tr class="border-t-2 border-gray-300 bg-gray-50">
                <td colspan="5" class="px-4 py-3 font-semibold text-gray-900">Net</td>
                <td :class="['px-4 py-3 text-right font-bold tabular-nums', net >= 0 ? 'text-emerald-700' : 'text-red-700']">{{ net >= 0 ? '+' : '' }}{{ formatCents(net) }}</td>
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

      <!-- The sales and expected renewals behind a settlement -->
      <app-modal v-if="detail" :title="detailTitle" size="max-w-6xl" @close="detail = null">
          <p class="text-sm text-gray-500 -mt-3 mb-4">This settlement pays the sales charged {{ shortDay(detail.line.from) }} to {{ shortDay(detail.line.to) }}, as downloaded from {{ detail.line.company }}. Search an id in {{ detail.line.company }} to compare a sale with its statement.</p>
          <div v-if="detail.loading" class="py-8 text-center text-gray-400">Loading...</div>
          <template v-else>
            <section class="border border-gray-200 rounded-lg">
              <button type="button" @click="salesOpen = salesOpen === '1' ? '0' : '1'" :aria-expanded="salesOpen === '1'" aria-controls="settlement-sales"
                class="w-full flex items-center gap-3 px-3 py-2.5 text-left text-sm rounded-lg hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500">
                <span class="flex-1 min-w-0 font-semibold text-gray-900">Sales already charged <span class="font-normal text-gray-500">({{ formatCount(detail.rows.length) }})</span></span>
                <span class="text-gray-700 tabular-nums whitespace-nowrap">{{ formatCents(detailTotals.net) }}</span>
                <svg :class="['w-4 h-4 flex-shrink-0 text-gray-400 transition-transform', salesOpen === '1' ? 'rotate-180' : '']" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>
              </button>
              <div v-if="salesOpen === '1'" id="settlement-sales" class="overflow-x-auto border-t border-gray-200">
                <table class="w-full text-sm">
                  <thead>
                    <tr class="bg-gray-50 text-left text-xs text-gray-500 uppercase">
                      <sort-th :sort="salesSort" col="date" class="px-3 py-2 font-medium">Date</sort-th>
                      <sort-th :sort="salesSort" col="id" class="px-3 py-2 font-medium">{{ detail.line.company }} id</sort-th>
                      <sort-th :sort="salesSort" col="paid" align="right" amount class="px-3 py-2 font-medium">Customer paid <span class="normal-case font-normal">(excl. VAT)</span></sort-th>
                      <sort-th :sort="salesSort" col="fee" align="right" amount class="px-3 py-2 font-medium">Fee</sort-th>
                      <sort-th :sort="salesSort" col="net" align="right" amount class="px-3 py-2 font-medium">You receive</sort-th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-gray-100">
                    <tr v-for="r in salesShown" :key="r.id">
                      <td class="px-3 py-1.5 whitespace-nowrap text-gray-700">{{ shortDay(r.date) }}</td>
                      <td class="px-3 py-1.5 font-mono text-xs text-gray-600 select-all">{{ r.id }}</td>
                      <td class="px-3 py-1.5 text-right tabular-nums">{{ money(r.sale_amount, r.sale_currency) }}</td>
                      <td class="px-3 py-1.5 text-right tabular-nums text-gray-500">{{ formatCents(r.fee) }}</td>
                      <td class="px-3 py-1.5 text-right tabular-nums">
                        {{ formatCents(r.net) }}<span v-if="!r.exact && detail.line.platform === 'paddle'" class="ml-1 text-[11px] text-amber-700" title="Not completed in Paddle yet: estimated">est.</span>
                      </td>
                    </tr>
                    <tr v-if="!detail.rows.length"><td colspan="5" class="px-3 py-6 text-center text-gray-400">No sale downloaded for these dates.</td></tr>
                  </tbody>
                  <tfoot v-if="detail.rows.length">
                    <tr class="border-t border-gray-200 font-semibold">
                      <td class="px-3 py-2" colspan="3">{{ formatCount(detail.rows.length) }} sale{{ detail.rows.length !== 1 ? 's' : '' }}</td>
                      <td class="px-3 py-2 text-right tabular-nums">{{ formatCents(detailTotals.fee) }}</td>
                      <td class="px-3 py-2 text-right tabular-nums">{{ formatCents(detailTotals.net) }}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </section>

            <section v-if="detail.renewals.length" class="mt-3 border border-gray-200 rounded-lg">
              <button type="button" @click="renewalsOpen = renewalsOpen === '1' ? '0' : '1'" :aria-expanded="renewalsOpen === '1'" aria-controls="settlement-renewals"
                class="w-full flex items-center gap-3 px-3 py-2.5 text-left text-sm rounded-lg hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500">
                <span class="flex-1 min-w-0 font-semibold text-gray-900">Expected renewals <span class="font-normal text-gray-500">({{ formatCount(detail.renewals.length) }})</span>
                  <span v-if="overdueCount" class="ml-1 inline-flex px-2 py-0.5 rounded-full text-xs font-normal bg-amber-100 text-amber-800">{{ formatCount(overdueCount) }} overdue</span></span>
                <span class="text-gray-700 tabular-nums whitespace-nowrap">{{ formatCents(renewalTotals(detail.renewals).net) }}</span>
                <svg :class="['w-4 h-4 flex-shrink-0 text-gray-400 transition-transform', renewalsOpen === '1' ? 'rotate-180' : '']" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>
              </button>
              <div v-if="renewalsOpen === '1'" id="settlement-renewals" class="border-t border-gray-200">
                <div class="p-3"><search-input v-model="renewalSearch" placeholder="Search an id or a plan..." aria-label="Search the expected renewals"/></div>
                <div class="overflow-x-auto border-t border-gray-100">
                  <table class="w-full text-sm">
                    <thead>
                      <tr class="bg-gray-50 text-left text-xs text-gray-500 uppercase">
                        <sort-th :sort="renewalSort" col="date" class="sticky-col px-3 py-2 font-medium" style="background-color:#f9fafb">Expected</sort-th>
                        <sort-th :sort="renewalSort" col="id" class="px-3 py-2 font-medium">Subscription id</sort-th>
                        <sort-th :sort="renewalSort" col="plan" class="px-3 py-2 font-medium">Plan</sort-th>
                        <sort-th :sort="renewalSort" col="cycle" class="px-3 py-2 font-medium">Billing cycle</sort-th>
                        <sort-th :sort="renewalSort" col="paid" align="right" amount class="px-3 py-2 font-medium">Customer pays <span class="normal-case font-normal">(excl. VAT)</span></sort-th>
                        <sort-th :sort="renewalSort" col="chance" align="right" class="px-3 py-2 font-medium">Chance of renewal</sort-th>
                        <sort-th :sort="renewalSort" col="fee" align="right" amount class="px-3 py-2 font-medium">Expected fee</sort-th>
                        <sort-th :sort="renewalSort" col="net" align="right" amount class="px-3 py-2 font-medium">You should receive</sort-th>
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-gray-100">
                      <tr v-for="r in renewalsShown" :key="r.key">
                        <td class="sticky-col px-3 py-1.5 whitespace-nowrap text-gray-700">
                          {{ shortDay(r.date) }}
                          <span v-if="r.overdue_since" class="block w-fit mt-0.5 px-2 py-0.5 rounded-full text-[11px] bg-amber-100 text-amber-800" :title="'Its billing date has passed but it is still active: check it in ' + detail.line.company + '. It counts as charged today.'">Overdue since {{ shortDay(r.overdue_since) }}</span>
                        </td>
                        <td class="px-3 py-1.5 font-mono text-xs text-gray-600 select-all">{{ r.id }}</td>
                        <td class="px-3 py-1.5 text-gray-700 min-w-[8rem]">{{ r.plan }}</td>
                        <td class="px-3 py-1.5 whitespace-nowrap text-gray-700">{{ r.cycle }}</td>
                        <td class="px-3 py-1.5 text-right tabular-nums whitespace-nowrap">{{ money(r.sale_amount, r.sale_currency) }}</td>
                        <td class="px-3 py-1.5 text-right tabular-nums text-gray-500">{{ chanceLabel(r.chance) }}</td>
                        <td class="px-3 py-1.5 text-right tabular-nums whitespace-nowrap text-gray-500">{{ formatCents(r.fee) }}</td>
                        <td class="px-3 py-1.5 text-right tabular-nums whitespace-nowrap">{{ formatCents(renewalTotals([r]).net) }}</td>
                      </tr>
                      <tr v-if="!renewalsShown.length"><td colspan="8" class="px-3 py-6 text-center text-gray-400">No renewal matches your search.</td></tr>
                    </tbody>
                    <tfoot v-if="renewalsShown.length">
                      <tr class="border-t border-gray-200 font-semibold">
                        <td class="sticky-col px-3 py-2 whitespace-nowrap">{{ formatCount(renewalsShown.length) }} renewal{{ renewalsShown.length !== 1 ? 's' : '' }}</td>
                        <td colspan="5"></td>
                        <td class="px-3 py-2 text-right tabular-nums whitespace-nowrap">{{ formatCents(renewalTotals(renewalsShown).fee) }}</td>
                        <td class="px-3 py-2 text-right tabular-nums whitespace-nowrap">{{ formatCents(renewalTotals(renewalsShown).net) }}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </div>
            </section>
            <ul class="mt-3 space-y-1 text-xs text-gray-500">
              <template v-if="detail.line.platform === 'paddle'">
                <li v-if="detail.estimated < detail.rows.length">Fee and amount received: {{ detail.line.company }}'s own figures for each completed sale, in {{ detail.currency }}.</li>
                <li v-if="detail.estimated">{{ detail.estimated }} sale{{ detail.estimated !== 1 ? 's are' : ' is' }} not completed in Paddle yet (est.): estimated from what Paddle kept on your recent completed sales.</li>
              </template>
              <template v-else>
                <li>Amount of each sale: what the customer paid after discounts, excluding VAT, converted at the European Central Bank rate.</li>
                <li>Fee deducted by Vintana: {{ detail.pct }}% + {{ formatCents(Math.round(detail.fixed * 100), 'EUR') }} per sale (Settings > Subscription platforms).</li>
              </template>
              <li v-if="detail.renewals.length">Expected renewals: active subscriptions due by {{ shortDay(detail.line.to) }}. The fee and what you should receive are multiplied by the chance of renewal (Cashflow > Subscription churn). Total: {{ formatCents(renewalTotals(detail.renewals).gross) }} before fees.</li>
              <li class="text-gray-700">Expected: {{ formatCents(detail.line.gross) }} minus {{ formatCents(detail.line.fees) }} fees = <strong>{{ formatCents(detail.line.amount) }}</strong>.</li>
            </ul>
          </template>
          <template #footer>
            <button @click="detail = null" class="px-4 py-2 text-sm border border-gray-200 rounded-lg hover:bg-gray-50">Close</button>
          </template>
      </app-modal>

      <payable-modal v-if="editingPayable" :payable="editingPayable" @saved="load" @close="editingPayable = null"/>
      <expense-modal v-if="modalItemId !== null" :item-id="modalItemId" :categories="categories" :subcategories="subcategories"
        @close="modalItemId = null" @saved="load" @lookups-changed="load"/>
    </div>
  `,
};
