/**
 * S3 SalesListView URL ?status= 预选筛选测试（兼容单状态与分组别名，Keep-Alive 安全）
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { reactive, ref } from 'vue';
import SalesListView from '../SalesListView.vue';
import { normalizeSalesOrderStatusQuery } from '@/utils/sales-order-status-query';

const routerMocks = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(() => Promise.resolve()),
  route: null,
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: routerMocks.push, replace: routerMocks.replace }),
  useRoute: () => routerMocks.route,
}));

vi.mock('@/composables/sales/useSalesOrderApi', () => ({
  useSalesOrderApi: () => ({ stats: vi.fn().mockResolvedValue({ ok: false }) }),
}));
vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key, fallback) => fallback || key }),
}));

function mountWithQuery(statusQuery) {
  const route = reactive({
    path: '/sales/orders',
    query: statusQuery ? { status: statusQuery } : {},
  });
  routerMocks.route = route;
  const orderStatusFilter = ref('');
  const loadOrders = vi.fn().mockResolvedValue({ ok: true });

  const wrapper = mount(SalesListView, {
    global: {
      provide: {
        salesContext: {
          orders: ref([]),
          loading: ref(false),
          loadOrders,
          pagination: { page: 1, totalPages: 1, total: 0 },
          searchQuery: ref(''),
          orderStatusFilter,
          salesOrderMode: ref('legacy'),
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
  return { wrapper, route, orderStatusFilter, loadOrders };
}

describe('SalesListView ?status= 预选', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal(
      'IntersectionObserver',
      vi.fn(() => ({ observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() }))
    );
  });

  it('normalizeSalesOrderStatusQuery 映射单状态与分组别名', () => {
    expect(normalizeSalesOrderStatusQuery('pending')).toBe('pending');
    expect(normalizeSalesOrderStatusQuery('arrived')).toBe('arrived');
    expect(normalizeSalesOrderStatusQuery('in_progress')).toBe('in_progress');
    expect(normalizeSalesOrderStatusQuery('completed')).toBe('fulfilled');
    expect(normalizeSalesOrderStatusQuery('unknown')).toBe('');
    expect(normalizeSalesOrderStatusQuery(undefined)).toBe('');
  });

  it.each([
    ['pending', 'pending', '待审核'],
    ['in_progress', 'in_progress', '跟进中'],
    ['arrived', 'arrived', '已到货'],
    ['completed', 'fulfilled', '已完成'],
  ])(
    'query status=%s 首次进入激活对应筛选并调用 loadOrders(%s)',
    async (queryVal, expectedStatus, labelText) => {
      const { wrapper, orderStatusFilter, loadOrders } = mountWithQuery(queryVal);
      await flushPromises();

      expect(orderStatusFilter.value).toBe(expectedStatus);
      expect(loadOrders).toHaveBeenCalledWith(1, false, '', expectedStatus);
      expect(wrapper.find('[data-testid="orders-active-filter-bar"]').exists()).toBe(true);
      expect(wrapper.text()).toContain(labelText);
    }
  );

  it('查询参数变化时切换状态筛选，手动点芯片后不被旧 URL 查询参数覆盖', async () => {
    const { wrapper, route, orderStatusFilter, loadOrders } = mountWithQuery('pending');
    await flushPromises();
    expect(orderStatusFilter.value).toBe('pending');
    loadOrders.mockClear();

    // 外部导航改为 arrived
    route.query = { status: 'arrived' };
    await flushPromises();
    expect(orderStatusFilter.value).toBe('arrived');
    expect(loadOrders).toHaveBeenCalledWith(1, false, '', 'arrived');

    // 用户手动点击 已完成（fulfilled）芯片
    loadOrders.mockClear();
    const fulfilledChip = wrapper.findAll('button').find((b) => b.text().includes('已完成'));
    expect(fulfilledChip).toBeTruthy();
    await fulfilledChip.trigger('click');
    await flushPromises();
    expect(orderStatusFilter.value).toBe('fulfilled');
    expect(loadOrders).toHaveBeenCalledWith(1, false, '', 'fulfilled');
  });
});
