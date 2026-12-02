import ChartFrame from './ChartFrame.js';

// Plain objects are merged key by key; anything else (arrays, functions, values) replaces
const isPlain = v => v && typeof v === 'object' && !Array.isArray(v);
function merge(a, b) {
  const out = { ...a };
  for (const k in b) out[k] = isPlain(a?.[k]) && isPlain(b[k]) ? merge(a[k], b[k]) : b[k];
  return out;
}

export default {
  name: 'ChartWrapper',
  components: { ChartFrame },
  props: {
    type: { type: String, required: true },
    data: { type: Object, required: true },
    options: { type: Object, default: () => ({}) },
    height: { type: String, default: '300px' },
    title: { type: String, default: '' },
    // Options applied on top of `options` while the chart is enlarged (e.g. show the legend)
    expandedOptions: { type: Object, default: () => ({}) },
  },
  setup(props) {
    const { ref, onMounted, onBeforeUnmount, watch } = Vue;
    const canvasRef = ref(null);
    const expanded = ref(false);
    let chart = null;

    const createChart = () => {
      if (chart) chart.destroy();
      if (!canvasRef.value) return;
      const ctx = canvasRef.value.getContext('2d');
      const options = expanded.value ? merge(props.options, props.expandedOptions) : props.options;
      chart = new Chart(ctx, {
        type: props.type,
        data: JSON.parse(JSON.stringify(props.data)),
        options: {
          responsive: true,
          maintainAspectRatio: false,
          ...options,
        },
      });
    };

    const onToggle = (open) => {
      expanded.value = open;
      if (Object.keys(props.expandedOptions).length) createChart();
    };

    onMounted(() => createChart());
    onBeforeUnmount(() => { if (chart) chart.destroy(); });

    watch(
      () => [props.data, props.type, props.options],
      () => createChart(),
      { deep: true }
    );

    return { canvasRef, onToggle };
  },
  template: `
    <chart-frame :height="height" :title="title" @toggle="onToggle">
      <template #controls><slot name="controls"></slot></template>
      <canvas ref="canvasRef"></canvas>
    </chart-frame>
  `,
};
