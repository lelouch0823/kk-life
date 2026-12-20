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
  listApi: vi.fn(),
  createApi: vi.fn(),
  detailApi: vi.fn(),
  commentApi: vi.fn(),
  statsApi: vi.fn(),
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
  capturedStateMachineActions: null,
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
  useRequestAdapters: () => ({
    requestSales: vi.fn(),
  }),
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

vi.mock('@/composables/usePushNotification', () => ({
  usePushNotification: () => ({
    canRequestPermission: ref(true),
    requestPermission: mocks.requestPermission,
    showOrderFeedbackNotification: mocks.showOrderFeedbackNotification,
  }),
}));

vi.mock('@/composables/sales/useSalesOrderStateMachine', () => ({
  useSalesOrderStateMachine: (actions) => {
    mocks.capturedStateMachineActions = actions;
    return {
      loadOrders: mocks.stateMachineLoadOrders,
      createOrder: mocks.stateMachineCreateOrder,
      loadDetail: mocks.stateMachineLoadDetail,
      comment: mocks.stateMachineComment,
      retry: mocks.stateMachineRetry,
      resetCreateIdempotencyKey: mocks.stateMachineResetKey,
      error: ref(''),
    };
  },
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
  useAppRefreshBus: () => ({
    subscribeModule: mocks.subscribeModule,
  }),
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
        AsyncStatePanel: {
          props: ['state', 'title', 'description'],
          emits: ['retry'],
          template:
            '<div data-testid="sales-auth-error-panel" :data-state="state">{{ title }} {{ description }}<button data-testid="retry-auth" @click="$emit(\'retry\')">retry</button></div>',
        },
        AppLoadingStage: true,
        AppButton: { template: '<button><slot name="icon-left" /><slot /></button>' },
        AppIcon: true,
        MobileSalesShell: { template: '<div><slot name="header-meta" /><slot /></div>' },
        'router-view': true,
        'router-link': true,
      },
    },
  });

