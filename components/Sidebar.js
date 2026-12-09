// Menu items, some grouped. Clicking a group opens its first page. Groups are open by default; the chevron closes one
// (remembered in this browser). With the sidebar collapsed to icons, hovering a group shows its pages in a small menu.
const GROUPS_KEY = 'vintana_nav_closed';

const ITEMS = [
  { icon: 'layout-dashboard', label: 'Dashboard', path: '/' },
  { key: 'cash', icon: 'wallet', label: 'Cash', children: [
    { label: 'Cash Calendar', path: '/calendar' },
    { label: 'Payables', path: '/payables', badge: 'payables' },
    { label: 'Cashflow', path: '/cashflow' },
  ] },
  { icon: 'trending-up', label: 'Revenue', path: '/revenue' },
  { key: 'expenses', icon: 'receipt', label: 'Expenses', children: [
    { label: 'Expenses', path: '/expenses' },
    { label: 'Payroll', path: '/payroll' },
  ] },
  { icon: 'file-spreadsheet', label: 'Profit & Loss', path: '/pnl' },
  { icon: 'piggy-bank', label: 'Funding', path: '/funding' },
  { key: 'bank', icon: 'landmark', label: 'Bank', children: [
    { label: 'Bank Statements', path: '/statements' },
    { label: 'Cards', path: '/cards', badge: 'cards' },
  ] },
  { key: 'settings', icon: 'settings', label: 'Settings', children: [
    { label: 'Settings', path: '/settings' },
    { label: 'Scenarios', path: '/scenarios' },
  ] },
];

