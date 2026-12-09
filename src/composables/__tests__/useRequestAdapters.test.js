import { beforeEach, describe, expect, it, vi } from 'vitest';

const requestMock = vi.fn();

vi.mock('@/utils/http-core', () => ({
  request: (...args) => requestMock(...args),
}));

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

  it('sales adapter runs single-flight refresh on 401 and retries original request once', async () => {
    const { requestSales } = useRequestAdapters();
    const expiredSpy = vi.fn();
    const unsubscribe = onSalesSessionExpired(expiredSpy);

    const unauthorizedError = Object.assign(new Error('Unauthorized'), { status: 401 });
    requestMock
      .mockRejectedValueOnce(unauthorizedError)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: { id: 'sp-1' } }),
      })
      .mockResolvedValueOnce({ ok: true, retried: true });

    const res = await requestSales('/api/sales/products', { method: 'GET' });
    expect(res).toEqual({ ok: true, retried: true });
    expect(requestMock).toHaveBeenNthCalledWith(
      2,
      '/api/sales/auth/refresh',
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
