// Payables: late invoices and known one-off payments to vendors (expenses) and people (employees, contractors).
// Unpaid ones count in the runway (late ones are taken off the cash) and show on the Cash Calendar and in the
// Cashflow on their due date (payables.js). Marking one paid takes it out of all of these.
import { execute } from '../db.js';
import { useSort } from '../sort.js';
import { formatCents, getReportingCurrency } from '../utils.js';
import { loadPayables, isLate, payeeName, isoDay } from '../payables.js';
import PayableModal from '../../components/PayableModal.js';

const STATUSES = [
  { value: 'unpaid', label: 'Unpaid' },
  { value: 'late', label: 'Late' },
  { value: 'upcoming', label: 'To pay later' },
  { value: 'paid', label: 'Paid' },
  { value: 'all', label: 'All' },
];
const statusKey = 'vintana_payables_status';
const readStatus = () => { try { return localStorage.getItem(statusKey) || 'unpaid'; } catch { return 'unpaid'; } };

const DAY = 864e5;
const dateOf = iso => new Date(iso + 'T00:00:00');
const fmtDay = iso => (iso ? dateOf(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '');

export default {
  name: 'PayablesView',
  components: { PayableModal },
  setup() {
    const { ref, computed, onMounted, watch, inject } = Vue;
    const toast = inject('toast');
    const confirm = inject('confirm');
    const reloadPayables = inject('reloadPayables', () => {});

    const loading = ref(true);
    const rows = ref([]);
    const search = ref('');
    const status = ref(STATUSES.some(s => s.value === readStatus()) ? readStatus() : 'unpaid');
    watch(status, v => { try { localStorage.setItem(statusKey, v); } catch { /* storage unavailable */ } });
    const sort = useSort('payables', { col: 'due', asc: true });
    const editing = ref(null); // the payable being edited, {} to add one

    async function load() {
      try {
        rows.value = await loadPayables();
      } catch (e) {
        toast('Failed to load the payables: ' + e.message, 'error');
      } finally {
        loading.value = false;
      }
    }
    const changed = async () => { await load(); reloadPayables(); };
    onMounted(load);

    const today = isoDay();
    const stateOf = p => (p.paid_date ? 'paid' : isLate(p, today) ? 'late' : 'upcoming');
    const sum = list => list.reduce((s, p) => s + (p.reporting || 0), 0);
    const late = computed(() => rows.value.filter(p => stateOf(p) === 'late'));
    const upcoming = computed(() => rows.value.filter(p => stateOf(p) === 'upcoming'));
    const soon = computed(() => upcoming.value.filter(p => dateOf(p.due_date) - dateOf(today) <= 30 * DAY));
    const noRate = computed(() => rows.value.filter(p => !p.paid_date && p.reporting === null));

    const shown = computed(() => {
      const q = search.value.trim().toLowerCase();
      const list = rows.value.filter(p => {
        const st = stateOf(p);
        if (status.value === 'unpaid' && st === 'paid') return false;
        if (!['unpaid', 'all'].includes(status.value) && st !== status.value) return false;
        if (!q) return true;
        return [payeeName(p), p.expense_company, p.employee_role, p.reference, p.notes].some(v => (v || '').toLowerCase().includes(q));
      });
      return sort.apply(list, {
        payee: p => payeeName(p).toLowerCase(),
        reference: p => (p.reference || '').toLowerCase(),
        invoice: p => p.invoice_date || '',
        due: p => p.due_date,
        status: p => ({ late: 0, upcoming: 1, paid: 2 }[stateOf(p)]),
        amount: p => p.reporting,
      });
    });
    const shownTotal = computed(() => sum(shown.value));

    const dueText = p => {
      if (p.paid_date) return `Paid ${fmtDay(p.paid_date)}`;
      const n = Math.round((dateOf(p.due_date) - dateOf(today)) / DAY);
      if (n < 0) return `${-n} day${n === -1 ? '' : 's'} late`;
      return n === 0 ? 'Due today' : n === 1 ? 'Due tomorrow' : `In ${n} days`;
    };
    const otherCurrency = p => p.currency !== getReportingCurrency();

    const markPaid = async p => {
      try {
        await execute('UPDATE payables SET paid_date = ? WHERE id = ?', [today, p.id]);
        toast(`${payeeName(p)} marked paid today. Open it to change the date.`, 'success');
        await changed();
      } catch (e) {
        toast('Save failed: ' + e.message, 'error');
      }
    };
    const remove = async p => {
      const what = `${payeeName(p)}${p.reference ? ', invoice ' + p.reference : ''} (${formatCents(p.amount, p.currency)}, due ${fmtDay(p.due_date)})`;
      const ok = await confirm({
        title: 'Delete payable?',
        message: `${what} will be deleted.${p.paid_date ? '' : ' It will no longer count in the runway, the Cash Calendar or the Cashflow.'} This cannot be undone.`,
        confirmLabel: 'Delete',
      });
      if (!ok) return;
      try {
        await execute('DELETE FROM payables WHERE id = ?', [p.id]);
        toast('Payable deleted', 'success');
        await changed();
      } catch (e) {
        toast('Delete failed: ' + e.message, 'error');
      }
    };

    return {
      STATUSES, loading, rows, search, status, sort, editing, shown, shownTotal, late, upcoming, soon, noRate, sum, stateOf,
      dueText, otherCurrency, markPaid, remove, changed, payeeName, formatCents, fmtDay,
    };
  },
  template: `
<div class="max-w-7xl mx-auto">
  <div class="flex items-center justify-between flex-wrap gap-3 mb-6">
    <h1 class="text-2xl font-bold text-gray-900">Payables</h1>
    <button @click="editing = {}" class="px-4 py-2 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700">+ Add payable</button>
  </div>
  <div v-if="loading" class="text-gray-400 py-12 text-center">Loading...</div>
  <div v-else class="space-y-6">
    <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
      <div class="bg-white rounded-xl border border-gray-200 p-5">
        <div class="text-xs font-medium text-gray-500 uppercase tracking-wider mb-1">Late</div>
        <div :class="['text-2xl font-bold', late.length ? 'text-red-700' : 'text-gray-900']">{{ formatCents(sum(late)) }}</div>
        <div class="text-xs text-gray-400 mt-1">{{ late.length }} payable{{ late.length !== 1 ? 's' : '' }} past their due date, taken off the cash for the runway</div>
      </div>
      <div class="bg-white rounded-xl border border-gray-200 p-5">
        <div class="text-xs font-medium text-gray-500 uppercase tracking-wider mb-1">Due in the next 30 days</div>
        <div class="text-2xl font-bold text-gray-900">{{ formatCents(sum(soon)) }}</div>
        <div class="text-xs text-gray-400 mt-1">{{ soon.length }} payable{{ soon.length !== 1 ? 's' : '' }}, also on the Cash Calendar</div>
      </div>
      <div class="bg-white rounded-xl border border-gray-200 p-5">
        <div class="text-xs font-medium text-gray-500 uppercase tracking-wider mb-1">All unpaid</div>
        <div class="text-2xl font-bold text-gray-900">{{ formatCents(sum(late) + sum(upcoming)) }}</div>
        <div class="text-xs text-gray-400 mt-1">Late and to pay later, at today's exchange rates</div>
      </div>
    </div>

    <div v-if="noRate.length" role="status" class="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
      <p>{{ noRate.length }} payable{{ noRate.length !== 1 ? 's are' : ' is' }} in a currency with no exchange rate available right now, so {{ noRate.length !== 1 ? 'they are' : 'it is' }} left out of the totals and the runway. Check your connection and reload the page.</p>
    </div>

    <div class="bg-white rounded-xl border border-gray-200 p-5">
      <p class="text-xs text-gray-400 mb-4">Invoices to pay once: late ones, and known one-off payments to come. Unpaid payables count in the runway, and on the Cash Calendar and the Cashflow on their due date. They never change the Profit &amp; Loss.</p>
      <div v-if="rows.length" class="flex flex-wrap items-center gap-3 mb-3">
        <search-input v-model="search" placeholder="Search payee, reference or notes..." class="flex-1 min-w-[12rem] max-w-sm"/>
        <div class="inline-flex flex-wrap rounded-lg border border-gray-200 bg-white p-0.5" role="group" aria-label="Status">
          <button v-for="s in STATUSES" :key="s.value" @click="status = s.value" :aria-pressed="status === s.value"
            :class="['px-3 py-1.5 text-sm rounded-md whitespace-nowrap transition-colors', status === s.value ? 'bg-indigo-600 text-white' : 'text-gray-600 hover:bg-gray-50']">{{ s.label }}</button>
        </div>
      </div>
      <div v-if="rows.length && !shown.length" class="text-sm text-gray-400 text-center py-6">No payables match{{ search ? ' your search' : '' }}</div>
      <div v-else-if="rows.length" class="overflow-x-auto">
        <table class="w-full text-sm whitespace-nowrap">
          <thead>
            <tr class="text-left text-xs text-gray-500 uppercase tracking-wider border-b border-gray-100">
              <sort-th :sort="sort" col="payee" class="sticky-col pb-2 pr-3 font-medium">Payee</sort-th>
              <sort-th :sort="sort" col="reference" class="pb-2 pr-3 font-medium">Reference</sort-th>
              <sort-th :sort="sort" col="invoice" class="pb-2 pr-3 font-medium">Invoice date</sort-th>
              <sort-th :sort="sort" col="due" class="pb-2 pr-3 font-medium">Due date</sort-th>
              <sort-th :sort="sort" col="status" class="pb-2 pr-3 font-medium">Status</sort-th>
              <sort-th :sort="sort" col="amount" align="right" amount class="pb-2 font-medium">Amount</sort-th>
              <th class="pb-2 pl-3 font-medium text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="p in shown" :key="p.id" @click="editing = p" class="group border-b border-gray-50 hover:bg-gray-50 cursor-pointer">
              <td class="sticky-col py-2.5 pr-3">
                <button type="button" @click.stop="editing = p" :aria-label="'Edit ' + payeeName(p)"
                  class="inline-flex items-center text-left font-medium text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 rounded">{{ payeeName(p) }}<edit-hint/></button>
                <span :class="['ml-1 inline-flex px-2 py-0.5 rounded-full text-xs', p.expense_item_id ? 'bg-gray-100 text-gray-600' : 'bg-indigo-50 text-indigo-700']">{{ p.expense_item_id ? (p.expense_company || 'Vendor') : (p.employee_role || 'Person') }}</span>
              </td>
              <td class="py-2.5 pr-3 text-gray-600">{{ p.reference || '' }}</td>
              <td class="py-2.5 pr-3 text-gray-500">{{ fmtDay(p.invoice_date) }}</td>
              <td class="py-2.5 pr-3 text-gray-900">{{ fmtDay(p.due_date) }}</td>
              <td class="py-2.5 pr-3">
                <span :class="['inline-flex px-2 py-0.5 rounded-full text-xs', stateOf(p) === 'late' ? 'bg-red-50 text-red-700' : stateOf(p) === 'paid' ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-800']">{{ dueText(p) }}</span>
              </td>
              <td class="py-2.5 text-right tabular-nums">
                <div class="text-gray-900">{{ p.reporting === null ? formatCents(p.amount, p.currency) : formatCents(p.reporting) }}</div>
                <div v-if="otherCurrency(p)" class="text-xs text-gray-400">{{ formatCents(p.amount, p.currency) }}</div>
              </td>
              <td class="py-2.5 pl-3 text-right space-x-3" @click.stop>
                <button v-if="!p.paid_date" @click="markPaid(p)" class="text-indigo-600 hover:text-indigo-800 text-xs">Mark paid</button>
                <button @click="remove(p)" class="text-red-500 hover:text-red-600 text-xs">Delete</button>
              </td>
            </tr>
          </tbody>
          <tfoot>
            <tr class="border-t border-gray-200 font-semibold">
              <td class="sticky-col py-2.5 pr-3 text-gray-900">Total <span class="font-normal text-gray-400">({{ shown.length }} shown)</span></td>
              <td colspan="4"></td>
              <td class="py-2.5 text-right text-gray-900 tabular-nums">{{ formatCents(shownTotal) }}</td>
              <td></td>
            </tr>
          </tfoot>
        </table>
      </div>
      <p v-else class="text-sm text-gray-400 text-center py-8">No payables yet. Add a late invoice, or a one-off payment you know is coming, to a vendor or a person on the payroll.</p>
    </div>
  </div>

  <payable-modal v-if="editing" :payable="editing.id ? editing : null" @saved="changed" @close="editing = null"/>
</div>
  `,
};
