import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import NotificationList from '../NotificationList.vue';

const routerPushMock = vi.fn();
const mocks = vi.hoisted(() => ({
  fetchNotifications: vi.fn(),
  markAsRead: vi.fn(),
  markAllAsRead: vi.fn(),
  loadPermissions: vi.fn(),
  hasPermission: vi.fn(),
  notifications: null,
  unreadCount: null,
  loading: null,
  loadError: null,
  initialized: null,
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: routerPushMock }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, fallback) => fallback || key,
  }),
}));

vi.mock('@/composables/useAccessControl', () => ({
  useAccessControl: () => ({
    loadPermissions: mocks.loadPermissions,
    hasPermission: mocks.hasPermission,
  }),
}));

vi.mock('@/composables/useNotifications', () => {
  const notifications = ref([]);
  const unreadCount = ref(0);
  const loading = ref(false);
  const loadError = ref('');
  const initialized = ref(false);
  mocks.notifications = notifications;
  mocks.unreadCount = unreadCount;
  mocks.loading = loading;
  mocks.loadError = loadError;
  mocks.initialized = initialized;
  return {
    useNotifications: () => ({
      notifications,
      unreadCount,
      loading,
      loadError,
      initialized,
      fetchNotifications: mocks.fetchNotifications,
      markAsRead: mocks.markAsRead,
      markAllAsRead: mocks.markAllAsRead,
    }),
  };
});

describe('NotificationList behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadPermissions.mockResolvedValue();
    mocks.hasPermission.mockReturnValue(true);
    mocks.notifications.value = [];
    mocks.unreadCount.value = 0;
    mocks.loading.value = false;
    mocks.loadError.value = '';
    mocks.initialized.value = false;
  });

  it('renders explicit error state with retry action instead of empty state when loadError is present', async () => {
    mocks.loadError.value = '网络超时';
    mocks.initialized.value = true;

    const wrapper = mount(NotificationList, {
      global: { stubs: { AppIcon: true } },
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="notification-load-error"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('网络超时');
    expect(wrapper.text()).not.toContain('notification.empty');

    // 点击重试应触发重新拉取
    const retryBtn = wrapper.findAll('button').find((b) => b.text().includes('common.retry'));
    expect(retryBtn).toBeTruthy();
    mocks.fetchNotifications.mockClear();
    await retryBtn.trigger('click');
    expect(mocks.fetchNotifications).toHaveBeenCalledTimes(1);
  });

  it('skips redundant mount fetch when already initialized cleanly, and blocks unsafe external links', async () => {
    mocks.initialized.value = true;
    mocks.notifications.value = [
      {
        id: 'n-safe',
        title: '订单通知',
        content: '有新订单',
        is_read: 0,
        link: '/admin/orders?id=1',
        created_at: Date.now(),
      },
      {
        id: 'n-evil',
        title: '钓鱼通知',
        message: '危险链接',
        is_read: 1,
        link: 'javascript:alert(1)',
        createdAt: Date.now(),
      },
    ];
    const closeSpy = vi.fn();

    const wrapper = mount(NotificationList, {
      props: { close: closeSpy },
      global: { stubs: { AppIcon: true } },
    });
    await flushPromises();

    expect(mocks.fetchNotifications).not.toHaveBeenCalled();

    const rows = wrapper.findAll('[role="button"]');
    expect(rows).toHaveLength(2);

    // 危险协议链接不得导航
    await rows[1].trigger('click');
    await flushPromises();
    expect(routerPushMock).not.toHaveBeenCalled();

    // 合法站内路径正常标记已读并导航
    await rows[0].trigger('click');
    await flushPromises();
    expect(mocks.markAsRead).toHaveBeenCalledWith('n-safe');
    expect(routerPushMock).toHaveBeenCalledWith('/admin/orders?id=1');
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});
