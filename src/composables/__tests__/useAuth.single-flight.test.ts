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

  it('deduplicates concurrent checkAuth() calls into a single /api/v1/auth/me request', async () => {
    let meCalls = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/v1/auth/me') {
        meCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
        return new Response(
          JSON.stringify({
            success: true,
            data: { user: { id: 'u-single', name: 'Admin', role: 'admin' } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);
    const { useAuth } = await import('../useAuth');
    const auth = useAuth();

    const results = await Promise.all([auth.checkAuth(), auth.checkAuth(), auth.checkAuth()]);
    expect(results).toEqual([true, true, true]);
    expect(meCalls).toBe(1);
  });

  it('reuses the exact same Idempotency-Key across 401 refresh replay on mutation requests', async () => {
    let refreshed = false;
    const seenKeys: string[] = [];

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/v1/auth/refresh') {
        refreshed = true;
        return new Response(
          JSON.stringify({
            success: true,
            data: { user: { id: 'u1', name: 'Admin', role: 'admin' } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      const headers = new Headers(init?.headers);
      seenKeys.push(headers.get('Idempotency-Key') || '');
      if (!refreshed) {
        return new Response(JSON.stringify({ success: false, error: 'Expired' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    vi.stubGlobal('fetch', fetchMock);
    const { useAuth } = await import('../useAuth');
    const auth = useAuth();
    auth.hydrateAuthFromLogin({ id: 'u1', name: 'Admin', role: 'admin' });

    await auth.authFetch('/api/manage/orders', {
      method: 'POST',
      body: JSON.stringify({ name: 'Bag' }),
    });

    expect(seenKeys).toHaveLength(2);
    expect(seenKeys[0]).toMatch(/^idem-/);
    expect(seenKeys[1]).toBe(seenKeys[0]);
  });

  it('blocks stale 401 replay and protects new session when authEpoch advances via account switch', async () => {
    let resolveRefresh: (res: Response) => void = () => {};
    let replayedOrderCalls = 0;

    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/manage/orders') {
        replayedOrderCalls += 1;
        return new Response(JSON.stringify({ success: false, error: 'Expired' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/v1/auth/refresh') {
        return new Promise<Response>((resolve) => {
          resolveRefresh = resolve;
        });
      }
      return new Response('{}', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);
    const { useAuth } = await import('../useAuth');
    const auth = useAuth();
    auth.hydrateAuthFromLogin({ id: 'old-user', name: 'Old', role: 'admin' });

    const staleReq = auth.authFetch('/api/manage/orders', { method: 'POST' });
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/v1/auth/refresh', expect.anything());
    });

    // 在刷新完成前切换为新账号（递进 authEpoch 并中止旧会话 signal）
    auth.hydrateAuthFromLogin({ id: 'new-user', name: 'New', role: 'admin' });

    resolveRefresh(
      new Response(JSON.stringify({ success: false, error: 'Invalid' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(staleReq).rejects.toBeTruthy();
    // 绝不重放旧写请求，且绝不清空新账号的认证状态
    expect(replayedOrderCalls).toBe(1);
    expect(auth.isAuthenticated.value).toBe(true);
    expect(auth.currentUser.value?.id).toBe('new-user');
  });

  it('notifies onSessionInvalidated on terminal 401 and returns { ok: false } when logout fails remotely', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(JSON.stringify({ success: false, error: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    vi.stubGlobal('fetch', fetchMock);
    const { useAuth } = await import('../useAuth');
    const auth = useAuth();
    auth.hydrateAuthFromLogin({ id: 'u1', name: 'Admin', role: 'admin' });

    const invalidatedSpy = vi.fn();
    const unsub = auth.onSessionInvalidated(invalidatedSpy);

    await expect(auth.authFetch('/api/manage/orders')).rejects.toMatchObject({ status: 401 });
    expect(invalidatedSpy).toHaveBeenCalledWith('expired');
    expect(auth.isAuthenticated.value).toBe(false);
    unsub();

    // 登出接口网络报错时，仍应清理本地状态但如实返回 { ok: false }
    auth.hydrateAuthFromLogin({ id: 'u1', name: 'Admin', role: 'admin' });
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    const logoutResult = await auth.logout();
    expect(logoutResult.ok).toBe(false);
    expect(auth.isAuthenticated.value).toBe(false);
  });

  it('throws AbortError without logging out when a single caller aborts during a successful 401 refresh', async () => {
    let resolveRefresh: (res: Response) => void = () => {};
    let orderRequestCount = 0;

    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/manage/orders') {
        orderRequestCount += 1;
        return new Response(JSON.stringify({ success: false, error: 'Expired' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/v1/auth/refresh') {
        return new Promise<Response>((resolve) => {
          resolveRefresh = resolve;
        });
      }
      return new Response('{}', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);
    const { useAuth } = await import('../useAuth');
    const auth = useAuth();
    auth.hydrateAuthFromLogin({ id: 'u-live', name: 'LiveAdmin', role: 'admin' });

    const invalidatedSpy = vi.fn();
    const unsub = auth.onSessionInvalidated(invalidatedSpy);
    const callerController = new AbortController();

    const pending = auth.authFetch('/api/manage/orders', { signal: callerController.signal });
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/v1/auth/refresh', expect.anything());
    });

    // 单个组件卸载取消该请求，但后台 refresh 实际成功
    callerController.abort();
    resolveRefresh(
      new Response(
        JSON.stringify({
          success: true,
          data: { user: { id: 'u-live', name: 'LiveAdmin', role: 'admin' } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(orderRequestCount).toBe(1);
    expect(auth.isAuthenticated.value).toBe(true);
    expect(invalidatedSpy).not.toHaveBeenCalled();
    unsub();
  });

  it('recovers without logging out when refresh returns 409 CONCURRENT_REFRESH and replays request (B-P1-8)', async () => {
    vi.useFakeTimers();
    const postedMessages: unknown[] = [];
    const bcListeners: Array<(event: MessageEvent) => void> = [];

    class MockBroadcastChannel {
      name: string;
      constructor(name: string) {
        this.name = name;
      }
      postMessage(msg: unknown) {
        postedMessages.push(msg);
      }
      addEventListener(_type: string, cb: (event: MessageEvent) => void) {
        bcListeners.push(cb);
      }
      close() {}
    }

    vi.stubGlobal('BroadcastChannel', MockBroadcastChannel);

    let orderCalls = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/v1/auth/refresh') {
        return new Response(
          JSON.stringify({
            success: false,
            code: 'CONCURRENT_REFRESH',
            retryable: true,
            error: '会话正在刷新中，请稍后重试',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === '/api/manage/orders') {
        orderCalls += 1;
        if (orderCalls === 1) {
          return new Response(JSON.stringify({ success: false, error: 'Expired' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ success: true, data: [{ id: 'o-1' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);
    const { useAuth } = await import('../useAuth');
    const auth = useAuth();
    auth.hydrateAuthFromLogin({ id: 'u-tab-b', name: 'TabB', role: 'admin' });

    const invalidatedSpy = vi.fn();
    const unsub = auth.onSessionInvalidated(invalidatedSpy);

    const pending = auth.authFetchJson<{ success: boolean; data: Array<{ id: string }> }>(
      '/api/manage/orders'
    );

    // 推进 jitter 延迟窗口（150~250ms），不踢登出并用新 Cookie 重试原请求
    await vi.advanceTimersByTimeAsync(260);
    const res = await pending;

    expect(res).toEqual({ success: true, data: [{ id: 'o-1' }] });
    expect(orderCalls).toBe(2);
    expect(auth.isAuthenticated.value).toBe(true);
    expect(auth.currentUser.value?.id).toBe('u-tab-b');
    expect(invalidatedSpy).not.toHaveBeenCalled();
    expect(
      postedMessages.some(
        (m) =>
          typeof m === 'object' &&
          m !== null &&
          (m as { type?: string }).type === 'session-refreshed'
      )
    ).toBe(true);

    unsub();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('recovers on 409 retryable:true and wakes early on cross-tab session-refreshed broadcast (B-P1-8)', async () => {
    vi.useFakeTimers();
    const bcListeners: Array<(event: MessageEvent) => void> = [];

    class MockBroadcastChannel {
      postMessage() {}
      addEventListener(_type: string, cb: (event: MessageEvent) => void) {
        bcListeners.push(cb);
      }
      close() {}
    }

    vi.stubGlobal('BroadcastChannel', MockBroadcastChannel);

    let meCalls = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/v1/auth/me') {
        meCalls += 1;
        if (meCalls === 1) {
          return new Response(JSON.stringify({ success: false, error: 'Expired' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            success: true,
            data: { user: { id: 'u-peer', name: 'PeerUser', role: 'admin' } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === '/api/v1/auth/refresh') {
        return new Response(
          JSON.stringify({
            success: false,
            retryable: true,
            error: 'Concurrent refresh in progress',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);
    const { useAuth } = await import('../useAuth');
    const auth = useAuth();

    const pending = auth.checkAuth();
    // 等待 /me -> 401 与 /refresh -> 409 进入抖动等待
    await vi.advanceTimersByTimeAsync(10);

    // 模拟胜出标签页发出跨标签 session-refreshed 广播，立即提前唤醒，无需等满 250ms
    for (const listener of bcListeners) {
      listener({
        data: {
          type: 'session-refreshed',
          sender: 'winning-tab',
          userId: 'u-peer',
          ts: Date.now(),
        },
      } as MessageEvent);
    }

    await expect(pending).resolves.toBe(true);
    expect(meCalls).toBe(2);
    expect(auth.isAuthenticated.value).toBe(true);
    expect(auth.currentUser.value?.id).toBe('u-peer');

    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('still clears session on non-retryable 409 refresh failure', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/v1/auth/refresh') {
        return new Response(
          JSON.stringify({
            success: false,
            code: 'SESSION_CONFLICT',
            error: 'Conflict',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ success: false, error: 'Expired' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    vi.stubGlobal('fetch', fetchMock);
    const { useAuth } = await import('../useAuth');
    const auth = useAuth();
    auth.hydrateAuthFromLogin({ id: 'u-conflict', name: 'Admin', role: 'admin' });

    const invalidatedSpy = vi.fn();
    const unsub = auth.onSessionInvalidated(invalidatedSpy);

    await expect(auth.authFetch('/api/manage/orders')).rejects.toMatchObject({ status: 401 });
    expect(auth.isAuthenticated.value).toBe(false);
    expect(invalidatedSpy).toHaveBeenCalledWith('expired');
    unsub();
  });
});
