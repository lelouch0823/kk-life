import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useAuth } from '../useAuth';
import { registerSessionCleanup } from '@/utils/session-cleanup';

describe('useAuth Composable Full Coverage', () => {
  const { isAuthenticated, currentUser, isLoading } = useAuth();

  beforeEach(() => {
    isAuthenticated.value = false;
    currentUser.value = null;
    isLoading.value = true;
    vi.restoreAllMocks();
    vi.stubGlobal('location', { pathname: '/some-page', href: '' });
  });

  it('checkAuth should handle AbortError', async () => {
    const err = new Error('Abort');
    err.name = 'AbortError';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(err));

    const { checkAuth } = useAuth();
    const result = await checkAuth();
    expect(result).toBe(false);
    expect(isAuthenticated.value).toBe(false);
  });

  it('checkAuth should handle generic Error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Crash')));
    const { checkAuth } = useAuth();
    const result = await checkAuth();
    expect(result).toBe(false);
  });

  it('checkAuth resolves and resets isLoading when the request hangs until timeout', async () => {
    vi.useFakeTimers();
    // 模拟一个永不 resolve 的请求，仅在 abort signal 触发时 reject
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url, options = {}) =>
          new Promise((_resolve, reject) => {
            options.signal?.addEventListener('abort', () => {
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            });
          })
      )
    );

    const { checkAuth } = useAuth();
    const pending = checkAuth();
    expect(isLoading.value).toBe(true);

    // http-core 默认 30s 超时触发中止，守卫不再被永久阻塞
    await vi.advanceTimersByTimeAsync(30000);
    await expect(pending).resolves.toBe(false);
    expect(isLoading.value).toBe(false);
    expect(isAuthenticated.value).toBe(false);

    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('checkAuth treats a non-2xx response as unauthenticated', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        json: vi.fn().mockResolvedValue({}),
      })
    );
    isAuthenticated.value = true;
    const { checkAuth } = useAuth();
    await expect(checkAuth()).resolves.toBe(false);
    expect(isAuthenticated.value).toBe(false);
    expect(currentUser.value).toBe(null);
  });

  it('authFetch should handle 401 and reset state', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        status: 401,
        ok: false,
        statusText: 'Unauthorized',
        json: vi.fn().mockResolvedValue({}),
      })
    );
    isAuthenticated.value = true;
    const { authFetch } = useAuth();
    await expect(authFetch('https://api.test')).rejects.toMatchObject({ status: 401 });
    expect(isAuthenticated.value).toBe(false);
  });

  it('authFetch should handle AbortError and rethrow', async () => {
    const err = new Error('Abort');
    err.name = 'AbortError';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(err));
    const { authFetch } = useAuth();
    await expect(authFetch('https://api.test')).rejects.toThrow('Abort');
  });

  it('logout should use new signal and handle catch', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Logout fail')));
    const { logout } = useAuth();
    await logout();
    expect(isAuthenticated.value).toBe(false);
  });

  it('authFetch keeps credentials include and resets auth state on 401', async () => {
    vi.resetModules();
    const requestMock = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('Unauthorized'), { status: 401 }));
    vi.doMock('@/utils/http-core', async (importOriginal) => {
      const actual = await importOriginal();
      return { ...actual, request: requestMock };
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        status: 401,
        ok: false,
        statusText: 'Unauthorized',
        json: vi.fn().mockResolvedValue({}),
      })
    );

    const { useAuth: isolatedUseAuth } = await import('../useAuth');
    const auth = isolatedUseAuth();
    auth.isAuthenticated.value = true;
    auth.currentUser.value = { id: 1 };

    await expect(auth.authFetch('/api/protected', { method: 'POST' })).rejects.toMatchObject({
      status: 401,
    });

    expect(requestMock).toHaveBeenCalledWith(
      '/api/protected',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
      })
    );
    expect(auth.isAuthenticated.value).toBe(false);
    expect(auth.currentUser.value).toBe(null);
  });

  it('authFetch merges caller and logout abort signals while preserving timeout options', async () => {
    vi.resetModules();
    let capturedOptions;
    const requestMock = vi.fn((url, options) => {
      if (url === '/api/v1/auth/logout') {
        return Promise.resolve({ ok: true, json: vi.fn().mockResolvedValue({ success: true }) });
      }
      capturedOptions = options;
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          const err = new Error('Abort');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    vi.doMock('@/utils/http-core', async (importOriginal) => {
      const actual = await importOriginal();
      return { ...actual, request: requestMock };
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({ success: true }),
      })
    );

    const { useAuth: isolatedUseAuth } = await import('../useAuth');
    const auth = isolatedUseAuth();
    const caller = new AbortController();
    const pending = auth.authFetch('/api/protected', {
      signal: caller.signal,
      timeout: 123,
    });

    await Promise.resolve();

    expect(capturedOptions.timeout).toBe(123);
    expect(capturedOptions.signal).not.toBe(caller.signal);
    expect(capturedOptions.signal.aborted).toBe(false);

    await auth.logout();

    expect(capturedOptions.signal.aborted).toBe(true);
    await expect(pending).rejects.toThrow('Abort');
  });

  it('authFetch preserves Headers instances and tuple headers without dropping keys', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ success: true }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const { authFetch } = useAuth();
    const customHeaders = new Headers({
      'Idempotency-Key': 'idem-explicit-123',
      'X-Trace': 'trace-abc',
    });

    await authFetch('/api/manage/orders', {
      method: 'POST',
      headers: customHeaders,
    });

    const sentHeaders = new Headers(fetchMock.mock.calls[0][1].headers);
    expect(sentHeaders.get('Idempotency-Key')).toBe('idem-explicit-123');
    expect(sentHeaders.get('X-Trace')).toBe('trace-abc');
  });

  it('runs registered session cleanup handlers and clears drafts on 401 and logout', async () => {
    const cleanupSpy = vi.fn();
    const unregister = registerSessionCleanup(cleanupSpy);

    const storageMap = {
      'kk-draft:order-admin': JSON.stringify({ version: 1, timestamp: 1, data: { name: 'a' } }),
      'kk-recent-views': JSON.stringify([{ type: 'order', id: '1', title: 'O1', timestamp: 1 }]),
      'ai-chat-messages-v2': JSON.stringify([{ role: 'assistant', content: 'secret', html: '<p>secret</p>' }]),
      'kk-theme': 'dark',
    };
    vi.spyOn(window, 'localStorage', 'get').mockReturnValue({
      getItem: (k) => storageMap[k] ?? null,
      setItem: (k, v) => {
        storageMap[k] = v;
      },
      removeItem: (k) => {
        delete storageMap[k];
      },
      clear: () => {},
      get length() {
        return Object.keys(storageMap).length;
      },
      key: (i) => Object.keys(storageMap)[i] ?? null,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        json: vi.fn().mockResolvedValue({ error: 'Expired' }),
      })
    );

    const { authFetch, logout, hydrateAuthFromLogin } = useAuth();
    isAuthenticated.value = true;

    await expect(authFetch('/api/manage/orders')).rejects.toMatchObject({ status: 401 });
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
    expect(storageMap['kk-draft:order-admin']).toBeUndefined();
    expect(storageMap['kk-recent-views']).toBeUndefined();
    expect(storageMap['ai-chat-messages-v2']).toBeUndefined();
    expect(storageMap['kk-theme']).toBe('dark');

    storageMap['kk-draft:purchase-order-create'] = '{"version":1}';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ success: true }),
      })
    );

    await logout();
    expect(cleanupSpy).toHaveBeenCalledTimes(2);
    expect(storageMap['kk-draft:purchase-order-create']).toBeUndefined();

    // 切换不同用户登录时触发会话清理并清空持久化草稿与 AI 对话历史
    hydrateAuthFromLogin({ id: 'u-1', name: 'User A' });
    storageMap['ai-chat-messages-v2'] = '[{"role":"user"}]';
    hydrateAuthFromLogin({ id: 'u-2', name: 'User B' });
    expect(cleanupSpy).toHaveBeenCalledTimes(4);
    expect(storageMap['ai-chat-messages-v2']).toBeUndefined();
    unregister();
  });
});
