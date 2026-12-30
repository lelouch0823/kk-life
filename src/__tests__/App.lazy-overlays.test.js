import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { computed, reactive, ref } from 'vue';
import App from '../App.vue';

const mocks = vi.hoisted(() => ({
  route: null,
  isAuthenticated: null,
  permissionsLoaded: null,
  hasPermission: vi.fn(),
  isAIOpen: null,
  hasUploadItems: null,
}));

vi.mock('vue-router', async (importOriginal) => {
  const actual = await importOriginal();
  const route = reactive({ path: '/admin/dashboard', fullPath: '/admin/dashboard' });
  mocks.route = route;
  return {
    ...actual,
    useRoute: () => route,
  };
});

vi.mock('@/composables/useAuth', () => {
  const isAuthenticated = ref(true);
  mocks.isAuthenticated = isAuthenticated;
  return {
    useAuth: () => ({ isAuthenticated }),
  };
});

vi.mock('@/composables/useAccessControl', () => {
  const permissionsLoaded = ref(true);
  mocks.permissionsLoaded = permissionsLoaded;
  return {
    useAccessControl: () => ({
      hasPermission: mocks.hasPermission,
      permissionsLoaded,
      canUseAI: computed(() => Boolean(mocks.hasPermission('stats:read'))),
    }),
  };
});

vi.mock('@/composables/useAI', () => {
  const isOpen = ref(false);
  mocks.isAIOpen = isOpen;
  return {
    useAI: () => ({ isOpen }),
  };
});

vi.mock('@/composables/useUploadQueue', () => {
  const hasItems = ref(false);
  mocks.hasUploadItems = hasItems;
  return {
    useUploadQueue: () => ({ hasItems }),
  };
});

vi.mock('@/composables/useKeyboardShortcuts', () => ({
  useKeyboardShortcuts: () => ({
    register: vi.fn(),
    unregister: vi.fn(),
    attachListener: vi.fn(),
    detachListener: vi.fn(),
  }),
}));

vi.mock('@/composables/useCommandPalette', () => ({
  useCommandPalette: () => ({ toggle: vi.fn() }),
}));

describe('App.vue lazy overlay gating', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.route.path = '/admin/dashboard';
    mocks.isAuthenticated.value = true;
    mocks.permissionsLoaded.value = true;
    mocks.hasPermission.mockReturnValue(true);
    mocks.isAIOpen.value = false;
    mocks.hasUploadItems.value = false;
  });

  function mountApp() {
    return mount(App, {
      global: {
        stubs: {
          RouterView: { template: '<div data-testid="router-view" />' },
          ToastContainer: { template: '<div />' },
          DownloadProgressPanel: { template: '<div />' },
          RouteLoadingPill: { template: '<div />' },
          ReloadPrompt: { template: '<div />' },
          PwaInstallPrompt: { template: '<div />' },
          CommandPalette: { template: '<div />' },
          KeyboardShortcutsHelp: { template: '<div />' },
          UploadProgress: { template: '<div data-testid="upload-progress" />' },
          AIChatWidget: { template: '<div data-testid="ai-chat-widget" />' },
        },
      },
    });
  }

  it('defers AIChatWidget until isOpen first becomes true even when user has stats:read', async () => {
    const wrapper = mountApp();

    // 首屏未点击唤起前绝不下载/挂载 AIChatWidget
    expect(wrapper.find('[data-testid="ai-chat-widget"]').exists()).toBe(false);

    // 首次唤起后挂载
    mocks.isAIOpen.value = true;
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="ai-chat-widget"]').exists()).toBe(true);

    // 关闭面板后保持挂载（平滑离场与再次秒开），登出后重新复位
    mocks.isAIOpen.value = false;
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="ai-chat-widget"]').exists()).toBe(true);

    mocks.isAuthenticated.value = false;
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="ai-chat-widget"]').exists()).toBe(false);
  });

  it('defers UploadProgress until upload queue first receives items', async () => {
    const wrapper = mountApp();

    expect(wrapper.find('[data-testid="upload-progress"]').exists()).toBe(false);

    mocks.hasUploadItems.value = true;
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="upload-progress"]').exists()).toBe(true);
  });
});
