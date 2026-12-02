// Funding: money raised (equity, loans, grants) and planned rounds, with a monthly chart. Cash Flow still counts
// these events in the cash balance and the runway; this page is where they are listed and edited.
// A scenario sees its own events plus received funding (recorded once, in the base scenario, for every scenario).
import { query, execute } from '../db.js';
import { formatCents, monthLabel, generateMonthRange, currentMonth, getReportingCurrency } from '../utils.js';

export default {
  name: 'FundingView',
  setup() {
    const { ref, reactive, computed, onMounted, onBeforeUnmount, watch, inject, nextTick } = Vue;
    const scenarioId = inject('scenarioId');
    const dateRange = inject('dateRange');
    const toast = inject('toast');

    const loading = ref(true);
    const events = ref([]);
    const showModal = ref(false);
    const editingId = ref(null);
    const form = reactive({ name: '', month: '', amount: '', notes: '' });
    const chartRef = ref(null);
    let chart = null;

    let loadSeq = 0;
    async function load() {
      const run = ++loadSeq;
      if (!scenarioId.value) return;
      try {
        const rows = await query('SELECT * FROM funding_events WHERE scenario_id = ? OR is_actual = 1 ORDER BY month', [scenarioId.value])
          .catch(() => query('SELECT * FROM funding_events WHERE scenario_id = ? ORDER BY month', [scenarioId.value]));
        if (run === loadSeq) events.value = rows;
      } catch (e) {
        if (run === loadSeq) toast('Failed to load funding: ' + e.message, 'error');
      } finally {
        if (run === loadSeq) { loading.value = false; await nextTick(); renderChart(); }
      }
    }

    const months = computed(() => (dateRange.value?.start && dateRange.value?.end ? generateMonthRange(dateRange.value.start, dateRange.value.end) : []));
    const byMonth = computed(() => {
      const out = {};
      for (const e of events.value) {
        const m = out[e.month] ||= { received: 0, planned: 0 };
        if (e.is_actual) m.received += e.amount; else m.planned += e.amount;
      }
      return out;
    });
    const totalReceived = computed(() => events.value.filter(e => e.is_actual).reduce((s, e) => s + e.amount, 0));
    const totalPlanned = computed(() => events.value.filter(e => !e.is_actual && e.month >= currentMonth()).reduce((s, e) => s + e.amount, 0));
    const inRange = computed(() => months.value.reduce((s, m) => s + (byMonth.value[m]?.received || 0) + (byMonth.value[m]?.planned || 0), 0));

    function destroyChart() { if (chart) { chart.destroy(); chart = null; } }
    function renderChart() {
      destroyChart();
      if (!chartRef.value || !months.value.length) return;
      const ms = months.value;
      chart = new Chart(chartRef.value.getContext('2d'), {
        type: 'bar',
        data: {
          labels: ms.map(monthLabel),
          datasets: [
            { label: 'Received', data: ms.map(m => (byMonth.value[m]?.received || 0) / 100), backgroundColor: '#10b981', borderRadius: 4, stack: 'f' },
            { label: 'Planned', data: ms.map(m => (byMonth.value[m]?.planned || 0) / 100), backgroundColor: 'rgba(16,185,129,0.35)', borderRadius: 4, stack: 'f' },
          ],
        },
        options: {
          responsive: true, maintainAspectRatio: false,
          interaction: { mode: 'index', intersect: false },
          plugins: {
            legend: { position: 'bottom', labels: { usePointStyle: true, boxWidth: 8 } },
            tooltip: { filter: i => i.raw > 0, callbacks: { label: c => `${c.dataset.label}: ${formatCents(Math.round(c.raw * 100))}` } },
          },
          scales: {
            y: { beginAtZero: true, stacked: true, ticks: { callback: v => formatCents(Math.round(v * 100)), maxTicksLimit: 6 }, grid: { color: '#f3f4f6' } },
            x: { stacked: true, grid: { display: false } },
          },
        },
      });
    }

    function openAdd() {
      editingId.value = null;
      Object.assign(form, { name: '', month: currentMonth(), amount: '', notes: '' });
      showModal.value = true;
    }
    function openEdit(ev) {
      editingId.value = ev.id;
      Object.assign(form, { name: ev.name, month: ev.month, amount: (ev.amount / 100).toFixed(2), notes: ev.notes || '' });
      showModal.value = true;
    }
    async function save() {
      const cents = Math.round(parseFloat(form.amount || 0) * 100);
      if (!form.name || !form.month || !cents) { toast('Name, month and amount are required', 'error'); return; }
      try {
        if (editingId.value) {
          await execute('UPDATE funding_events SET name=?, month=?, amount=?, notes=? WHERE id=?', [form.name, form.month, cents, form.notes, editingId.value]);
        } else {
          await execute('INSERT INTO funding_events (name, month, amount, scenario_id, notes) VALUES (?,?,?,?,?)', [form.name, form.month, cents, scenarioId.value, form.notes]);
        }
        showModal.value = false;
        toast('Funding event saved', 'success');
        await load();
      } catch (e) { toast('Save failed: ' + e.message, 'error'); }
    }
    async function remove(id) {
      if (!confirm('Delete this funding event?')) return;
      try {
        await execute('DELETE FROM funding_events WHERE id = ?', [id]);
        toast('Deleted', 'success');
        await load();
      } catch (e) { toast('Delete failed: ' + e.message, 'error'); }
    }

    onMounted(load);
    onBeforeUnmount(destroyChart);
    watch(scenarioId, load);
    watch(dateRange, async () => { await nextTick(); renderChart(); }, { deep: true });

    return {
      loading, events, months, totalReceived, totalPlanned, inRange, chartRef, showModal, editingId, form,
      openAdd, openEdit, save, remove, formatCents, monthLabel, currency: computed(() => getReportingCurrency()),
    };
  },
  template: `
<div class="max-w-7xl mx-auto">
  <div class="flex items-center justify-between flex-wrap gap-3 mb-6">
    <h1 class="text-2xl font-bold text-gray-900">Funding</h1>
    <button @click="openAdd" class="px-4 py-2 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700">+ Add funding event</button>
  </div>
  <div v-if="loading" class="text-gray-400 py-12 text-center">Loading...</div>
  <div v-else class="space-y-6">
    <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
      <div class="bg-white rounded-xl border border-gray-200 p-5">
        <div class="text-xs font-medium text-gray-500 uppercase tracking-wider mb-1">Received to date</div>
        <div class="text-2xl font-bold text-gray-900">{{ formatCents(totalReceived) }}</div>
      </div>
      <div class="bg-white rounded-xl border border-gray-200 p-5">
        <div class="text-xs font-medium text-gray-500 uppercase tracking-wider mb-1">Planned from this month</div>
        <div class="text-2xl font-bold text-gray-900">{{ formatCents(totalPlanned) }}</div>
        <div class="text-xs text-gray-400 mt-1">This scenario's events not received yet</div>
      </div>
      <div class="bg-white rounded-xl border border-gray-200 p-5">
        <div class="text-xs font-medium text-gray-500 uppercase tracking-wider mb-1">In the selected period</div>
        <div class="text-2xl font-bold text-gray-900">{{ formatCents(inRange) }}</div>
      </div>
    </div>

    <div class="bg-white rounded-xl border border-gray-200 p-5">
      <h2 class="text-sm font-semibold text-gray-700 mb-4">Funding received per month <span class="font-normal text-gray-400">received and planned</span></h2>
      <chart-frame height="260px" title="Funding received per month"><canvas ref="chartRef" role="img" aria-label="Funding per month, received and planned"></canvas></chart-frame>
    </div>

    <div class="bg-white rounded-xl border border-gray-200 p-5">
      <h2 class="text-sm font-semibold text-gray-700 mb-1">Funding events</h2>
      <p class="text-xs text-gray-400 mb-4">Cash Flow counts them in the cash balance and the runway. Received funding is marked from the bank statements and applies to every scenario.</p>
      <div v-if="events.length" class="overflow-x-auto">
        <table class="w-full text-sm whitespace-nowrap">
          <thead>
            <tr class="text-left text-xs text-gray-500 uppercase tracking-wider border-b border-gray-100">
              <th class="sticky-col pb-2 pr-3 font-medium">Name</th>
              <th class="pb-2 pr-3 font-medium">Month</th>
              <th class="pb-2 font-medium text-right">Amount</th>
              <th class="pb-2 pl-3 font-medium">Notes</th>
              <th class="pb-2 font-medium text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="ev in events" :key="ev.id" class="border-b border-gray-50">
              <td class="sticky-col py-2.5 pr-3 text-gray-900">{{ ev.name }} <span v-if="ev.is_actual" class="ml-1 inline-flex px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 text-xs">Received</span></td>
              <td class="py-2.5 text-gray-500">{{ monthLabel(ev.month) }}</td>
              <td class="py-2.5 text-right text-gray-900 tabular-nums">{{ formatCents(ev.amount) }}</td>
              <td class="py-2.5 pl-3 text-gray-500 max-w-[200px] truncate">{{ ev.notes || '' }}</td>
              <td class="py-2.5 text-right space-x-2">
                <button @click="openEdit(ev)" class="text-indigo-600 hover:text-indigo-700 text-xs">Edit</button>
                <button @click="remove(ev.id)" class="text-red-500 hover:text-red-600 text-xs">Delete</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="text-sm text-gray-400 text-center py-4">No funding events for this scenario</p>
    </div>
  </div>

  <div v-if="showModal" class="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
    <div class="bg-white rounded-xl p-6 w-full max-w-md mx-4" role="dialog" aria-modal="true" aria-labelledby="funding-title">
      <h3 id="funding-title" class="text-lg font-semibold text-gray-900 mb-4">{{ editingId ? 'Edit' : 'Add' }} funding event</h3>
      <div class="space-y-3">
        <div>
          <label for="funding-name" class="block text-sm font-medium text-gray-700 mb-1">Name</label>
          <input id="funding-name" v-model="form.name" type="text" class="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500" placeholder="e.g. Seed round"/>
        </div>
        <div>
          <label class="block text-sm font-medium text-gray-700 mb-1">Month</label>
          <month-picker v-model="form.month" block aria-label="Month"/>
        </div>
        <div>
          <label for="funding-amount" class="block text-sm font-medium text-gray-700 mb-1">Amount ({{ currency }})</label>
          <input id="funding-amount" v-model="form.amount" type="number" step="0.01" min="0" class="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500" placeholder="0.00"/>
        </div>
        <div>
          <label for="funding-notes" class="block text-sm font-medium text-gray-700 mb-1">Notes</label>
          <textarea id="funding-notes" v-model="form.notes" rows="2" class="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500" placeholder="Optional"></textarea>
        </div>
      </div>
      <div class="flex justify-end gap-3 mt-5">
        <button @click="showModal = false" class="px-4 py-2 text-sm border border-gray-200 rounded-lg hover:bg-gray-50">Cancel</button>
        <button @click="save" class="px-4 py-2 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700">Save</button>
      </div>
    </div>
  </div>
</div>
  `,
};
