import { execute, query } from '../db.js';
import { formatCents, currentMonth, generateMonthRange, monthLabel } from '../utils.js';
const money = v => formatCents(Math.round(v * 100));
import { loadScenarioEmployees, employeeCost, isEmployedIn, DEFAULT_DEPT_MAPPING } from '../payroll.js';
import { recomputeComputedExpenses } from '../budget.js';
import EmployeeModal from '../../components/EmployeeModal.js';
import { trendConfig, stackedConfig, persistentRef, EXPANDED_LEGEND } from '../miniCharts.js';
import { useSort } from '../sort.js';

const COLORS = ['#6366f1','#10b981','#f59e0b','#ef4444','#8b5cf6','#06b6d4','#ec4899','#84cc16','#f97316','#14b8a6'];

export default {
  name: 'PayrollView',
  components: { EmployeeModal },
  setup() {
    const { ref, computed, onMounted, onBeforeUnmount, watch, inject, nextTick } = Vue;
    const scenarioId = inject('scenarioId');
    const dateRange = inject('dateRange');
    const settings = inject('settings');
    const toast = inject('toast');
    const confirm = inject('confirm');

    const employees = ref([]);
    const loading = ref(true);
    const deptFilter = ref('');
    const search = ref('');
    const sort = useSort('payroll', { col: 'name', asc: true });
    const showModal = ref(false);
    const editingEmployee = ref(null);
    const route = VueRouter.useRoute();
    const router = VueRouter.useRouter();
    const scenarioIsBase = ref(true);
    const donutCanvas = ref(null);
    let donutChart = null;
    const trendMode = persistentRef('vintana.chart.payrollTrend', 'total');


    // Salaries actually paid, from bank statements: the latest month for each employee
    const lastPaid = ref({});
    async function loadLastPaid() {
      try {
        const rows = await query(`SELECT employee_id AS id, month, -SUM(amount_reporting) AS total FROM bank_transactions
          WHERE kind = 'salary' AND employee_id IS NOT NULL GROUP BY employee_id, month ORDER BY month`);
        const out = {};
        rows.forEach(r => { out[r.id] = r; });
        lastPaid.value = out;
      } catch { lastPaid.value = {}; }
    }
    const paidFor = emp => emp._source === 'scenario' ? null : lastPaid.value[emp.id] || null;
    const paidDiffers = emp => { const p = paidFor(emp); return p && Math.abs(p.total - empCost(emp)) > Math.max(100, empCost(emp) * 0.01); };

    async function loadEmployees() {
      loadLastPaid();
      loading.value = true;
      try {
        const res = await loadScenarioEmployees(scenarioId.value);
        scenarioIsBase.value = res.isBase;
        employees.value = res.employees;
      } catch (e) { toast('Failed to load employees: ' + e.message, 'error'); }
      finally { loading.value = false; }
    }

    const cm = computed(() => currentMonth());
    const activeEmployees = computed(() => employees.value.filter(e => isEmployedIn(e, cm.value)));
    const empCost = employeeCost;
    const totalCost = computed(() => activeEmployees.value.reduce((s, e) => s + empCost(e), 0));
    const headcount = computed(() => activeEmployees.value.length);
    const departments = computed(() => [...new Set(employees.value.map(e => e.department).filter(Boolean))].sort());
    const costByDept = computed(() => {
      const m = {};
      activeEmployees.value.forEach(e => { const d = e.department || 'Unassigned'; m[d] = (m[d] || 0) + empCost(e); });
      return m;
    });
    // Payroll over time: one total line, or stacked by department (colors as in the donut where possible)
    const payrollTrend = computed(() => {
      if (!dateRange.value) return null;
      const months = generateMonthRange(dateRange.value.start, dateRange.value.end);
      const labels = months.map(monthLabel);
      const costIn = (m, list) => list.filter(e => isEmployedIn(e, m)).reduce((s, e) => s + empCost(e), 0);
      if (trendMode.value !== 'stacked') return trendConfig(labels, months.map(m => costIn(m, employees.value)), 'Total payroll');
      const donutOrder = Object.keys(costByDept.value);
      const depts = [...new Set(employees.value.map(e => e.department || 'Unassigned'))]
        .sort((a, b) => (donutOrder.indexOf(a) + 1 || 99) - (donutOrder.indexOf(b) + 1 || 99) || a.localeCompare(b));
      const layers = depts.map((d, i) => ({
        label: d, color: COLORS[i % COLORS.length],
        values: months.map(m => costIn(m, employees.value.filter(e => (e.department || 'Unassigned') === d))),
      })).filter(l => l.values.some(Boolean));
      return stackedConfig(labels, layers);
    });
    // Hidden by default: employment dates that don't overlap the viewed period
    const showAll = ref(false);
    const isCurrent = (e) => {
      const { start, end } = dateRange.value;
      return (e.start_date || '').slice(0, 7) <= end && (!e.end_date || e.end_date.slice(0, 7) >= start);
    };
    // Search matches the name, role or department
    const matchesSearch = e => {
      const q = search.value.trim().toLowerCase();
      return !q || [e.name, e.role, e.department].some(v => (v || '').toLowerCase().includes(q));
    };
    const hiddenCount = computed(() => employees.value.filter(e => !isCurrent(e)
      && (!deptFilter.value || e.department === deptFilter.value) && matchesSearch(e)).length);
    const filteredEmployees = computed(() => {
      let list = deptFilter.value ? employees.value.filter(e => e.department === deptFilter.value) : employees.value;
      if (!showAll.value) list = list.filter(isCurrent);
      list = list.filter(matchesSearch);
      return sort.apply(list, {
        name: e => e.name, role: e => e.role, department: e => e.department,
        salary_monthly: e => e.salary_monthly, tax_pct: e => e.tax_pct, total_cost: e => empCost(e),
        start_date: e => e.start_date, end_date: e => e.end_date, last_paid: e => paidFor(e)?.total,
      });
    });
    const shownSalary = computed(() => filteredEmployees.value.reduce((s, e) => s + (e.salary_monthly || 0), 0));
    const shownCost = computed(() => filteredEmployees.value.reduce((s, e) => s + empCost(e), 0));
    // --- Inline edits: name, role and department. These describe the person, not a scenario assumption,
    // so they are saved on the employee record (or the scenario-only employee) whatever the scenario.
    const NEW_DEPT = '__new__';
    const deptOptions = computed(() => {
      const known = new Set([...departments.value, ...Object.keys(settings.value?.dept_mapping || {}), ...Object.keys(DEFAULT_DEPT_MAPPING)]);
      return [{ value: null, label: 'None' }, ...[...known].sort().map(d => ({ value: d, label: d })), { value: NEW_DEPT, label: 'New department...' }];
    });
    // "New department..." asks for its name in a dialog, then saves it on the employee
    const newDept = ref(null); // { emp, name } while the dialog is open
    function addDepartment() {
      const name = newDept.value.name.trim();
      if (!name) return;
      const { emp } = newDept.value;
      newDept.value = null;
      saveField(emp, 'department', name);
    }
    async function saveField(emp, field, value) {
      if (field === 'department' && value === NEW_DEPT) {
        newDept.value = { emp, name: '' };
        return;
      }
      try {
        if (emp._source === 'scenario') await execute(`UPDATE scenario_employees SET ${field}=? WHERE id=?`, [value, emp._scenarioEmployeeId]);
        else await execute(`UPDATE employees SET ${field}=? WHERE id=?`, [value, emp.id]);
        emp[field] = value;
        toast('Saved', 'success');
        if (field === 'department') { await nextTick(); renderCharts(); }
      } catch (e) { toast('Save failed: ' + e.message, 'error'); }
    }

    // Opened from another page with ?edit=<id> (or s<id> for an employee added in a scenario)
    async function openFromQuery() {
      const key = route.query.edit;
      if (!key) return;
      const emp = employees.value.find(e => key.startsWith('s') ? e._source === 'scenario' && String(e._scenarioEmployeeId) === key.slice(1) : e._source !== 'scenario' && String(e.id) === key);
      router.replace({ path: '/payroll' });
      if (emp) openEdit(emp); else toast('This employee is not in the selected scenario', 'error');
    }

    function openAdd() { editingEmployee.value = null; showModal.value = true; }
    function openEdit(emp) { editingEmployee.value = emp; showModal.value = true; }
    async function onEmployeeSaved() { await loadEmployees(); await nextTick(); renderCharts(); }
    async function deleteEmployee(emp) {
      const bills = emp._source === 'scenario' ? 0
        : (await query('SELECT COUNT(*) AS n FROM payables WHERE employee_id = ?', [emp.id]).catch(() => [{ n: 0 }]))[0].n;
      const ok = await confirm({
        title: 'Delete employee',
        message: `Delete ${emp.name}? Their salary, dates and notes${bills ? ` and their ${bills} payable${bills > 1 ? 's' : ''}` : ''} will be lost, and payroll in every month will no longer count them. This cannot be undone.`,
        confirmLabel: 'Delete',
      });
      if (!ok) return;
      try {
        if (emp._source === 'scenario') await execute('DELETE FROM scenario_employees WHERE id=?', [emp._scenarioEmployeeId]);
        else if (scenarioIsBase.value) {
          if (bills) await execute('DELETE FROM payables WHERE employee_id=?', [emp.id]);
          await execute('DELETE FROM employees WHERE id=?', [emp.id]);
        }
        else { toast('Cannot delete base employees in a non-base scenario', 'error'); return; }
        toast('Employee deleted', 'success');
        recomputeComputedExpenses().catch(() => 0); // formulas can use headcount.total and payroll.total
        await loadEmployees(); await nextTick(); renderCharts();
      } catch (e) { toast('Delete failed: ' + e.message, 'error'); }
    }
    function renderCharts() {
      if (donutChart) donutChart.destroy();
      const depts = costByDept.value, labels = Object.keys(depts);
      if (donutCanvas.value && labels.length) {
        donutChart = new Chart(donutCanvas.value.getContext('2d'), { type:'doughnut',
          data:{ labels, datasets:[{ data:labels.map(l=>depts[l]/100), backgroundColor:labels.map((_,i)=>COLORS[i%COLORS.length]), borderWidth:0 }] },
          options:{ responsive:true, maintainAspectRatio:false, cutout:'65%',
            plugins:{ legend:{ position:'bottom', labels:{ boxWidth:12, padding:8, font:{size:11} } },
              tooltip:{ callbacks:{ label:c=>`${c.label}: ${money(c.parsed)}` } } } } });
      }
    }
    onMounted(async () => { await loadEmployees(); await nextTick(); renderCharts(); openFromQuery(); });
    onBeforeUnmount(() => { if (donutChart) donutChart.destroy(); });
    watch([scenarioId, dateRange], async () => { await loadEmployees(); await nextTick(); renderCharts(); }, { deep:true });

    return { newDept, addDepartment, loading, filteredEmployees, paidFor, paidDiffers, monthLabel, showAll, hiddenCount, departments, deptOptions, saveField, deptFilter, search, sort,
      shownSalary, shownCost, totalCost, headcount, showModal, editingEmployee, openAdd, openEdit, onEmployeeSaved, scenarioId,
      deleteEmployee, empCost, donutCanvas, payrollTrend, trendMode, EXPANDED_LEGEND, formatCents, scenarioIsBase };
  },
  template: `
<div class="space-y-6">
  <div class="flex items-center justify-between flex-wrap gap-3">
    <h1 class="text-2xl font-bold text-gray-900">Payroll</h1>
    <button @click="openAdd" class="px-4 py-2 text-sm font-medium text-white bg-indigo-600 rounded-lg hover:bg-indigo-700 transition-colors">+ Add employee</button>
  </div>
  <div v-if="loading" class="text-gray-400 py-12 text-center">Loading...</div>
  <template v-else>
    <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
      <div class="bg-white rounded-xl border border-gray-200 p-5">
        <span class="text-xs font-medium text-gray-500 uppercase tracking-wider">Monthly payroll cost</span>
        <div class="text-2xl font-bold text-gray-900 mt-2">{{ formatCents(totalCost) }}</div>
      </div>
      <div class="bg-white rounded-xl border border-gray-200 p-5">
        <span class="text-xs font-medium text-gray-500 uppercase tracking-wider">Headcount</span>
        <div class="text-2xl font-bold text-gray-900 mt-2">{{ headcount }}</div>
      </div>
      <div class="bg-white rounded-xl border border-gray-200 p-5">
        <span class="text-xs font-medium text-gray-500 uppercase tracking-wider">Cost by department</span>
        <chart-frame height="160px" title="Payroll cost by department" class="mt-2"><canvas ref="donutCanvas"></canvas></chart-frame>
      </div>
      <div class="bg-white rounded-xl border border-gray-200 p-5">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-medium text-gray-500 uppercase tracking-wider">Payroll over time</span>
          <chart-mode-toggle v-model="trendMode"/>
        </div>
        <chart-wrapper v-if="payrollTrend" type="line" :data="payrollTrend.data" :options="payrollTrend.options" height="160px" class="mt-2"
          title="Payroll cost over time" :expanded-options="trendMode === 'stacked' ? EXPANDED_LEGEND : {}">
          <template #controls><chart-mode-toggle v-model="trendMode"/></template>
        </chart-wrapper>
      </div>
    </div>
    <div class="bg-white rounded-xl border border-gray-200">
      <div class="p-4 border-b border-gray-200 flex flex-wrap items-center gap-3">
        <search-input v-model="search" placeholder="Search employees..." input-class="py-1.5" class="flex-1 min-w-[12rem] max-w-sm"/>
        <select v-model="deptFilter" aria-label="Department" class="text-sm border border-gray-200 rounded-lg px-3 py-1.5 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500">
          <option value="">All departments</option>
          <option v-for="d in departments" :key="d" :value="d">{{ d }}</option>
        </select>
        <button v-if="hiddenCount || showAll" @click="showAll = !showAll" class="text-sm text-indigo-600 hover:text-indigo-800"
          title="Employees whose contract doesn't overlap the viewed period">
          {{ showAll ? 'Hide ' + hiddenCount + ' not current' : 'Show ' + hiddenCount + ' not current' }}
        </button>
        <span class="text-xs text-gray-400 ml-auto">{{ filteredEmployees.length }} employee{{ filteredEmployees.length !== 1 ? 's' : '' }}</span>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full text-sm">
          <thead><tr class="bg-gray-50 border-b border-gray-200">
            <sort-th v-for="col in [{key:'name',label:'Name'},{key:'role',label:'Role'},{key:'department',label:'Dept'},{key:'salary_monthly',label:'Gross salary',amount:true},{key:'tax_pct',label:'Tax %'},{key:'total_cost',label:'Total cost',amount:true},{key:'start_date',label:'Start'},{key:'end_date',label:'End'}]"
              :key="col.key" :sort="sort" :col="col.key" :amount="!!col.amount" :class="col.key === 'name' ? 'sticky-col bg-gray-50' : ''" class="px-4 py-3 text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap">{{ col.label }}</sort-th>
            <sort-th :sort="sort" col="last_paid" class="px-4 py-3 text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap" title="From imported bank statements">Last paid</sort-th>
            <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Actions</th>
          </tr></thead>
          <tbody class="divide-y divide-gray-100">
            <tr v-for="emp in filteredEmployees" :key="emp.id||emp._scenarioEmployeeId" class="group hover:bg-gray-50 transition-colors cursor-pointer" @click="openEdit(emp)">
              <td class="sticky-col px-4 py-3 font-medium text-gray-900"><button type="button" @click.stop="openEdit(emp)" :aria-label="'Edit ' + emp.name" class="inline-flex items-center text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 rounded">{{ emp.name }}<edit-hint/></button></td>
              <td class="px-4 py-3 text-gray-600"><inline-edit :value="emp.role" placeholder="Add role" @save="v => saveField(emp, 'role', v)"/></td>
              <td class="px-4 py-3 text-gray-600"><inline-edit :value="emp.department" :options="deptOptions" placeholder="None" @save="v => saveField(emp, 'department', v)"/></td>
              <td class="px-4 py-3 text-gray-900">{{ formatCents(emp.salary_monthly) }}</td>
              <td class="px-4 py-3 text-gray-600">{{ emp.tax_pct }}%</td>
              <td class="px-4 py-3 text-gray-900 font-medium">{{ formatCents(empCost(emp)) }}</td>
              <td class="px-4 py-3 text-gray-600">{{ emp.start_date }}</td>
              <td class="px-4 py-3 text-gray-600">{{ emp.end_date||'Current' }}</td>
              <td class="px-4 py-3 whitespace-nowrap">
                <template v-if="paidFor(emp)">
                  <span :class="paidDiffers(emp) ? 'text-amber-700 font-medium' : 'text-gray-900'" :title="paidDiffers(emp) ? 'Differs from the total cost on this page' : ''">{{ formatCents(paidFor(emp).total) }}</span>
                  <span class="text-xs text-gray-400 ml-1">{{ monthLabel(paidFor(emp).month) }}</span>
                </template>
                <span v-else class="text-gray-300">-</span>
              </td>
              <td class="px-4 py-3"><div class="flex items-center gap-2">
                <button @click.stop="deleteEmployee(emp)" class="text-red-500 hover:text-red-700 text-xs font-medium">Delete</button>
              </div></td>
            </tr>
            <tr v-if="filteredEmployees.length===0"><td colspan="10" class="px-4 py-8 text-center text-gray-400">No employees</td></tr>
          </tbody>
          <tfoot v-if="filteredEmployees.length"><tr class="bg-gray-50 border-t border-gray-200 font-semibold text-gray-900">
            <td class="sticky-col bg-gray-50 px-4 py-3">Total</td>
            <td class="px-4 py-3" colspan="2"></td>
            <td class="px-4 py-3">{{ formatCents(shownSalary) }}</td>
            <td class="px-4 py-3"></td>
            <td class="px-4 py-3">{{ formatCents(shownCost) }}</td>
            <td class="px-4 py-3" colspan="4"></td>
          </tr></tfoot>
        </table>
      </div>
    </div>
  </template>
  <app-modal v-if="newDept" title="New department" size="sm" @close="newDept = null">
    <label for="new-dept" class="block text-sm font-medium text-gray-700 mb-1">Name</label>
    <input id="new-dept" v-model="newDept.name" @keydown.enter.prevent="addDepartment" type="text" placeholder="e.g. Customer success"
      class="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"/>
    <template #footer>
      <button @click="newDept = null" class="px-4 py-2 text-sm border border-gray-200 rounded-lg hover:bg-gray-50">Cancel</button>
      <button @click="addDepartment" :disabled="!newDept.name.trim()" class="px-4 py-2 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50">Add department</button>
    </template>
  </app-modal>
  <employee-modal v-if="showModal" :employee="editingEmployee" :scenario-id="scenarioId" :scenario-is-base="scenarioIsBase"
    :departments="departments" @saved="onEmployeeSaved" @close="showModal = false"/>
</div>`,
};
