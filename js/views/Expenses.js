import { query, execute } from '../db.js';
import { getBaseScenarioId } from '../schema.js';
import { formatCents, monthLabel, generateMonthRange, currentMonth, ordinalDay, weeklyAnchor, monthlyShare } from '../utils.js';
import { loadBudgetLines, formulaContexts, lineAmount, hasOwnSchedule, hasLineSchedules, lineSchedule } from '../budget.js';
import {
  loadCategoryLookups, categoryOptions, subcategoryOptions, RECURRENCE_OPTIONS, recurrenceLabel, updateExpenseField, mergeExpenses,
} from '../expenses.js';
import ExpenseModal from '../../components/ExpenseModal.js';
import { loadCards, paidByValue, paidByLabel, paidByOptions, setPaidBy, categoryMismatch } from '../cards.js';
import { loadScenarioEmployees, employeeCost, isEmployedIn, payrollCategory } from '../payroll.js';
import { donutConfig, trendConfig, stackedConfig, persistentRef, EXPANDED_LEGEND } from '../miniCharts.js';

export default {
  name: 'ExpensesView',
  components: { ExpenseModal },
  setup() {
    const { ref, computed, onMounted, watch, inject, nextTick } = Vue;
    const scenarioId = inject('scenarioId');
    const dateRange = inject('dateRange');
    const settings = inject('settings');
    const toast = inject('toast');
    const reloadCards = inject('reloadCards');

    const items = ref([]);
    const categories = ref([]);
    const subcategories = ref([]);
    const loading = ref(true);
    const search = ref('');
    const categoryFilter = ref('');
    // Expense form: closed, or open on an expense id (null = new expense)
    const modalOpen = ref(false);
    const modalItemId = ref(null);
    const deleteTarget = ref(null);
    const includePayroll = ref(true);
    const employees = ref([]);
    const monthlyExpenses = ref({});
    const monthlyByCategory = ref({}); // { category name: { month: cents } }
    const trendMode = persistentRef('vintana.chart.expensesTrend', 'total');
    const spentInRange = ref(new Set());
    const showAll = ref(false);
    const sortCol = ref(null);
    const sortAsc = ref(true);
    // Budget lines of each expense, and this month's formula variables to show their amounts
    const budgetLines = ref({});
    const formulaCtx = ref({});
    const expanded = ref(new Set());
    const toggleLines = id => { const s = new Set(expanded.value); s.has(id) ? s.delete(id) : s.add(id); expanded.value = s; };
    // A budget line's share of the Budget column (a month's cost), this month, on its own schedule or its expense's
    const lineMonthly = (row, l) => {
      const rec = lineSchedule(row, l).recurrence;
      return rec === 'one_time' ? lineAmount(l, formulaCtx.value) : monthlyShare(lineAmount(l, formulaCtx.value), rec);
    };
    // Budget lines billed on their own schedules (a merged expense): the expense row shows "Multiple"
    const ownSchedules = row => hasLineSchedules(budgetLines.value[row.id]);

    const months = computed(() => {
      if (!dateRange.value) return [];
      return generateMonthRange(dateRange.value.start, dateRange.value.end);
    });

    // --- Data loading ---
    // Payment cards, for the Card column (none on a database a read-only token can't upgrade)
    const cards = ref([]);
    const loadCardList = async () => { try { cards.value = await loadCards(); } catch { cards.value = []; } };
    const cardLabel = row => paidByLabel(cards.value, row);
    const cardOf = row => (row.card_id && cards.value.find(c => c.id === row.card_id)) || null;
    const cardOptionsFor = row => paidByOptions(cards.value, row.category_id, row.card_id);
    const cardMismatch = row => categoryMismatch(cards.value.find(c => c.id === row.card_id), row.category_id);
    const saveCard = async (row, value) => {
      try {
        const deleted = await setPaidBy([row.id], value || 'none');
        row.card_id = value && value.startsWith('card:') ? Number(value.slice(5)) : null;
        row.not_by_card = value === 'exclude' ? 1 : 0;
        if (deleted.length) { await Promise.all([loadCardList(), loadItems()]); }
        reloadCards();
        toast(deleted.length ? `Saved. ${deleted.join(', ')} had nothing left on it and was deleted.` : 'Saved', 'success');
      } catch (e) {
        toast('Save failed: ' + e.message, 'error');
      }
    };

    const loadCategories = async () => {
      const lookups = await loadCategoryLookups();
      categories.value = lookups.categories;
      subcategories.value = lookups.subcategories;
    };

    const loadItems = async () => {
      // Only the first load shows the spinner; reloads after an edit keep the table in place
      if (!items.value.length) loading.value = true;
      try {
        const sid = scenarioId.value;
        const baseId = await getBaseScenarioId();
        const rows = await query(`
          SELECT ei.*, ec.name AS category_name,
            COALESCE(sv.amount, bv.amount, 0) AS cur_amount,
            CASE WHEN ei.formula IS NOT NULL AND ei.formula != '' THEN 1 ELSE 0 END AS is_formula
          FROM expense_items ei
          JOIN expense_categories ec ON ec.id = ei.category_id
          LEFT JOIN expense_values sv ON sv.expense_item_id = ei.id AND sv.scenario_id = ? AND sv.month = ?
          LEFT JOIN expense_values bv ON bv.expense_item_id = ei.id AND bv.scenario_id = ? AND bv.month = ?
          WHERE ei.visible = 1
          ORDER BY ec.sort_order, ei.name
        `, [sid, currentMonth(), baseId, currentMonth()]);
        items.value = rows;
        const [lines, ctxs] = await Promise.all([loadBudgetLines(), formulaContexts(sid, currentMonth(), currentMonth()).catch(() => ({}))]);
        budgetLines.value = lines;
        formulaCtx.value = ctxs[currentMonth()] || {};
      } catch (e) {
        toast('Failed to load expenses: ' + e.message, 'error');
      } finally {
        loading.value = false;
      }
    };

    const loadEmployees = async () => {
      try { employees.value = (await loadScenarioEmployees(scenarioId.value)).employees; }
      catch (e) { toast('Failed to load payroll: ' + e.message, 'error'); }
    };

    // Expense total per month over the visible range; a scenario value replaces the base value
    const loadMonthly = async () => {
      if (!months.value.length) return;
      const sid = scenarioId.value;
      const baseId = await getBaseScenarioId();
      const rows = await query(`
        SELECT ev.expense_item_id, ev.month, ev.amount, ev.scenario_id, ec.name AS category_name
        FROM expense_values ev
        JOIN expense_items ei ON ei.id = ev.expense_item_id AND ei.visible = 1
        JOIN expense_categories ec ON ec.id = ei.category_id
        WHERE ev.scenario_id IN (?, ?) AND ev.month >= ? AND ev.month <= ?
      `, [sid, baseId, dateRange.value.start, dateRange.value.end]);
      const byKey = {};
      rows.forEach(r => {
        const k = `${r.expense_item_id}:${r.month}`;
        if (!byKey[k] || r.scenario_id === sid) byKey[k] = r;
      });
      const totals = {};
      const byCat = {};
      const spent = new Set();
      Object.values(byKey).forEach(r => {
        totals[r.month] = (totals[r.month] || 0) + r.amount;
        const c = (byCat[r.category_name] ||= {});
        c[r.month] = (c[r.month] || 0) + r.amount;
        if (r.amount) spent.add(r.expense_item_id);
      });
      monthlyExpenses.value = totals;
      monthlyByCategory.value = byCat;
      spentInRange.value = spent;
    };

    const load = async () => {
      await Promise.all([loadCategories(), loadItems(), loadEmployees(), loadMonthly(), loadCardList()]);
    };
    onMounted(load);
    watch([scenarioId, dateRange], load, { deep: true });

    // --- Filtered rows ---
    // Current during the viewed period: its start/end months overlap the range (a one-time expense: its month is in it)
    const isCurrent = (r) => {
      const { start, end } = dateRange.value;
      if (r.recurrence === 'one_time') return !r.start_month || (r.start_month >= start && r.start_month <= end);
      return (!r.start_month || r.start_month <= end) && (!r.end_month || r.end_month >= start);
    };
    // Hidden by default: not current and no non-zero value anywhere in the viewed period
    const isRelevant = (r) => isCurrent(r) || spentInRange.value.has(r.id);
    const hiddenCount = computed(() => items.value.filter(r => !isRelevant(r)).length);

    const subName = r => subcategories.value.find(sc => sc.id === r.subcategory_id)?.name || '';
    const sortValue = {
      name: r => (r.name || '').toLowerCase(),
      category: r => (r.category_name || '').toLowerCase(),
      subcategory: r => subName(r).toLowerCase(),
      budget: r => r.cur_amount || 0,
      renewal: r => r.renewal_day,
      recurrence: r => ({ weekly: 0, threshold: 0.5, monthly: 1, quarterly: 2, annual: 3, one_time: 4 }[r.recurrence] || 9),
      period: r => r.start_month || '',
      card: r => cardLabel(r).toLowerCase(),
    };
    const toggleSort = (col) => {
      if (sortCol.value === col) sortAsc.value = !sortAsc.value;
      else { sortCol.value = col; sortAsc.value = true; }
    };

    const filtered = computed(() => {
      let list = showAll.value ? items.value : items.value.filter(isRelevant);
      const [kind, fid] = categoryFilter.value.split(':');
      if (kind === 'c') list = list.filter(r => r.category_id === Number(fid));
      if (kind === 's') list = list.filter(r => r.subcategory_id === Number(fid));
      if (search.value) {
        const q = search.value.toLowerCase();
        list = list.filter(r =>
          (r.name || '').toLowerCase().includes(q) ||
          (r.company || '').toLowerCase().includes(q) ||
          (r.charge_label || '').toLowerCase().includes(q) ||
          (budgetLines.value[r.id] || []).some(l => (l.name || '').toLowerCase().includes(q) || (l.charge_label || '').toLowerCase().includes(q))
        );
      }
      if (!sortCol.value) return list;
      const get = sortValue[sortCol.value];
      const dir = sortAsc.value ? 1 : -1;
      return [...list].sort((a, b) => {
        const va = get(a), vb = get(b);
        // Empty values always go last, whichever the direction
        if (va == null || va === '') return vb == null || vb === '' ? 0 : 1;
        if (vb == null || vb === '') return -1;
        const cmp = typeof va === 'number' ? va - vb : String(va).localeCompare(String(vb));
        return (cmp || (a.name || '').localeCompare(b.name || '')) * dir;
      });
    });

    const columns = [
      { key: 'name', label: 'Expense', align: 'left' },
      { key: 'category', label: 'Category', align: 'left' },
      { key: 'subcategory', label: 'Sub-category', align: 'left' },
      { key: 'budget', label: 'Budget', align: 'right' },
      { key: 'renewal', label: 'Renewal', align: 'left' },
      { key: 'recurrence', label: 'Recurrence', align: 'left' },
      { key: 'period', label: 'Period', align: 'left' },
      { key: 'card', label: 'Card', align: 'left' },
    ];

    // --- KPI cards ---
    const catColors = { 'Cost of Goods Sold (COGS)': '#6366f1', 'Research & Development': '#8b5cf6', 'Sales & Marketing': '#ec4899', 'General & Administrative': '#f59e0b', 'Uncategorized / Other': '#94a3b8' };
    // Short names keep the donut legend inside its card
    const catShort = { 'Cost of Goods Sold (COGS)': 'COGS', 'Research & Development': 'R&D', 'Sales & Marketing': 'S&M', 'General & Administrative': 'G&A', 'Uncategorized / Other': 'Other' };

    const payrollIn = (month) => employees.value
      .filter(e => isEmployedIn(e, month))
      .reduce((s, e) => s + employeeCost(e), 0);
    const currentPayroll = computed(() => payrollIn(currentMonth()));

    const categoryTotals = computed(() => {
      const totals = {};
      items.value.forEach(i => {
        const cat = i.category_name || 'Uncategorized / Other';
        totals[cat] = (totals[cat] || 0) + (i.cur_amount || 0);
      });
      if (includePayroll.value) {
        const deptMap = settings.value?.dept_mapping;
        employees.value.filter(e => isEmployedIn(e, currentMonth())).forEach(e => {
          const cat = payrollCategory(e.department, deptMap);
          totals[cat] = (totals[cat] || 0) + employeeCost(e);
        });
      }
      return totals;
    });

    const monthlyTotal = computed(() => Object.values(categoryTotals.value).reduce((a, b) => a + b, 0));

    // Categories with a cost, in the categories' order: the donut and its legend list (amount and share) beside it
    const categoryBreakdown = computed(() => {
      const order = categories.value.map(c => c.name);
      const total = monthlyTotal.value || 1;
      return Object.keys(categoryTotals.value)
        .filter(l => categoryTotals.value[l] > 0)
        .sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99))
        .map(name => ({ name, short: catShort[name] || name, color: catColors[name] || '#94a3b8',
          amount: categoryTotals.value[name], pct: Math.round(categoryTotals.value[name] / total * 100) }));
    });
    const categoryDonut = computed(() => {
      const list = categoryBreakdown.value;
      const cfg = donutConfig(list.map(c => c.short), list.map(c => c.amount), list.map(c => c.color));
      cfg.options.plugins.legend = { display: false };
      return cfg;
    });

    // Total of the rows shown (search, category filter and "not current" choice applied)
    const filteredTotal = computed(() => filtered.value.reduce((s, r) => s + (r.cur_amount || 0), 0));

    // Over time: one total line, or stacked by category (in the categories' order) with payroll as its own layer
    const expensesTrend = computed(() => {
      const labels = months.value.map(monthLabel);
      if (trendMode.value !== 'stacked') {
        return trendConfig(labels,
          months.value.map(m => (monthlyExpenses.value[m] || 0) + (includePayroll.value ? payrollIn(m) : 0)),
          'Total Expenses');
      }
      const byCat = monthlyByCategory.value;
      const order = categories.value.map(c => c.name);
      const layers = Object.keys(byCat)
        .filter(name => months.value.some(m => byCat[name][m]))
        .sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99))
        .map(name => ({ label: catShort[name] || name, color: catColors[name] || '#94a3b8', values: months.value.map(m => byCat[name][m] || 0) }));
      if (includePayroll.value) {
        const values = months.value.map(payrollIn);
        if (values.some(Boolean)) layers.push({ label: 'Payroll', color: '#10b981', values });
      }
      return stackedConfig(labels, layers);
    });

    // A weekly expense is charged on the weekday of its first charge
    const weeklyDay = row => {
      const d = weeklyAnchor(row);
      return d ? 'Every ' + d.toLocaleDateString('en-GB', { weekday: 'short' }) : '';
    };

    // --- Expense form and inline edits ---
    const openAdd = () => { modalItemId.value = null; modalOpen.value = true; };
    const openEdit = (item) => { modalItemId.value = item.id; modalOpen.value = true; };

    const catOptions = computed(() => categoryOptions(categories.value));
    const subOptionsFor = row => subcategoryOptions(subcategories.value, row.category_id);
    const hasSubcategories = computed(() => subcategories.value.length > 0);

    // Saves one cell and updates the row in place, so the table doesn't reload or jump
    const saveField = async (row, field, value) => {
      try {
        await updateExpenseField(row, field, value, subcategories.value, scenarioId.value);
        if (field === 'recurrence') {
          // The monthly values were rewritten to keep each charge's amount
          await loadItems();
        } else if (field === 'category_id') {
          const cat = categories.value.find(c => c.id === Number(value));
          const sub = subcategories.value.find(sc => sc.id === row.subcategory_id);
          row.category_id = Number(value);
          row.category_name = cat?.name || row.category_name;
          if (sub && sub.category_id !== row.category_id) row.subcategory_id = null;
        } else if (field === 'subcategory_id') {
          row.subcategory_id = value === null || value === '' ? null : Number(value);
        } else {
          row[field] = value;
        }
        toast('Saved', 'success');
      } catch (e) {
        toast('Save failed: ' + e.message, 'error');
      }
    };

    const confirmDelete = async () => {
      if (!deleteTarget.value) return;
      try {
        await execute('DELETE FROM expense_budget_lines WHERE expense_item_id = ?', [deleteTarget.value.id]).catch(() => {});
        await execute('DELETE FROM expense_items WHERE id = ?', [deleteTarget.value.id]);
        deleteTarget.value = null;
        toast('Expense deleted', 'success');
        await load();
      } catch (e) {
        toast('Delete failed: ' + e.message, 'error');
      }
    };

    // --- Merging expenses billed by one company ---
    const selected = ref(new Set());
    const isSelected = row => selected.value.has(row.id);
    const toggleSelected = row => { const s = new Set(selected.value); s.has(row.id) ? s.delete(row.id) : s.add(row.id); selected.value = s; };
    const clearSelection = () => { selected.value = new Set(); };
    const selectedRows = computed(() => items.value.filter(r => selected.value.has(r.id)));
    const merge = ref(null); // the merge form while open: { name, company, category_id, subcategory_id }
    const merging = ref(false);
    const openMerge = () => {
      const rows = selectedRows.value;
      if (rows.length < 2) return;
      // Pre-filled from what the expenses share: their company, else the first one's name; the most used category
      const companies = [...new Set(rows.map(r => (r.company || '').trim()).filter(Boolean))];
      const count = key => rows.reduce((m, r) => m.set(r[key], (m.get(r[key]) || 0) + 1), new Map());
      const top = key => [...count(key).entries()].filter(([k]) => k != null).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
      const category_id = top('category_id');
      const subcategory_id = rows.filter(r => r.category_id === category_id).map(r => r.subcategory_id).find(Boolean) || null;
      merge.value = { name: companies.length === 1 ? companies[0] : rows[0].name, company: companies.length === 1 ? companies[0] : '', category_id, subcategory_id };
    };
    const mergeSubOptions = computed(() => (merge.value ? subcategoryOptions(subcategories.value, merge.value.category_id) : []));
    const onMergeCategory = () => {
      if (!mergeSubOptions.value.some(o => o.value === merge.value.subcategory_id)) merge.value.subcategory_id = null;
    };
    const mixedCategories = computed(() => new Set(selectedRows.value.map(r => `${r.category_id}:${r.subcategory_id || ''}`)).size > 1);
    const confirmMerge = async () => {
      if (!merge.value?.name.trim()) { toast('Give the merged expense a name', 'error'); return; }
      merging.value = true;
      try {
        const n = selected.value.size;
        const id = await mergeExpenses([...selected.value], merge.value);
        merge.value = null;
        clearSelection();
        toast(`${n} expenses merged`, 'success');
        await load();
        expanded.value = new Set([...expanded.value, id]);
      } catch (e) {
        toast('Merge failed: ' + e.message, 'error');
      } finally {
        merging.value = false;
      }
    };

    return {
      selected, isSelected, toggleSelected, clearSelection, selectedRows, merge, merging, openMerge, mergeSubOptions, onMergeCategory,
      mixedCategories, confirmMerge, ownSchedules, hasOwnSchedule, lineSchedule,
      items, categories, subcategories, loading, search, categoryFilter, filtered, budgetLines, expanded, toggleLines, lineMonthly,
      modalOpen, modalItemId, months, deleteTarget, load,
      includePayroll, currentPayroll, monthlyTotal, categoryDonut, categoryBreakdown, filteredTotal, expensesTrend, trendMode, EXPANDED_LEGEND,
      showAll, hiddenCount, columns, sortCol, sortAsc, toggleSort,
      cardLabel, cardOf, cardOptionsFor, cardMismatch, saveCard, paidByValue,
      openAdd, openEdit, confirmDelete, saveField, catOptions, subOptionsFor, subName, hasSubcategories,
      RECURRENCE_OPTIONS, recurrenceLabel, formatCents, monthLabel, ordinalDay, weeklyDay,
    };
  },
  template: `
    <div class="space-y-6">
      <div class="flex items-center justify-between flex-wrap gap-3">
        <h1 class="text-2xl font-bold text-gray-900">Expenses</h1>
        <div class="flex items-center flex-wrap gap-3 md:gap-4">
          <button @click="includePayroll = !includePayroll" role="switch" :aria-checked="includePayroll" class="flex items-center gap-2 text-sm text-gray-600">
            <span :class="['relative inline-flex h-5 w-9 rounded-full transition-colors', includePayroll ? 'bg-indigo-600' : 'bg-gray-200']">
              <span :class="['absolute top-0.5 left-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform', includePayroll ? 'translate-x-4' : '']"></span>
            </span>
            Include payroll
          </button>
          <button @click="openAdd" class="px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700 transition-colors">
            + Add Expense
          </button>
        </div>
      </div>

      <div v-if="loading" class="text-gray-400 py-12 text-center">Loading...</div>

      <template v-else>
        <!-- KPI cards -->
        <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div class="bg-white rounded-xl border border-gray-200 p-5">
            <span class="text-xs font-medium text-gray-500 uppercase tracking-wider">Monthly Expenses</span>
            <div class="text-2xl font-bold text-gray-900 mt-2">{{ formatCents(monthlyTotal) }}</div>
            <div class="text-xs text-gray-400 mt-1">{{ includePayroll ? 'Incl. ' + formatCents(currentPayroll) + ' payroll' : 'Excl. payroll' }}</div>
          </div>
          <div class="bg-white rounded-xl border border-gray-200 p-5">
            <span class="text-xs font-medium text-gray-500 uppercase tracking-wider">Cost by Category</span>
            <div v-if="categoryBreakdown.length" class="mt-2 flex items-center gap-3">
              <chart-wrapper type="doughnut" :data="categoryDonut.data" :options="categoryDonut.options" height="140px" class="w-28 shrink-0"
                title="Cost by category, this month" :expanded-options="{ plugins: { legend: { display: true, position: 'right', labels: { boxWidth: 14, padding: 12, font: { size: 13 } } } } }"/>
              <ul class="flex-1 min-w-0 space-y-1 text-xs">
                <li v-for="c in categoryBreakdown" :key="c.name" class="flex items-center gap-2" :title="c.name">
                  <span class="w-2.5 h-2.5 rounded-sm shrink-0" :style="{ backgroundColor: c.color }"></span>
                  <span class="text-gray-600 truncate">{{ c.short }}</span>
                  <span class="ml-auto text-gray-900 tabular-nums whitespace-nowrap">{{ formatCents(c.amount) }}</span>
                  <span class="w-9 text-right text-gray-400 tabular-nums">{{ c.pct }}%</span>
                </li>
              </ul>
            </div>
            <p v-else class="text-gray-400 text-sm text-center py-8">No expense data</p>
          </div>
          <div class="bg-white rounded-xl border border-gray-200 p-5">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-medium text-gray-500 uppercase tracking-wider">Expenses Over Time</span>
              <chart-mode-toggle v-model="trendMode"/>
            </div>
            <chart-wrapper v-if="expensesTrend.data.labels.length" type="line" :data="expensesTrend.data" :options="expensesTrend.options" height="160px" class="mt-2"
              title="Expenses over time" :expanded-options="trendMode === 'stacked' ? EXPANDED_LEGEND : {}">
              <template #controls><chart-mode-toggle v-model="trendMode"/></template>
            </chart-wrapper>
            <p v-else class="text-gray-400 text-sm text-center py-8">No trend data</p>
          </div>
        </div>

        <!-- Search -->
        <div class="flex flex-wrap items-center gap-3 md:gap-4">
          <search-input v-model="search" placeholder="Search expenses..." class="flex-1 min-w-[12rem]"/>
          <select v-model="categoryFilter" aria-label="Filter by category" class="text-sm border border-gray-200 rounded-lg px-3 py-2 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500 max-w-[16rem]">
            <option value="">All categories</option>
            <template v-for="c in categories" :key="c.id">
              <option :value="'c:' + c.id">{{ c.name }}</option>
              <option v-for="sc in subcategories.filter(x => x.category_id === c.id)" :key="sc.id" :value="'s:' + sc.id">&nbsp;&nbsp;&nbsp;{{ sc.name }}</option>
            </template>
          </select>
          <button v-if="hiddenCount || showAll" @click="showAll = !showAll" class="text-sm text-indigo-600 hover:text-indigo-800 whitespace-nowrap"
            title="Expenses not current during the viewed period and with no spend in it">
            {{ showAll ? 'Hide ' + hiddenCount + ' not current' : 'Show ' + hiddenCount + ' not current' }}
          </button>
        </div>

        <!-- Selection: merge expenses billed by one company -->
        <div v-if="selected.size" class="flex flex-wrap items-center gap-3 rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-2 text-sm">
          <span class="text-indigo-900">{{ selected.size }} selected</span>
          <button @click="openMerge" :disabled="selected.size < 2" class="px-3 py-1.5 bg-indigo-600 text-white text-xs font-medium rounded-lg hover:bg-indigo-700 disabled:opacity-40"
            :title="selected.size < 2 ? 'Select at least two expenses billed by the same company' : ''">Merge into one expense</button>
          <button @click="clearSelection" class="text-xs text-indigo-700 hover:text-indigo-900">Clear</button>
          <span v-if="selected.size < 2" class="text-xs text-indigo-700/80">Select the other expenses billed by the same company.</span>
        </div>

        <!-- Table -->
        <div class="bg-white rounded-xl border border-gray-200 overflow-x-auto">
          <table class="w-full text-sm">
            <thead>
              <tr class="bg-gray-50 border-b border-gray-200">
                <th v-for="col in columns" :key="col.key"
                  :aria-sort="sortCol === col.key ? (sortAsc ? 'ascending' : 'descending') : 'none'"
                  :class="['px-4 py-3 text-xs font-medium uppercase', col.align === 'right' ? 'text-right' : 'text-left', col === columns[0] ? 'sticky-col bg-gray-50' : '']">
                  <button @click="toggleSort(col.key)" class="inline-flex items-center gap-1 uppercase select-none hover:text-gray-700"
                    :class="sortCol === col.key ? 'text-gray-900' : 'text-gray-500'">
                    {{ col.label }}<span class="w-3 text-[10px]">{{ sortCol === col.key ? (sortAsc ? '\u25B2' : '\u25BC') : '' }}</span>
                  </button>
                </th>
                <th class="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">Actions</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-gray-100">
              <template v-for="row in filtered" :key="row.id">
              <tr class="hover:bg-gray-50">
                <td class="sticky-col px-4 py-3 min-w-[10rem] md:min-w-[15rem]" :class="isSelected(row) ? 'bg-indigo-50/60' : ''">
                  <div class="flex items-center gap-2 flex-wrap">
                    <input type="checkbox" :checked="isSelected(row)" @change="toggleSelected(row)" :aria-label="'Select ' + row.name + ' to merge'"
                      class="h-3.5 w-3.5 rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"/>
                    <button v-if="budgetLines[row.id]" @click="toggleLines(row.id)" :aria-expanded="expanded.has(row.id)"
                      :aria-label="(expanded.has(row.id) ? 'Hide' : 'Show') + ' budget lines of ' + row.name" class="-ml-1 p-0.5 rounded text-gray-400 hover:text-gray-700 hover:bg-gray-100">
                      <svg class="w-3.5 h-3.5 transition-transform" :class="expanded.has(row.id) ? 'rotate-90' : ''" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg>
                    </button>
                    <inline-edit :value="row.name" @save="v => saveField(row, 'name', v)">
                      <span class="font-medium text-gray-900" :title="row.charge_label ? 'Charge label: ' + row.charge_label : ''">{{ row.name }}</span>
                    </inline-edit>
                    <span v-if="row.company" class="inline-flex items-center px-2 py-0.5 rounded-full bg-gray-100 text-gray-600 text-xs whitespace-nowrap">{{ row.company }}</span>
                  </div>
                  <div v-if="row.charge_label" class="text-xs text-gray-400 mt-0.5 truncate max-w-[18rem]" :title="row.charge_label">{{ row.charge_label }}</div>
                  <button v-if="budgetLines[row.id]" @click="toggleLines(row.id)" class="text-xs text-indigo-600 hover:text-indigo-800 mt-0.5">{{ budgetLines[row.id].length }} budget line{{ budgetLines[row.id].length !== 1 ? 's' : '' }}</button>
                </td>
                <td class="px-4 py-3 text-gray-600 whitespace-nowrap">
                  <inline-edit :value="row.category_id" :options="catOptions" :display="row.category_name" @save="v => saveField(row, 'category_id', v)"/>
                </td>
                <td class="px-4 py-3 text-gray-600 whitespace-nowrap">
                  <inline-edit :value="row.subcategory_id" :options="subOptionsFor(row)" :display="subName(row)" placeholder="None"
                    :disabled="!hasSubcategories" disabled-title="Sub-categories are not set up on this database yet"
                    @save="v => saveField(row, 'subcategory_id', v)"/>
                </td>
                <td class="px-4 py-3 text-right text-gray-900">
                  <span class="inline-flex items-center gap-1">
                    <i v-if="row.is_formula" data-lucide="function-square" class="w-3 h-3 text-indigo-400"></i>
                    {{ formatCents(row.cur_amount) }}
                  </span>
                </td>
                <td v-if="ownSchedules(row)" class="px-4 py-3 text-gray-400 text-xs">Per line</td>
                <td v-else class="px-4 py-3 text-gray-600">{{ row.recurrence === 'weekly' ? weeklyDay(row) : row.recurrence === 'threshold' ? (row.billing_threshold ? 'Each ' + formatCents(row.billing_threshold) : '') : ordinalDay(row.renewal_day) }}</td>
                <td class="px-4 py-3 text-gray-600 whitespace-nowrap">
                  <button v-if="ownSchedules(row)" @click="toggleLines(row.id)" class="text-gray-600 hover:text-gray-900"
                    title="Each budget line is billed on its own schedule: show the lines">Multiple</button>
                  <inline-edit v-else :value="row.recurrence" :options="RECURRENCE_OPTIONS" :display="recurrenceLabel(row.recurrence)" @save="v => saveField(row, 'recurrence', v)"/>
                </td>
                <td class="px-4 py-3 text-gray-500 text-xs">
                  {{ row.start_month ? monthLabel(row.start_month) : '' }}
                  <template v-if="row.start_month"> – </template>
                  {{ row.end_month ? monthLabel(row.end_month) : 'Ongoing' }}
                </td>
                <td class="px-4 py-3 text-gray-600 whitespace-nowrap">
                  <span class="inline-flex items-center gap-1.5">
                    <inline-edit :value="paidByValue(row)" :options="cardOptionsFor(row)" display="-" @save="v => saveCard(row, v)">
                      <span v-if="row.not_by_card" class="text-gray-400">Not by card</span>
                      <span v-else-if="cardOf(row)">{{ cardOf(row).name }} <span class="text-xs text-gray-400 font-mono">{{ cardOf(row).last4 }}</span></span>
                      <span v-else class="text-gray-300">No card</span>
                    </inline-edit>
                    <span v-if="cardMismatch(row)" class="text-amber-500" title="This card is linked to other categories" role="img" aria-label="This card is linked to other categories">
                      <i data-lucide="alert-triangle" class="w-3.5 h-3.5"></i>
                    </span>
                  </span>
                </td>
                <td class="px-4 py-3 text-right">
                  <button @click.stop="openEdit(row)" class="text-indigo-600 hover:text-indigo-800 text-xs mr-2">Edit</button>
                  <button @click.stop="deleteTarget = row" class="text-red-500 hover:text-red-700 text-xs">Delete</button>
                </td>
              </tr>
              <!-- Budget lines: what the expense's budget is made of (its forecast is their sum) -->
              <template v-if="budgetLines[row.id] && expanded.has(row.id)">
              <tr v-for="l in budgetLines[row.id]" :key="'l' + l.id" class="bg-gray-50/60 text-xs">
                <td class="sticky-col pl-10 pr-4 py-2 text-gray-700" style="background-color:#fafafa">{{ l.name }}</td>
                <td colspan="2" class="px-4 py-2 text-gray-400 font-mono truncate max-w-[16rem]" :title="l.formula || ''">{{ l.formula || 'Fixed amount' }}</td>
                <td class="px-4 py-2 text-right text-gray-700 tabular-nums">{{ formatCents(lineMonthly(row, l)) }}</td>
                <template v-if="hasOwnSchedule(l)">
                  <td class="px-4 py-2 text-gray-500">{{ l.recurrence === 'weekly' ? weeklyDay(l) : l.recurrence === 'threshold' ? (l.billing_threshold ? 'Each ' + formatCents(l.billing_threshold) : '') : ordinalDay(l.renewal_day) }}</td>
                  <td class="px-4 py-2 text-gray-500 whitespace-nowrap">{{ recurrenceLabel(l.recurrence) }}</td>
                  <td class="px-4 py-2 text-gray-400">
                    {{ l.start_month ? monthLabel(l.start_month) : '' }}<template v-if="l.start_month"> – </template>{{ l.recurrence === 'one_time' ? '' : (l.end_month ? monthLabel(l.end_month) : 'Ongoing') }}
                  </td>
                  <td></td><td></td>
                </template>
                <td v-else colspan="5"></td>
              </tr>
              </template>
              </template>
              <tr v-if="!filtered.length">
                <td colspan="9" class="px-4 py-8 text-center text-gray-400">No expenses found</td>
              </tr>
            </tbody>
            <tfoot v-if="filtered.length">
              <tr class="border-t-2 border-gray-300 bg-gray-50">
                <td colspan="3" class="sticky-col px-4 py-3 font-semibold text-gray-900" style="background-color:#f9fafb;box-shadow:none">
                  Total <span class="font-normal text-gray-500">({{ filtered.length }} expense{{ filtered.length !== 1 ? 's' : '' }} shown)</span>
                </td>
                <td class="px-4 py-3 text-right text-base font-bold text-gray-900 tabular-nums whitespace-nowrap">{{ formatCents(filteredTotal) }}</td>
                <td colspan="5"></td>
              </tr>
            </tfoot>
          </table>
        </div>
      </template>

      <expense-modal v-if="modalOpen" :item-id="modalItemId" :categories="categories" :subcategories="subcategories"
        @close="modalOpen = false" @saved="load" @lookups-changed="load"/>

      <!-- Merge dialog -->
      <div v-if="merge" class="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-2 md:p-4" @click.self="merge = null" @keydown.esc="merge = null">
        <div class="bg-white rounded-xl w-full max-w-lg max-h-[95vh] overflow-y-auto p-4 md:p-6" role="dialog" aria-modal="true" aria-labelledby="merge-title">
          <h3 id="merge-title" class="text-lg font-semibold text-gray-900 mb-1">Merge {{ selectedRows.length }} expenses</h3>
          <p class="text-sm text-gray-500 mb-4">For a supplier that bills several things: bank statement lines from it are then matched to one expense.</p>
          <ul class="mb-4 divide-y divide-gray-100 rounded-lg border border-gray-200 text-sm">
            <li v-for="r in selectedRows" :key="r.id" class="flex items-center justify-between gap-3 px-3 py-2">
              <div class="min-w-0">
                <div class="font-medium text-gray-900 truncate">{{ r.name }}</div>
                <div class="text-xs text-gray-400 truncate">{{ r.category_name }}{{ subName(r) ? ' / ' + subName(r) : '' }}</div>
              </div>
              <div class="text-right text-xs text-gray-500 whitespace-nowrap">
                <div class="text-gray-900 tabular-nums">{{ formatCents(r.cur_amount) }}</div>
                <div>{{ ownSchedules(r) ? 'Multiple' : recurrenceLabel(r.recurrence) }}</div>
              </div>
            </li>
          </ul>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label for="merge-name" class="block text-xs font-medium text-gray-500 mb-1">Name of the merged expense *</label>
              <input id="merge-name" v-model="merge.name" class="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
            </div>
            <div>
              <label for="merge-company" class="block text-xs font-medium text-gray-500 mb-1">Company</label>
              <input id="merge-company" v-model="merge.company" class="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
            </div>
            <div>
              <label for="merge-category" class="block text-xs font-medium text-gray-500 mb-1">Category *</label>
              <select id="merge-category" v-model.number="merge.category_id" @change="onMergeCategory" class="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg bg-white">
                <option v-for="c in categories" :key="c.id" :value="c.id">{{ c.name }}</option>
              </select>
            </div>
            <div>
              <label for="merge-sub" class="block text-xs font-medium text-gray-500 mb-1">Sub-category</label>
              <select id="merge-sub" :value="merge.subcategory_id === null ? '' : String(merge.subcategory_id)"
                @change="e => merge.subcategory_id = e.target.value === '' ? null : Number(e.target.value)"
                :disabled="!hasSubcategories" class="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg bg-white">
                <option v-for="o in mergeSubOptions" :key="String(o.value)" :value="o.value === null ? '' : String(o.value)">{{ o.label }}</option>
              </select>
            </div>
          </div>
          <p v-if="mixedCategories" class="mt-3 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">
            These expenses are in different categories. All their spend, past and future, will be reported under the category chosen here.
          </p>
          <ul class="mt-3 space-y-1 text-xs text-gray-500 list-disc pl-4">
            <li>Each expense becomes a budget line of the new one and keeps its amount, recurrence, renewal day and period.</li>
            <li>Their monthly values are added together in every scenario, and their bank transactions move to the new expense.</li>
            <li>The forecast from this month on is the sum of the lines, the same in every scenario.</li>
            <li>The {{ selectedRows.length }} original expenses are then deleted. This can't be undone.</li>
          </ul>
          <div class="flex justify-end gap-3 mt-5">
            <button @click="merge = null" class="px-4 py-2 text-sm border border-gray-200 rounded-lg hover:bg-gray-50">Cancel</button>
            <button @click="confirmMerge" :disabled="merging || !merge.name.trim() || !merge.category_id"
              class="px-4 py-2 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50">
              {{ merging ? 'Merging...' : 'Merge ' + selectedRows.length + ' expenses' }}
            </button>
          </div>
        </div>
      </div>

      <!-- Delete Confirmation -->
      <div v-if="deleteTarget" class="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
        <div class="bg-white rounded-xl p-6 max-w-sm mx-4">
          <h3 class="text-lg font-semibold text-gray-900 mb-2">Delete Expense</h3>
          <p class="text-sm text-gray-600 mb-6">Delete <strong>{{ deleteTarget.name }}</strong>? This will also remove all associated monthly values.</p>
          <div class="flex justify-end gap-3">
            <button @click="deleteTarget = null" class="px-4 py-2 text-sm border border-gray-200 rounded-lg hover:bg-gray-50">Cancel</button>
            <button @click="confirmDelete" class="px-4 py-2 text-sm bg-red-600 text-white rounded-lg hover:bg-red-700">Delete</button>
          </div>
        </div>
      </div>
    </div>
  `,
};
