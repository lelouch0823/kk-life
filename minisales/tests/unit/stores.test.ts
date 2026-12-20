import { beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_KEYS } from '../../miniprogram/config/api';
import {
  addToPreorderBag,
  batchApplyToPreorderBag,
  clearPreorderBagMemory,
  getPreorderBagState,
  MAX_PREORDER_BAG_ITEMS,
  removeBagItemWithUndo,
  setPreorderBagScope,
  undoRemoveBagItem,
} from '../../miniprogram/stores/preorder-bag';
import {
  clearFavoritesState,
  getFavoritesState,
  isProductFavorited,
  setFavoritesScope,
  toggleProductFavorite,
} from '../../miniprogram/stores/favorites';
import { resetWxMockStorage } from '../setup/wx';

describe('Account-scoped stores (PreorderBag & Favorites)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetWxMockStorage();
    clearPreorderBagMemory();
    clearFavoritesState();
  });

  it('isolates preorder bag items strictly per salespersonId and supports undo + currency totals', () => {
    setPreorderBagScope('sp-A');
    const r1 = addToPreorderBag({
      productId: 'p1',
      variantId: 'v1',
      name: '羊绒大衣',
      price: 2000,
      currency: 'CNY',
      quantity: 2,
    });
    expect(r1.ok).toBe(true);
    expect(getPreorderBagState().totalQuantity).toBe(2);
    expect(getPreorderBagState().currencySummaries[0]?.formatted).toBe('¥4,000');

    // 切换账号后完全隔离
    setPreorderBagScope('sp-B');
    expect(getPreorderBagState().items).toHaveLength(0);

    // 切回 sp-A 自动恢复
    setPreorderBagScope('sp-A');
    expect(getPreorderBagState().items).toHaveLength(1);

    // 删除 + 撤销
    removeBagItemWithUndo('p1:v1');
    expect(getPreorderBagState().items).toHaveLength(0);
    expect(getPreorderBagState().undoItem?.key).toBe('p1:v1');
    undoRemoveBagItem();
    expect(getPreorderBagState().items).toHaveLength(1);

    // 超过 50 款上限阻断
    const bulk = Array.from({ length: MAX_PREORDER_BAG_ITEMS + 2 }, (_, idx) => ({
      productId: `px-${idx}`,
      variantId: `vx-${idx}`,
      name: `商品 ${idx}`,
      quantity: 1,
    }));
    const batchRes = batchApplyToPreorderBag(bulk, 'replace');
    expect(batchRes.addedCount).toBe(MAX_PREORDER_BAG_ITEMS);
    expect(batchRes.skippedCount).toBe(2);
  });

  it('performs optimistic favorite toggle and rolls back on server failure', async () => {
    vi.mocked(wx.request).mockImplementation((opts) => {
      if (opts.url.includes('/favorites/summary')) {
        opts.success?.({
          statusCode: 200,
          data: { success: true, data: { totalCount: 1, productIds: ['p-init'] } },
          header: {},
          cookies: [],
          profile: {} as WechatMiniprogram.RequestProfile,
          errMsg: 'request:ok',
        });
      } else {
        opts.success?.({
          statusCode: 500,
          data: { success: false, error: '服务端繁忙' },
          header: {},
          cookies: [],
          profile: {} as WechatMiniprogram.RequestProfile,
          errMsg: 'request:ok',
        });
      }
      return {} as WechatMiniprogram.RequestTask;
    });

    setFavoritesScope('sp-A');
    await new Promise((r) => setTimeout(r, 10));
    expect(isProductFavorited('p-init')).toBe(true);

    const failToggle = await toggleProductFavorite('p-new');
    expect(failToggle.ok).toBe(false);
    expect(isProductFavorited('p-new')).toBe(false);
    expect(getFavoritesState().totalCount).toBe(1);
  });

  it('sanitizes dirty preorder bag storage entries and strips stale media access tokens', () => {
    wx.setStorageSync(`${STORAGE_KEYS.BAG_PREFIX}sp-dirty`, [
      null,
      { productId: '', variantId: 'v-bad' },
      {
        productId: 'p-usd',
        variantId: 'v-usd',
        name: '海外限定茶器',
        price: '1250',
        currency: 'usd',
        quantity: -5,
        imageRaw: 'http://127.0.0.1:8080/file/img-usd?access=expired-old-token',
      },
    ]);

    setPreorderBagScope('sp-dirty');
    const state = getPreorderBagState();
    expect(state.items).toHaveLength(1);
    expect(state.items[0].quantity).toBe(1);
    expect(state.items[0].priceText).toBe('$1,250');
    expect(state.items[0].imageRaw).toBe('http://127.0.0.1:8080/file/img-usd');
  });
});
