import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import Dashboard from '../Dashboard.vue';

const mocks = vi.hoisted(() => ({
  authFetchJson: vi.fn(),
  routerPush: vi.fn(),
  copyShareLink: vi.fn(),
  setContext: vi.fn(),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({ authFetchJson: mocks.authFetchJson }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (_k, fallback) => (typeof fallback === 'string' ? fallback : '') }),
}));

vi.mock('@/composables/useOrders', () => ({
  useOrders: () => ({ getOrder: vi.fn(), addComment: vi.fn() }),
}));

vi.mock('@/composables/useClipboard', () => ({
  useClipboard: () => ({ copyShareLink: mocks.copyShareLink }),
}));

vi.mock('@/composables/useAI', () => ({
  useAI: () => ({ setContext: mocks.setContext }),
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mocks.routerPush }),
}));

vi.mock('chart.js/auto', () => ({
  default: vi.fn(() => ({ destroy: vi.fn(), update: vi.fn(), data: { datasets: [{ data: [] }] } })),
}));

function mountDashboard() {
  return mount(Dashboard, {
    global: {
      stubs: {
        ShareManagementModal: { template: '<div />' },
        ShareFolderModal: { template: '<div />' },
        OrderWorkflowModal: { template: '<div />' },
        AppChart: { template: '<div data-testid="stub-chart" />' },
        AppImage: { template: '<div />' },
      },
    },
  });
}

describe('Dashboard adaptive layout states', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders cold-start onboarding checklist when all business and asset data are empty', async () => {
    mocks.authFetchJson.mockResolvedValueOnce({
      success: true,
      data: {
        todayCount: 0,
        pendingCount: 0,
        weekCount: 0,
        lastWeekCount: 0,
        activeSharesCount: 0,
        recentPendingOrders: [],
        recentFiles: [],
        recentShares: [],
        charts: { salesTrend: [], statusDistribution: [] },
      },
    });

    const wrapper = mountDashboard();
    await flushPromises();

    expect(wrapper.text()).toContain('全链路工作台就绪');
    expect(wrapper.find('[data-testid="stub-chart"]').exists()).toBe(false);
  });

  it('elevates files and shares hub when no business activity exists', async () => {
    mocks.authFetchJson.mockResolvedValueOnce({
      success: true,
      data: {
        todayCount: 0,
        pendingCount: 0,
        weekCount: 0,
        recentPendingOrders: [],
        recentFiles: [{ id: 'f-1', name: 'catalog.webp', size: 2048, timestamp: 1700000000000 }],
        recentShares: [],
        charts: { salesTrend: [], statusDistribution: [] },
      },
    });

    const wrapper = mountDashboard();
    await flushPromises();

    expect(wrapper.text()).toContain('当前暂无预订单、采购与应收数据');
    expect(wrapper.text()).toContain('catalog.webp');
    expect(wrapper.find('[data-testid="stub-chart"]').exists()).toBe(false);
  });

  it('renders store comparison and scoped receivables for store_manager view', async () => {
    mocks.authFetchJson.mockResolvedValueOnce({
      success: true,
      data: {
        scopedStores: ['store-1'],
        stats: {
          today: 4,
          week: 16,
          statusDistribution: { pending: 2, delivered: 14 },
          recentTrend: [{ date: '2026-12-12', count: 4 }],
        },
        recentPendingOrders: [
          { id: 'o-1', orderNo: 'ORD-100', summaryName: 'Lamp', salespersonName: 'Lin', createdAt: Date.now() },
        ],
        storeBreakdown: [
          {
            storeId: 'store-1',
            storeName: '静安旗舰店',
            todayCount: 4,
            weekCount: 16,
            pendingCount: 2,
            completedCount: 14,
            activeCount: 16,
            fulfillmentRate: 88,
          },
        ],
        receivables: {
          orderCount: 2,
          totalAmount: 10000,
          totalPaid: 6000,
          totalOutstanding: 4000,
          overpaidAmount: 0,
          aging: [{ label: '0-30', orderCount: 2, totalPaid: 6000, totalAmount: 10000, outstanding: 4000 }],
          topDebtors: [{ customerId: 'c-1', customerName: '陆先生', customerCompany: '栖木设计', orderCount: 2, outstanding: 4000 }],
        },
      },
    });

    const wrapper = mountDashboard();
    await flushPromises();

    expect(wrapper.text()).toContain('所辖门店经营对比');
    expect(wrapper.text()).toContain('静安旗舰店');
    expect(wrapper.text()).toContain('本店应收账款与账龄');
    expect(wrapper.text()).toContain('陆先生');
    expect(wrapper.text()).not.toContain('采购流转与库存水位');
  });
});
