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
  checkSalesAuth: vi.fn(),
  loginSales: vi.fn(),
  logoutSales: vi.fn(),
  logoutAllSales: vi.fn(),
  loadSalesOrders: vi.fn(),
  createSalesOrder: vi.fn(),
  getSalesOrder: vi.fn(),
  addSalesComment: vi.fn(),
  setSalesMode: vi.fn(),
  startNotificationPolling: vi.fn(),
  stopNotificationPolling: vi.fn(),
  requestPermission: vi.fn(),
  showOrderFeedbackNotification: vi.fn(),
  subscribeModule: vi.fn(() => vi.fn()),
  routerPush: vi.fn(),
  routerReplace: vi.fn(),
  stateMachineLoadOrders: vi.fn(async () => ({ ok: true, data: { orders: [] } })),
  stateMachineRetry: vi.fn(),
  capturedStateMachineActions: null,
  sessionExpiredHandler: null,
}));

vi.mock('vue-router', () => ({
  useRoute: () => routeState,
  useRouter: () => ({ push: mocks.routerPush, replace: mocks.routerReplace }),
}));

vi.mock('@/composables/useRequestAdapters', () => ({
  useRequestAdapters: () => ({
    requestSales: vi.fn(),
  }),
  onSalesSessionExpired: (fn) => {
    mocks.sessionExpiredHandler = fn;
    return () => {
      mocks.sessionExpiredHandler = null;
    };
  },
}));

vi.mock('@/composables/useOrders', () => ({
  useOrders: () => ({
    salesLoading: ref(false),
    salesOrders: ref([]),
    checkSalesAuth: mocks.checkSalesAuth,
    loginSales: mocks.loginSales,
    logoutSales: mocks.logoutSales,
    logoutAllSales: mocks.logoutAllSales,
    loadSalesOrders: mocks.loadSalesOrders,
    createSalesOrder: mocks.createSalesOrder,
    getSalesOrder: mocks.getSalesOrder,
    addSalesComment: mocks.addSalesComment,
    salesPagination: reactive({ page: 1, totalPages: 1, total: 0 }),
    listTruncated: ref(false),
  }),
}));

vi.mock('@/composables/usePushNotification', () => ({
  usePushNotification: () => ({
    requestPermission: mocks.requestPermission,
    showOrderFeedbackNotification: mocks.showOrderFeedbackNotification,
  }),
}));

vi.mock('@/composables/sales/useSalesOrderStateMachine', () => ({
  useSalesOrderStateMachine: (actions) => {
    mocks.capturedStateMachineActions = actions;
    return {
      loadOrders: mocks.stateMachineLoadOrders,
      retry: mocks.stateMachineRetry,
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
        OrderLogin: {
          props: ['error', 'onSubmit'],
          template:
            '<div data-testid="order-login"><span data-testid="login-error">{{ error }}</span><button data-testid="trigger-login" @click="onSubmit({ username: \'Bob\', password: \'secret\' })">login</button></div>',
        },
        SalesNotificationList: true,
        SalesBottomNav: true,
        AppErrorBoundary: { template: '<div><slot /></div>' },
        AsyncStatePanel: true,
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
    mocks.checkSalesAuth.mockResolvedValue({ id: 'sp-1', name: 'Alice' });
  });

  it('activates notifications for authenticated salesperson and falls back to login on session expiration', async () => {
    const wrapper = mountSales();
    await flushPromises();

    expect(mocks.setSalesMode).toHaveBeenCalledWith('sp-1');
    expect(mocks.startNotificationPolling).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-testid="order-login"]').exists()).toBe(false);

    // 模拟单飞 refresh 失败触发全局会话过期事件
    mocks.sessionExpiredHandler?.();
    await flushPromises();

    expect(mocks.stopNotificationPolling).toHaveBeenCalled();
    expect(wrapper.find('[data-testid="order-login"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="login-error"]').text()).toBeTruthy();

    wrapper.unmount();
  });

  it('does not let stale checkAuth overwrite a newer interactive login result', async () => {
    let resolveInitialAuth;
    mocks.checkSalesAuth.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInitialAuth = resolve;
        })
    );
    mocks.loginSales.mockResolvedValueOnce({
      success: true,
      data: { id: 'sp-b', name: 'Bob' },
    });

    const wrapper = mountSales();
    await flushPromises();

    // 仍在等待 checkAuth 时通过登录态推进（直接模拟晚返回的旧响应）
    resolveInitialAuth(null);
    await flushPromises();

    await wrapper.get('[data-testid="trigger-login"]').trigger('click');
    await flushPromises();

    expect(mocks.setSalesMode).toHaveBeenLastCalledWith('sp-b');
    expect(wrapper.find('[data-testid="order-login"]').exists()).toBe(false);

    wrapper.unmount();
  });

  it('keeps createOrder compatible with legacy boolean success results', async () => {
    mocks.createSalesOrder.mockResolvedValue(true);

    const wrapper = mountSales();
    await flushPromises();

    const result = await mocks.capturedStateMachineActions.createOrder({
      name: 'Desk',
      quantity: 1,
    });

    expect(result).toEqual({ ok: true, data: null });
    wrapper.unmount();
  });
});
