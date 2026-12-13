import { beforeEach, describe, expect, it, vi } from 'vitest';
import { API } from '@/utils/constants';
import { runSessionCleanup } from '@/utils/session-cleanup';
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

  it('clears state on session cleanup and prevents stale toggle rollback from polluting a new scope', async () => {
    mocks.requestSales.mockResolvedValueOnce(
      jsonResponse({
        success: true,
        data: { totalCount: 1, productIds: ['p-old'] },
      })
    );
    const fav = useSalesFavorites();
    fav.setSalespersonScope('sp-a');
    await vi.waitFor(() => expect(fav.initialized.value).toBe(true));

    let rejectToggle!: (err: Error) => void;
    mocks.requestSales.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectToggle = reject;
        })
    );
    const pendingToggle = fav.toggleFavorite({ id: 'p-old', name: '旧商品' });

    // 切到另一位销售员（清空旧态并加载新收藏）
    mocks.requestSales.mockResolvedValueOnce(
      jsonResponse({
        success: true,
        data: { totalCount: 0, productIds: [] },
      })
    );
    fav.setSalespersonScope('sp-b');
    await vi.waitFor(() => expect(fav.initialized.value).toBe(true));

    rejectToggle(new Error('stale failure'));
    await pendingToggle;
    expect(fav.isFavorited('p-old')).toBe(false);
    expect(fav.totalCount.value).toBe(0);

    runSessionCleanup();
    expect(fav.initialized.value).toBe(false);
    expect(fav.totalCount.value).toBe(0);
  });
});
