import { beforeEach, describe, expect, it, vi } from 'vitest';

const requestMock = vi.fn();

vi.mock('@/utils/http-core', () => ({
  request: (...args) => requestMock(...args),
}));

import { useAuth } from '../useAuth';
import { useRequestAdapters } from '../useRequestAdapters';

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

  it('sales adapter injects bearer/token header via Headers without forcing admin credentials', async () => {
    const { requestSales } = useRequestAdapters();

    const customHeaders = new Headers({ 'X-Sales-Client': 'web' });
    await requestSales('/api/v1/sales/orders', {
      token: 'sales-token',
      method: 'GET',
      headers: customHeaders,
    });

    expect(requestMock).toHaveBeenCalledWith(
      '/api/v1/sales/orders',
      expect.objectContaining({
        method: 'GET',
      })
    );
    const sentHeaders = new Headers(requestMock.mock.calls[0][1].headers);
    expect(sentHeaders.get('Authorization')).toBe('Bearer sales-token');
    expect(sentHeaders.get('X-Sales-Client')).toBe('web');
    expect(requestMock.mock.calls[0][1].credentials).toBeUndefined();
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
