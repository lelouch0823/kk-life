import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import Header from '@/components/layout/Header.vue';

const mocks = vi.hoisted(() => ({
  setAdminMode: vi.fn(),
  startPolling: vi.fn(),
  stopPolling: vi.fn(),
  loadPermissions: vi.fn(),
  hasPermission: vi.fn(),
  openPalette: vi.fn(),
  addToast: vi.fn(),
  unreadCount: null,
  initialized: null,
  notifications: null,
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({ meta: { titleKey: 'router.dashboard' }, path: '/admin/dashboard', query: {} }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, fallback) => fallback ?? key,
    locale: ref('zh-CN'),
    setLocale: vi.fn(),
  }),
}));

vi.mock('@/composables/useNotifications', () => {
  const unreadCount = ref(0);
  const initialized = ref(false);
  const notifications = ref([]);
  mocks.unreadCount = unreadCount;
  mocks.initialized = initialized;
  mocks.notifications = notifications;
  return {
    useNotifications: () => ({
      notifications,
      unreadCount,
      initialized,
      startPolling: mocks.startPolling,
      stopPolling: mocks.stopPolling,
      setAdminMode: mocks.setAdminMode,
      permissionDenied: ref(false),
      permissionDeniedReason: ref(''),
    }),
  };
});

vi.mock('@/composables/useAI', () => ({
  useAI: () => ({ isOpen: ref(false), toggle: vi.fn() }),
}));

vi.mock('@/composables/useAccessControl', async () => {
  const { computed } = await import('vue');
  return {
    useAccessControl: () => ({
      hasPermission: mocks.hasPermission,
      loadPermissions: mocks.loadPermissions,
      canUseAI: computed(() => Boolean(mocks.hasPermission('stats:read'))),
    }),
  };
});

vi.mock('@/composables/useTheme', () => ({
  useTheme: () => ({ isDark: ref(false), toggleTheme: vi.fn() }),
}));

vi.mock('@vueuse/core', () => ({
  onClickOutside: vi.fn(),
}));

vi.mock('@/composables/useCommandPalette', () => ({
  useCommandPalette: () => ({
    open: mocks.openPalette,
    openCommandPalette: mocks.openPalette,
    isOpen: ref(false),
  }),
}));

vi.mock('@/composables/useKeyboardShortcuts', () => ({
  getModKeyLabel: () => 'Ctrl',
  useKeyboardShortcuts: () => ({
    register: vi.fn(),
    unregister: vi.fn(),
    attachListener: vi.fn(),
    detachListener: vi.fn(),
  }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    addToast: mocks.addToast,
  }),
}));

vi.mock('@/composables/useAppRefreshBus', () => ({
  useAppRefreshBus: () => ({
    publishRefresh: vi.fn(),
  }),
}));

