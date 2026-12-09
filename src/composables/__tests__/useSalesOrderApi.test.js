import { describe, it, expect, beforeEach, vi } from 'vitest';
import { AppError } from '@/utils/app-error';

const mocks = vi.hoisted(() => ({
  requestSales: vi.fn(),
}));

vi.mock('@/composables/useRequestAdapters', () => ({
  useRequestAdapters: () => ({ requestSales: mocks.requestSales }),
}));

import { useSalesOrderApi } from '@/composables/sales/useSalesOrderApi';

describe('useSalesOrderApi', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('normalizes success and error payload shape via requestSales', async () => {
    const api = useSalesOrderApi();

    mocks.requestSales.mockResolvedValueOnce({
      status: 200,
      json: async () => ({ success: true, data: { items: [] } }),
    });

    const okResult = await api.request('/api/test');
    expect(mocks.requestSales).toHaveBeenCalledWith(
      '/api/test',
      expect.objectContaining({ credentials: 'include' })
    );
    expect(okResult).toEqual({
      ok: true,
      data: { items: [] },
      error: null,
      pagination: null,
      status: 200,
    });

    mocks.requestSales.mockResolvedValueOnce({
      status: 422,
      json: async () => ({ success: false, error: 'invalid payload' }),
    });

    const failResult = await api.request('/api/test');
    expect(failResult).toEqual({
      ok: false,
      data: null,
      error: 'invalid payload',
      status: 422,
    });
  });

  it('preserves AppError HTTP status and error message on non-2xx rejections', async () => {
    const api = useSalesOrderApi();

    mocks.requestSales.mockRejectedValueOnce(
      new AppError('Sales token unauthorized', 401, { error: '销售凭证已过期' })
    );

    const unauthorized = await api.request('/api/sales/token-1/orders');
    expect(unauthorized).toEqual({
      ok: false,
      data: null,
      error: '销售凭证已过期',
      status: 401,
    });

    mocks.requestSales.mockRejectedValueOnce(new Error('Network down'));
    const netErr = await api.request('/api/sales/token-1/orders');
    expect(netErr).toEqual({
      ok: false,
      data: null,
      error: 'Network down',
      status: 0,
    });
  });
});
