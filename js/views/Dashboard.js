import { query } from '../db.js';
import { cashPosition, cashSourceText, monthEnd } from '../bank.js';
import { loadLiveBalances } from '../liveBalances.js';
import { loadMrrSeries, mrrChartDatasets, mrrRevenueLine } from '../profitwell.js';
import { loadScenarioEmployees, employeeCost, isEmployedIn, isPaidIn, payrollCategory } from '../payroll.js';
import {
  formatCents, formatPct, formatDelta, monthLabel,
  currentMonth, prevMonth, nextMonth, ordinalDay,
} from '../utils.js';
import {
  loadExpenseValues, computeUpcomingCharges, computePayrollCharges, horizonMonth,
  runwayFromData, formatRunway, ITEMS_WITH_LAST_CHARGE_SQL, RUNWAY_DAYS, attachLineSchedules,
} from '../charges.js';
import { getBaseScenarioId } from '../schema.js';
import { saveRunwayDay, loadRunwayHistory, today } from '../runwayHistory.js';
import { loadCategoryLookups } from '../expenses.js';
import { loadSubscriptionCash, payoutLine } from '../subscriptions.js';
import { addDays, localToday } from '../payouts.js';
import { useSort } from '../sort.js';
import ExpenseModal from '../../components/ExpenseModal.js';
import EmployeeModal from '../../components/EmployeeModal.js';
import PayableModal from '../../components/PayableModal.js';
import { loadPayables, runwayPayables } from '../payables.js';
import { confidential, MASK } from '../confidential.js';

const RENEWAL_DAYS = 7;
const HISTORY_DAYS = 90; // how far back the runway history chart goes

const COLORS = ['#6366f1', '#f59e0b', '#10b981', '#ef4444', '#8b5cf6'];
const COGS_PREFIX = 'Cost of Goods Sold'; // the COGS expense category, "Cost of Goods Sold (COGS)"
const REVENUE_LINE = '_revenue'; // hidden dataset the expenses line shades against (not in legend or tooltip)

function centsTooltip(ctx) { return formatCents(Math.round(ctx.raw * 100)); }
function centsTick(v) { return formatCents(Math.round(v * 100)); }

