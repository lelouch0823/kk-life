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
  });
});