export default {
  name: 'AppSidebar',
  props: {
    collapsed: { type: Boolean, default: false },
    // Phones: the sidebar is an off-canvas drawer shown over the page
    mobile: { type: Boolean, default: false },
    open: { type: Boolean, default: false },
    // Cards expiring within 60 days or expired: a badge on the Cards item
    cardAlerts: { type: Number, default: 0 },
    // Late payables: a badge on the Payables item
    lateBills: { type: Number, default: 0 },
  },
  emits: ['toggle', 'close'],
  setup(props, { emit }) {
    const { ref, computed, nextTick } = Vue;
    const route = VueRouter.useRoute();

    const items = ITEMS.map(i => (i.children ? { ...i, path: i.children[0].path } : i));

    const isActive = (path) => {
      if (path === '/') return route.path === '/';
      return route.path === path || route.path.startsWith(path + '/');
    };
    const groupActive = g => g.children.some(c => isActive(c.path));
    const badgeOf = c => (c.badge === 'cards' ? props.cardAlerts : c.badge === 'payables' ? props.lateBills : 0);
    const badgeTitle = c => (c.badge === 'payables'
      ? (badgeOf(c) === 1 ? '1 payable is late' : badgeOf(c) + ' payables are late')
      : (badgeOf(c) === 1 ? '1 card needs replacing' : badgeOf(c) + ' cards need replacing'));
    const groupBadge = g => g.children.reduce((n, c) => n + badgeOf(c), 0);

    // On phones the drawer always shows labels; collapsing only applies on wider screens
    const showLabels = computed(() => props.mobile || !props.collapsed);

    const readClosed = () => {
      try { return new Set(JSON.parse(localStorage.getItem(GROUPS_KEY) || '[]')); } catch { return new Set(); }
    };
    const closed = ref(readClosed());
    const refreshIcons = async () => { await nextTick(); if (window.lucide) lucide.createIcons(); };
    const setOpen = (key, open) => {
      const s = new Set(closed.value);
      open ? s.delete(key) : s.add(key);
      closed.value = s;
      try { localStorage.setItem(GROUPS_KEY, JSON.stringify([...s])); } catch { /* storage unavailable */ }
      refreshIcons();
    };
    const isOpen = g => !closed.value.has(g.key);
    const toggleGroup = g => setOpen(g.key, !isOpen(g));
    const openGroup = g => { if (!isOpen(g)) setOpen(g.key, true); };

    // Collapsed sidebar: the pages of the hovered (or focused) group, in a menu beside it
    const flyout = ref(null); // { key, top }
    let hideTimer = null;
    const showFlyout = (g, e) => {
      if (showLabels.value) return;
      clearTimeout(hideTimer);
      flyout.value = { key: g.key, top: e.currentTarget.getBoundingClientRect().top };
    };
    const hideFlyout = () => { clearTimeout(hideTimer); hideTimer = setTimeout(() => { flyout.value = null; }, 150); };
    const keepFlyout = () => clearTimeout(hideTimer);
    const flyoutGroup = computed(() => (flyout.value && !showLabels.value ? items.find(i => i.key === flyout.value.key) : null));

    return {
      items, isActive, groupActive, badgeOf, badgeTitle, groupBadge, emit, props, showLabels, isOpen, toggleGroup, openGroup,
      flyout, flyoutGroup, showFlyout, hideFlyout, keepFlyout,
    };
  },
  template: `
    <div>
      <transition name="fade">
        <div v-if="props.mobile && props.open" class="fixed inset-0 bg-gray-900/50 z-40" @click="emit('close')"></div>
      </transition>
      <aside
        :class="[
          'fixed left-0 top-0 h-full bg-gray-900 text-gray-300 z-50 transition-all duration-200 flex flex-col',
          props.mobile
            ? ['w-64 shadow-xl', props.open ? 'translate-x-0' : '-translate-x-full']
            : (props.collapsed ? 'w-16' : 'w-56')
        ]"
        :aria-hidden="props.mobile && !props.open ? 'true' : null"
      >
        <div class="flex items-center h-14 px-4 border-b border-gray-800">
          <button v-if="props.mobile" @click="emit('close')" class="text-gray-400 hover:text-white" aria-label="Close menu">
            <i data-lucide="x" class="w-5 h-5"></i>
          </button>
          <button v-else @click="emit('toggle')" class="text-gray-400 hover:text-white" :aria-label="props.collapsed ? 'Expand menu' : 'Collapse menu'">
            <i :data-lucide="props.collapsed ? 'menu' : 'panel-left-close'" class="w-5 h-5"></i>
          </button>
          <span v-if="showLabels" class="ml-3 font-semibold text-white text-sm tracking-wide">Vintana</span>
        </div>
        <nav class="flex-1 py-3 overflow-y-auto">
          <template v-for="item in items" :key="item.key || item.path">
            <!-- Single page -->
            <router-link
              v-if="!item.children"
              :to="item.path"
              :title="showLabels ? null : item.label"
              :class="[
                'flex items-center px-4 py-2.5 mx-2 rounded-lg text-sm transition-colors',
                isActive(item.path)
                  ? 'bg-indigo-600/20 text-indigo-300'
                  : 'text-gray-400 hover:bg-gray-800 hover:text-gray-200'
              ]"
            >
              <i :data-lucide="item.icon" class="w-5 h-5 flex-shrink-0"></i>
              <span v-if="showLabels" class="ml-3">{{ item.label }}</span>
            </router-link>

            <!-- Group: opens its first page; its pages are listed under it -->
            <div v-else @mouseenter="showFlyout(item, $event)" @mouseleave="hideFlyout" @focusin="showFlyout(item, $event)" @focusout="hideFlyout">
              <div
                :class="[
                  'relative flex items-center mx-2 rounded-lg text-sm transition-colors',
                  !showLabels && groupActive(item)
                    ? 'bg-indigo-600/20 text-indigo-300'
                    : groupActive(item) ? 'text-white hover:bg-gray-800' : 'text-gray-400 hover:bg-gray-800 hover:text-gray-200'
                ]"
              >
                <router-link :to="item.path" @click="openGroup(item)" class="flex flex-1 items-center px-4 py-2.5 min-w-0"
                  :aria-label="showLabels ? null : item.label">
                  <i :data-lucide="item.icon" class="w-5 h-5 flex-shrink-0"></i>
                  <span v-if="showLabels" class="ml-3 truncate">{{ item.label }}</span>
                  <span v-if="!showLabels && groupBadge(item)" class="absolute top-1.5 right-2.5 w-2 h-2 rounded-full bg-amber-400" aria-hidden="true"></span>
                  <span v-if="showLabels && !isOpen(item) && groupBadge(item)" class="ml-auto min-w-[1.25rem] px-1.5 rounded-full bg-amber-400 text-gray-900 text-[11px] font-semibold text-center">{{ groupBadge(item) }}</span>
                </router-link>
                <button v-if="showLabels" @click="toggleGroup(item)" class="px-2 py-2.5 text-gray-500 hover:text-gray-200"
                  :aria-expanded="isOpen(item) ? 'true' : 'false'" :aria-label="(isOpen(item) ? 'Hide ' : 'Show ') + item.label + ' pages'">
                  <span class="block transition-transform" :class="isOpen(item) ? '' : '-rotate-90'">
                    <i data-lucide="chevron-down" class="w-4 h-4"></i>
                  </span>
                </button>
              </div>
              <div v-if="showLabels && isOpen(item)" class="mb-1">
                <router-link
                  v-for="c in item.children" :key="c.path" :to="c.path"
                  :class="[
                    'flex items-center gap-2 ml-11 mr-2 pl-3 pr-3 py-1.5 rounded-lg text-sm transition-colors',
                    isActive(c.path) ? 'bg-indigo-600/20 text-indigo-300' : 'text-gray-400 hover:bg-gray-800 hover:text-gray-200'
                  ]"
                >
                  <span class="truncate">{{ c.label }}</span>
                  <span v-if="badgeOf(c)" class="ml-auto min-w-[1.25rem] px-1.5 rounded-full bg-amber-400 text-gray-900 text-[11px] font-semibold text-center"
                    :title="badgeTitle(c)">{{ badgeOf(c) }}</span>
                </router-link>
              </div>
            </div>
          </template>
        </nav>
      </aside>

      <!-- Collapsed sidebar: the hovered group's pages -->
      <div v-if="flyoutGroup" class="fixed left-16 z-50 py-1.5 min-w-[11rem] rounded-lg bg-gray-900 border border-gray-800 shadow-xl"
        :style="{ top: flyout.top + 'px' }" @mouseenter="keepFlyout" @mouseleave="hideFlyout" @focusin="keepFlyout" @focusout="hideFlyout">
        <div class="px-3 pb-1 text-[11px] font-semibold uppercase tracking-wider text-gray-500">{{ flyoutGroup.label }}</div>
        <router-link
          v-for="c in flyoutGroup.children" :key="c.path" :to="c.path" @click="flyout = null"
          :class="[
            'flex items-center gap-2 mx-1.5 px-3 py-1.5 rounded-md text-sm transition-colors',
            isActive(c.path) ? 'bg-indigo-600/20 text-indigo-300' : 'text-gray-300 hover:bg-gray-800 hover:text-white'
          ]"
        >
          <span>{{ c.label }}</span>
          <span v-if="badgeOf(c)" class="ml-auto min-w-[1.25rem] px-1.5 rounded-full bg-amber-400 text-gray-900 text-[11px] font-semibold text-center">{{ badgeOf(c) }}</span>
        </router-link>
      </div>
    </div>
  `,
};
