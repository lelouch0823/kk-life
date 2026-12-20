import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import ReminderCenter from '../ReminderCenter.vue';

const mocks = vi.hoisted(() => ({
  notifications: [],
  unreadCount: 0,
  loading: false,
  permissionDenied: false,
  permissionDeniedReason: '',
  fetchNotifications: vi.fn(),
  markAsRead: vi.fn(),
  markAllAsRead: vi.fn(),
  setAdminMode: vi.fn(),
  hasPermission: vi.fn(),
  loadPermissions: vi.fn(),
  routerPush: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mocks.routerPush }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key, fallback) => fallback || key }),
}));

vi.mock('@/composables/useNotifications', () => ({
  useNotifications: () => mocks,
}));

vi.mock('@/composables/useAccessControl', () => ({
  useAccessControl: () => ({
    hasPermission: mocks.hasPermission,
    loadPermissions: mocks.loadPermissions,
  }),
}));

describe('ReminderCenter view', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.notifications = [
      {
        id: 'n-1',
        title: '跟进客户',
        content: '订单 SO-1 需要回访',
        is_read: 0,
        created_at: 1710000000000,
      },
      {
        id: 'n-2',
        title: '确认到货',
        content: '订单 SO-2 待确认',
        is_read: 1,
        created_at: 1710001000000,
      },
    ];
    mocks.unreadCount = 1;
    mocks.loading = false;
    mocks.permissionDenied = false;
    mocks.permissionDeniedReason = '';
    mocks.fetchNotifications.mockResolvedValue(true);
    mocks.loadPermissions.mockResolvedValue([]);
    mocks.hasPermission.mockImplementation((perm) => perm === 'notifications:write');
  });

  it('loads admin notifications as reminder rows and supports marking one item read when notifications:write is granted', async () => {
    const wrapper = mount(ReminderCenter, {
      global: {
        stubs: {
          ManagementListShell: {
            props: ['title', 'description'],
            template: '<section><h1>{{ title }}</h1><p>{{ description }}</p><slot /></section>',
          },
          AppButton: {
            props: ['text', 'disabled'],
            emits: ['click'],
            template:
              '<button :disabled="disabled" @click="$emit(\'click\')">{{ text }}<slot /></button>',
          },
          StatusBadge: {
            props: ['variant'],
            template: '<span :data-variant="variant"><slot /></span>',
          },
          EmptyState: {
            props: ['title', 'tone'],
            template: '<div data-testid="empty-state" :data-tone="tone">{{ title }}</div>',
          },
          PermissionDeniedState: {
            props: ['title', 'description'],
            template: '<div data-testid="permission-state">{{ title }}|{{ description }}</div>',
          },
          AppIcon: true,
        },
      },
    });

    await flushPromises();

    expect(mocks.setAdminMode).toHaveBeenCalledTimes(1);
    expect(mocks.fetchNotifications).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('跟进客户');
    expect(wrapper.text()).toContain('确认到货');

    await wrapper.get('[data-testid="mark-read-n-1"]').trigger('click');
    expect(mocks.markAsRead).toHaveBeenCalledWith('n-1');
  });

  it('hides write actions and skips auto markAsRead on link click when notifications:write is absent', async () => {
    mocks.hasPermission.mockReturnValue(false);
    mocks.notifications = [
      {
        id: 'n-readonly',
        title: '只读提醒',
        content: '需要查看订单',
        is_read: 0,
        link: '/admin/orders?id=o-1',
        created_at: 1710000000000,
      },
    ];

    const wrapper = mount(ReminderCenter, {
      global: {
        stubs: {
          ManagementListShell: {
            props: ['title', 'description'],
            template: '<section><h1>{{ title }}</h1><slot /></section>',
          },
          AppButton: {
            props: ['text', 'disabled'],
            emits: ['click'],
            template:
              '<button :disabled="disabled" @click="$emit(\'click\')">{{ text }}<slot /></button>',
          },
          StatusBadge: { template: '<span><slot /></span>' },
          EmptyState: { template: '<div />' },
          PermissionDeniedState: { template: '<div />' },
          AppIcon: true,
        },
      },
    });

    await flushPromises();

    expect(wrapper.find('[data-testid="mark-read-n-readonly"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('全部标记已读');

    const viewBtn = wrapper.findAll('button').find((b) => b.text().trim() === '查看');
    expect(viewBtn).toBeTruthy();
    await viewBtn.trigger('click');

    expect(mocks.markAsRead).not.toHaveBeenCalled();
    expect(mocks.routerPush).toHaveBeenCalledWith('/admin/orders?id=o-1');
  });
});
