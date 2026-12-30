/**
 * S3 SalesOrderPulseCard 组件测试：加载骨架、展开/折叠持久化、状态直达、快捷跟进、零单空态、单飞缓存与刷新总线
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import SalesOrderPulseCard from '../SalesOrderPulseCard.vue';
import {
  resetSalesOrderPulseState,
  useSalesOrderPulse,
} from '@/composables/sales/useSalesOrderPulse';

const mocks = vi.hoisted(() => ({
  stats: vi.fn(),
  push: vi.fn(),
  subscribeModule: vi.fn(() => () => {}),
  getTopicVersion: vi.fn(() => 0),
  listeners: [],
}));

vi.mock('@/composables/sales/useSalesOrderApi', () => ({
  useSalesOrderApi: () => ({ stats: mocks.stats }),
}));
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mocks.push }),
}));
vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, params) => {
      if (params && typeof params === 'object' && 'count' in params)
        return `${key}:${params.count}`;
      return key;
    },
  }),
}));
vi.mock('@/composables/useAppRefreshBus', () => ({
  useAppRefreshBus: () => ({
    subscribeModule: (topic, listener) => {
      mocks.listeners.push({ topic, listener });
      return vi.fn();
    },
    getTopicVersion: mocks.getTopicVersion,
  }),
}));

const SAMPLE_STATS = {
  totalOrders: 48,
  monthOrders: 12,
  completedOrders: 37,
  pendingOrders: 3,
  monthlyTrend: [],
  statusBreakdown: { pending: 3, inProgress: 6, arrived: 2, completed: 37, rejected: 0 },
  latestActionableOrder: {
    id: 'ord-1',
    orderNo: 'ORD-20261230-003',
    status: 'arrived',
    summaryName: '羊绒大衣 黑色 M',
    updatedAt: 1700000000000,
  },
};

const mountCard = () =>
  mount(SalesOrderPulseCard, {
    global: {
      stubs: {
        AppIcon: true,
      },
    },
  });

describe('SalesOrderPulseCard', () => {
  beforeEach(() => {
    localStorage.clear();
    resetSalesOrderPulseState();
    vi.clearAllMocks();
    mocks.listeners.length = 0;
    mocks.stats.mockResolvedValue({ ok: true, data: SAMPLE_STATS });
  });

  it('首屏先展示等高 shimmer 骨架，加载完成后渲染 4 个状态格与数字', async () => {
    let resolveStats;
    mocks.stats.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStats = resolve;
        })
    );
    const wrapper = mountCard();
    expect(wrapper.find('[data-testid="sales-order-pulse-skeleton"]').exists()).toBe(true);

    resolveStats({ ok: true, data: SAMPLE_STATS });
    await flushPromises();

    expect(wrapper.find('[data-testid="sales-order-pulse-card"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="sales-order-pulse-skeleton"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="sales-order-pulse-pending"]').text()).toContain('3');
    expect(wrapper.find('[data-testid="sales-order-pulse-in-progress"]').text()).toContain('6');
    expect(wrapper.find('[data-testid="sales-order-pulse-arrived"]').text()).toContain('2');
    expect(wrapper.find('[data-testid="sales-order-pulse-completed"]').text()).toContain('37');
    expect(wrapper.text()).toContain('sales.orders.pulse.monthOrders:12');
    expect(wrapper.text()).toContain('sales.orders.pulse.totalOrders:48');
  });

  it('4 个状态格、查看全部与快捷跟进条点击跳转到正确路由，无行动项时隐藏底部提醒', async () => {
    const wrapper = mountCard();
    await flushPromises();

    await wrapper.find('[data-testid="sales-order-pulse-pending"]').trigger('click');
    await wrapper.find('[data-testid="sales-order-pulse-in-progress"]').trigger('click');
    await wrapper.find('[data-testid="sales-order-pulse-arrived"]').trigger('click');
    await wrapper.find('[data-testid="sales-order-pulse-completed"]').trigger('click');
    await wrapper.find('[data-testid="sales-order-pulse-view-all"]').trigger('click');
    await wrapper.find('[data-testid="sales-order-pulse-actionable"]').trigger('click');

    expect(mocks.push.mock.calls.map((c) => c[0])).toEqual([
      '/sales/orders?status=pending',
      '/sales/orders?status=in_progress',
      '/sales/orders?status=arrived',
      '/sales/orders?status=completed',
      '/sales/orders',
      '/sales/orders/ord-1',
    ]);
    expect(wrapper.find('[data-testid="sales-order-pulse-actionable"]').text()).toContain(
      'ORD-20261230-003'
    );

    // 无 latestActionableOrder 时不显示底部提醒
    mocks.stats.mockResolvedValueOnce({
      ok: true,
      data: { ...SAMPLE_STATS, latestActionableOrder: null },
    });
    const { refresh } = useSalesOrderPulse();
    await refresh({ force: true });
    await flushPromises();
    expect(wrapper.find('[data-testid="sales-order-pulse-actionable"]').exists()).toBe(false);
  });

  it('折叠后压缩为单行条并写入 localStorage，新实例挂载时恢复折叠态', async () => {
    const wrapper = mountCard();
    await flushPromises();
    expect(wrapper.find('[data-testid="sales-order-pulse-card"]').exists()).toBe(true);

    await wrapper.find('[data-testid="sales-order-pulse-collapse"]').trigger('click');
    expect(localStorage.getItem('sales-order-pulse-collapsed-v1')).toBe('1');
    const collapsedBar = wrapper.find('[data-testid="sales-order-pulse-collapsed-bar"]');
    expect(collapsedBar.exists()).toBe(true);
    expect(wrapper.find('[data-testid="sales-order-pulse-card"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('3');

    // 新组件实例读取持久化折叠态
    const wrapper2 = mountCard();
    await flushPromises();
    expect(wrapper2.find('[data-testid="sales-order-pulse-collapsed-bar"]').exists()).toBe(true);

    // 再点展开恢复并写回 '0'
    await wrapper2.find('[data-testid="sales-order-pulse-collapsed-bar"]').trigger('click');
    expect(localStorage.getItem('sales-order-pulse-collapsed-v1')).toBe('0');
    expect(wrapper2.find('[data-testid="sales-order-pulse-card"]').exists()).toBe(true);
  });

  it('零单新销售展示极简空态引导条且不显示 4 个状态格，点击 CTA 触发 browse 事件', async () => {
    mocks.stats.mockResolvedValueOnce({
      ok: true,
      data: {
        totalOrders: 0,
        monthOrders: 0,
        completedOrders: 0,
        pendingOrders: 0,
        statusBreakdown: { pending: 0, inProgress: 0, arrived: 0, completed: 0, rejected: 0 },
        latestActionableOrder: null,
      },
    });
    const wrapper = mountCard();
    await flushPromises();

    expect(wrapper.find('[data-testid="sales-order-pulse-empty"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="sales-order-pulse-pending"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('sales.orders.pulse.emptyTitle');

    await wrapper.find('[data-testid="sales-order-pulse-empty-cta"]').trigger('click');
    expect(wrapper.emitted('browse')).toHaveLength(1);
  });

  it('共享缓存与 single-flight：预热后首屏零重复请求，事件总线触发时静默强制刷新', async () => {
    // 模拟 Sales.vue 预热
    const first = useSalesOrderPulse();
    const [r1, r2] = await Promise.all([
      first.refresh({ force: true }),
      first.refresh({ force: true }),
    ]);
    expect(r1.ok && r2.ok).toBe(true);
    expect(mocks.stats).toHaveBeenCalledTimes(1); // single-flight 并发去重

    // 挂载小组件：命中 15s 短缓存，不新增 /stats 请求
    const wrapper = mountCard();
    await flushPromises();
    expect(mocks.stats).toHaveBeenCalledTimes(1);

    // 模拟下单/订单变更事件总线触发 → 防抖后强制刷新计数
    const ordersListener = mocks.listeners.find((l) => l.topic === 'orders');
    expect(ordersListener).toBeTruthy();
    ordersListener.listener({ module: 'orders' });
    await new Promise((resolve) => setTimeout(resolve, 160));
    await flushPromises();
    expect(mocks.stats).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-testid="sales-order-pulse-card"]').exists()).toBe(true);
  });
});

describe('Phase2 复审回归 M3：SalesOrderPulseCard 无裸 after:content-none 属性', () => {
  it('所有按钮不渲染 after:content-none DOM 属性，且热区抑制类位于 class 中', async () => {
    const wrapper = mountCard();
    await flushPromises();
    const buttons = wrapper.findAll('button');
    expect(buttons.length).toBeGreaterThanOrEqual(5);
    for (const btn of buttons) {
      expect(btn.attributes('after:content-none')).toBeUndefined();
    }
    const pendingBtn = wrapper.find('[data-testid="sales-order-pulse-pending"]');
    expect(pendingBtn.classes()).toContain('after:content-none');
  });
});
