/**
 * Phase2 复审 H2 页面级闭环：Sales.vue 跨账号 watch 与登出重置
 * - 首次 null -> id 初始化绝不误触发重置（避免误杀紧随其后的首屏预热）
 * - prevId -> 新 id 同步（flush: 'sync'）立即重置，先于任何预热请求
 * - 同 id 重复赋值不触发重置；id -> null 及完整登出 resetToLoggedOutState 均触发重置
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { reactive, ref } from 'vue';
import Sales from '../Sales.vue';

const routeState = reactive({
  params: {},
  path: '/sales/stats',
  fullPath: '/sales/stats',
});

const mocks = vi.hoisted(() => ({
  authApi: vi.fn(),
  listApi: vi.fn(async () => ({
    ok: true,
    status: 200,
    data: [],
    pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
    error: null,
  })),
  createApi: vi.fn(),
  detailApi: vi.fn(),
  commentApi: vi.fn(),
  statsApi: vi.fn(async () => ({ ok: true, status: 200, data: { pendingOrders: 0 }, error: null })),
  logoutApi: vi.fn(),
  logoutAllApi: vi.fn(),
  unifiedLogout: vi.fn(async () => ({ ok: true })),
  unifiedLogoutAll: vi.fn(async () => ({ ok: true })),
  clearUnifiedSessionState: vi.fn(),
  checkUnifiedAuth: vi.fn(async () => true),
  setSalesMode: vi.fn(),
  startNotificationPolling: vi.fn(),
  stopNotificationPolling: vi.fn(),
  requestPermission: vi.fn(),
  showOrderFeedbackNotification: vi.fn(),
  subscribeModule: vi.fn(() => vi.fn()),
  routerPush: vi.fn(),
  routerReplace: vi.fn(),
  stateMachineLoadOrders: vi.fn(async () => ({ ok: true, data: { orders: [] } })),
  stateMachineCreateOrder: vi.fn(async () => ({ ok: true, data: null })),
  stateMachineLoadDetail: vi.fn(async () => ({ ok: true, data: null })),
  stateMachineComment: vi.fn(async () => ({ ok: true, data: null })),
  stateMachineRetry: vi.fn(),
  stateMachineResetKey: vi.fn(),
  resetSalesOrderPulseState: vi.fn(),
  refreshOrderPulse: vi.fn(async () => ({ ok: true, data: { pendingOrders: 0 } })),
  sessionExpiredHandler: null,
}));

vi.mock('vue-router', () => ({
  useRoute: () => routeState,
  useRouter: () => ({ push: mocks.routerPush, replace: mocks.routerReplace }),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({
    canAccessAdmin: ref(false),
    currentUser: ref({ id: 'sp-1', role: 'sales' }),
    mustChangePassword: ref(false),
    checkAuth: mocks.checkUnifiedAuth,
    clearSessionState: mocks.clearUnifiedSessionState,
    onSessionInvalidated: (fn) => {
      mocks.sessionExpiredHandler = fn;
      return () => {
        mocks.sessionExpiredHandler = null;
      };
    },
    logout: mocks.unifiedLogout,
    logoutAll: mocks.unifiedLogoutAll,
  }),
}));

vi.mock('@/composables/useRequestAdapters', () => ({
  useRequestAdapters: () => ({ requestSales: vi.fn() }),
}));

vi.mock('@/composables/sales/useSalesOrderApi', () => ({
  useSalesOrderApi: () => ({
    auth: mocks.authApi,
    list: mocks.listApi,
    create: mocks.createApi,
    detail: mocks.detailApi,
    comment: mocks.commentApi,
    stats: mocks.statsApi,
    logout: mocks.logoutApi,
    logoutAll: mocks.logoutAllApi,
  }),
}));

vi.mock('@/composables/sales/useSalesOrderPulse', () => ({
  useSalesOrderPulse: () => ({
    pulseData: ref(null),
    pulseLoading: ref(false),
    pulseError: ref(''),
    refresh: mocks.refreshOrderPulse,
    invalidate: vi.fn(),
  }),
  resetSalesOrderPulseState: mocks.resetSalesOrderPulseState,
}));

vi.mock('@/composables/usePushNotification', () => ({
  usePushNotification: () => ({
    canRequestPermission: ref(true),
    requestPermission: mocks.requestPermission,
    showOrderFeedbackNotification: mocks.showOrderFeedbackNotification,
  }),
}));

vi.mock('@/composables/sales/useSalesOrderStateMachine', () => ({
  useSalesOrderStateMachine: () => ({
    loadOrders: mocks.stateMachineLoadOrders,
    createOrder: mocks.stateMachineCreateOrder,
    loadDetail: mocks.stateMachineLoadDetail,
    comment: mocks.stateMachineComment,
    retry: mocks.stateMachineRetry,
    resetCreateIdempotencyKey: mocks.stateMachineResetKey,
    error: ref(''),
  }),
}));

vi.mock('@/composables/useNotifications', () => ({
  useNotifications: () => ({
    unreadCount: ref(0),
    setSalesMode: mocks.setSalesMode,
    startPolling: mocks.startNotificationPolling,
    stopPolling: mocks.stopNotificationPolling,
  }),
}));

vi.mock('@/composables/useAppRefreshBus', () => ({
  useAppRefreshBus: () => ({ subscribeModule: mocks.subscribeModule }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key, fallback) => fallback || key }),
}));

vi.mock('@/config/feature-flags', () => ({
  resolveSalesOrderEntry: () => 'legacy',
  isSalesOrderV2Enabled: () => false,
}));

vi.mock('@vueuse/core', () => ({
  onClickOutside: vi.fn(),
}));

const mountSales = () =>
  mount(Sales, {
    global: {
      stubs: {
        SalesNotificationList: true,
        SalesBottomNav: true,
        SalesPreorderBagDrawer: true,
        SalesFlyToBagOverlay: true,
        AccountSecurityModal: true,
        AppErrorBoundary: { template: '<div><slot /></div>' },
        AsyncStatePanel: true,
        AppLoadingStage: true,
        AppButton: { template: '<button><slot name="icon-left" /><slot /></button>' },
        AppIcon: true,
        MobileSalesShell: { template: '<div><slot name="header-meta" /><slot /></div>' },
        'router-view': true,
        'router-link': true,
      },
    },
  });

describe('Sales.vue 订单脉冲缓存跨账号重置（H2 页面级闭环）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sessionExpiredHandler = null;
    routeState.path = '/sales/stats';
    routeState.fullPath = '/sales/stats';
    mocks.authApi.mockResolvedValue({
      ok: true,
      status: 200,
      data: { id: 'sp-1', name: 'Alice' },
      error: null,
    });
  });

  it('首次初始化不触发重置且预热照常执行；跨账号切换同步立即重置、同 id 重复赋值不重复清缓存', async () => {
    const wrapper = mountSales();
    await flushPromises();

    const provided = wrapper.vm.$.provides.salesContext;
    expect(provided.salesperson.value?.id).toBe('sp-1');
    // 首次 null -> 'sp-1' 不触发重置，且登录后的预热 refresh 已正常发起
    expect(mocks.resetSalesOrderPulseState).not.toHaveBeenCalled();
    expect(mocks.refreshOrderPulse).toHaveBeenCalled();

    // 跨账号直接切换 A -> B：flush: 'sync' 保证同步立即执行重置（无需 await nextTick）
    mocks.refreshOrderPulse.mockClear();
    provided.salesperson.value = { id: 'sp-2', name: 'Bob' };
    expect(mocks.resetSalesOrderPulseState).toHaveBeenCalledTimes(1);

    // 同一账号 id 的对象刷新（如改名）不触发缓存重置
    provided.salesperson.value = { id: 'sp-2', name: 'Bob 新昵称' };
    expect(mocks.resetSalesOrderPulseState).toHaveBeenCalledTimes(1);

    wrapper.unmount();
  });

  it('id -> null 清空及完整登出 resetToLoggedOutState 路径均触发脉冲缓存重置', async () => {
    const wrapper = mountSales();
    await flushPromises();

    const provided = wrapper.vm.$.provides.salesContext;
    expect(mocks.resetSalesOrderPulseState).toHaveBeenCalledTimes(0);

    // 直接清空 id（非完整 reset 路径）：prevId 非空且 nextId 不同 -> 触发重置
    provided.salesperson.value = null;
    expect(mocks.resetSalesOrderPulseState).toHaveBeenCalledTimes(1);

    // 重新登录 B：null -> 'sp-2' 不误触发；随后走统一登出 resetToLoggedOutState 触发重置
    provided.salesperson.value = { id: 'sp-2', name: 'Bob' };
    expect(mocks.resetSalesOrderPulseState).toHaveBeenCalledTimes(1);

    await provided.logout();
    expect(provided.salesperson.value).toBeNull();
    expect(mocks.resetSalesOrderPulseState.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mocks.routerReplace).toHaveBeenCalledWith('/login');

    wrapper.unmount();
  });
});