export default {
  name: 'DashboardView',
  components: { ExpenseModal, EmployeeModal, PayableModal },
  setup() {
    const { ref, computed, onMounted, onBeforeUnmount, watch, inject, nextTick } = Vue;
    const scenarioId = inject('scenarioId');
    const dateRange = inject('dateRange');
    const settings = inject('settings');
    const mrrVersion = inject('mrrVersion', Vue.ref(0));

    const loading = ref(true);
    const revenueNow = ref(0), revenuePrev = ref(0);
    const cashBalance = ref(null);
    const cashSource = ref(''); // where the cash figure comes from (live balances, statements)
    const totalExpenses = ref(0), totalPayroll = ref(0), payrollPaid = ref(0);
    // Next month, for its burn rate: expenses, payroll paid then, and money in (settlements, else MRR)
    const nextMonthKey = ref(nextMonth(currentMonth()));
    const expensesNext = ref(0), payrollPaidNext = ref(0), revenueNext = ref(0), settlementsNext = ref(null);
    const mrrSeries = ref(null), expensesByCat = ref([]);
    const renewals = ref([]), payrollDue = ref([]), payoutsDue = ref([]), payablesDue = ref([]);
    const settlementsNow = ref(null); // this month's expected settlements (cents), null when the platforms aren't synced
    const cogsByMonth = ref({}); // cents: COGS expenses + payroll of departments mapped to COGS
    const expensesByMonth = ref({}); // cents, expenses + payroll, for the chart's months
    const mrrCanvasRef = ref(null), expenseCanvasRef = ref(null), marginCanvasRef = ref(null), runwayCanvasRef = ref(null);
    const runwayHistory = ref([]); // [{ day, days }] for the base scenario, oldest first
    let charts = [];

    // Editing a renewal (expense) or a person in the payroll due, without leaving the Dashboard
    const people = ref([]), scenarioIsBase = ref(true);
    const categories = ref([]), subcategories = ref([]);
    const editingExpenseId = ref(null), editingEmployee = ref(null), editingPayable = ref(null);
    const departments = computed(() => [...new Set(people.value.map(e => e.department).filter(Boolean))]);
    async function loadLookups() {
      try { ({ categories: categories.value, subcategories: subcategories.value } = await loadCategoryLookups()); }
      catch { /* the form still opens; its category list is then empty */ }
    }
    const openCharge = c => {
      if (c.kind === 'payroll') editingEmployee.value = c.employee;
      else if (c.kind === 'payable') editingPayable.value = c.payable;
      else editingExpenseId.value = c.id;
    };

    const hasMrr = computed(() => !!mrrSeries.value && mrrSeries.value.months.some(m => mrrSeries.value.totals[m]));

    // Next 7 days: what the listed charges add up to, and payroll falling in the same days
    const sumOf = list => list.reduce((s, c) => s + c.amount, 0);
    const renewalsTotal = computed(() => sumOf(renewals.value));
    const payrollTotal = computed(() => sumOf(payrollDue.value));
    const payoutsTotal = computed(() => sumOf(payoutsDue.value));
    const payablesTotal = computed(() => sumOf(payablesDue.value));
    const grandTotal = computed(() => payoutsTotal.value - renewalsTotal.value - payrollTotal.value - payablesTotal.value);
    const movements = computed(() => [...payoutsDue.value, ...renewals.value, ...payrollDue.value, ...payablesDue.value]
      .sort((x, y) => x.date - y.date || (x.kind === 'payout') - (y.kind === 'payout')));
    const movementSort = useSort('dashboard.upcoming', { col: 'date', asc: true });
    const movementsShown = computed(() => movementSort.apply(movements.value, {
      name: r => (r.name || '').toLowerCase(),
      company: r => (r.company || '').toLowerCase(),
      amount: r => r.amount,
      date: r => r.date.getTime(),
    }));
    const payrollLabel = computed(() => {
      const list = payrollDue.value;
      if (!list.length) return '';
      const people = new Set(list.map(c => c.key.split(':')[1])).size;
      const days = [...new Set(list.map(c => c.date.getTime()))];
      const when = days.length === 1
        ? ' · ' + list[0].date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }) : '';
      return `${people} ${people === 1 ? 'person' : 'people'}${when}`;
    });

    const mrr = computed(() => revenueNow.value);
    const mrrDelta = computed(() => formatDelta(revenueNow.value, revenuePrev.value));
    const arr = computed(() => revenueNow.value * 12);
    const arrDelta = computed(() => ({ abs: mrrDelta.value.abs * 12, pct: mrrDelta.value.pct }));
    // Money in this month: the expected settlements from the subscription platforms once synced, else MRR
    // Cash: the payroll paid this month (last month's work)
    const burnRate = computed(() => totalExpenses.value + payrollPaid.value - (settlementsNow.value ?? revenueNow.value));
    const burnRateNext = computed(() => expensesNext.value + payrollPaidNext.value - (settlementsNext.value ?? revenueNext.value));
    // A negative burn is money left over: the card says so and shows the surplus
    const burnTitle = computed(() => burnRate.value < 0 ? 'Positive cash flow this month' : 'Burn rate this month');
    const burnSubtitle = computed(() => `Next month, ${monthLabel(nextMonthKey.value)}: ${
      burnRateNext.value < 0 ? 'positive cash flow of ' + formatCents(-burnRateNext.value) : formatCents(burnRateNext.value)}`);
    // How long today's cash, plus the expected settlements, covers the upcoming charges (days), else cash / monthly burn
    const runwayInfo = ref({ unit: 'none' });
    const runwayText = computed(() => formatRunway(runwayInfo.value));
    const runwayBar = computed(() => {
      const r = runwayInfo.value;
      // The bar's length and colour would show the runway
      if (confidential.value) return { pct: 0, color: 'bg-gray-300', ticks: [] };
      if (r.unit === 'days') return { pct: Math.min(r.value / RUNWAY_DAYS * 100, 100), color: r.value < 14 ? 'bg-red-500' : 'bg-amber-400',
        ticks: ['0', '10', '20', '30 days'] };
      const m = r.months || 0;
      return { pct: Math.min(m / 36 * 100, 100), color: m < 6 ? 'bg-red-500' : m < 12 ? 'bg-amber-400' : 'bg-emerald-500', ticks: ['0', '12', '24', '36 mo'] };
    });
    const runwayWhen = computed(() => {
      const r = runwayInfo.value;
      if (r.unit !== 'days') return '';
      if (confidential.value) return `Cash runs out ${MASK}`;
      const when = r.value === 0 ? 'today' : r.runsOutOn.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
      const c = r.blockedBy;
      const what = !c ? '' : c.kind === 'payroll' ? `payroll (${c.name})` : `${c.name} (${formatCents(c.amount)})`;
      return `Cash runs out ${when}${what ? ', before ' + what : ''}`;
    });
    // Gross margin per month: (MRR - cost of goods sold) / MRR, in %; null without MRR
    const grossMargin = computed(() => {
      const s = mrrSeries.value;
      if (!s) return {};
      return Object.fromEntries(s.months.map(m => {
        const mrr = s.totals[m] || 0;
        return [m, mrr > 0 ? (mrr - (cogsByMonth.value[m] || 0)) / mrr * 100 : null];
      }));
    });
    // The latest actual month's margin, for the card's header
    const marginNow = computed(() => {
      const s = mrrSeries.value;
      if (!s) return null;
      const m = [...s.months].reverse().find(x => s.isActual(x) && grossMargin.value[x] !== null);
      return m ? { month: m, pct: grossMargin.value[m] } : null;
    });

    // Only the latest load may show its results: an earlier one can finish after it
    let loadSeq = 0;
    async function loadData() {
      const run = ++loadSeq;
      // On a fresh page load the scenario arrives a moment later, and loads the page then
      if (!scenarioId.value) return;
      loading.value = true;
      const sid = scenarioId.value, month = currentMonth(), prev = prevMonth(month), next = nextMonth(month);
      const range = dateRange.value;
      try {
        const start = range?.start || month, end = range?.end || month;
        const [series, cash, expenses, scenarioEmp, mrrAround, expCat, cogsMonths, renewItems, renewValues, expMonths, subCash, bills, expensesNextRows] =
          await Promise.all([
            loadMrrSeries(sid, start, end),
            // Live balances are refreshed first when the cached ones are more than a day old
            loadLiveBalances(settings.value).catch(() => null).then(() => cashPosition()).catch(() => null),
            query(`SELECT COALESCE(SUM(amount), 0) AS v FROM expense_values WHERE scenario_id = ? AND month = ?`, [sid, month]),
            loadScenarioEmployees(sid),
            loadMrrSeries(sid, prev, next),
            query(`SELECT ec.name AS category, COALESCE(SUM(ev.amount), 0) AS total FROM expense_values ev JOIN expense_items ei ON ev.expense_item_id = ei.id JOIN expense_categories ec ON ei.category_id = ec.id WHERE ev.scenario_id = ? AND ev.month = ? GROUP BY ec.name ORDER BY total DESC`, [sid, month]),
            query(`SELECT ev.month, COALESCE(SUM(ev.amount), 0) AS total FROM expense_values ev
                   JOIN expense_items ei ON ei.id = ev.expense_item_id JOIN expense_categories ec ON ec.id = ei.category_id
                   WHERE ev.scenario_id = ? AND ev.month >= ? AND ev.month <= ? AND ec.name LIKE ? GROUP BY ev.month`,
                  [sid, start, end, COGS_PREFIX + '%']),
            query(ITEMS_WITH_LAST_CHARGE_SQL).then(rows => attachLineSchedules(rows, sid)),
            loadExpenseValues(sid, month, horizonMonth(RUNWAY_DAYS)),
            query(`SELECT month, COALESCE(SUM(amount), 0) AS total FROM expense_values
                   WHERE scenario_id = ? AND month >= ? AND month <= ? GROUP BY month`, [sid, start, end]),
            // Settlements: to the end of next month (both burn rates) and the next RUNWAY_DAYS days (runway, table)
            loadSubscriptionCash(sid, [addDays(localToday(), RUNWAY_DAYS), monthEnd(next)].sort()[1], settings.value).catch(() => null),
            loadPayables({ unpaid: true }),
            query(`SELECT COALESCE(SUM(amount), 0) AS v FROM expense_values WHERE scenario_id = ? AND month = ?`, [sid, next]),
          ]);
        if (run !== loadSeq) return;

        revenueNow.value = mrrAround.totals[month] || 0;
        revenuePrev.value = mrrAround.totals[prev] || 0;
        cashBalance.value = cash ? cash.total : null;
        cashSource.value = cashSourceText(cash);
        totalExpenses.value = expenses[0]?.v || 0;
        nextMonthKey.value = next;
        revenueNext.value = mrrAround.totals[next] || 0;
        expensesNext.value = expensesNextRows[0]?.v || 0;
        // The scenario's people (base employees with its changes, plus its own hires), as on the Payroll page
        const people = scenarioEmp.employees;
        setPeople(scenarioEmp);
        const payrollIn = m => people.filter(e => isEmployedIn(e, m)).reduce((s, e) => s + employeeCost(e), 0);
        totalPayroll.value = payrollIn(month);
        payrollPaid.value = people.filter(e => isPaidIn(e, month)).reduce((s, e) => s + employeeCost(e), 0);
        payrollPaidNext.value = people.filter(e => isPaidIn(e, next)).reduce((s, e) => s + employeeCost(e), 0);

        mrrSeries.value = series;
        const expMap = Object.fromEntries(expMonths.map(r => [r.month, r.total]));
        expensesByMonth.value = Object.fromEntries(series.months.map(m => [m, (expMap[m] || 0) + payrollIn(m)]));
        expensesByCat.value = expCat;
        const cogsExp = Object.fromEntries(cogsMonths.map(r => [r.month, r.total]));
        const deptMap = settings.value?.dept_mapping;
        const cogsPayroll = m => people.filter(e => isEmployedIn(e, m) && payrollCategory(e.department, deptMap).startsWith(COGS_PREFIX))
          .reduce((s, e) => s + employeeCost(e), 0);
        cogsByMonth.value = Object.fromEntries(series.months.map(m => [m, (cogsExp[m] || 0) + cogsPayroll(m)]));

        // Same lines as the Cash Calendar, soonest first
        const todayIso = localToday();
        const upcomingPayouts = (subCash?.payouts || []).filter(p => p.date >= todayIso && p.date <= addDays(todayIso, RUNWAY_DAYS) && p.net).map(payoutLine);
        settlementsNow.value = subCash?.synced ? (subCash.byMonth[month]?.total || 0) : null;
        settlementsNext.value = subCash?.synced ? (subCash.byMonth[next]?.total || 0) : null;
        renewals.value = computeUpcomingCharges(renewItems, renewValues, RENEWAL_DAYS);
        payrollDue.value = computePayrollCharges(people, RENEWAL_DAYS, settings.value?.payroll_pay_day, settings.value?.dept_mapping);
        const weekEnd = new Date(); weekEnd.setHours(0, 0, 0, 0); weekEnd.setDate(weekEnd.getDate() + RENEWAL_DAYS);
        payoutsDue.value = upcomingPayouts.filter(p => p.date <= weekEnd);
        const payables = runwayPayables(bills, settings.value?.dept_mapping);
        payablesDue.value = payables.upcoming.filter(b => b.date <= weekEnd);
        runwayInfo.value = runwayFromData({ items: renewItems, values: renewValues, people, payouts: upcomingPayouts, payables, settings: settings.value,
          cash: cashBalance.value, burn: burnRate.value });
        // The base scenario's runway is kept day by day (the latest figure of the day wins), then charted
        const isBase = sid === await getBaseScenarioId().catch(() => null);
        if (isBase) await saveRunwayDay(runwayInfo.value).catch(() => {});
        const from = new Date();
        from.setDate(from.getDate() - HISTORY_DAYS);
        if (run === loadSeq) runwayHistory.value = await loadRunwayHistory(today(from)).catch(() => []);
      } catch (e) { console.error('Dashboard load error:', e); }
      finally { if (run === loadSeq) { loading.value = false; await nextTick(); renderCharts(); } }
    }

    function setPeople(res) { people.value = res.employees; scenarioIsBase.value = res.isBase; }

    function destroyCharts() { charts.forEach(c => c.destroy()); charts = []; }

    function makeChart(canvasRef, config) {
      if (!canvasRef.value) return;
      const c = new Chart(canvasRef.value.getContext('2d'), config);
      charts.push(c);
    }

    function renderCharts() {
      destroyCharts();
      // Path to profitability: MRR and expenses (incl. payroll); the gap is shaded red where expenses are higher
      // (burn) and green where MRR is higher (profit)
      const s = mrrSeries.value;
      if (s && s.months.length) {
        const expenses = s.months.map(m => (expensesByMonth.value[m] || 0) / 100);
        const revenue = mrrRevenueLine(s);
        const datasets = [];
        if (hasMrr.value) {
          datasets.push(...mrrChartDatasets(s).map(d => ({ ...d, fill: false })));
          datasets.push({ label: REVENUE_LINE, data: revenue, borderColor: 'transparent', backgroundColor: 'transparent',
            borderWidth: 0, pointRadius: 0, pointHoverRadius: 0, pointHitRadius: 0, fill: false, tension: 0.3 });
        }
        datasets.push({
          label: 'Expenses (inc. payroll)', data: expenses, borderColor: '#ef4444', backgroundColor: '#ef4444',
          tension: 0.3, pointRadius: 2, borderWidth: 2,
          fill: hasMrr.value
            ? { target: datasets.length - 1, above: 'rgba(239,68,68,0.15)', below: 'rgba(16,185,129,0.18)' }
            : false,
        });
        makeChart(mrrCanvasRef, {
          type: 'line',
          data: { labels: s.months.map(monthLabel), datasets },
          options: { responsive: true, maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
              legend: { position: 'bottom', labels: { usePointStyle: true, boxWidth: 8, filter: i => i.text !== REVENUE_LINE } },
              tooltip: {
                filter: i => i.dataset.label !== REVENUE_LINE && i.raw !== null,
                callbacks: {
                  label: c => `${c.dataset.label}: ${centsTooltip(c)}`,
                  footer: items => {
                    if (!hasMrr.value || !items.length) return '';
                    const i = items[0].dataIndex;
                    const gap = Math.round((expenses[i] - revenue[i]) * 100);
                    return gap > 0 ? `Burn: ${formatCents(gap)}` : `Profit: ${formatCents(-gap)}`;
                  },
                },
              },
            },
            scales: { y: { beginAtZero: true, ticks: { callback: centsTick, maxTicksLimit: 6 }, grid: { color: '#f3f4f6' } }, x: { grid: { display: false } } },
          },
        });
      }
      // Runway history: days of runway, one point per recorded day; a gap where the company wasn't burning cash
      if (runwayHistory.value.length > 1) {
        const h = runwayHistory.value;
        const dayLabel = d => new Date(d + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
        makeChart(runwayCanvasRef, {
          type: 'line',
          data: { labels: h.map(r => dayLabel(r.day)), datasets: [{ label: 'Runway', data: h.map(r => r.days),
            borderColor: '#6366f1', backgroundColor: 'rgba(99,102,241,0.08)', fill: true, tension: 0.3,
            pointRadius: h.length > 45 ? 0 : 2, pointHoverRadius: 4, pointHitRadius: 8, borderWidth: 2, spanGaps: false }] },
          options: { responsive: true, maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: { legend: { display: false },
              tooltip: { callbacks: { label: c => c.raw === null ? 'Not burning cash' : `${c.raw} day${c.raw === 1 ? '' : 's'}` } } },
            scales: { y: { beginAtZero: true, ticks: { maxTicksLimit: 5, callback: v => v + ' d' }, grid: { color: '#f3f4f6' } },
              x: { grid: { display: false }, ticks: { maxTicksLimit: 6, autoSkip: true } } },
          },
        });
      }
      // Expense bar chart
      if (expensesByCat.value.length) {
        const labels = expensesByCat.value.map(d => d.category);
        makeChart(expenseCanvasRef, {
          type: 'bar',
          data: { labels, datasets: [{ data: expensesByCat.value.map(d => d.total / 100), backgroundColor: COLORS.slice(0, labels.length), borderRadius: 4, barThickness: 24 }] },
          options: { responsive: true, maintainAspectRatio: false, indexAxis: 'y',
            plugins: { legend: { display: false }, tooltip: { callbacks: { label: centsTooltip } } },
            scales: { x: { beginAtZero: true, ticks: { callback: centsTick, maxTicksLimit: 5 }, grid: { color: '#f3f4f6' } }, y: { grid: { display: false } } },
          },
        });
      }
      // Gross margin over time: actual months solid, planned months dashed (joined at the last actual month)
      if (s && hasMrr.value) {
        const gm = grossMargin.value;
        const val = m => (gm[m] === null || gm[m] === undefined ? null : Math.round(gm[m] * 10) / 10);
        const actual = s.months.map(m => (s.isActual(m) ? val(m) : null));
        const planned = s.months.map(m => (!s.isActual(m) || m === s.lastActual ? val(m) : null));
        const datasets = [{ label: 'Gross margin', data: actual, borderColor: '#10b981', backgroundColor: 'rgba(16,185,129,0.08)',
          fill: true, tension: 0.3, pointRadius: 2, borderWidth: 2, spanGaps: false }];
        if (s.months.some(m => !s.isActual(m))) {
          datasets.push({ label: 'Planned', data: planned, borderColor: '#10b981', borderDash: [6, 4], fill: false, tension: 0.3, pointRadius: 2, borderWidth: 2 });
        }
        makeChart(marginCanvasRef, {
          type: 'line',
          data: { labels: s.months.map(monthLabel), datasets },
          options: { responsive: true, maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
              legend: { display: datasets.length > 1, position: 'bottom', labels: { usePointStyle: true, boxWidth: 8 } },
              tooltip: { filter: i => i.raw !== null, callbacks: { label: c => `${c.dataset.label}: ${c.raw.toFixed(1)}%` } },
            },
            scales: { y: { suggestedMin: 0, suggestedMax: 100, ticks: { callback: v => v + '%', maxTicksLimit: 6 }, grid: { color: '#f3f4f6' } }, x: { grid: { display: false } } },
          },
        });
      }
    }

    onMounted(() => { loadData(); loadLookups(); });
    onBeforeUnmount(() => destroyCharts());
    watch(() => [scenarioId.value, dateRange.value, mrrVersion.value], () => loadData(), { deep: true });

    function formatRenewalDate(item) {
      const d = item.date;
      const ml = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
      return `${ml[d.getMonth()]} ${ordinalDay(d.getDate())}`;
    }

    return {
      loading, mrr, mrrDelta, arr, arrDelta, cashBalance, cashSource, burnRate, burnTitle, burnSubtitle, runwayInfo, runwayText, runwayBar, runwayWhen, RUNWAY_DAYS,
      mrrSeries, hasMrr, expensesByCat, marginNow, monthLabel, renewals, payrollDue, payoutsDue, payablesDue, payablesTotal, editingPayable, movements, movementSort, movementsShown, renewalsTotal, payrollTotal, payoutsTotal, grandTotal, payrollLabel, settlementsNow,
      categories, subcategories, editingExpenseId, editingEmployee, departments, scenarioIsBase, scenarioId, openCharge, loadData, loadLookups,
      mrrCanvasRef, expenseCanvasRef, marginCanvasRef, runwayCanvasRef, runwayHistory, HISTORY_DAYS, formatCents, formatRenewalDate, RENEWAL_DAYS,
    };
  },
  template: `
<div class="max-w-7xl mx-auto">
  <h1 class="text-2xl font-bold text-gray-900 mb-6">Dashboard</h1>
  <div v-if="loading" class="text-gray-400 py-12 text-center">Loading...</div>
  <div v-else class="space-y-6">
    <!-- Row 1: KPI Cards -->
    <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
      <kpi-card title="MRR" :value="mrr" :delta="mrrDelta" subtitle="Monthly recurring revenue" />
      <kpi-card title="ARR" :value="arr" :delta="arrDelta" subtitle="Annual recurring revenue" />
      <kpi-card title="Cash balance" :value="cashBalance !== null ? cashBalance : 'No data'" :format="cashBalance !== null ? 'currency' : 'text'" :subtitle="cashSource" />
      <kpi-card :title="burnTitle" :value="Math.abs(burnRate)" :subtitle="burnSubtitle" />
    </div>
    <!-- Row 2: Charts -->
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <div class="bg-white rounded-xl border border-gray-200 p-5">
        <h2 class="text-sm font-semibold text-gray-700 mb-4">Path to profitability <span class="font-normal text-gray-400">MRR vs expenses incl. payroll</span></h2>
        <chart-frame height="280px" title="Path to profitability: MRR vs expenses incl. payroll"><canvas ref="mrrCanvasRef" role="img" aria-label="MRR and expenses including payroll by month; the gap is shaded red where expenses are higher and green where MRR is higher"></canvas></chart-frame>
        <p v-if="!hasMrr" class="text-xs text-gray-400 text-center mt-2">No MRR for this period. Sync ProfitWell in Settings.</p>
      </div>
      <div class="bg-white rounded-xl border border-gray-200 p-5">
        <h2 class="text-sm font-semibold text-gray-700 mb-4">Gross margin
          <span v-if="marginNow" class="font-normal text-gray-400">{{ marginNow.pct.toFixed(1) }}% in {{ monthLabel(marginNow.month) }} · MRR minus COGS (incl. COGS payroll)</span>
          <span v-else class="font-normal text-gray-400">MRR minus COGS (incl. COGS payroll)</span>
        </h2>
        <chart-frame height="280px" title="Gross margin"><canvas ref="marginCanvasRef" role="img" aria-label="Gross margin by month, in percent"></canvas></chart-frame>
        <p v-if="!hasMrr" class="text-xs text-gray-400 text-center mt-2">Gross margin needs MRR. Sync ProfitWell in Settings.</p>
      </div>
    </div>
    <!-- Row 3: Runway + expenses by category -->
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <div class="bg-white rounded-xl border border-gray-200 p-5">
        <h2 class="text-sm font-semibold text-gray-700 mb-3">Runway</h2>
        <div v-if="runwayInfo.unit !== 'none' && runwayInfo.unit !== 'positive'">
          <div class="text-3xl font-bold text-gray-900">
            {{ runwayText.value }}
            <span class="text-base font-normal text-gray-500">{{ runwayText.unit }}</span>
          </div>
          <p v-if="runwayInfo.unit === 'days'" class="text-sm text-gray-600 mt-1">{{ runwayWhen }}</p>
          <p v-else class="text-xs text-gray-400 mt-1">Cash, plus the settlements expected meanwhile, covers every charge of the next {{ RUNWAY_DAYS }} days; estimated from the monthly burn.</p>
          <p v-if="runwayInfo.late" class="text-xs text-red-700 mt-1">Counts {{ formatCents(runwayInfo.late) }} of late payables as already spent. <router-link to="/payables" class="underline">Open Payables</router-link></p>
          <div class="mt-3 w-full bg-gray-100 rounded-full h-2.5">
            <div class="h-2.5 rounded-full transition-all" :class="runwayBar.color" :style="{ width: runwayBar.pct + '%' }"></div>
          </div>
          <div class="flex justify-between text-xs text-gray-400 mt-1">
            <span v-for="t in runwayBar.ticks" :key="t">{{ t }}</span>
          </div>
        </div>
        <div v-else class="text-gray-400 text-sm py-4">
          {{ cashBalance === null ? 'No cash data available' : 'Company is net positive' }}
        </div>
        <div class="mt-5 pt-4 border-t border-gray-100">
          <h3 class="text-xs font-medium text-gray-500 mb-2">Runway over time <span class="font-normal text-gray-400">base scenario, last {{ HISTORY_DAYS }} days</span></h3>
          <chart-frame v-if="runwayHistory.length > 1" height="140px" title="Runway over time, base scenario"><canvas ref="runwayCanvasRef" role="img" aria-label="Runway in days, one point per day, over the last 90 days"></canvas></chart-frame>
          <p v-else class="text-xs text-gray-400">Runway is recorded once a day when Vintana is opened; the chart appears from the second day.</p>
        </div>
      </div>
      <div class="bg-white rounded-xl border border-gray-200 p-5">
        <h2 class="text-sm font-semibold text-gray-700 mb-3">Expenses by category <span class="font-normal text-gray-400">this month</span></h2>
        <chart-frame height="200px" title="Expenses by category, this month"><canvas ref="expenseCanvasRef"></canvas></chart-frame>
        <p v-if="expensesByCat.length === 0" class="text-sm text-gray-400 text-center py-8">No expense data for this month</p>
      </div>
    </div>
    <!-- Row 4: Upcoming cash movements -->
    <div class="bg-white rounded-xl border border-gray-200 p-5">
      <div class="flex items-center justify-between mb-4 gap-3 flex-wrap">
        <h2 class="text-sm font-semibold text-gray-700">Upcoming cash movements <span class="font-normal text-gray-400">(next {{ RENEWAL_DAYS }} days, click a charge to edit it)</span></h2>
        <router-link to="/calendar" class="text-xs text-indigo-600 hover:text-indigo-800">Open the Cash Calendar</router-link>
      </div>
      <div v-if="renewals.length || payrollDue.length || payoutsDue.length || payablesDue.length" class="overflow-x-auto">
      <table class="w-full text-sm whitespace-nowrap">
        <thead>
          <tr class="text-left text-xs text-gray-500 uppercase tracking-wider border-b border-gray-100">
            <sort-th :sort="movementSort" col="name" class="sticky-col pb-2 pr-3 font-medium">Name</sort-th>
            <sort-th :sort="movementSort" col="company" class="pb-2 pr-3 font-medium">Company</sort-th>
            <sort-th :sort="movementSort" col="amount" align="right" amount class="pb-2 font-medium">Amount</sort-th>
            <sort-th :sort="movementSort" col="date" align="right" class="pb-2 font-medium">Date</sort-th>
          </tr>
        </thead>
        <tbody>
          <!-- Every movement, in date order unless sorted by another column. Settlements (money in) are green; a charge opens its expense, or the person's payroll -->
          <template v-for="r in movementsShown" :key="r.key">
            <tr v-if="r.kind === 'payout'" class="border-b border-gray-50 bg-emerald-50/40">
              <td class="sticky-col py-2.5 pr-3 text-gray-900" style="background-color:inherit">{{ r.name }}
                <span class="ml-1 inline-flex items-center px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[11px]">Settlement</span></td>
              <td class="py-2.5 text-gray-500">{{ r.company }}</td>
              <td class="py-2.5 text-right tabular-nums text-emerald-700 font-medium" :title="formatCents(r.gross) + ' of sales excl. VAT, minus ' + formatCents(r.fees) + ' fees'">+{{ formatCents(r.amount) }}</td>
              <td class="py-2.5 text-right text-gray-500">{{ formatRenewalDate(r) }}</td>
            </tr>
            <tr v-else @click="openCharge(r)" @keydown.enter="openCharge(r)" tabindex="0"
              :aria-label="'Edit ' + r.name" class="group border-b border-gray-50 hover:bg-gray-50 cursor-pointer focus:outline-none focus-visible:bg-indigo-50">
              <td class="sticky-col py-2.5 pr-3 text-gray-900">{{ r.name }}<edit-hint/>
                <span v-if="r.kind === 'payroll'" class="ml-1 inline-flex items-center px-1.5 py-0.5 rounded bg-gray-100 text-gray-500 text-[11px]">Payroll</span>
                <span v-if="r.kind === 'payable'" class="ml-1 inline-flex items-center px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 text-[11px]">Payable</span></td>
              <td class="py-2.5 text-gray-500">{{ r.company || '' }}</td>
              <td class="py-2.5 text-right tabular-nums text-gray-900">{{ formatCents(r.amount) }}</td>
              <td class="py-2.5 text-right text-gray-500" :title="r.estimated ? 'Estimated from the monthly spend' : ''">{{ r.estimated ? '≈ ' : '' }}{{ formatRenewalDate(r) }}</td>
            </tr>
          </template>
        </tbody>
        <tfoot class="text-sm">
          <!-- Sub-lines, muted, then the net total: a heavier rule, a tinted band and a larger bold amount -->
          <tr v-if="payoutsDue.length" class="text-gray-500">
            <td colspan="2" class="sticky-col pt-3 pr-3" style="box-shadow:none">Settlements expected</td>
            <td class="pt-3 text-right tabular-nums text-emerald-700">+{{ formatCents(payoutsTotal) }}</td>
            <td></td>
          </tr>
          <tr v-if="renewals.length" class="text-gray-500">
            <td colspan="2" class="sticky-col pr-3" :class="payoutsDue.length ? 'pt-1' : 'pt-3'" style="box-shadow:none">Renewals</td>
            <td class="text-right tabular-nums" :class="payoutsDue.length ? 'pt-1' : 'pt-3'">{{ formatCents(renewalsTotal) }}</td>
            <td></td>
          </tr>
          <tr v-if="payrollDue.length" class="text-gray-500">
            <td colspan="2" class="sticky-col pt-1 pr-3" style="box-shadow:none">Payroll due <span class="text-gray-400">{{ payrollLabel }}</span></td>
            <td class="pt-1 text-right tabular-nums">{{ formatCents(payrollTotal) }}</td>
            <td></td>
          </tr>
          <tr v-if="payablesDue.length" class="text-gray-500">
            <td colspan="2" class="sticky-col pt-1 pr-3" style="box-shadow:none">Payables due</td>
            <td class="pt-1 text-right tabular-nums">{{ formatCents(payablesTotal) }}</td>
            <td></td>
          </tr>
          <tr class="border-t-2 border-gray-300 bg-gray-50">
            <td colspan="2" class="sticky-col py-3 pl-2 pr-3 font-semibold text-gray-900" style="background-color:#f9fafb;box-shadow:none">Net cash movement in the next {{ RENEWAL_DAYS }} days</td>
            <td :class="['py-3 text-right text-base font-bold tabular-nums', grandTotal >= 0 ? 'text-emerald-700' : 'text-gray-900']">{{ grandTotal >= 0 ? '+' : '' }}{{ formatCents(grandTotal) }}</td>
            <td class="bg-gray-50"></td>
          </tr>
        </tfoot>
      </table>
      </div>
      <p v-else class="text-sm text-gray-400 py-4 text-center">No charges, payroll, payables or settlements in the next {{ RENEWAL_DAYS }} days</p>
    </div>
  </div>
  <payable-modal v-if="editingPayable" :payable="editingPayable" @saved="loadData" @close="editingPayable = null"/>
  <expense-modal v-if="editingExpenseId !== null" :item-id="editingExpenseId" :categories="categories" :subcategories="subcategories"
    @close="editingExpenseId = null" @saved="loadData" @lookups-changed="loadLookups"/>
  <employee-modal v-if="editingEmployee" :employee="editingEmployee" :scenario-id="scenarioId" :scenario-is-base="scenarioIsBase"
    :departments="departments" @saved="loadData" @close="editingEmployee = null"/>
</div>
  `,
};
