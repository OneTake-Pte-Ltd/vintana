// A sortable column header: <sort-th :sort="sort" col="amount" align="right" amount>Amount</sort-th>
// `amount`: a money column; its first click sorts largest first.
// `sort` comes from useSort() (js/sort.js). Extra classes (padding, sticky column) go on the element as usual.
export default {
  name: 'SortTh',
  props: {
    sort: { type: Object, required: true },
    col: { type: String, required: true },
    align: { type: String, default: 'left' }, // 'left' | 'right' | 'center'
    amount: { type: Boolean, default: false },
  },
  template: `
    <th :aria-sort="sort.col === col ? (sort.asc ? 'ascending' : 'descending') : 'none'"
      :class="align === 'right' ? 'text-right' : align === 'center' ? 'text-center' : 'text-left'">
      <button type="button" @click="sort.toggle(col, amount)"
        :class="['inline-flex items-center gap-1 select-none [text-transform:inherit] hover:text-gray-700', align === 'right' ? 'flex-row-reverse' : '', sort.col === col ? 'text-gray-900' : '']">
        <span><slot></slot></span><span class="w-3 text-[10px]" aria-hidden="true">{{ sort.col === col ? (sort.asc ? '\\u25B2' : '\\u25BC') : '' }}</span>
      </button>
    </th>
  `,
};
