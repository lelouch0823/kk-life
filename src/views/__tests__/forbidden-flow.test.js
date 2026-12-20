import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

const checkAuthMock = vi.fn();
const canMock = vi.fn();
const clearPermissionsMock = vi.fn();
const isAuthenticated = ref(true);
const currentUser = ref({ id: 'u-1', role: 'admin' });
const canAccessAdmin = ref(true);
const canAccessSales = ref(false);

vi.mock('nprogress', () => ({
  default: {
    configure: vi.fn(),
    start: vi.fn(),
    done: vi.fn(),
  },
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key) => key,
  }),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({
    checkAuth: checkAuthMock,
    isAuthenticated,
    currentUser,
    canAccessAdmin,
    canAccessSales,
  }),
}));

vi.mock('@/composables/useAccessControl', () => ({
  useAccessControl: () => ({
    can: canMock,
    clearPermissions: clearPermissionsMock,
  }),
}));

describe('forbidden flow', () => {
  beforeEach(() => {
    vi.resetModules();
    window.scrollTo = vi.fn();
    checkAuthMock.mockReset().mockResolvedValue(true);
    canMock.mockReset();
    clearPermissionsMock.mockReset();
    isAuthenticated.value = true;
    currentUser.value = { id: 'u-1', role: 'admin' };
    canAccessAdmin.value = true;
    canAccessSales.value = false;
  });

  it('navigates to unified forbidden page when route permission fails', async () => {
    canMock.mockResolvedValue(false);
    const { default: router } = await import('@/router/index.js');

    await router.push('/admin/files');
    await router.isReady();

    expect(router.currentRoute.value.name).toBe('Forbidden');
    expect(router.currentRoute.value.query.permission).toBe('files:read');
  });

  it('keeps original route when permission check passes', async () => {
    canMock.mockResolvedValue(true);
    const { default: router } = await import('@/router/index.js');

    await router.push('/admin/files');
    await router.isReady();

    expect(router.currentRoute.value.name).toBe('Files');
  });

  it('falls back to the first allowed admin route when dashboard is not permitted', async () => {
    canMock.mockImplementation(async (permission) => permission !== 'stats:read');
    const { default: router } = await import('@/router/index.js');

    await router.push('/admin/dashboard');
    await router.isReady();

    expect(router.currentRoute.value.name).toBe('Files');
  });

  it('lands on standalone /forbidden outside AdminLayout without redirect loop when user has neither admin nor sales access', async () => {
    canAccessAdmin.value = false;
    canAccessSales.value = false;
    const { default: router } = await import('@/router/index.js');

    await router.push('/admin/files');
    await router.isReady();

    expect(router.currentRoute.value.name).toBe('Forbidden');
    expect(router.currentRoute.value.path).toBe('/forbidden');
    // 独立顶层错误页路由，严禁嵌套在 AdminLayout 下触发后台壳层与通知轮询
    expect(router.currentRoute.value.matched).toHaveLength(1);
  });

  it('redirects legacy /admin/forbidden bookmark to standalone /forbidden preserving permission query', async () => {
    canAccessAdmin.value = false;
    canAccessSales.value = false;
    const { default: router } = await import('@/router/index.js');

    await router.push('/admin/forbidden?permission=files:read');
    await router.isReady();

    expect(router.currentRoute.value.name).toBe('Forbidden');
    expect(router.currentRoute.value.path).toBe('/forbidden');
    expect(router.currentRoute.value.query.permission).toBe('files:read');
    expect(router.currentRoute.value.matched).toHaveLength(1);
  });
});