describe('Sales notification mode & stateful session lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.capturedStateMachineActions = null;
    mocks.sessionExpiredHandler = null;
    routeState.path = '/sales/stats';
    routeState.fullPath = '/sales/stats';
    mocks.authApi.mockResolvedValue({
      ok: true,
      status: 200,
      data: { id: 'sp-1', name: 'Alice' },
      error: null,
    });
    mocks.statsApi.mockResolvedValue({
      ok: true,
      status: 200,
      data: { pendingOrders: 2 },
      error: null,
    });
    mocks.createApi.mockResolvedValue({
      ok: true,
      status: 201,
      data: { id: 'o-1' },
      error: null,
    });
  });

  it('activates notifications without unsolicited push prompt and cleans up sales state on unified session invalidation without duplicate redirect', async () => {
    const wrapper = mountSales();
    await flushPromises();

    expect(mocks.setSalesMode).toHaveBeenCalledWith('sp-1');
    expect(mocks.startNotificationPolling).toHaveBeenCalledTimes(1);
    // 绝不在页面挂载时未经用户手势自动弹浏览器通知权限框
    expect(mocks.requestPermission).not.toHaveBeenCalled();

    // 模拟全局 useAuth().onSessionInvalidated 广播（由 router/index.ts 单源负责跳 /login）
    mocks.sessionExpiredHandler?.('expired');
    await flushPromises();

    expect(mocks.stopNotificationPolling).toHaveBeenCalled();
    // 销售外壳不再二次调用 router.replace('/login')，杜绝与全局路由守卫双重跳转竞态
    expect(mocks.routerReplace).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it('keeps baselinePendingCount sourced solely from /api/sales/stats even when page 1 order list has different pending count', async () => {
    mocks.statsApi.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { pendingOrders: 35 },
      error: null,
    });
    mocks.listApi.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: [{ id: 'o-1', status: 'pending' }, { id: 'o-2', status: 'confirmed' }],
      pagination: { page: 1, limit: 20, total: 50, totalPages: 3 },
      error: null,
    });

    const wrapper = mountSales();
    await flushPromises();

    // 手动触发第 1 页无筛选订单加载，绝不拿局部 1 条 pending 覆写 /api/sales/stats 返回的全量 35
    await mocks.capturedStateMachineActions.loadOrders({ page: 1, append: false, search: '', status: '' });
    await flushPromises();

    const bottomNav = wrapper.findComponent({ name: 'SalesBottomNav' });
    const ordersNavItem = bottomNav.props('items')?.find((item) => item.key === 'orders');
    expect(ordersNavItem?.badge).toBe(35);

    wrapper.unmount();
  });

  it('uses unified /api/v1/auth/logout single endpoint without double-calling legacy salesApi.logout', async () => {
    const wrapper = mountSales();
    await flushPromises();

    // 通过 provide 的 salesContext 验证 logout 单口收敛
    const provided = wrapper.vm.$.provides?.salesContext;
    await provided.logout();
    expect(mocks.unifiedLogout).toHaveBeenCalledTimes(1);
    expect(mocks.logoutApi).not.toHaveBeenCalled();
    expect(mocks.routerReplace).toHaveBeenCalledWith('/login');

    await provided.logoutAll();
    expect(mocks.unifiedLogoutAll).toHaveBeenCalledTimes(1);
    expect(mocks.logoutAllApi).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it('redirects to unified /login when initial auth fails with 401/403', async () => {
    mocks.authApi.mockResolvedValueOnce({
      ok: false,
      status: 401,
      data: null,
      error: 'Unauthorized',
    });

    const wrapper = mountSales();
    await flushPromises();

    expect(mocks.stopNotificationPolling).toHaveBeenCalled();
    expect(mocks.routerReplace).toHaveBeenCalledWith({
      path: '/login',
      query: { redirect: '/sales/stats' },
    });

    wrapper.unmount();
  });

  it('renders retryable error stage without kicking user to /login on transient 5xx auth failure', async () => {
    mocks.authApi.mockResolvedValueOnce({
      ok: false,
      status: 503,
      data: null,
      error: '服务繁忙，请稍后重试',
    });

    const wrapper = mountSales();
    await flushPromises();

    expect(mocks.routerReplace).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="sales-auth-error-panel"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('服务繁忙，请稍后重试');

    // 点击重试恢复登录态
    await wrapper.get('[data-testid="retry-auth"]').trigger('click');
    await flushPromises();

    expect(mocks.authApi).toHaveBeenCalledTimes(2);
    expect(mocks.setSalesMode).toHaveBeenCalledWith('sp-1');
    wrapper.unmount();
  });

  it('forwards createOrder payload and idempotencyKey to salesApi.create via state machine adapter', async () => {
    const wrapper = mountSales();
    await flushPromises();

    const result = await mocks.capturedStateMachineActions.createOrder(
      { name: 'Desk', quantity: 1, idempotencyKey: 'ignored-prop' },
      { idempotencyKey: 'idem-key-123' }
    );

    expect(mocks.createApi).toHaveBeenCalledWith(
      { name: 'Desk', quantity: 1 },
      'idem-key-123'
    );
    expect(result).toEqual({ ok: true, data: { id: 'o-1' }, status: 201 });
    wrapper.unmount();
  });

  it('does not activate sales notification mode if unmounted before auth settles', async () => {
    let resolveAuth;
    mocks.authApi.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAuth = resolve;
        })
    );

    const wrapper = mountSales();
    wrapper.unmount();
    resolveAuth({ ok: true, status: 200, data: { id: 'sp-1', name: 'Alice' }, error: null });
    await flushPromises();

    expect(mocks.setSalesMode).not.toHaveBeenCalled();
    expect(mocks.startNotificationPolling).not.toHaveBeenCalled();
  });

  it('guards ordersLoading and orders list against stale overlapping loadOrders calls and closes notification popover on route change', async () => {
    let resolveFirst;
    let resolveSecond;
    mocks.listApi
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          })
      );

    const wrapper = mountSales();
    await flushPromises();
    const provided = wrapper.vm.$.provides?.salesContext;

    const firstPending = mocks.capturedStateMachineActions.loadOrders({ page: 1, search: 'old' });
    const secondPending = mocks.capturedStateMachineActions.loadOrders({ page: 1, search: 'new' });
    expect(provided.loading.value).toBe(true);

    // 旧请求先结束：不得将仍在途的新请求的 loading 提前清为 false，也不得覆盖列表
    resolveFirst({
      ok: true,
      status: 200,
      data: [{ id: 'stale-order' }],
      pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
      error: null,
    });
    await firstPending;
    expect(provided.loading.value).toBe(true);
    expect(provided.orders.value).toEqual([]);

    // 最新请求返回：正确落盘并结束 loading
    resolveSecond({
      ok: true,
      status: 200,
      data: [{ id: 'fresh-order' }],
      pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
      error: null,
    });
    await secondPending;
    expect(provided.loading.value).toBe(false);
    expect(provided.orders.value).toEqual([{ id: 'fresh-order' }]);

    // 打开通知下拉后切换子路由，自动收起通知浮层
    provided.toggleNotifications();
    await flushPromises();
    expect(provided.showNotifications.value).toBe(true);

    routeState.path = '/sales/orders';
    routeState.fullPath = '/sales/orders';
    await flushPromises();
    expect(provided.showNotifications.value).toBe(false);

    wrapper.unmount();
  });
});
