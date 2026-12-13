import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import SalesNotificationList from '@/components/order/SalesNotificationList.vue';

const mocks = vi.hoisted(() => ({
  fetchNotifications: vi.fn(),
  markAsRead: vi.fn(),
  markAllAsRead: vi.fn(),
  notifications: null,
  unreadCount: null,
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key) => key }),
}));

vi.mock('@/composables/useNotifications', () => ({
  useNotifications: () => ({
    notifications: mocks.notifications,
    unreadCount: mocks.unreadCount,
    loading: ref(false),
    initialized: ref(true),
    markAsRead: mocks.markAsRead,
    markAllAsRead: mocks.markAllAsRead,
    fetchNotifications: mocks.fetchNotifications,
  }),
}));

describe('SalesNotificationList accessibility & actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.notifications = ref([
      {
        id: 'notif-1',
        type: 'order',
        title: '订单已确认',
        content: '预订单 ORD-20260430-001 已确认',
        created_at: '2026-04-30T10:00:00Z',
        is_read: 0,
        orderId: 'order-1',
      },
      {
        id: 'notif-2',
        type: 'deadline',
        title: '到货提醒',
        content: '预订单 ORD-20260429-002 即将到货',
        created_at: '2026-04-29T09:00:00Z',
        is_read: 1,
        orderId: 'order-2',
      },
    ]);
    mocks.unreadCount = ref(1);
    mocks.markAsRead.mockResolvedValue(true);
    mocks.fetchNotifications.mockResolvedValue(true);
  });

  it('renders semantic list items with zero nested interactive controls', () => {
    const wrapper = mount(SalesNotificationList, {
      props: {
        close: vi.fn(),
        onNavigate: vi.fn(),
      },
    });

    const items = wrapper.findAll('[data-testid="notification-item"]');
    expect(items).toHaveLength(2);
    expect(items[0].element.tagName).toBe('LI');
    expect(items[0].attributes('role')).toBeUndefined();
    expect(items[0].attributes('tabindex')).toBeUndefined();

    // 校验页面内任何交互按钮均不包含嵌套按钮或 role="button"
    const interactiveControls = wrapper.element.querySelectorAll('button, [role="button"]');
    expect(interactiveControls.length).toBeGreaterThan(0);
    for (const control of interactiveControls) {
      expect(control.querySelector('button, [role="button"]')).toBeNull();
    }
  });

  it('keeps mark-as-read action isolated from item open/navigation action', async () => {
    const close = vi.fn();
    const onNavigate = vi.fn();
    const wrapper = mount(SalesNotificationList, {
      props: { close, onNavigate },
    });

    const markReadButtons = wrapper.findAll('[data-testid="notification-mark-read"]');
    expect(markReadButtons).toHaveLength(1);

    // 仅点击标记已读：不触发跳转，不关闭浮层
    await markReadButtons[0].trigger('click');
    await flushPromises();
    expect(mocks.markAsRead).toHaveBeenCalledTimes(1);
    expect(mocks.markAsRead).toHaveBeenCalledWith('notif-1');
    expect(onNavigate).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();

    // 点击主条目打开按钮：先标记已读，再跳转并关闭
    const openButtons = wrapper.findAll('[data-testid="notification-open"]');
    await openButtons[0].trigger('click');
    await flushPromises();
    expect(mocks.markAsRead).toHaveBeenCalledTimes(2);
    expect(onNavigate).toHaveBeenCalledWith('order-1');
    expect(close).toHaveBeenCalledTimes(1);
  });
});
