// Sortable tables. useSort() keeps the sorted column and direction (remembered in this browser per table);
// <sort-th> is a clickable column header. Every table sorts this way (see CLAUDE.md).
//
//   const sort = useSort('funding', { col: 'month', asc: false });
//   const rows = computed(() => sort.apply(events.value, { name: e => e.name.toLowerCase(), month: e => e.month }));
//   <sort-th :sort="sort" col="name">Name</sort-th>

// Empty values go last whichever the direction; numbers compare as numbers, text in natural order ("Item 2" before "Item 10")
export function compareValues(a, b) {
  const empty = v => v === null || v === undefined || v === '';
  if (empty(a)) return empty(b) ? 0 : 1;
  if (empty(b)) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

export function useSort(key, { col = null, asc = true } = {}) {
  const storeKey = `vintana.sort.${key}`;
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(storeKey) || 'null'); } catch { /* storage unavailable */ }
  const state = Vue.reactive({
    col: saved?.col ?? col,
    asc: saved ? !!saved.asc : asc,
    // A new column sorts ascending, or largest first when `descFirst` (amounts: see CLAUDE.md)
    toggle(c, descFirst = false) {
      if (state.col === c) state.asc = !state.asc;
      else { state.col = c; state.asc = !descFirst; }
      try { localStorage.setItem(storeKey, JSON.stringify({ col: state.col, asc: state.asc })); } catch { /* storage unavailable */ }
    },
    // Sorted copy of `list`. getters: { column: row => value }. Ties keep the list's own order.
    apply(list, getters) {
      const get = state.col && getters[state.col];
      if (!get) return list;
      const dir = state.asc ? 1 : -1;
      return list.map((row, i) => ({ row, i, v: get(row) }))
        .sort((x, y) => {
          const empty = v => v === null || v === undefined || v === '';
          if (empty(x.v) || empty(y.v)) return compareValues(x.v, y.v) || x.i - y.i; // empty last in both directions
          return compareValues(x.v, y.v) * dir || x.i - y.i;
        })
        .map(x => x.row);
    },
  });
  return state;
}
