import { beforeEach, describe, expect, it, vi } from 'vitest';
import { API } from '@/utils/constants';
import { useSalesFavorites } from '../useSalesFavorites';

const mocks = vi.hoisted(() => ({
  requestSales: vi.fn(),
}));

vi.mock('@/composables/useRequestAdapters', () => ({
  useRequestAdapters: () => ({
    requestSales: mocks.requestSales,
  }),
}));

function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

describe('useSalesFavorites', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const fav = useSalesFavorites();
    fav.setSalespersonScope(null);
  });

  it('loads summary on salesperson scope change', async () => {
    mocks.requestSales.mockResolvedValueOnce(
      jsonResponse({
        success: true,
        data: {
          totalCount: 2,
          productIds: ['p-1', 'p-2'],
        },
      })
    );

    const fav = useSalesFavorites();
    fav.setSalespersonScope('sp-1');
    await vi.waitFor(() => {
      expect(fav.initialized.value).toBe(true);
    });

    expect(mocks.requestSales).toHaveBeenCalledWith(API.SALES_FAVORITES_SUMMARY, {
      method: 'GET',
      credentials: 'include',
    });
    expect(fav.totalCount.value).toBe(2);
    expect(fav.isFavorited('p-1')).toBe(true);
    expect(fav.isFavorited('p-9')).toBe(false);
  });

  it('optimistically toggles favorite and rolls back on server failure', async () => {
    mocks.requestSales.mockResolvedValueOnce(
      jsonResponse({
        success: true,
        data: { totalCount: 0, productIds: [] },
      })
    );

    const fav = useSalesFavorites();
    fav.setSalespersonScope('sp-1');
    await vi.waitFor(() => expect(fav.initialized.value).toBe(true));

    mocks.requestSales.mockResolvedValueOnce(
      jsonResponse(
        {
          success: true,
          data: { favoriteId: 'fav-1', productId: 'p-1', created: true, createdAt: 100 },
        },
        201
      )
    );

    const addRes = await fav.toggleFavorite({ id: 'p-1', name: '茶壶' });
    expect(addRes).toEqual({ ok: true, favorited: true });
    expect(fav.isFavorited('p-1')).toBe(true);
    expect(fav.totalCount.value).toBe(1);

    mocks.requestSales.mockResolvedValueOnce(
      jsonResponse({ success: false, error: '网络异常' }, 500)
    );
    const failRemove = await fav.toggleFavorite({ id: 'p-1', name: '茶壶' });
    expect(failRemove.ok).toBe(false);
    expect(fav.isFavorited('p-1')).toBe(true);
    expect(fav.totalCount.value).toBe(1);
  });
});
