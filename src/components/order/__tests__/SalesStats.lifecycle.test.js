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
});
