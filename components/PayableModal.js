import { query, execute } from '../js/db.js';
import { CURRENCIES, getReportingCurrency, currentMonth, chargeFromMonthly } from '../js/utils.js';
import { getBaseScenarioId } from '../js/schema.js';
import { employeeCost } from '../js/payroll.js';
import { isoDay } from '../js/payables.js';

const INPUT = 'w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500';

// Add or edit a payable (payables.js). Used by the Payables, Cash Calendar and Dashboard pages.
// `payable` null = add. The payee is a vendor (an expense) or a person (an employee or contractor); picking one
// fills in its usual amount (one charge of the expense, or the person's monthly cost) until an amount is typed.
// Emits `saved` after a change and `close` when dismissed.
export default {
  name: 'PayableModal',
  props: {
    payable: { type: Object, default: null },
  },
  emits: ['close', 'saved'],
  setup(props, { emit }) {
    const { ref, computed, inject, onMounted } = Vue;
    const toast = inject('toast');
    const reloadPayables = inject('reloadPayables', () => {}); // the late reminder and the menu badge
    const p = props.payable;
    const payeeOf = x => (x.expense_item_id ? `e:${x.expense_item_id}` : `p:${x.employee_id}`);
    const form = ref(p
      ? { payee: payeeOf(p), amount: (p.amount / 100).toFixed(2), currency: p.currency, invoice_date: p.invoice_date || '',
          due_date: p.due_date, reference: p.reference || '', notes: p.notes || '', paid_date: p.paid_date || '' }
      : { payee: '', amount: '', currency: getReportingCurrency(), invoice_date: '', due_date: isoDay(), reference: '', notes: '', paid_date: '' });
    const saving = ref(false);
    const amountTyped = ref(!!p); // once an amount is typed (or the payable exists), picking a payee keeps it
    const amountHint = ref('');

    const vendors = ref([]);
    const people = ref([]);
    onMounted(async () => {
      try {
        [vendors.value, people.value] = await Promise.all([
          query('SELECT id, name, company, recurrence, visible FROM expense_items ORDER BY name COLLATE NOCASE'),
          query('SELECT id, name, role, salary_monthly, tax_pct, end_date FROM employees ORDER BY name COLLATE NOCASE'),
        ]);
      } catch (e) {
        toast('Could not load the vendors and people: ' + e.message, 'error');
      }
    });
    const vendorLabel = v => (v.company && v.company !== v.name ? `${v.name} (${v.company})` : v.name);
    const personLabel = e => (e.role ? `${e.name} (${e.role})` : e.name);

    // The payee's usual amount: one charge of the expense this month (base scenario), or the person's monthly cost
    const onPayee = async () => {
      amountHint.value = '';
      if (amountTyped.value || !form.value.payee) return;
      const [kind, id] = form.value.payee.split(':');
      let cents = 0, source = '';
      try {
        if (kind === 'e') {
          const v = vendors.value.find(x => x.id === Number(id));
          const month = (form.value.invoice_date || '').slice(0, 7) || currentMonth();
          const base = await getBaseScenarioId();
          const rows = await query(`SELECT amount FROM expense_values WHERE expense_item_id = ? AND scenario_id = ? AND month <= ?
            ORDER BY month DESC LIMIT 1`, [Number(id), base, month]);
          const monthly = rows[0]?.amount || 0;
          cents = v && v.recurrence !== 'one_time' && v.recurrence !== 'threshold' ? chargeFromMonthly(monthly, v.recurrence) : monthly;
          source = v ? `${v.name}'s budget` : '';
        } else {
          const e = people.value.find(x => x.id === Number(id));
          cents = e ? employeeCost(e) : 0;
          source = e ? `${e.name}'s monthly cost` : '';
        }
      } catch { return; }
      if (amountTyped.value || !cents) return;
      form.value.amount = (cents / 100).toFixed(2);
      form.value.currency = getReportingCurrency();
      amountHint.value = `Filled in from ${source}. Change it to the amount on the invoice.`;
    };
    const onAmountInput = () => { amountTyped.value = true; amountHint.value = ''; };

    const today = isoDay();
    const status = computed(() => {
      const f = form.value;
      if (f.paid_date) return null;
      if (f.due_date && f.due_date < today) return 'Late: its amount is taken off the cash when computing the runway.';
      return 'Counted in the runway, the Cash Calendar and the Cashflow on its due date.';
    });

    const save = async () => {
      const f = form.value;
      if (!f.payee || !f.amount || !f.due_date || !f.currency) { toast('Payee, amount and due date are required', 'error'); return; }
      const cents = Math.round(parseFloat(f.amount) * 100);
      if (isNaN(cents) || cents <= 0) { toast('Enter an amount above zero', 'error'); return; }
      if (f.invoice_date && f.invoice_date > f.due_date) { toast('The due date is before the invoice date', 'error'); return; }
      const [kind, id] = f.payee.split(':');
      const args = [kind === 'e' ? Number(id) : null, kind === 'p' ? Number(id) : null, cents, f.currency, f.invoice_date || null,
        f.due_date, f.reference.trim() || null, f.notes.trim() || null, f.paid_date || null];
      saving.value = true;
      try {
        if (p) {
          await execute(`UPDATE payables SET expense_item_id=?, employee_id=?, amount=?, currency=?, invoice_date=?, due_date=?,
            reference=?, notes=?, paid_date=? WHERE id=?`, [...args, p.id]);
          toast('Payable saved', 'success');
        } else {
          await execute(`INSERT INTO payables (expense_item_id, employee_id, amount, currency, invoice_date, due_date, reference, notes, paid_date)
            VALUES (?,?,?,?,?,?,?,?,?)`, args);
          toast('Payable added', 'success');
        }
        reloadPayables();
        emit('saved');
        emit('close');
      } catch (e) {
        toast('Save failed: ' + e.message, 'error');
      } finally {
        saving.value = false;
      }
    };

    return { INPUT, CURRENCIES, form, saving, vendors, people, vendorLabel, personLabel, onPayee, onAmountInput, amountHint, status, save, emit, payable: p };
  },
  template: `
  <app-modal :title="payable ? 'Edit payable' : 'Add payable'" size="lg" @close="emit('close')">
    <div class="space-y-4">
      <div>
        <label for="payable-payee" class="block text-xs font-medium text-gray-500 mb-1">Payee *</label>
        <select id="payable-payee" v-model="form.payee" @change="onPayee" :class="INPUT">
          <option value="" disabled>Choose a vendor or a person</option>
          <optgroup v-if="vendors.length" label="Vendors (expenses)">
            <option v-for="v in vendors" :key="'e' + v.id" :value="'e:' + v.id">{{ vendorLabel(v) }}</option>
          </optgroup>
          <optgroup v-if="people.length" label="People (payroll)">
            <option v-for="e in people" :key="'p' + e.id" :value="'p:' + e.id">{{ personLabel(e) }}</option>
          </optgroup>
        </select>
        <p class="text-[11px] text-gray-400 mt-1">Not in the list? Add the vendor on the Expenses page, or the person on the Payroll page, first.</p>
      </div>
      <div class="grid grid-cols-3 gap-4">
        <div class="col-span-2">
          <label for="payable-amount" class="block text-xs font-medium text-gray-500 mb-1">Amount *</label>
          <input id="payable-amount" v-model="form.amount" v-amount @input="onAmountInput" type="number" step="0.01" min="0" placeholder="0.00" :class="INPUT"/>
        </div>
        <div>
          <label for="payable-currency" class="block text-xs font-medium text-gray-500 mb-1">Currency *</label>
          <select id="payable-currency" v-model="form.currency" @change="onAmountInput" :class="INPUT">
            <option v-for="c in CURRENCIES" :key="c" :value="c">{{ c }}</option>
          </select>
        </div>
        <p v-if="amountHint" class="col-span-3 -mt-2 text-[11px] text-indigo-600">{{ amountHint }}</p>
      </div>
      <div class="grid grid-cols-2 gap-4">
        <div>
          <label for="payable-invoice-date" class="block text-xs font-medium text-gray-500 mb-1">Invoice date</label>
          <input id="payable-invoice-date" v-model="form.invoice_date" type="date" :class="INPUT"/>
        </div>
        <div>
          <label for="payable-due-date" class="block text-xs font-medium text-gray-500 mb-1">Due date *</label>
          <input id="payable-due-date" v-model="form.due_date" type="date" :class="INPUT"/>
        </div>
      </div>
      <p v-if="status" class="-mt-2 text-[11px] text-gray-500">{{ status }}</p>
      <div>
        <label for="payable-reference" class="block text-xs font-medium text-gray-500 mb-1">Invoice reference</label>
        <input id="payable-reference" v-model="form.reference" type="text" placeholder="e.g. INV-2026-118" :class="INPUT"/>
      </div>
      <div>
        <label for="payable-notes" class="block text-xs font-medium text-gray-500 mb-1">Notes</label>
        <textarea id="payable-notes" v-model="form.notes" rows="2" :class="INPUT"></textarea>
      </div>
      <div v-if="payable">
        <label for="payable-paid-date" class="block text-xs font-medium text-gray-500 mb-1">Paid on</label>
        <input id="payable-paid-date" v-model="form.paid_date" type="date" :class="INPUT"/>
        <p class="text-[11px] text-gray-400 mt-1">Once paid, it no longer counts in the runway. Clear the date if it isn't paid after all.</p>
      </div>
    </div>
    <template #footer>
      <button @click="emit('close')" class="px-4 py-2 text-sm border border-gray-200 rounded-lg hover:bg-gray-50">Cancel</button>
      <button @click="save" :disabled="saving" class="px-4 py-2 text-sm font-medium text-white bg-indigo-600 rounded-lg hover:bg-indigo-700 disabled:opacity-50">
        {{ saving ? 'Saving...' : payable ? 'Save changes' : 'Add payable' }}
      </button>
    </template>
  </app-modal>`,
};
