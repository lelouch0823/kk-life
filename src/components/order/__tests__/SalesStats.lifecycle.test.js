import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import SalesStats from '@/components/order/SalesStats.vue';

const mocks = vi.hoisted(() => ({
  requestSales: vi.fn(),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key) => key }),
}));

vi.mock('@/composables/useRequestAdapters', () => ({
  useRequestAdapters: () => ({
    requestSales: mocks.requestSales,
  }),
}));

describe('SalesStats lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('loads stats via tokenless requestSales and recovers cleanly on retry', async () => {
    mocks.requestSales
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            totalOrders: 22,
            completedOrders: 11,
            monthOrders: 7,
            monthlyTrend: [],
          },
        }),
      });

    const wrapper = mount(SalesStats);
    await flushPromises();

    expect(wrapper.find('[data-testid="stats-error"]').exists()).toBe(true);
    expect(mocks.requestSales).toHaveBeenCalledWith('/api/sales/stats', {
      credentials: 'include',
    });

    await wrapper.get('[data-testid="stats-retry"]').trigger('click');
    await flushPromises();

    expect(wrapper.text()).toContain('22');
    expect(wrapper.text()).toContain('11');
    expect(wrapper.text()).toContain('7');
    expect(wrapper.text()).toContain('50%');
  });

  it('switches 7d / 14d / 30d trend periods and uses zero undefined --color-card-* tokens', async () => {
    const monthlyTrend = Array.from({ length: 30 }, (_, idx) => ({
      date: `2026-04-${String(idx + 1).padStart(2, '0')}`,
      count: idx >= 23 ? 3 : 1,
    }));
    mocks.requestSales.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        data: {
          totalOrders: 40,
          completedOrders: 30,
          monthOrders: 44,
          monthlyTrend,
        },
      }),
    });

    const wrapper = mount(SalesStats);
    await flushPromises();

    expect(wrapper.find('[data-testid="stats-trend-chart"]').exists()).toBe(true);
    expect(wrapper.html()).not.toContain('--color-card-');

    await wrapper.get('[data-testid="stats-period-7"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="stats-period-7"]').attributes('aria-pressed')).toBe('true');
    // 近 7 天每天 3 单 = 21
    expect(wrapper.get('[data-testid="stats-trend-chart"]').text()).toContain('21');

    await wrapper.get('[data-testid="stats-period-30"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="stats-period-30"]').attributes('aria-pressed')).toBe('true');
    // 23 * 1 + 7 * 3 = 44
    expect(wrapper.get('[data-testid="stats-trend-chart"]').text()).toContain('44');
  });

  it('renders empty state when backend returns 30-day all-zero monthlyTrend for a new salesperson', async () => {
    const zeroTrend = Array.from({ length: 30 }, (_, idx) => ({
      date: `2026-04-${String(idx + 1).padStart(2, '0')}`,
      count: 0,
    }));
    mocks.requestSales.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        data: {
          totalOrders: 0,
          completedOrders: 0,
          monthOrders: 0,
          monthlyTrend: zeroTrend,
        },
      }),
    });

    const wrapper = mount(SalesStats);
    await flushPromises();

    expect(wrapper.find('[data-testid="stats-empty"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="stats-trend-chart"]').exists()).toBe(false);
  });

  it('supports clicking trend bars to inspect daily summary and resets safely on period change', async () => {
    const monthlyTrend = Array.from({ length: 30 }, (_, idx) => ({
      date: `2026-04-${String(idx + 1).padStart(2, '0')}`,
      count: idx === 19 ? 5 : idx === 29 ? 2 : 0,
    }));
    mocks.requestSales.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        data: {
          totalOrders: 7,
          completedOrders: 4,
          monthOrders: 7,
          monthlyTrend,
        },
      }),
    });

    const wrapper = mount(SalesStats);
    await flushPromises();

    // 默认选中区间内最后一天
    const summary = wrapper.get('[data-testid="stats-trend-selected"]');
    expect(summary.text()).toContain('2026-04-30');
    expect(summary.text()).toContain('2');
    expect(wrapper.get('[data-testid="stats-trend-bar-2026-04-30"]').attributes('aria-pressed')).toBe(
      'true'
    );

    // 触控/点击选中 2026-04-20（当日 5 单，且为峰值）
    await wrapper.get('[data-testid="stats-trend-bar-2026-04-20"]').trigger('click');
    await flushPromises();

    expect(wrapper.get('[data-testid="stats-trend-bar-2026-04-20"]').attributes('aria-pressed')).toBe(
      'true'
    );
    expect(wrapper.get('[data-testid="stats-trend-bar-2026-04-30"]').attributes('aria-pressed')).toBe(
      'false'
    );
    expect(wrapper.get('[data-testid="stats-trend-selected"]').text()).toContain('2026-04-20');
    expect(wrapper.get('[data-testid="stats-trend-selected"]').text()).toContain('5');
    expect(wrapper.get('[data-testid="stats-trend-selected"]').text()).toContain('sales.stats.peakDay');

    // 切换到近 7 天（不含 2026-04-20）后自动回退到近 7 天末日
    await wrapper.get('[data-testid="stats-period-7"]').trigger('click');
    await flushPromises();

    expect(wrapper.get('[data-testid="stats-trend-selected"]').text()).toContain('2026-04-30');
    expect(wrapper.get('[data-testid="stats-trend-selected"]').text()).toContain('2');
  });
});
