import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
  unreadCount: null,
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
  mocks.unreadCount = unreadCount;
  return {
    useNotifications: () => ({
      notifications: ref([]),
      unreadCount,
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

vi.mock('@/composables/useAccessControl', () => ({
  useAccessControl: () => ({
    hasPermission: mocks.hasPermission,
    loadPermissions: mocks.loadPermissions,
  }),
}));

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
    addToast: vi.fn(),
  }),
}));

vi.mock('@/composables/useAppRefreshBus', () => ({
  useAppRefreshBus: () => ({
    publishRefresh: vi.fn(),
  }),
}));

describe('Header notification mode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadPermissions.mockResolvedValue();
    mocks.hasPermission.mockReturnValue(false);
    mocks.unreadCount.value = 0;
  });

  it('switches notifications back to admin mode on mount', async () => {
    mount(Header, {
      global: {
        stubs: {
          NotificationList: true,
          AppIcon: true,
          ThemeSwitch: true,
        },
      },
    });

    await flushPromises();

    expect(mocks.setAdminMode).toHaveBeenCalledTimes(1);
    expect(mocks.startPolling).toHaveBeenCalledTimes(1);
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
