import { query } from '../db.js';
import { getBaseScenarioId } from '../schema.js';
import { formatCents, currentMonth, monthLabel, monthLabelFull } from '../utils.js';
import { recurrenceLabel, loadCategoryLookups } from '../expenses.js';
import { useSort } from '../sort.js';
import ExpenseModal from '../../components/ExpenseModal.js';
import {
  loadCards, saveCard, deleteCard, replaceCard, moveExpenses, setNotByCard, parseExpiry, formatExpiry, expiryStatus,
  isActiveExpense, suggestedCard, categoryMismatch,
} from '../cards.js';

const INPUT = 'w-full px-3 py-2 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500';

// Card faces, given in turn by the card's position
const FACES = [
  'from-indigo-600 to-violet-700',
  'from-slate-700 to-slate-900',
  'from-emerald-600 to-teal-700',
  'from-rose-500 to-orange-500',
  'from-sky-600 to-blue-700',
  'from-fuchsia-600 to-pink-600',
];

// Cards: which card pays each expense, the categories each card is for, expenses not on a card yet, and replacing a card
export default {
  name: 'CardsView',
  components: { ExpenseModal },
  setup() {
    const { ref, computed, onMounted, watch, inject, nextTick } = Vue;
    const scenarioId = inject('scenarioId');
    const toast = inject('toast');
    const reloadCards = inject('reloadCards');
    const confirm = inject('confirm');

    const loading = ref(true);
    const cards = ref([]);
    const categories = ref([]);
    const subcategories = ref([]); // for the expense form
    const editId = ref(null); // expense open in the expense form
    const sort = useSort('cards.expenses');
    const expenses = ref([]);
    const view = ref('unassigned'); // 'unassigned' | 'excluded' | a card id
    const activeOnly = ref(true);
    const search = ref('');
    const selected = ref(new Set());
    const bulkTarget = ref('');

    const refreshIcons = async () => { await nextTick(); if (window.lucide) lucide.createIcons(); };

    const loadExpenses = async () => {
      const sid = scenarioId.value;
      const baseId = await getBaseScenarioId();
      const m = currentMonth();
      expenses.value = await query(`
        SELECT ei.id, ei.name, ei.company, ei.category_id, ei.recurrence, ei.start_month, ei.end_month, ei.card_id,
          COALESCE(ei.not_by_card, 0) AS not_by_card, ec.name AS category_name, COALESCE(sv.amount, bv.amount, 0) AS cur_amount
        FROM expense_items ei
        JOIN expense_categories ec ON ec.id = ei.category_id
        LEFT JOIN expense_values sv ON sv.expense_item_id = ei.id AND sv.scenario_id = ? AND sv.month = ?
        LEFT JOIN expense_values bv ON bv.expense_item_id = ei.id AND bv.scenario_id = ? AND bv.month = ?
        WHERE ei.visible = 1
        ORDER BY ec.sort_order, ei.name`, [sid, m, baseId, m]);
    };

    const load = async () => {
      try {
        const [c, lookups] = await Promise.all([loadCards(), loadCategoryLookups(), loadExpenses()]);
        cards.value = c;
        categories.value = lookups.categories;
        subcategories.value = lookups.subcategories;
        // The view's card may have been deleted (a replaced card, once empty)
        if (typeof view.value === 'number' && !c.some(x => x.id === view.value)) view.value = 'unassigned';
      } catch (e) {
        toast('Failed to load cards: ' + e.message, 'error');
      } finally {
        loading.value = false;
        refreshIcons();
      }
    };
    // After a change: this page and the reminder at the top of every page
    const reload = async () => { await Promise.all([load(), reloadCards()]); };

    onMounted(async () => {
      await load();
      // Open on what most needs attention: an expiring card that was replaced, else expenses not on a card yet
      const replaced = cards.value.find(c => c.replaced_by);
      if (replaced) view.value = replaced.id;
      else if (!unassigned.value.length && cards.value.length) view.value = cards.value[0].id;
    });
    watch(scenarioId, load);
    watch([view, activeOnly], () => { selected.value = new Set(); bulkTarget.value = ''; refreshIcons(); });
    watch(search, refreshIcons);

    // --- Lookups ---
    const cardById = id => cards.value.find(c => c.id === id) || null;
    const categoryName = id => categories.value.find(c => c.id === id)?.name || '';
    const usable = computed(() => cards.value.filter(c => !c.replaced_by)); // cards expenses can be moved to
    const faceOf = c => FACES[cards.value.indexOf(c) % FACES.length];
    const statusOf = c => expiryStatus(c);
    const shortCategory = name => (name || '').replace(/\s*\(.*\)$/, '');

    const matchesFilters = e => {
      if (activeOnly.value && !isActiveExpense(e)) return false;
      if (!search.value) return true;
      const q = search.value.toLowerCase();
      return (e.name || '').toLowerCase().includes(q) || (e.company || '').toLowerCase().includes(q)
        || (e.category_name || '').toLowerCase().includes(q);
    };
    const unassignedAll = computed(() => expenses.value.filter(e => !e.card_id && !e.not_by_card));
    const unassigned = computed(() => unassignedAll.value.filter(isActiveExpense));
    const excludedAll = computed(() => expenses.value.filter(e => e.not_by_card));
    const onCard = id => expenses.value.filter(e => e.card_id === id);
    const countOn = id => onCard(id).filter(e => !activeOnly.value || isActiveExpense(e)).length;
    const monthlyOn = id => onCard(id).filter(isActiveExpense).reduce((s, e) => s + (e.cur_amount || 0), 0);
    const counts = computed(() => ({
      unassigned: (activeOnly.value ? unassigned.value : unassignedAll.value).length,
      excluded: excludedAll.value.filter(e => !activeOnly.value || isActiveExpense(e)).length,
    }));

    const current = computed(() => (typeof view.value === 'number' ? cardById(view.value) : null));
    const replacement = computed(() => (current.value?.replaced_by ? cardById(current.value.replaced_by) : null));
    // Cards this one replaces, whose expenses are still being moved over
    const replacing = computed(() => (current.value ? cards.value.filter(c => c.replaced_by === current.value.id) : []));

    // The lists shown: one, or two for a replaced card (still on it, and already on the new card)
    const SORT_BY = {
      name: e => (e.name || '').toLowerCase(),
      category: e => shortCategory(e.category_name).toLowerCase(),
      amount: e => e.cur_amount || 0,
      recurrence: e => recurrenceLabel(e.recurrence).toLowerCase(),
    };
    const shown = list => sort.apply(list.filter(matchesFilters), SORT_BY);
    const sections = computed(() => {
      if (view.value === 'unassigned') return [{ key: 'u', rows: shown(unassignedAll.value) }];
      if (view.value === 'excluded') return [{ key: 'x', rows: shown(excludedAll.value) }];
      if (!current.value) return [];
      const rows = shown(onCard(current.value.id));
      if (!replacement.value) return [{ key: 'c', rows }];
      return [
        { key: 'old', title: `Still on ${current.value.name}`, rows },
        { key: 'new', title: `Moved to ${replacement.value.name}`, rows: shown(onCard(replacement.value.id)), readonly: true },
      ];
    });
    const totalOf = rows => rows.reduce((s, e) => s + (e.cur_amount || 0), 0);
    const selectableRows = computed(() => sections.value.filter(s => !s.readonly).flatMap(s => s.rows));

    // --- Selection ---
    const toggle = id => { const s = new Set(selected.value); s.has(id) ? s.delete(id) : s.add(id); selected.value = s; };
    const allSelected = computed(() => selectableRows.value.length > 0 && selectableRows.value.every(r => selected.value.has(r.id)));
    const toggleAll = () => { selected.value = allSelected.value ? new Set() : new Set(selectableRows.value.map(r => r.id)); };

    // --- Moving ---
    const report = (deleted, msg) => {
      toast(deleted.length ? `${msg}. ${deleted.join(', ')} had nothing left on it and was deleted.` : msg, 'success');
    };
    const move = async (ids, target) => {
      if (!ids.length || target === '' || target == null) return;
      try {
        let deleted;
        let msg;
        const n = ids.length === 1 ? '1 expense' : `${ids.length} expenses`;
        if (target === 'exclude') { deleted = await setNotByCard(ids, true); msg = `${n} marked as not paid by card`; }
        else if (target === 'include') { deleted = await setNotByCard(ids, false); msg = `${n} back in the list of expenses with no card`; }
        else if (target === 'none') { deleted = await moveExpenses(ids, null); msg = `${n} taken off the card`; }
        else { deleted = await moveExpenses(ids, Number(target)); msg = `${n} moved to ${cardById(Number(target))?.name}`; }
        selected.value = new Set();
        bulkTarget.value = '';
        await reload();
        report(deleted, msg);
      } catch (e) {
        toast('Move failed: ' + e.message, 'error');
      }
    };
    const onRowMove = (row, e) => { const v = e.target.value; e.target.value = ''; move([row.id], v); };
    const moveAllToReplacement = () => move(onCard(current.value.id).map(e => e.id), replacement.value.id);

    // Cards an expense can go to: the suggested one first
    const targetsFor = row => {
      const s = suggestedCard(cards.value, row.category_id);
      const list = usable.value.filter(c => c.id !== row.card_id);
      return s && s.id !== row.card_id ? [s, ...list.filter(c => c.id !== s.id)] : list;
    };
    const suggestionFor = row => {
      const s = suggestedCard(cards.value, row.category_id);
      return s && s.id !== row.card_id ? s : null;
    };
    const mismatch = row => categoryMismatch(cardById(row.card_id), row.category_id);
    const mismatchText = row => {
      const c = cardById(row.card_id);
      return `${c.name} is for ${c.category_ids.map(id => shortCategory(categoryName(id))).join(', ')}, not ${shortCategory(row.category_name)}`;
    };
    const endedLabel = row => {
      if (isActiveExpense(row)) return '';
      return row.recurrence === 'one_time' ? `Was in ${monthLabel(row.start_month)}` : `Ended ${monthLabel(row.end_month)}`;
    };

    // --- Card form: add, edit or replace ---
    const form = ref(null); // { mode: 'add' | 'edit' | 'replace', id, oldId, name, last4, expiry, category_ids }
    const saving = ref(false);
    const openAdd = () => { form.value = { mode: 'add', id: null, name: '', last4: '', expiry: '', category_ids: [] }; };
    const openEdit = c => {
      form.value = { mode: 'edit', id: c.id, name: c.name, last4: c.last4, expiry: formatExpiry(c.exp_month), category_ids: [...c.category_ids] };
    };
    const openReplace = c => {
      form.value = { mode: 'replace', oldId: c.id, oldName: c.name, name: c.name, last4: '', expiry: '', category_ids: [...c.category_ids] };
    };
    const toggleCategory = id => {
      const ids = form.value.category_ids;
      const i = ids.indexOf(id);
      i >= 0 ? ids.splice(i, 1) : ids.push(id);
    };
    const saveForm = async () => {
      const f = form.value;
      const exp = parseExpiry(f.expiry);
      if (!exp) { toast('Enter the expiry date as MM/YY, as printed on the card', 'error'); return; }
      saving.value = true;
      try {
        const fields = { name: f.name, last4: f.last4, exp_month: exp, category_ids: f.category_ids };
        if (f.mode === 'replace') {
          const left = onCard(f.oldId).filter(isActiveExpense).length;
          const newId = await replaceCard(f.oldId, fields);
          await reload();
          view.value = cardById(f.oldId) ? f.oldId : newId;
          toast(left ? `New card added. Move the ${left === 1 ? 'expense' : left + ' expenses'} still on the old card.` : 'New card added. The old card had no active expenses and was deleted.', 'success');
        } else {
          const id = await saveCard(f.id, fields);
          await reload();
          if (f.mode === 'add') view.value = id;
          toast(f.mode === 'add' ? 'Card added' : 'Card saved', 'success');
        }
        form.value = null;
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        saving.value = false;
      }
    };

    const remove = async c => {
      const n = onCard(c.id).length;
      const ok = await confirm({
        title: `Delete ${c.name}?`,
        message: n ? `Its ${n === 1 ? 'expense' : n + ' expenses'} will have no card.` : 'No expense is on this card.',
        confirmLabel: 'Delete card',
      });
      if (!ok) return;
      try {
        await deleteCard(c.id);
        view.value = 'unassigned';
        await reload();
        toast('Card deleted', 'success');
      } catch (e) {
        toast('Delete failed: ' + e.message, 'error');
      }
    };

    return {
      loading, cards, categories, view, activeOnly, search, selected, bulkTarget, usable, current, replacement, replacing,
      sections, counts, unassigned, form, saving, INPUT, sort, totalOf, editId, subcategories, reload, load,
      cardById, categoryName, shortCategory, faceOf, statusOf, countOn, monthlyOn, onCard, toggle, allSelected, toggleAll,
      move, onRowMove, moveAllToReplacement, targetsFor, suggestionFor, mismatch, mismatchText, endedLabel, isActiveExpense,
      openAdd, openEdit, openReplace, toggleCategory, saveForm, remove,
      formatCents, formatExpiry, monthLabelFull, recurrenceLabel,
    };
  },
  template: `
<div class="max-w-7xl mx-auto space-y-6">
  <div class="flex items-center justify-between flex-wrap gap-3">
    <div>
      <h1 class="text-2xl font-bold text-gray-900">Cards</h1>
      <p class="text-sm text-gray-500 mt-1">Which card pays each expense. You get a reminder 60 days before a card expires.</p>
    </div>
    <button @click="openAdd" class="px-4 py-2 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700">+ Add card</button>
  </div>

  <div v-if="loading" class="text-gray-400 py-12 text-center">Loading...</div>
  <template v-else>
    <!-- Cards, plus the expenses with no card and those not paid by card -->
    <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
      <button v-for="c in cards" :key="c.id" @click="view = c.id"
        :aria-pressed="view === c.id ? 'true' : 'false'"
        :class="['relative text-left aspect-[1.586] rounded-2xl p-4 text-white shadow-md bg-gradient-to-br flex flex-col transition focus:outline-none focus-visible:ring-4 focus-visible:ring-indigo-300',
          c.replaced_by ? 'from-gray-400 to-gray-500' : faceOf(c),
          view === c.id ? 'ring-4 ring-indigo-400 ring-offset-2 ring-offset-gray-50' : 'hover:-translate-y-0.5 hover:shadow-lg']">
        <div class="flex items-start justify-between gap-2">
          <span class="font-semibold leading-tight truncate">{{ c.name }}</span>
          <span v-if="c.replaced_by" class="shrink-0 px-2 py-0.5 rounded-full bg-white/25 text-[11px] font-medium">Replaced</span>
          <span v-else-if="statusOf(c).status === 'expired'" class="shrink-0 px-2 py-0.5 rounded-full bg-red-500 text-[11px] font-semibold">Expired</span>
          <span v-else-if="statusOf(c).status === 'expiring'" class="shrink-0 px-2 py-0.5 rounded-full bg-amber-400 text-gray-900 text-[11px] font-semibold">Expires in {{ statusOf(c).days }} d</span>
        </div>
        <div class="mt-3 w-9 h-7 rounded-md bg-gradient-to-br from-amber-200 to-amber-400 opacity-90" aria-hidden="true"></div>
        <div class="mt-auto font-mono text-lg tracking-widest">•••• {{ c.last4 }}</div>
        <div class="mt-1 flex items-end justify-between gap-2 text-xs text-white/80">
          <span class="truncate">{{ c.category_ids.length ? c.category_ids.map(id => shortCategory(categoryName(id))).join(' · ') : 'Any category' }}</span>
          <span class="shrink-0 font-mono">{{ formatExpiry(c.exp_month) }}</span>
        </div>
        <div class="mt-1 text-xs text-white/80">{{ countOn(c.id) }} {{ countOn(c.id) === 1 ? 'expense' : 'expenses' }}</div>
      </button>

      <button @click="view = 'unassigned'" :aria-pressed="view === 'unassigned' ? 'true' : 'false'"
        :class="['aspect-[1.586] rounded-2xl p-4 border-2 border-dashed flex flex-col justify-between text-left transition focus:outline-none focus-visible:ring-4 focus-visible:ring-indigo-300',
          view === 'unassigned' ? 'border-indigo-400 bg-indigo-50' : 'border-gray-300 bg-white hover:border-gray-400']">
        <span class="text-sm font-semibold text-gray-700">No card yet</span>
        <span class="text-3xl font-bold" :class="counts.unassigned ? 'text-amber-600' : 'text-gray-300'">{{ counts.unassigned }}</span>
        <span class="text-xs text-gray-500">Expenses not on a card and not marked as paid another way</span>
      </button>
      <button @click="view = 'excluded'" :aria-pressed="view === 'excluded' ? 'true' : 'false'"
        :class="['aspect-[1.586] rounded-2xl p-4 border-2 border-dashed flex flex-col justify-between text-left transition focus:outline-none focus-visible:ring-4 focus-visible:ring-indigo-300',
          view === 'excluded' ? 'border-indigo-400 bg-indigo-50' : 'border-gray-300 bg-white hover:border-gray-400']">
        <span class="text-sm font-semibold text-gray-700">Not paid by card</span>
        <span class="text-3xl font-bold text-gray-400">{{ counts.excluded }}</span>
        <span class="text-xs text-gray-500">Bank transfers, direct debits and other expenses kept out of the list</span>
      </button>
    </div>

    <p v-if="!cards.length" class="text-sm text-gray-500">Add your cards, then put each expense on the card that pays it.</p>

    <!-- The selected list -->
    <div class="bg-white rounded-xl border border-gray-200">
      <div class="p-5 border-b border-gray-100 space-y-4">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="min-w-0">
            <h2 class="text-lg font-semibold text-gray-900">
              <template v-if="view === 'unassigned'">Expenses with no card</template>
              <template v-else-if="view === 'excluded'">Not paid by card</template>
              <template v-else-if="current">{{ current.name }} <span class="font-mono text-gray-400 text-base">•••• {{ current.last4 }}</span></template>
            </h2>
            <p v-if="current" class="text-sm text-gray-500 mt-0.5">
              Expires at the end of {{ monthLabelFull(current.exp_month) }}.
              <template v-if="current.category_ids.length">For {{ current.category_ids.map(categoryName).join(', ') }}.</template>
              <template v-else>Not linked to a category.</template>
              <template v-if="!current.replaced_by"> {{ formatCents(monthlyOn(current.id)) }} a month of active expenses.</template>
            </p>
            <p v-else-if="view === 'unassigned'" class="text-sm text-gray-500 mt-0.5">Put each one on the card that pays it, or mark it as not paid by card.</p>
          </div>
          <div v-if="current" class="flex flex-wrap gap-2">
            <button v-if="!current.replaced_by" @click="openReplace(current)" class="px-3 py-1.5 text-sm border border-gray-200 rounded-lg hover:bg-gray-50">Replace</button>
            <button @click="openEdit(current)" class="px-3 py-1.5 text-sm border border-gray-200 rounded-lg hover:bg-gray-50">Edit</button>
            <button @click="remove(current)" class="px-3 py-1.5 text-sm border border-red-200 text-red-600 rounded-lg hover:bg-red-50">Delete</button>
          </div>
        </div>

        <!-- Expiring card not replaced yet -->
        <div v-if="current && !current.replaced_by && statusOf(current).status !== 'ok'" class="flex flex-wrap items-center gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <i data-lucide="alert-triangle" class="w-4 h-4 flex-shrink-0"></i>
          <span class="flex-1">{{ statusOf(current).status === 'expired' ? 'This card has expired.' : 'This card expires in ' + statusOf(current).days + ' days.' }} Add the new card, then move its expenses over.</span>
          <button @click="openReplace(current)" class="px-3 py-1.5 bg-amber-600 text-white text-xs font-medium rounded-lg hover:bg-amber-700">Replace card</button>
        </div>
        <!-- Replaced: its expenses are being moved -->
        <div v-if="replacement" class="flex flex-wrap items-center gap-3 rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-3 text-sm text-indigo-900">
          <i data-lucide="replace" class="w-4 h-4 flex-shrink-0"></i>
          <span class="flex-1">Replaced by <button @click="view = replacement.id" class="font-medium underline">{{ replacement.name }} (•••• {{ replacement.last4 }})</button>.
            Move the expenses still on this card; it is deleted once no active expense is left on it.</span>
          <button v-if="onCard(current.id).length" @click="moveAllToReplacement" class="px-3 py-1.5 bg-indigo-600 text-white text-xs font-medium rounded-lg hover:bg-indigo-700">
            Move all {{ onCard(current.id).length }} to {{ replacement.name }}</button>
        </div>
        <div v-for="old in replacing" :key="old.id" class="flex flex-wrap items-center gap-3 rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-3 text-sm text-indigo-900">
          <i data-lucide="replace" class="w-4 h-4 flex-shrink-0"></i>
          <span class="flex-1">Replaces {{ old.name }} (•••• {{ old.last4 }}): {{ onCard(old.id).filter(isActiveExpense).length }} active {{ onCard(old.id).filter(isActiveExpense).length === 1 ? 'expense' : 'expenses' }} still to move.</span>
          <button @click="view = old.id" class="text-xs font-medium underline">See them</button>
        </div>

        <div class="flex flex-wrap items-center gap-3">
          <search-input v-model="search" placeholder="Search expenses..." class="flex-1 min-w-[12rem]"/>
          <label class="inline-flex items-center gap-2 text-sm text-gray-700 select-none cursor-pointer">
            <input type="checkbox" v-model="activeOnly" class="rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"/>
            Active only
          </label>
        </div>

        <!-- Several expenses at once -->
        <div v-if="selected.size" class="flex flex-wrap items-center gap-3 rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-2 text-sm">
          <span class="text-indigo-900">{{ selected.size }} selected</span>
          <select v-model="bulkTarget" aria-label="Move the selected expenses to" class="text-sm border border-gray-200 rounded-lg px-2 py-1.5 bg-white">
            <option value="">Move to…</option>
            <option v-for="c in usable.filter(c => c.id !== view)" :key="c.id" :value="c.id">{{ c.name }} (•••• {{ c.last4 }})</option>
            <option v-if="view !== 'unassigned'" value="none">No card</option>
          </select>
          <button @click="move([...selected], bulkTarget)" :disabled="!bulkTarget" class="px-3 py-1.5 bg-indigo-600 text-white text-xs font-medium rounded-lg hover:bg-indigo-700 disabled:opacity-40">Move</button>
          <button v-if="view !== 'excluded'" @click="move([...selected], 'exclude')" class="px-3 py-1.5 border border-indigo-200 bg-white text-indigo-700 text-xs font-medium rounded-lg hover:bg-indigo-100">Not paid by card</button>
          <button v-else @click="move([...selected], 'include')" class="px-3 py-1.5 border border-indigo-200 bg-white text-indigo-700 text-xs font-medium rounded-lg hover:bg-indigo-100">Paid by card after all</button>
          <button @click="selected = new Set()" class="text-xs text-indigo-700 hover:text-indigo-900">Clear</button>
        </div>
      </div>

      <div v-for="s in sections" :key="s.key">
        <h3 v-if="s.title" class="px-5 pt-4 pb-2 text-sm font-semibold text-gray-700">{{ s.title }} <span class="font-normal text-gray-400">({{ s.rows.length }})</span></h3>
        <div v-if="s.rows.length" class="overflow-x-auto">
          <table class="w-full text-sm">
            <thead>
              <tr class="bg-gray-50 border-y border-gray-100 text-left text-xs font-medium text-gray-500 uppercase">
                <th class="w-10 px-4 py-2.5">
                  <input v-if="!s.readonly" type="checkbox" :checked="allSelected" @change="toggleAll" aria-label="Select all" class="rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"/>
                </th>
                <sort-th :sort="sort" col="name" class="px-4 py-2.5">Expense</sort-th>
                <sort-th :sort="sort" col="category" class="px-4 py-2.5">Category</sort-th>
                <sort-th :sort="sort" col="amount" align="right" amount class="px-4 py-2.5">Monthly</sort-th>
                <sort-th :sort="sort" col="recurrence" class="px-4 py-2.5">Recurrence</sort-th>
                <th v-if="!s.readonly" class="px-4 py-2.5 text-right">Card</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-gray-100">
              <tr v-for="row in s.rows" :key="row.id" @click="editId = row.id"
                :class="['group cursor-pointer', selected.has(row.id) ? 'bg-indigo-50/50' : 'hover:bg-gray-50']">
                <td class="px-4 py-2.5" @click.stop>
                  <input v-if="!s.readonly" type="checkbox" :checked="selected.has(row.id)" @change="toggle(row.id)" :aria-label="'Select ' + row.name" class="rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"/>
                </td>
                <td class="px-4 py-2.5">
                  <button type="button" @click.stop="editId = row.id" :aria-label="'Edit ' + row.name"
                    class="inline-flex items-center text-left text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 rounded">{{ row.name }}<edit-hint/></button>
                  <div v-if="row.company || endedLabel(row)" class="text-xs text-gray-400">{{ [row.company, endedLabel(row)].filter(Boolean).join(' · ') }}</div>
                </td>
                <td class="px-4 py-2.5 text-gray-600">
                  <span class="inline-flex items-center gap-1.5">
                    {{ shortCategory(row.category_name) }}
                    <span v-if="row.card_id && mismatch(row)" :title="mismatchText(row)" class="text-amber-500" role="img" :aria-label="mismatchText(row)">
                      <i data-lucide="alert-triangle" class="w-4 h-4"></i>
                    </span>
                  </span>
                </td>
                <td class="px-4 py-2.5 text-right tabular-nums text-gray-900">{{ formatCents(row.cur_amount) }}</td>
                <td class="px-4 py-2.5 text-gray-500">{{ recurrenceLabel(row.recurrence) }}</td>
                <td v-if="!s.readonly" class="px-4 py-2.5 cursor-default" @click.stop>
                  <div class="flex items-center justify-end gap-2">
                    <button v-if="view === 'unassigned' && suggestionFor(row)" @click="move([row.id], suggestionFor(row).id)"
                      class="px-2.5 py-1 text-xs font-medium rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 whitespace-nowrap"
                      :title="'Linked to ' + shortCategory(row.category_name)">→ {{ suggestionFor(row).name }}</button>
                    <button v-else-if="replacement" @click="move([row.id], replacement.id)"
                      class="px-2.5 py-1 text-xs font-medium rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 whitespace-nowrap">→ {{ replacement.name }}</button>
                    <button v-if="view === 'excluded'" @click="move([row.id], 'include')"
                      class="px-2.5 py-1 text-xs font-medium rounded-lg border border-gray-200 hover:bg-gray-50 whitespace-nowrap">Paid by card after all</button>
                    <select v-else @change="onRowMove(row, $event)" :aria-label="'Move ' + row.name + ' to'"
                      class="text-xs border border-gray-200 rounded-lg px-2 py-1 bg-white max-w-[12rem]">
                      <option value="">Move to…</option>
                      <option v-for="c in targetsFor(row)" :key="c.id" :value="c.id">{{ c.name }} (•••• {{ c.last4 }}){{ suggestionFor(row) && suggestionFor(row).id === c.id ? ' ★' : '' }}</option>
                      <option v-if="row.card_id" value="none">No card</option>
                      <option value="exclude">Not paid by card</option>
                    </select>
                  </div>
                </td>
              </tr>
            </tbody>
            <tfoot>
              <tr class="border-t-2 border-gray-200 bg-gray-50">
                <td></td>
                <td colspan="2" class="px-4 py-2.5 font-semibold text-gray-900">Total <span class="font-normal text-gray-500">({{ s.rows.length }} {{ s.rows.length === 1 ? 'expense' : 'expenses' }} shown)</span></td>
                <td class="px-4 py-2.5 text-right font-semibold tabular-nums text-gray-900">{{ formatCents(totalOf(s.rows)) }}</td>
                <td :colspan="s.readonly ? 1 : 2"></td>
              </tr>
            </tfoot>
          </table>
        </div>
        <p v-else class="px-5 py-8 text-sm text-gray-400 text-center">
          <template v-if="search">No expense matches this search.</template>
          <template v-else-if="s.key === 'u'">Every {{ activeOnly ? 'active ' : '' }}expense is on a card or marked as not paid by card.</template>
          <template v-else-if="s.key === 'old'">Nothing left to move.</template>
          <template v-else>No {{ activeOnly ? 'active ' : '' }}expenses here.</template>
        </p>
      </div>
    </div>
  </template>

  <!-- Add, edit or replace a card -->
  <app-modal v-if="form" :title="form.mode === 'add' ? 'Add card' : form.mode === 'edit' ? 'Edit card' : 'Replace ' + form.oldName"
    :dismissable="!saving" @close="form = null">
      <p v-if="form.mode === 'replace'" class="text-sm text-gray-500 -mt-2">Enter the new card. Its expenses stay on the old card until you move them; the old card is deleted once none is left.</p>
      <div class="space-y-3 mt-4">
        <div>
          <label for="card-name" class="block text-sm font-medium text-gray-700 mb-1">Name</label>
          <input id="card-name" v-model="form.name" type="text" :class="INPUT" placeholder="e.g. COGS card"/>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label for="card-last4" class="block text-sm font-medium text-gray-700 mb-1">Last 4 digits</label>
            <input id="card-last4" v-model="form.last4" type="text" inputmode="numeric" maxlength="4" :class="INPUT + ' font-mono'" placeholder="1234"/>
          </div>
          <div>
            <label for="card-expiry" class="block text-sm font-medium text-gray-700 mb-1">Expires</label>
            <input id="card-expiry" v-model="form.expiry" type="text" inputmode="numeric" maxlength="7" :class="INPUT + ' font-mono'" placeholder="MM/YY"/>
          </div>
        </div>
        <fieldset>
          <legend class="block text-sm font-medium text-gray-700 mb-1">Categories this card pays for</legend>
          <p class="text-xs text-gray-400 mb-2">Suggested for expenses in these categories; an expense from another category on this card is flagged.</p>
          <div class="space-y-1.5">
            <label v-for="c in categories" :key="c.id" class="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
              <input type="checkbox" :checked="form.category_ids.includes(c.id)" @change="toggleCategory(c.id)" class="rounded border-gray-300 text-indigo-600 focus:ring-indigo-500"/>
              {{ c.name }}
            </label>
          </div>
        </fieldset>
      </div>
      <template #footer>
        <button @click="form = null" class="px-4 py-2 text-sm border border-gray-200 rounded-lg hover:bg-gray-50">Cancel</button>
        <button @click="saveForm" :disabled="saving" class="px-4 py-2 text-sm bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50">
          {{ saving ? 'Saving...' : form.mode === 'replace' ? 'Add new card' : 'Save' }}
        </button>
      </template>
  </app-modal>

  <!-- An expense, opened from its name -->
  <expense-modal v-if="editId" :item-id="editId" :categories="categories" :subcategories="subcategories"
    @close="editId = null" @saved="reload" @lookups-changed="load"/>
</div>
  `,
};
