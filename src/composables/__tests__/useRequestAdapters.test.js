import { beforeEach, describe, expect, it, vi } from 'vitest';

const requestMock = vi.fn();

vi.mock('@/utils/http-core', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    request: (...args) => requestMock(...args),
  };
});

import { useAuth } from '../useAuth';
import { onSalesSessionExpired, useRequestAdapters } from '../useRequestAdapters';

describe('useRequestAdapters', () => {
  beforeEach(() => {
    requestMock.mockReset().mockResolvedValue({ ok: true });
  });

  it('auth adapter delegates to authFetch with credentials include, 401 cleanup, and Headers preservation', async () => {
    const { isAuthenticated } = useAuth();
    isAuthenticated.value = true;
    const { requestAuth } = useRequestAdapters();

    const customHeaders = new Headers({ 'Idempotency-Key': 'idem-adapter-1' });
    await requestAuth('/api/manage/products', {
      method: 'POST',
      headers: customHeaders,
      timeout: 0,
    });

    expect(requestMock).toHaveBeenCalledWith(
      '/api/manage/products',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        timeout: 0,
      })
    );
    const sentHeaders = new Headers(requestMock.mock.calls[0][1].headers);
    expect(sentHeaders.get('Idempotency-Key')).toBe('idem-adapter-1');

    requestMock.mockRejectedValueOnce(Object.assign(new Error('Unauthorized'), { status: 401 }));
    await expect(requestAuth('/api/manage/products')).rejects.toMatchObject({ status: 401 });
    expect(isAuthenticated.value).toBe(false);
  });

  it('sales adapter uses credentials include, preserves Headers, and supports optional bearer token', async () => {
    const { requestSales } = useRequestAdapters();

    const customHeaders = new Headers({ 'X-Sales-Client': 'web' });
    await requestSales('/api/sales/orders', {
      token: 'sales-token',
      method: 'GET',
      headers: customHeaders,
    });

    expect(requestMock).toHaveBeenCalledWith(
      '/api/sales/orders',
      expect.objectContaining({
        method: 'GET',
        credentials: 'include',
      })
    );
    const sentHeaders = new Headers(requestMock.mock.calls[0][1].headers);
    expect(sentHeaders.get('Authorization')).toBe('Bearer sales-token');
    expect(sentHeaders.get('X-Sales-Client')).toBe('web');
  });

  it('sales adapter converges 401 refresh onto unified /api/v1/auth/refresh and retries once', async () => {
    const { requestSales } = useRequestAdapters();
    const expiredSpy = vi.fn();
    const unsubscribe = onSalesSessionExpired(expiredSpy);

    const unauthorizedError = Object.assign(new Error('Unauthorized'), { status: 401 });
    requestMock
      .mockRejectedValueOnce(unauthorizedError)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            user: { id: 'sp-1', name: 'Sales', role: 'sales' },
            capabilities: { canAccessSales: true, canAccessAdmin: false },
          },
        }),
      })
      .mockResolvedValueOnce({ ok: true, retried: true });

    const res = await requestSales('/api/sales/products', { method: 'GET' });
    expect(res).toEqual({ ok: true, retried: true });
    expect(requestMock).toHaveBeenNthCalledWith(
      2,
      '/api/v1/auth/refresh',
      expect.objectContaining({ method: 'POST', credentials: 'include' })
    );
    expect(expiredSpy).not.toHaveBeenCalled();

    // 当刷新也 401 失败时，触发会话失效事件
    requestMock
      .mockRejectedValueOnce(unauthorizedError)
      .mockRejectedValueOnce(unauthorizedError);

    await expect(requestSales('/api/sales/orders', { method: 'GET' })).rejects.toMatchObject({
      status: 401,
    });
    expect(expiredSpy).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('sales adapter shares single-flight refresh lock with concurrent requestAuth 401 calls', async () => {
    const { requestAuth, requestSales } = useRequestAdapters();
    let refreshCount = 0;
    let refreshed = false;

    requestMock.mockImplementation(async (url) => {
      if (url === '/api/v1/auth/refresh') {
        refreshCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        refreshed = true;
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: { user: { id: 'u-shared', name: 'Dual', role: 'admin' } },
          }),
        };
      }
      if (!refreshed) {
        throw Object.assign(new Error('Unauthorized'), { status: 401 });
      }
      return { ok: true, url };
    });

    const [adminRes, salesRes] = await Promise.all([
      requestAuth('/api/manage/orders'),
      requestSales('/api/sales/orders'),
    ]);

    expect(refreshCount).toBe(1);
    expect(adminRes).toEqual({ ok: true, url: '/api/manage/orders' });
    expect(salesRes).toEqual({ ok: true, url: '/api/sales/orders' });
  });

  it('sales adapter marks mustChangePassword on 403 PASSWORD_CHANGE_REQUIRED and does not logout on 5xx', async () => {
    const auth = useAuth();
    auth.hydrateAuthFromLogin({ id: 'u-sales-1', name: 'Sales', role: 'sales' });
    expect(auth.mustChangePassword.value).toBe(false);

    const { requestSales } = useRequestAdapters();
    const expiredSpy = vi.fn();
    const unsubscribe = onSalesSessionExpired(expiredSpy);

    const serverErr = Object.assign(new Error('Bad Gateway'), { status: 502 });
    requestMock.mockRejectedValueOnce(serverErr);
    await expect(requestSales('/api/sales/orders')).rejects.toMatchObject({ status: 502 });
    expect(auth.isAuthenticated.value).toBe(true);
    expect(expiredSpy).not.toHaveBeenCalled();

    const pwdRequiredErr = Object.assign(new Error('请修改密码'), {
      status: 403,
      data: { code: 'PASSWORD_CHANGE_REQUIRED' },
    });
    requestMock.mockRejectedValueOnce(pwdRequiredErr);
    await expect(requestSales('/api/sales/orders')).rejects.toMatchObject({ status: 403 });
    expect(auth.mustChangePassword.value).toBe(true);
    expect(expiredSpy).not.toHaveBeenCalled();

    unsubscribe();
  });

  it('sales adapter throws AbortError without expiring session when caller aborts during a successful 401 refresh', async () => {
    const auth = useAuth();
    auth.hydrateAuthFromLogin({ id: 'u-sales-live', name: 'Sales', role: 'sales' });
    const { requestSales } = useRequestAdapters();
    const expiredSpy = vi.fn();
    const unsubscribe = onSalesSessionExpired(expiredSpy);

    let resolveRefresh;
    let salesApiCalls = 0;
    requestMock.mockImplementation(async (url) => {
      if (url === '/api/sales/orders') {
        salesApiCalls += 1;
        throw Object.assign(new Error('Unauthorized'), { status: 401 });
      }
      if (url === '/api/v1/auth/refresh') {
        return new Promise((resolve) => {
          resolveRefresh = resolve;
        });
      }
      return { ok: true };
    });

    const callerController = new AbortController();
    const pending = requestSales('/api/sales/orders', { signal: callerController.signal });
    await vi.waitFor(() => {
      expect(requestMock).toHaveBeenCalledWith('/api/v1/auth/refresh', expect.anything());
    });

    callerController.abort();
    resolveRefresh({
      ok: true,
      json: async () => ({
        success: true,
        data: { user: { id: 'u-sales-live', name: 'Sales', role: 'sales' } },
      }),
    });

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(salesApiCalls).toBe(1);
    expect(auth.isAuthenticated.value).toBe(true);
    expect(expiredSpy).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('public adapter does not inject auth credentials', async () => {
    const { requestPublic } = useRequestAdapters();

    await requestPublic('/api/public/health', { method: 'GET' });

    expect(requestMock).toHaveBeenCalledWith(
      '/api/public/health',
      expect.objectContaining({
        method: 'GET',
      })
    );
    expect(requestMock.mock.calls[0][1].credentials).toBeUndefined();
    expect(requestMock.mock.calls[0][1].headers?.Authorization).toBeUndefined();
  });
});
