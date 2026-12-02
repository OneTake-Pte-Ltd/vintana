// Holds a chart canvas at a set height, with a button that enlarges the chart to an overlay filling the window.
// The canvas is moved, not redrawn: Chart.js resizes it to its new container. Escape, the close button or a click
// on the backdrop shrink it back. The "controls" slot (e.g. a Total/Stacked toggle) shows in the enlarged header.
export default {
  name: 'ChartFrame',
  props: {
    height: { type: String, default: '300px' },
    title: { type: String, default: '' },
  },
  emits: ['toggle'],
  setup(props, { emit }) {
    const { ref, onBeforeUnmount } = Vue;
    const expanded = ref(false);
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    const open = () => {
      expanded.value = true;
      document.body.style.overflow = 'hidden';
      document.addEventListener('keydown', onKey);
      emit('toggle', true);
    };
    function close() {
      if (!expanded.value) return;
      expanded.value = false;
      document.body.style.overflow = '';
      document.removeEventListener('keydown', onKey);
      emit('toggle', false);
    }
    onBeforeUnmount(close);
    return { expanded, open, close };
  },
  template: `
    <div class="relative" :style="{ height }">
      <Teleport to="body" :disabled="!expanded">
        <div v-if="expanded" class="fixed inset-0 z-50 bg-gray-900/40" @click="close"></div>
        <div :class="expanded
            ? 'fixed inset-2 sm:inset-6 lg:inset-10 z-50 bg-white rounded-xl shadow-2xl p-4 sm:p-6 flex flex-col'
            : 'h-full'"
          :role="expanded ? 'dialog' : null" :aria-modal="expanded ? 'true' : null" :aria-label="expanded ? (title || 'Chart') : null">
          <div v-if="expanded" class="flex items-center gap-3 mb-4">
            <h2 class="text-base font-semibold text-gray-900 flex-1 min-w-0 truncate">{{ title }}</h2>
            <slot name="controls"></slot>
            <button type="button" @click="close" aria-label="Close" title="Close (Esc)"
              class="w-8 h-8 flex items-center justify-center rounded-lg text-gray-500 hover:bg-gray-100 hover:text-gray-900">
              <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
            </button>
          </div>
          <div :class="expanded ? 'relative flex-1 min-h-0' : 'relative h-full group'">
            <slot></slot>
            <button v-if="!expanded" type="button" @click="open" :aria-label="'Enlarge chart' + (title ? ': ' + title : '')" title="Enlarge"
              class="absolute -top-1 right-0 w-7 h-7 flex items-center justify-center rounded-md bg-white/80 text-gray-400 opacity-60 hover:opacity-100 focus:opacity-100 group-hover:opacity-100 hover:text-indigo-600 hover:bg-indigo-50">
              <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>
            </button>
          </div>
        </div>
      </Teleport>
    </div>
  `,
};
