import { hasCredentials, query } from './db.js';
import { checkSchema, getSettings, ensureSchemaUpgrades } from './schema.js';
import { currentMonth, addMonths, prevMonth, monthLabelFull, setReportingCurrency } from './utils.js';
import { autoSync } from './profitwell.js';
import { autoSyncSubscriptions } from './subscriptions.js';
import { recomputeDaily, recomputeComputedExpenses } from './budget.js';
import { recordRunwayIfMissing } from './runwayHistory.js';
import { loadCards, expiryReminder, cardsNeedingReplacement } from './cards.js';
import { loadPayables, lateReminder, isLate } from './payables.js';
import { confidential, toggleConfidential, amountDirective, installChartMask } from './confidential.js';

import Sidebar from '../components/Sidebar.js';
import KpiCard from '../components/KpiCard.js';
import DataTable from '../components/DataTable.js';
import MonthPicker from '../components/MonthPicker.js';
import ScenarioSelector from '../components/ScenarioSelector.js';
import ChartWrapper from '../components/ChartWrapper.js';
import ChartFrame from '../components/ChartFrame.js';
import ChartModeToggle from '../components/ChartModeToggle.js';
import SearchInput from '../components/SearchInput.js';
import SortTh from '../components/SortTh.js';
import AppModal from '../components/AppModal.js';
import EditHint from '../components/EditHint.js';
import FormulaInput from '../components/FormulaInput.js';

import LoginView from './views/Login.js';
import DashboardView from './views/Dashboard.js';
import ExpensesView from './views/Expenses.js';
import RevenueView from './views/Revenue.js';
import PayrollView from './views/Payroll.js';
import ProfitLossView from './views/ProfitLoss.js';
import CashFlowView from './views/CashFlow.js';
import ScenariosView from './views/Scenarios.js';
import CashCalendarView from './views/CashCalendar.js';
import FundingView from './views/Funding.js';
import BankStatementsView from './views/BankStatements.js';
import CardsView from './views/Cards.js';
import PayablesView from './views/Payables.js';
import AssistantPanel from '../components/AssistantPanel.js';
import InlineEdit from '../components/InlineEdit.js';
import NoRelayNote from '../components/NoRelayNote.js';
import SettingsView from './views/Settings.js';

installChartMask();

const routes = [
  { path: '/login', component: LoginView, meta: { public: true } },
  { path: '/', component: DashboardView },
  { path: '/expenses', component: ExpensesView },
  { path: '/calendar', component: CashCalendarView },
  { path: '/upcoming', redirect: '/calendar' },
  { path: '/payables', component: PayablesView },
  { path: '/revenue', component: RevenueView },
  { path: '/payroll', component: PayrollView },
  { path: '/pnl', component: ProfitLossView },
  { path: '/cashflow', component: CashFlowView },
  { path: '/funding', component: FundingView },
  { path: '/statements', component: BankStatementsView },
  { path: '/cards', component: CardsView },
  { path: '/scenarios', component: ScenariosView },
  { path: '/settings', component: SettingsView },
];

const router = VueRouter.createRouter({
  history: VueRouter.createWebHashHistory(),
  routes,
});

router.beforeEach(async (to) => {
  if (to.meta.public) return true;
  if (!hasCredentials()) return '/login';
  return true;
});

