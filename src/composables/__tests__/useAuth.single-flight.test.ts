import { describe, it, expect, vi, beforeEach } from 'vitest';

describe('useAuth Single-Flight 401 refresh lock & unified identity', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it('serializes 5 concurrent 401 requests into a single POST /api/v1/auth/refresh call and replays all 5', async () => {
    let refreshCount = 0;
    let refreshed = false;

    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/v1/auth/refresh') {
        refreshCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        refreshed = true;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              user: { id: 'u1', name: 'Admin', role: 'admin' },
              capabilities: {
                canAccessAdmin: true,
                canAccessSales: true,
                hasSalesRole: false,
                isGlobalAdmin: true,
                isGlobalManager: false,
                isStoreManager: false,
                canViewCost: true,
              },
              defaultHome: '/admin/dashboard',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (!refreshed) {
        return new Response(JSON.stringify({ success: false, error: 'Expired' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(JSON.stringify({ success: true, url }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    vi.stubGlobal('fetch', fetchMock);
    const { useAuth } = await import('../useAuth');
    const auth = useAuth();
    auth.isAuthenticated.value = true;

    const urls = [
      '/api/manage/orders',
      '/api/manage/members',
      '/api/manage/stores',
      '/api/manage/stats',
      '/api/manage/products',
    ];
    const results = await Promise.all(
      urls.map((url) => auth.authFetchJson<{ success: boolean; url: string }>(url))
    );

    expect(refreshCount).toBe(1);
    expect(results.map((r) => r.url)).toEqual(urls);
    expect(auth.isAuthenticated.value).toBe(true);
    expect(auth.canAccessAdmin.value).toBe(true);
    expect(auth.canAccessSales.value).toBe(true);
  });

  it('recovers checkAuth() via Single-Flight refresh when /me returns 401', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/v1/auth/me') {
        return new Response(JSON.stringify({ success: false, error: 'Expired' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/v1/auth/refresh') {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              user: { id: 'u2', name: 'Sales1', role: 'sales' },
              capabilities: {
                canAccessAdmin: false,
                canAccessSales: true,
                hasSalesRole: true,
                isGlobalAdmin: false,
                isGlobalManager: false,
                isStoreManager: false,
                canViewCost: false,
              },
              defaultHome: '/sales',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);
    const { useAuth } = await import('../useAuth');
    const auth = useAuth();

    await expect(auth.checkAuth()).resolves.toBe(true);
    expect(auth.isAuthenticated.value).toBe(true);
    expect(auth.defaultHome.value).toBe('/sales');
    expect(auth.canAccessAdmin.value).toBe(false);
    expect(auth.canAccessSales.value).toBe(true);
  });

  it('marks mustChangePassword when server responds with 403 PASSWORD_CHANGE_REQUIRED', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          success: false,
          code: 'PASSWORD_CHANGE_REQUIRED',
          error: '请先修改密码',
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      );
    });

    vi.stubGlobal('fetch', fetchMock);
    const { useAuth } = await import('../useAuth');
    const auth = useAuth();
    auth.hydrateAuthFromLogin({ id: 'u3', name: 'NewStaff', role: 'sales' });
    expect(auth.mustChangePassword.value).toBe(false);

    await expect(auth.authFetch('/api/manage/members')).rejects.toMatchObject({ status: 403 });
    expect(auth.mustChangePassword.value).toBe(true);
  });
});
