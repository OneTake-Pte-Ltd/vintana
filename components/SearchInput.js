// Search field with a magnifier on the left and, once text is typed, a clear (x) button on the right.
// Escape also clears it. Use with v-model.
export default {
  name: 'SearchInput',
  props: {
    modelValue: { type: String, default: '' },
    placeholder: { type: String, default: 'Search...' },
    ariaLabel: { type: String, default: '' },
    disabled: { type: Boolean, default: false },
    inputClass: { type: String, default: 'py-2' },
  },
  emits: ['update:modelValue'],
  setup(props, { emit }) {
    const { ref } = Vue;
    const inputRef = ref(null);
    const clear = () => {
      emit('update:modelValue', '');
      inputRef.value?.focus();
    };
    const onEscape = (e) => {
      if (!props.modelValue) return;
      e.stopPropagation(); // a field inside a dialog clears first; a second Escape closes the dialog
      clear();
    };
    return { inputRef, clear, onEscape };
  },
  template: `
    <div class="relative">
      <svg class="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
      <input ref="inputRef" :value="modelValue" @input="$emit('update:modelValue', $event.target.value)" @keydown.esc="onEscape"
        type="text" :placeholder="placeholder" :aria-label="ariaLabel || placeholder" :disabled="disabled"
        :class="['w-full pl-10 pr-9 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent disabled:bg-gray-50', inputClass]"/>
      <button v-if="modelValue && !disabled" type="button" @click="clear" aria-label="Clear search" title="Clear (Esc)"
        class="absolute right-2 top-1/2 -translate-y-1/2 w-5 h-5 flex items-center justify-center rounded-full bg-gray-200 text-gray-600 hover:bg-gray-300 hover:text-gray-900">
        <svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>
  `,
};
