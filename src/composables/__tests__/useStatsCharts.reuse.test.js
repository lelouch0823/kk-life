import { beforeEach, describe, expect, it, vi } from 'vitest';

// Chart 以 canvas 单实例独占：同一 canvas 第二次 new Chart 会抛
// "Canvas is already in use"。mock 掉 chart-setup，验证 createAllCharts
// 复用 canvas 时会先销毁旧实例（轮询/主题切换/手动刷新的回归防线）
const chartInstances = [];

vi.mock('@/utils/chart-setup', () => ({
  Chart: Object.assign(
    vi.fn((ctx, config) => {
      // 与真实 Chart 实例同构：getChart 与 new Chart 返回的是同一个
      // 带 destroy 的实例对象
      const entry = { ctx, config, destroyed: false, destroy: undefined };
      entry.destroy = vi.fn(() => {
        entry.destroyed = true;
      });
      chartInstances.push(entry);
      return entry;
    }),
    {
      // 真实 Chart.getChart 接受 canvas 或 2D context，两者都能解析回同一实例
      getChart: vi.fn(
        (item) =>
          chartInstances.find(
            (c) => c.ctx === item || c.ctx.canvas === item || c.ctx.canvas === item?.canvas
          ) || null
      ),
    }
  ),
}));

vi.mock('@/utils/dashboard-charts', () => ({
  withAlpha: vi.fn(() => 'rgba(0,0,0,0.1)'),
  getDashboardChartPalette: () => ({
    textMain: '#000',
    textSecondary: '#666',
    border: '#ddd',
    bgElevated: '#fff',
    info: '#00f',
    success: '#0f0',
    warning: '#ff0',
    danger: '#f00',
    primary: '#0ff',
  }),
}));

vi.mock('@/utils/display-labels', () => ({
  formatFileTypeLabel: (v) => v || '',
}));

import { createAllCharts, formatNumber, useStatsChartRefs } from '../useStatsCharts';

function makeCanvas() {
  const canvas = { canvasId: Math.random().toString(36).slice(2) };
  canvas.canvas = canvas;
  return {
    canvas,
    getContext: () => ({
      canvas,
      createLinearGradient: () => ({ addColorStop: vi.fn() }),
    }),
  };
}

function buildStats() {
  return {
    traffic: { daily: { '2026-01-01': 10, '2026-01-02': 20 } },
    orders: { byType: { custom: 5 }, daily: { '2026-01-01': 3 } },
    topProducts: [{ name: 'A', totalQuantity: 3 }],
    salespersons: [{ name: 'S', totalAmount: 100 }],
    profit: { daily: { '2026-01-01': 9 }, byProduct: [{ name: 'A', profit: 2 }] },
  };
}

describe('useStatsCharts createAllCharts canvas reuse', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    chartInstances.length = 0;
  });

  it('destroys pre-existing charts on the same canvas instead of throwing', () => {
    const chartRefs = useStatsChartRefs();
    for (const key of Object.keys(chartRefs)) {
      chartRefs[key].value = makeCanvas();
    }

    const t = (key, fallback) => fallback || key;
    const stats = buildStats();

    // 首次渲染
    expect(() => createAllCharts(stats, chartRefs, t)).not.toThrow();
    expect(chartInstances.length).toBeGreaterThan(0);

    const createdBefore = chartInstances.length;

    // 第二次渲染（轮询/切主题场景）：必须先销毁旧实例再新建，不抛错
    expect(() => createAllCharts(stats, chartRefs, t)).not.toThrow();
    expect(chartInstances.length).toBe(createdBefore * 2);

    const destroyedCount = chartInstances
      .slice(0, createdBefore)
      .filter((c) => c.destroyed).length;
    expect(destroyedCount).toBe(createdBefore);
  });

  it('skips charts whose refs are not mounted', () => {
    const chartRefs = useStatsChartRefs();
    // 只挂载一张
    chartRefs.trendChartRef.value = makeCanvas();

    expect(() => createAllCharts(buildStats(), chartRefs, (k, f) => f || k)).not.toThrow();
    expect(chartInstances.length).toBe(1);
  });

  it('returns early for empty stats', () => {
    const chartRefs = useStatsChartRefs();
    expect(createAllCharts(null, chartRefs, (k, f) => f || k)).toBeUndefined();
    expect(chartInstances.length).toBe(0);
  });

  it('formats negative and large numbers cleanly without losing sign', () => {
    expect(formatNumber(-50000)).toBe('-50.0K');
    expect(formatNumber(-2500000)).toBe('-2.5M');
    expect(formatNumber(1200)).toBe('1.2K');
    expect(formatNumber(null)).toBe('0');
    expect(formatNumber(Number.NaN)).toBe('0');
  });
});
