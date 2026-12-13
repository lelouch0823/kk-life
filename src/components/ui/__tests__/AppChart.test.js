import { describe, expect, it, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';

const chartMocks = vi.hoisted(() => {
  const instances = new Map();
  const destroySpy = vi.fn();
  const resizeSpy = vi.fn();
  const ChartCtor = vi.fn(function (canvas, config) {
    this.canvas = canvas;
    this.config = config;
    this.destroy = vi.fn(() => {
      destroySpy(canvas);
      instances.delete(canvas);
    });
    this.resize = resizeSpy;
    instances.set(canvas, this);
  });
  ChartCtor.getChart = vi.fn((canvas) => instances.get(canvas));
  return { instances, destroySpy, resizeSpy, ChartCtor };
});

vi.mock('@/utils/chart-setup', () => ({
  Chart: chartMocks.ChartCtor,
}));

import AppChart from '../AppChart.vue';

describe('AppChart', () => {
  beforeEach(() => {
    chartMocks.instances.clear();
    chartMocks.destroySpy.mockClear();
    chartMocks.resizeSpy.mockClear();
    chartMocks.ChartCtor.mockClear();
    chartMocks.ChartCtor.getChart.mockClear();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({
      canvas: {},
    }));
  });

  it('mounts Chart.js cleanly, destroys existing instances on rebuild, and cleans up on unmount', async () => {
    const config = {
      type: 'bar',
      data: { labels: ['A'], datasets: [{ data: [10] }] },
    };

    const wrapper = mount(AppChart, {
      props: {
        config,
        ariaLabel: 'Sales trend chart',
        description: 'Monthly revenue',
      },
    });

    await nextTick();
    expect(wrapper.find('figure').exists()).toBe(true);
    expect(wrapper.get('figcaption').text()).toBe('Monthly revenue');
    expect(wrapper.get('canvas').attributes('aria-label')).toBe('Sales trend chart');
    expect(wrapper.get('canvas').attributes('aria-describedby')).toBe(
      wrapper.get('figcaption').attributes('id')
    );
    expect(chartMocks.ChartCtor).toHaveBeenCalledTimes(1);

    await wrapper.setProps({
      config: {
        type: 'line',
        data: { labels: ['A', 'B'], datasets: [{ data: [10, 20] }] },
      },
    });
    await nextTick();

    expect(chartMocks.destroySpy).toHaveBeenCalledTimes(1);
    expect(chartMocks.ChartCtor).toHaveBeenCalledTimes(2);

    wrapper.unmount();
    expect(chartMocks.destroySpy).toHaveBeenCalledTimes(2);
  });

  it('renders loading and empty fallback states without instantiating Chart.js', async () => {
    const wrapper = mount(AppChart, {
      props: {
        config: null,
        loading: true,
        emptyText: 'No chart data',
      },
    });

    await nextTick();
    expect(chartMocks.ChartCtor).not.toHaveBeenCalled();

    await wrapper.setProps({ loading: false, empty: true });
    await nextTick();
    expect(wrapper.text()).toContain('No chart data');
    expect(chartMocks.ChartCtor).not.toHaveBeenCalled();
  });
});
