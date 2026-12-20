import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import SalesListView from '../SalesListView.vue';

const apiMocks = vi.hoisted(() => ({
  stats: vi.fn(),
}));

vi.mock('@/composables/sales/useSalesOrderApi', () => ({
  useSalesOrderApi: () => ({
    stats: apiMocks.stats,
  }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key) => key }),
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useRoute: () => ({ params: { token: 'sales-token' }, path: '/sales/sales-token' }),
}));

describe('SalesListView search contract', () => {
  const observer = {
    observe: vi.fn(),
    unobserve: vi.fn(),
    disconnect: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.stats.mockResolvedValue({ ok: false });
    vi.stubGlobal(
      'IntersectionObserver',
      vi.fn(() => observer)
    );
  });

  it('reloads sales orders from the server when search query changes', async () => {
    const searchQuery = ref('');
    const loadOrders = vi.fn();

    const wrapper = mount(SalesListView, {
      global: {
        provide: {
          salesContext: {
            orders: ref([]),
            loading: ref(false),
            loadOrders,
            pagination: { page: 1, totalPages: 3, total: 45 },
            searchQuery,
            salesOrderMode: ref('legacy'),
            salesOrderStateMachine: { error: ref('') },
          },
        },
        stubs: {
          OrderList: true,
          AppIcon: true,
          SearchInput: {
            template: '<input @input="$emit(\'search\')" />',
            emits: ['search'],
          },
        },
      },
    });

    searchQuery.value = 'desk';
    await wrapper.find('input').trigger('input');
    await Promise.resolve();

    expect(loadOrders).toHaveBeenCalledWith(1, false, 'desk');
  });

  it('preserves baseline pending count when switching to another status filter', async () => {
    const orders = ref([
      { id: 'o-1', status: 'pending' },
      { id: 'o-2', status: 'pending' },
      { id: 'o-3', status: 'fulfilled' },
    ]);
    const orderStatusFilter = ref('');
    const loadOrders = vi.fn(async (_page, _append, _search, status) => {
      if (status === 'fulfilled') {
        orders.value = [{ id: 'o-3', status: 'fulfilled' }];
      }
    });

    const wrapper = mount(SalesListView, {
      global: {
        provide: {
          salesContext: {
            orders,
            loading: ref(false),
            loadOrders,
            pagination: { page: 1, totalPages: 1, total: 3 },
            searchQuery: ref(''),
            orderStatusFilter,
            salesOrderMode: ref('refactor'),
            salesOrderStateMachine: { error: ref('') },
          },
        },
        stubs: {
          OrderList: true,
          AppIcon: true,
          SearchInput: true,
        },
      },
    });

    await wrapper.vm.$nextTick();
    const fulfilledBtn = wrapper
      .findAll('button')
      .find((btn) => btn.text().includes('order.statuses.fulfilled'));
    expect(fulfilledBtn).toBeTruthy();
    await fulfilledBtn.trigger('click');
    await Promise.resolve();

    expect(wrapper.text()).toContain('2');
    expect(wrapper.find('[data-testid="orders-active-filter-bar"]').exists()).toBe(true);
  });

  it('uses authoritative pendingOrders from /api/sales/stats and exposes shipping/arrived/void filter chips', async () => {
    apiMocks.stats.mockResolvedValueOnce({
      ok: true,
      data: { monthOrders: 18, totalOrders: 60, pendingOrders: 35 },
    });

    const wrapper = mount(SalesListView, {
      global: {
        provide: {
          salesContext: {
            orders: ref([{ id: 'o-1', status: 'pending' }]),
            loading: ref(false),
            loadOrders: vi.fn(),
            pagination: { page: 1, totalPages: 3, total: 60 },
            searchQuery: ref(''),
            orderStatusFilter: ref(''),
            salesOrderMode: ref('refactor'),
            salesOrderStateMachine: { error: ref('') },
          },
        },
        stubs: {
          OrderList: true,
          AppIcon: true,
          SearchInput: true,
        },
      },
    });

    await flushPromises();
    expect(wrapper.text()).toContain('35');
    expect(wrapper.text()).toContain('order.statuses.shipping');
    expect(wrapper.text()).toContain('order.statuses.arrived');
    expect(wrapper.text()).toContain('order.statuses.void');
  });
});