describe('Header notification mode', () => {
  const mountedWrappers = [];
  const mountHeader = () => {
    const wrapper = mount(Header, {
      global: {
        stubs: {
          NotificationList: true,
          AppIcon: true,
          ThemeSwitch: true,
        },
      },
    });
    mountedWrappers.push(wrapper);
    return wrapper;
  };

  afterEach(() => {
    while (mountedWrappers.length > 0) {
      mountedWrappers.pop().unmount();
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadPermissions.mockResolvedValue();
    mocks.hasPermission.mockImplementation((perm) => perm === 'notifications:read');
    mocks.unreadCount.value = 0;
    mocks.initialized.value = false;
    mocks.notifications.value = [];
  });

  it('switches notifications back to admin mode on mount when notifications:read is granted', async () => {
    mountHeader();

    await flushPromises();

    expect(mocks.setAdminMode).toHaveBeenCalledTimes(1);
    expect(mocks.startPolling).toHaveBeenCalledTimes(1);
  });

  it('does not poll or render notification bell when user lacks notifications:read', async () => {
    mocks.hasPermission.mockReturnValue(false);
    mocks.unreadCount.value = 5;

    const wrapper = mountHeader();

    await flushPromises();

    expect(mocks.setAdminMode).not.toHaveBeenCalled();
    expect(mocks.startPolling).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="notification-unread-dot"]').exists()).toBe(false);
  });

  it('suppresses false toast during initial/cross-mode hydration and toasts only on genuine initialized increments', async () => {
    mocks.setAdminMode.mockImplementation(() => {
      mocks.initialized.value = false;
      mocks.unreadCount.value = 0;
    });

    mountHeader();

    await flushPromises();

    // 首次水合（例如从销售端切回管理端）：unreadCount 0 -> 3 且 initialized false -> true，不应误弹 Toast
    mocks.notifications.value = [{ id: 'n-1', title: '历史未读反馈' }];
    mocks.unreadCount.value = 3;
    mocks.initialized.value = true;
    await flushPromises();

    expect(mocks.addToast).not.toHaveBeenCalled();

    // 同模式下已初始化后的真实新增：3 -> 4，必须弹出 Toast
    mocks.notifications.value = [{ id: 'n-2', title: '新订单提醒' }];
    mocks.unreadCount.value = 4;
    await flushPromises();

    expect(mocks.addToast).toHaveBeenCalledTimes(1);
    expect(mocks.addToast).toHaveBeenCalledWith({
      message: '新订单提醒',
      type: 'info',
    });

    // 再次跨端切换（initialized 重置为 false 再水合到 4）不应误弹 Toast
    mocks.addToast.mockClear();
    mocks.initialized.value = false;
    mocks.unreadCount.value = 0;
    await flushPromises();

    mocks.unreadCount.value = 4;
    mocks.initialized.value = true;
    await flushPromises();

    expect(mocks.addToast).not.toHaveBeenCalled();
  });

  it('uses <p> instead of <h1> for header title and collapses secondary mobile actions into DropdownMenu', async () => {
    const wrapper = mount(Header, {
      global: {
        stubs: {
          NotificationList: true,
          AppIcon: true,
          ThemeSwitch: true,
        },
      },
    });

    await flushPromises();

    expect(wrapper.find('h1').exists()).toBe(false);
    expect(wrapper.find('[data-testid="header-mobile-more-trigger"]').exists()).toBe(true);
  });

  it('keeps header shell actions on shared buttons and does not hide unread badge spans', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/components/layout/Header.vue'), 'utf8');

    expect(source).toContain("import AppButton from '@/components/ui/AppButton.vue'");
    expect(source).not.toContain('<button');
    expect(source).not.toContain('[&_span]:hidden');
  });

  it('renders notification unread dot when unreadCount > 0', async () => {
    mocks.unreadCount.value = 3;
    const wrapper = mount(Header, {
      global: {
        stubs: {
          NotificationList: true,
          AppIcon: true,
          ThemeSwitch: true,
        },
      },
    });

    await flushPromises();

    const dot = wrapper.find('[data-testid="notification-unread-dot"]');
    expect(dot.exists()).toBe(true);
  });

  it('triggers unified CommandPalette from both mobile and desktop search buttons', async () => {
    const wrapper = mount(Header, {
      global: {
        stubs: {
          NotificationList: true,
          AppIcon: true,
          ThemeSwitch: true,
        },
      },
    });

    await flushPromises();
    const searchButtons = wrapper.findAll('button[aria-label="header.searchPlaceholder"]');
    expect(searchButtons.length).toBeGreaterThanOrEqual(2);

    await searchButtons[0].trigger('click');
    await searchButtons[1].trigger('click');

    expect(mocks.openPalette).toHaveBeenCalledTimes(2);
  });

  it('does not start orphan notification polling if unmounted before loadPermissions resolves', async () => {
    let resolvePerms;
    mocks.loadPermissions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePerms = resolve;
        })
    );

    const wrapper = mount(Header, {
      global: {
        stubs: {
          NotificationList: true,
          AppIcon: true,
          ThemeSwitch: true,
        },
      },
    });

    wrapper.unmount();
    resolvePerms();
    await flushPromises();

    expect(mocks.setAdminMode).not.toHaveBeenCalled();
    expect(mocks.startPolling).not.toHaveBeenCalled();
  });
});
