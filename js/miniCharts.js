import { formatCents } from './utils.js';

export const PALETTE = ['#6366f1','#10b981','#f59e0b','#ef4444','#8b5cf6','#06b6d4','#ec4899','#84cc16','#f97316','#14b8a6'];

// Compact doughnut for a KPI card, matching the Payroll "Cost by Department" card. Values are in cents.
export function donutConfig(labels, values, colors = labels.map((_, i) => PALETTE[i % PALETTE.length])) {
  return {
    data: { labels, datasets: [{ data: values.map(v => v / 100), backgroundColor: colors, borderWidth: 0 }] },
    options: {
      cutout: '65%',
      plugins: {
        legend: { position: 'bottom', labels: { boxWidth: 12, padding: 8, font: { size: 11 } } },
        tooltip: { callbacks: { label: c => `${c.label}: ${formatCents(Math.round(c.parsed * 100))}` } },
      },
    },
  };
}

// Compact area line for a KPI card, matching the Payroll "Payroll Over Time" card. Values are in cents.
export function trendConfig(labels, values, label = 'Total') {
  return {
    data: {
      labels,
      datasets: [{ label, data: values.map(v => v / 100), borderColor: '#6366f1',
        backgroundColor: 'rgba(99,102,241,0.08)', fill: true, tension: 0.3, pointRadius: 2, borderWidth: 2 }],
    },
    options: {
      scales: { y: { beginAtZero: true, ticks: { callback: v => formatCents(Math.round(v * 100)).replace(/\.00$/, '') }, grid: { color: '#f3f4f6' } }, x: { grid: { display: false } } },
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => formatCents(Math.round(c.parsed.y * 100)) } } },
    },
  };
}

// Stacked area chart: one filled layer per series, piled on each other, with the total in the tooltip.
// layers: [{ label, values (cents, one per label), color }]. The legend shows only when the chart is enlarged
// (pass `expandedOptions` to <chart-wrapper>), so the small card keeps its room for the curves.
export function stackedConfig(labels, layers) {
  const hex = c => c.length === 7 ? c + '99' : c; // ~60% opacity fill
  return {
    data: {
      labels,
      datasets: layers.map((l, i) => ({
        label: l.label, data: l.values.map(v => v / 100), borderColor: l.color, backgroundColor: hex(l.color),
        fill: i === 0 ? 'origin' : '-1', tension: 0.3, pointRadius: 0, pointHoverRadius: 3, borderWidth: 1.5,
      })),
    },
    options: {
      interaction: { mode: 'index', intersect: false },
      scales: {
        y: { stacked: true, beginAtZero: true, ticks: { callback: v => formatCents(Math.round(v * 100)).replace(/\.00$/, '') }, grid: { color: '#f3f4f6' } },
        x: { grid: { display: false } },
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          itemSort: (a, b) => b.datasetIndex - a.datasetIndex, // same order as the layers on screen
          callbacks: {
            label: c => `${c.dataset.label}: ${formatCents(Math.round(c.parsed.y * 100))}`,
            footer: items => 'Total: ' + formatCents(Math.round(items.reduce((s, i) => s + i.parsed.y, 0) * 100)),
          },
        },
      },
    },
  };
}

// Options for an enlarged over-time chart: the legend at the bottom
export const EXPANDED_LEGEND = { plugins: { legend: { display: true, position: 'bottom', labels: { boxWidth: 12, padding: 12 } } } };

// A ref remembered in this browser (e.g. a chart's Total/Stacked choice); falls back to the default without storage
export function persistentRef(key, fallback) {
  let initial = fallback;
  try { initial = localStorage.getItem(key) ?? fallback; } catch { /* storage unavailable */ }
  const r = Vue.ref(initial);
  Vue.watch(r, v => { try { localStorage.setItem(key, v); } catch { /* storage unavailable */ } });
  return r;
}
