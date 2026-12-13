import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

const checkAuthMock = vi.fn();
const canMock = vi.fn();
const clearPermissionsMock = vi.fn();
const prefetchTurnstileConfigMock = vi.fn();
const isAuthenticated = ref(false);
const currentUser = ref<Record<string, unknown> | null>(null);
const canAccessAdmin = ref(true);
const canAccessSales = ref(true);

vi.mock('nprogress', () => ({
  default: {
    configure: vi.fn(),
    start: vi.fn(),
    done: vi.fn(),
  },
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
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

vi.mock('@/utils/turnstile', () => ({
  prefetchTurnstileConfig: prefetchTurnstileConfigMock,
}));

describe('router auth guard', () => {
  beforeEach(() => {
    vi.resetModules();
    window.scrollTo = vi.fn();
    checkAuthMock.mockReset().mockResolvedValue(false);
    canMock.mockReset().mockResolvedValue(true);
    clearPermissionsMock.mockReset();
    prefetchTurnstileConfigMock.mockReset().mockResolvedValue(null);
    isAuthenticated.value = false;
    currentUser.value = null;
    canAccessAdmin.value = true;
    canAccessSales.value = true;
  });

  it('skips checkAuth completely on public gallery and space share routes', async () => {
    const { default: router } = await import('@/router/index');

    await router.push('/gallery/pub-token-1');
    await router.isReady();
    expect(router.currentRoute.value.name).toBe('Gallery');

    await router.push('/space/space-token-1');
    expect(router.currentRoute.value.name).toBe('Space');

    expect(checkAuthMock).not.toHaveBeenCalled();
  });

  it('redirects unauthenticated sales portal routes to unified /login with redirect query', async () => {
    checkAuthMock.mockResolvedValue(false);
    const { default: router } = await import('@/router/index');

    await router.push('/sales/orders');
    await router.isReady();

    expect(router.currentRoute.value.name).toBe('Login');
    expect(router.currentRoute.value.query.redirect).toBe('/sales/orders');
    expect(clearPermissionsMock).toHaveBeenCalledTimes(1);
    expect(checkAuthMock).toHaveBeenCalledTimes(1);
  });

  it('allows authenticated sales users into /sales routes and diverts non-sales users back to admin', async () => {
    isAuthenticated.value = true;
    currentUser.value = { id: 'u-sales', role: 'sales' };
    canAccessSales.value = true;
    canAccessAdmin.value = true;
    const { default: router } = await import('@/router/index');

    await router.push('/sales');
    await router.isReady();
    expect(router.currentRoute.value.name).toBe('SalesCatalog');

    await router.push('/sales/orders');
    expect(router.currentRoute.value.name).toBe('SalesList');

    canAccessSales.value = false;
    await router.push('/sales/stats');
    expect(router.currentRoute.value.path).toBe('/admin/dashboard');
  });

  it('calls checkAuth once on RootNotFound (no duplicate beforeEnter check) and redirects guest to login', async () => {
    checkAuthMock.mockResolvedValue(false);
    const { default: router } = await import('@/router/index');

    await router.push('/unknown-path-xyz');
    await router.isReady();

    expect(router.currentRoute.value.name).toBe('Login');
    // RootNotFound 1 次 + 重定向到 /login (guest) 1 次；此前 RootNotFound 自身会调 2 次（beforeEach + beforeEnter）
    const rootNotFoundRoute = router.getRoutes().find((r) => r.name === 'RootNotFound');
    expect(rootNotFoundRoute?.beforeEnter).toBeUndefined();
  });

  it('renders RootNotFound for authenticated users with single checkAuth', async () => {
    checkAuthMock.mockImplementation(async () => {
      isAuthenticated.value = true;
      return true;
    });
    const { default: router } = await import('@/router/index');

    await router.push('/unknown-auth-path');
    await router.isReady();

    expect(router.currentRoute.value.name).toBe('RootNotFound');
    expect(checkAuthMock).toHaveBeenCalledTimes(1);
  });

  it('redirects unauthenticated admin route access to login and clears permissions', async () => {
    checkAuthMock.mockResolvedValue(false);
    const { default: router } = await import('@/router/index');

    await router.push('/admin/orders');
    await router.isReady();

    expect(router.currentRoute.value.name).toBe('Login');
    expect(router.currentRoute.value.query.redirect).toBe('/admin/orders');
    expect(clearPermissionsMock).toHaveBeenCalledTimes(1);
    expect(prefetchTurnstileConfigMock).toHaveBeenCalledTimes(1);
    expect(checkAuthMock).toHaveBeenCalledTimes(1);
  });

  it('does not block /login rendering on checkAuth, prefetches turnstile, and redirects in background if already authenticated', async () => {
    let resolveAuth: (authed: boolean) => void = () => {};
    checkAuthMock.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveAuth = resolve;
        })
    );
    const { default: router } = await import('@/router/index');

    await router.push('/login');
    await router.isReady();

    expect(router.currentRoute.value.name).toBe('Login');
    expect(prefetchTurnstileConfigMock).toHaveBeenCalledTimes(1);
    expect(prefetchTurnstileConfigMock).toHaveBeenCalledWith({ scope: 'login' });
    expect(checkAuthMock).toHaveBeenCalledTimes(1);

    isAuthenticated.value = true;
    resolveAuth(true);
    await vi.waitFor(() => {
      expect(router.currentRoute.value.path).toBe('/admin/dashboard');
    });
  });

  it('redirects authenticated user from / to /admin/dashboard even when checkAuth resolves before Login chunk finishes loading', async () => {
    checkAuthMock.mockImplementation(async () => {
      isAuthenticated.value = true;
      return true;
    });
    const { default: router } = await import('@/router/index');

    await router.push('/');
    await router.isReady();

    await vi.waitFor(() => {
      expect(router.currentRoute.value.path).toBe('/admin/dashboard');
    });
    expect(checkAuthMock).toHaveBeenCalledTimes(1);
  });

  it('does not hijack navigation if user navigates away from /login before background checkAuth resolves', async () => {
    let resolveAuth: (authed: boolean) => void = () => {};
    checkAuthMock.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveAuth = resolve;
        })
    );
    const { default: router } = await import('@/router/index');

    await router.push('/login');
    await router.isReady();
    expect(router.currentRoute.value.name).toBe('Login');

    await router.push('/gallery/pub-token-2');
    expect(router.currentRoute.value.name).toBe('Gallery');

    isAuthenticated.value = true;
    resolveAuth(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(router.currentRoute.value.name).toBe('Gallery');
  });
});
