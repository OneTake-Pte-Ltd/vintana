// A dialog over the page. Escape and a click outside close it (emits `close`), focus moves into it when it opens and
// back to where it was when it closes. Every form or dialog uses it (see CLAUDE.md).
//
//   <app-modal v-if="open" title="Add card" size="md" @close="open = false">
//     ...fields...
//     <template #footer><button ...>Cancel</button><button ...>Save</button></template>
//   </app-modal>
//
// `dismissable` false: Escape and outside clicks do nothing (e.g. while saving).
const SIZES = { sm: 'max-w-sm', md: 'max-w-md', lg: 'max-w-lg', xl: 'max-w-xl', '2xl': 'max-w-2xl', '3xl': 'max-w-3xl', '4xl': 'max-w-4xl' };

// Open dialogs, innermost last: Escape closes only the innermost one
const stack = [];
let uid = 0;

export default {
  name: 'AppModal',
  props: {
    title: { type: String, default: '' },
    size: { type: String, default: 'md' },
    dismissable: { type: Boolean, default: true },
  },
  emits: ['close'],
  setup(props, { emit }) {
    const { ref, onMounted, onBeforeUnmount, nextTick } = Vue;
    const id = ++uid;
    const titleId = `app-modal-title-${id}`;
    const panel = ref(null);
    let returnFocus = null;

    const close = () => { if (props.dismissable) emit('close'); };
    const onKey = e => {
      if (e.key !== 'Escape' || stack[stack.length - 1] !== id) return;
      e.stopPropagation();
      close();
    };

    onMounted(async () => {
      stack.push(id);
      returnFocus = document.activeElement;
      window.addEventListener('keydown', onKey, true);
      await nextTick();
      if (window.lucide) lucide.createIcons();
      // First field, else the panel itself
      const field = panel.value?.querySelector('input:not([type=hidden]):not([disabled]), select:not([disabled]), textarea:not([disabled])');
      (field || panel.value)?.focus({ preventScroll: true });
    });
    onBeforeUnmount(() => {
      const i = stack.indexOf(id);
      if (i >= 0) stack.splice(i, 1);
      window.removeEventListener('keydown', onKey, true);
      if (returnFocus && document.contains(returnFocus)) returnFocus.focus({ preventScroll: true });
    });

    return { panel, titleId, close, sizeClass: SIZES[props.size] || props.size };
  },
  template: `
    <div class="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-2 md:p-4" @mousedown.self="close">
      <div ref="panel" tabindex="-1" role="dialog" aria-modal="true" :aria-labelledby="title ? titleId : null"
        :class="['bg-white rounded-xl w-full max-h-[95vh] md:max-h-[90vh] overflow-y-auto p-4 md:p-6 focus:outline-none', sizeClass]">
        <h3 v-if="title" :id="titleId" class="text-lg font-semibold text-gray-900 mb-4">{{ title }}</h3>
        <slot></slot>
        <div v-if="$slots.footer" class="flex flex-wrap justify-end gap-3 mt-6">
          <slot name="footer"></slot>
        </div>
      </div>
    </div>
  `,
};
