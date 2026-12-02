// Small "Total | Stacked" switch for an over-time chart. Use with v-model; pair with persistentRef to remember it.
export default {
  name: 'ChartModeToggle',
  props: {
    modelValue: { type: String, default: 'total' },
    options: { type: Array, default: () => [{ value: 'total', label: 'Total' }, { value: 'stacked', label: 'Stacked' }] },
  },
  emits: ['update:modelValue'],
  template: `
    <div class="inline-flex rounded-md border border-gray-200 p-0.5 bg-gray-50 text-xs" role="group" aria-label="Chart view">
      <button v-for="o in options" :key="o.value" type="button" @click="$emit('update:modelValue', o.value)" :aria-pressed="modelValue === o.value"
        :class="['px-2 py-0.5 rounded font-medium normal-case tracking-normal', modelValue === o.value ? 'bg-white text-indigo-700 shadow-sm' : 'text-gray-500 hover:text-gray-800']">
        {{ o.label }}
      </button>
    </div>
  `,
};