const app = Vue.createApp({
  setup() {
    const { ref, computed, provide, onMounted, watch, nextTick } = Vue;
    const route = VueRouter.useRoute();

    const sidebarCollapsed = ref(false);

    // Below Tailwind's md breakpoint the sidebar becomes a drawer over the page
    const mobileQuery = window.matchMedia('(max-width: 767px)');
    const isMobile = ref(mobileQuery.matches);
    const mobileNavOpen = ref(false);
    mobileQuery.addEventListener('change', (e) => {
      isMobile.value = e.matches;
      if (!e.matches) mobileNavOpen.value = false;
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') mobileNavOpen.value = false;
    });
    const scenarioId = ref(null);
    const scenarios = ref([]);
    const settings = ref(null);
    const toasts = ref([]);
    // Bumped when ProfitWell or subscription data changes, so pages showing MRR or settlements reload
    const mrrVersion = ref(0);
    let toastCounter = 0;

    // Default: 12 months centred on the 1st of the current month (6 before, 6 from it).
    // A range picked by hand is remembered in this browser until reset.
    const RANGE_KEY = 'vintana_date_range';
    const defaultRange = () => ({ start: addMonths(currentMonth(), -6), end: addMonths(currentMonth(), 5) });
    const savedRange = () => {
      try {
        const r = JSON.parse(localStorage.getItem(RANGE_KEY) || 'null');
        if (r && /^\d{4}-\d{2}$/.test(r.start) && /^\d{4}-\d{2}$/.test(r.end)) return r;
      } catch { /* storage unavailable */ }
      return null;
    };
    const dateRange = ref(savedRange() || defaultRange());
    const rangeIsCustom = ref(!!savedRange());

    const setRange = (field, value) => {
      if (!/^\d{4}-\d{2}$/.test(value || '')) return;
      dateRange.value = { ...dateRange.value, [field]: value };
      rangeIsCustom.value = true;
      try { localStorage.setItem(RANGE_KEY, JSON.stringify(dateRange.value)); } catch { /* storage unavailable */ }
    };
    const resetRange = () => {
      dateRange.value = defaultRange();
      rangeIsCustom.value = false;
      try { localStorage.removeItem(RANGE_KEY); } catch { /* storage unavailable */ }
    };

    const isLoggedIn = computed(() => {
      // Read route.path first so Vue tracks it even while credentials are missing
      return route.path !== '/login' && hasCredentials();
    });

    const companyName = computed(() => settings.value?.company_name || 'Vintana');

    // After the 5th, last month should be closed: its bank statements imported and "Last closed month of Actuals" set
    const closeReminder = computed(() => {
      if (!settings.value || new Date().getDate() <= 5) return '';
      const last = prevMonth(currentMonth());
      const at = settings.value.actuals_through;
      if (at && at >= last) return '';
      return `${monthLabelFull(last)} is not closed yet. Import its bank statements for every account, then set "Last closed month of Actuals" to ${monthLabelFull(last)}.`;
    });

    // Payment cards, for the expiry reminder and the badge on the Cards menu item
    const cards = ref([]);
    const reloadCards = async () => {
      try { cards.value = await loadCards(); } catch { cards.value = []; } // tables not created yet
    };
    const cardReminder = computed(() => expiryReminder(cards.value));
    const cardAlerts = computed(() => cardsNeedingReplacement(cards.value).length);

    // Payables, for the late reminder and the badge on the Payables menu item
    const payables = ref([]);
    const reloadPayables = async () => { payables.value = await loadPayables({ unpaid: true }); };
    const payablesReminder = computed(() => lateReminder(payables.value));
    const lateBills = computed(() => payables.value.filter(p => isLate(p)).length);

    // Asking before a delete or another change that can't be undone: const ok = await confirm({ title, message,
    // confirmLabel, danger }). Resolves true when confirmed, false when cancelled (also by Escape or a click outside).
    const confirmState = ref(null);
    const confirmDialog = (opts = {}) => new Promise(resolve => {
      if (confirmState.value) confirmState.value.resolve(false);
      confirmState.value = { title: 'Are you sure?', message: '', confirmLabel: 'Delete', danger: true, ...opts, resolve };
    });
    const answerConfirm = (ok) => {
      const s = confirmState.value;
      confirmState.value = null;
      if (s) s.resolve(ok);
    };

    const toast = (message, type = 'success') => {
      const id = ++toastCounter;
      toasts.value.push({ id, message, type });
      setTimeout(() => {
        toasts.value = toasts.value.filter(t => t.id !== id);
      }, 3000);
    };

    const loadScenarios = async () => {
      try {
        scenarios.value = await query('SELECT * FROM scenarios ORDER BY is_base DESC, name');
        if (!scenarioId.value && scenarios.value.length > 0) {
          const base = scenarios.value.find(s => s.is_base);
          scenarioId.value = base ? base.id : scenarios.value[0].id;
        }
      } catch {
        scenarios.value = [];
      }
    };

    const loadSettings = async () => {
      try {
        settings.value = await getSettings();
        setReportingCurrency(settings.value?.currency);
      } catch {
        settings.value = null;
      }
    };

    provide('scenarioId', Vue.computed(() => scenarioId.value));
    provide('scenarios', scenarios);
    provide('dateRange', dateRange);
    provide('settings', Vue.computed(() => settings.value));
    provide('toast', toast);
    provide('loadScenarios', loadScenarios);
    provide('loadSettings', loadSettings);
    provide('mrrVersion', mrrVersion);
    provide('reloadCards', reloadCards);
    provide('reloadPayables', reloadPayables);
    provide('confirm', confirmDialog);

    const loadAppData = async () => {
      try {
        // All three go out at once; scenarios and settings tolerate a database that isn't set up
        const [schema] = await Promise.all([checkSchema(), loadScenarios(), loadSettings()]);
        if (schema.ok && !schema.upgraded) {
          // Runs once per database. Read-only tokens can't upgrade the schema; the app works without the additions
          await ensureSchemaUpgrades().catch(() => {});
          await Promise.all([loadScenarios(), loadSettings()]);
        }
        reloadCards();
        reloadPayables();
        // ProfitWell is re-read in full once a month, from the 1st. Runs in the background; pages that show MRR
        // reload when it finishes.
        // Formula and budget-line expenses follow customers and months: recomputed after a sync, else once a day
        // Subscriptions (Paddle, Hotmart, Airwallex) are re-read once a day, also in the background
        autoSyncSubscriptions(settings.value, toast).then(async synced => {
          if (synced) { await loadSettings(); mrrVersion.value++; }
        });
        autoSync(settings.value, toast).then(async synced => {
          if (synced) { loadSettings(); await recomputeComputedExpenses().catch(() => 0); mrrVersion.value++; }
          else if (await recomputeDaily().catch(() => false)) mrrVersion.value++;
          // Today's runway, for the homepage history chart, if nobody has recorded it yet
          recordRunwayIfMissing(settings.value).catch(() => {});
        });
      } catch {
        // will redirect to login via router guard
      }
    };

    onMounted(async () => {
      if (hasCredentials()) await loadAppData();
      await nextTick();
      if (window.lucide) lucide.createIcons();
    });

    // Leaving the login screen means credentials (and possibly a fresh schema) were just set up
    watch(isLoggedIn, async (loggedIn, wasLoggedIn) => {
      if (loggedIn && !wasLoggedIn) await loadAppData();
    });

    watch(route, async () => {
      mobileNavOpen.value = false;
      await nextTick();
      if (window.lucide) lucide.createIcons();
    });

    watch([scenarioId, () => dateRange.value.start, () => dateRange.value.end, isMobile, mobileNavOpen, cardReminder, cardAlerts, payablesReminder, lateBills], async () => {
      await nextTick();
      if (window.lucide) lucide.createIcons();
    });

    return {
      sidebarCollapsed, isMobile, mobileNavOpen, scenarioId, scenarios, settings,
      dateRange, rangeIsCustom, setRange, resetRange, isLoggedIn, companyName, closeReminder, toasts, toast,
      cardReminder, cardAlerts, payablesReminder, lateBills, confirmState, answerConfirm, confidential, toggleConfidential,
    };
  },
});

app.component('app-sidebar', Sidebar);
app.component('kpi-card', KpiCard);
app.component('data-table', DataTable);
app.component('month-picker', MonthPicker);
app.component('scenario-selector', ScenarioSelector);
app.component('chart-wrapper', ChartWrapper);
app.component('chart-frame', ChartFrame);
app.component('chart-mode-toggle', ChartModeToggle);
app.component('search-input', SearchInput);
app.component('sort-th', SortTh);
app.component('app-modal', AppModal);
app.component('edit-hint', EditHint);
app.component('formula-input', FormulaInput);
app.component('assistant-panel', AssistantPanel);
app.component('inline-edit', InlineEdit);
app.component('no-relay-note', NoRelayNote);
app.directive('amount', amountDirective);

app.use(router);
app.mount('#app');
