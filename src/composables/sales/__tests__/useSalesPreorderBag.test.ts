import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runSessionCleanup } from '@/utils/session-cleanup';
import {
  _resetSalesPreorderBagForTest,
  extractVariantSpecFields,
  makePreorderBagKey,
  useSalesPreorderBag,
} from '@/composables/sales/useSalesPreorderBag';

describe('useSalesPreorderBag', () => {
  beforeEach(() => {
    localStorage.clear();
    _resetSalesPreorderBagForTest();
  });

  it('persists and isolates bag items per salesperson scope and supports increment/replace merging', () => {
    const bag = useSalesPreorderBag();
    bag.setSalespersonScope('sp-alpha');

    const added1 = bag.addItem({
      productId: 'p-1',
      variantId: 'v-in',
      productName: '羊绒大衣',
      brand: 'Loro',
      sku: 'SKU-IN-S',
      specLabel: '象牙白 / S',
      color: '象牙白',
      size: 'S',
      availableStock: 12,
      preorderQty: 2,
    });
    expect(added1.ok).toBe(true);
    expect(added1.isNew).toBe(true);
    expect(bag.itemCount.value).toBe(1);
    expect(bag.totalPreorderQty.value).toBe(2);

    // 同一规格再次加入应默认累加额外预订数并更新现货参考
    const addedAgain = bag.addItem({
      productId: 'p-1',
      variantId: 'v-in',
      productName: '羊绒大衣',
      availableStock: 10,
      preorderQty: 3,
    });
    expect(addedAgain.ok).toBe(true);
    expect(addedAgain.isNew).toBe(false);
    expect(bag.getItemQty('p-1', 'v-in')).toBe(5);
    expect(bag.items.value[0].availableStock).toBe(10);

    // 添加无现货可订规格
    bag.addItem({
      productId: 'p-2',
      variantId: 'v-oos',
      productName: '极简短外套',
      sku: 'SKU-OOS-L',
      specLabel: '曜石黑 / L',
      availableStock: 0,
      replenishmentQuantity: 5,
      preorderQty: 4,
    });
    expect(bag.itemCount.value).toBe(2);
    expect(bag.totalPreorderQty.value).toBe(9);
    expect(bag.inStockLineCount.value).toBe(1);
    expect(bag.outOfStockLineCount.value).toBe(1);

    // 切换到另一销售员应互不串台
    bag.setSalespersonScope('sp-beta');
    expect(bag.itemCount.value).toBe(0);

    // 切回 sp-alpha 自动恢复持久化记录
    bag.setSalespersonScope('sp-alpha');
    expect(bag.itemCount.value).toBe(2);
    expect(bag.totalPreorderQty.value).toBe(9);
  });

  it('builds authoritative multi-line order payloads with stockSnapshot and skips unavailable variants after refresh', async () => {
    const bag = useSalesPreorderBag();
    bag.setSalespersonScope('sp-alpha');

    bag.addItem({
      productId: 'p-1',
      variantId: 'v-in',
      productName: '羊绒大衣',
      brand: 'Loro',
      sku: 'SKU-IN-S',
      color: '象牙白',
      size: 'S',
      availableStock: 12,
      preorderQty: 2,
      remark: '加礼盒',
    });
    bag.addItem({
      productId: 'p-2',
      variantId: 'v-gone',
      productName: '历史款',
      sku: 'SKU-GONE',
      availableStock: 0,
      preorderQty: 1,
    });

    const fetchProductDetail = vi.fn(async (pid) => {
      if (pid === 'p-1') {
        return {
          id: 'p-1',
          name: '羊绒大衣',
          brand: 'Loro',
          dimension_map: { d1: '颜色', d2: '尺码' },
          variants: [
            {
              id: 'v-in',
              sku: 'SKU-IN-S',
              available_quantity: 8,
              replenishment_quantity: 6,
              options_values: { d1: '象牙白', d2: 'S' },
            },
          ],
        };
      }
      return { id: 'p-2', name: '历史款', variants: [] };
    });

    await bag.refreshLiveStocks(fetchProductDetail);

    const activeItem = bag.items.value.find(
      (i) => i.key === makePreorderBagKey('p-1', 'v-in')
    );
    const archivedItem = bag.items.value.find(
      (i) => i.key === makePreorderBagKey('p-2', 'v-gone')
    );
    expect(activeItem?.availableStock).toBe(8);
    expect(activeItem?.replenishmentQuantity).toBe(6);
    expect(activeItem?.unavailable).toBe(false);
    expect(archivedItem?.unavailable).toBe(true);
    expect(bag.hasUnavailableItems.value).toBe(true);

    const payloadLines = bag.toOrderLinesPayload('2026-12-30');
    expect(payloadLines).toEqual([
      expect.objectContaining({
        productId: 'p-1',
        variantId: 'v-in',
        sku: 'SKU-IN-S',
        quantity: 2,
        stockSnapshot: 8,
        remark: '加礼盒',
        deadline: '2026-12-30',
      }),
    ]);
  });

  it('extracts color, size, material and specLabel from variant options', () => {
    const spec = extractVariantSpecFields(
      JSON.stringify({ dColor: '曜石黑', dSize: 'L', dMat: '双面羊绒' }),
      { dColor: '颜色', dSize: '尺码', dMat: '材质' }
    );
    expect(spec).toEqual({
      color: '曜石黑',
      size: 'L',
      material: '双面羊绒',
      specLabel: '曜石黑 / L / 双面羊绒',
    });
  });

  it('supports undo restoration, reference subtotal calculation, stale storage timestamp, and partial refresh failure count', async () => {
    localStorage.setItem(
      'kk_sales_preorder_bag_v1:sp-stale',
      JSON.stringify([
        {
          productId: 'p-old',
          variantId: 'v-old',
          productName: '历史持久化款',
          availableStock: 3,
          preorderQty: 2,
          unitPrice: 1200,
          currency: 'CNY',
        },
      ])
    );

    const bag = useSalesPreorderBag();
    bag.setSalespersonScope('sp-stale');
    expect(bag.items.value[0]?.stockSyncedAt).toBe(0);
    expect(bag.pricedItemCount.value).toBe(1);
    expect(bag.estimatedSubtotal.value).toBe(2400);

    const removed = bag.removeItem(makePreorderBagKey('p-old', 'v-old'));
    expect(removed?.index).toBe(0);
    expect(bag.itemCount.value).toBe(0);

    expect(bag.restoreItem(removed?.item, removed?.index)).toBe(true);
    expect(bag.itemCount.value).toBe(1);
    expect(bag.items.value[0]?.productName).toBe('历史持久化款');

    bag.addItem({
      productId: 'p-fail',
      variantId: 'v-fail',
      productName: '拉取失败款',
      preorderQty: 1,
    });

    await bag.refreshLiveStocks(async (pid) => {
      if (pid === 'p-fail') return null;
      return {
        id: 'p-old',
        name: '历史持久化款',
        currency: 'CNY',
        variants: [{ id: 'v-old', sku: 'OLD-1', price: 1500, available_quantity: 5 }],
      };
    });

    expect(bag.lastRefreshFailedCount.value).toBe(1);
    expect(bag.estimatedSubtotal.value).toBe(3000);
  });

  it('groups subtotals by currency without blind cross-currency summing and distinguishes 404 unavailable vs transient errors', async () => {
    const bag = useSalesPreorderBag();
    bag.setSalespersonScope('sp-multi');

    bag.addItem({
      productId: 'p-cny',
      variantId: 'v-cny',
      productName: '景德镇茶杯',
      unitPrice: 500,
      currency: 'CNY',
      preorderQty: 2,
    });
    bag.addItem({
      productId: 'p-eur',
      variantId: 'v-eur',
      productName: '巴黎餐盘',
      unitPrice: 120,
      currency: 'EUR',
      preorderQty: 3,
    });
    bag.addItem({
      productId: 'p-gone',
      variantId: 'v-gone',
      productName: '已下架花瓶',
      unitPrice: 800,
      currency: 'CNY',
      preorderQty: 1,
    });

    expect(bag.hasMultipleCurrencies.value).toBe(true);
    expect(bag.subtotalsByCurrency.value).toEqual([
      { currency: 'CNY', amount: 1800, itemCount: 2 },
      { currency: 'EUR', amount: 360, itemCount: 1 },
    ]);

    const fetcher = vi.fn(async (pid, opts) => {
      if (pid === 'p-gone') {
        return { ok: false, product: null, status: 404, error: 'Not Found' };
      }
      if (pid === 'p-eur') {
        return { ok: false, product: null, status: 503, error: 'Upstream timeout' };
      }
      expect(opts?.storeId).toBe('store-sh-1');
      // 权威接口明确返回 price: null 时应清空本地陈旧价格
      return {
        ok: true,
        status: 200,
        product: {
          id: 'p-cny',
          name: '景德镇茶杯',
          currency: 'CNY',
          price: null,
          variants: [{ id: 'v-cny', sku: 'CUP-1', price: null, available_quantity: 4 }],
        },
      };
    });

    await bag.refreshLiveStocks(fetcher, { storeId: 'store-sh-1' });

    const gone = bag.items.value.find((i) => i.productId === 'p-gone');
    const eur = bag.items.value.find((i) => i.productId === 'p-eur');
    const cny = bag.items.value.find((i) => i.productId === 'p-cny');

    // 404 标记为不可用；503 仅计入刷新失败数而不误标下架
    expect(gone?.unavailable).toBe(true);
    expect(eur?.unavailable).toBe(false);
    expect(bag.lastRefreshFailedCount.value).toBe(1);
    expect(cny?.unitPrice).toBeNull();
  });

  it('removes persisted kk_sales_preorder_bag_v1:* keys from localStorage on runSessionCleanup()', () => {
    const bag = useSalesPreorderBag();
    bag.setSalespersonScope('sp-logout-test');
    bag.addItem({
      productId: 'p-1',
      variantId: 'v-1',
      productName: '测试单品',
      preorderQty: 2,
    });
    localStorage.setItem('kk_sales_preorder_bag_v1:sp-old', '[]');
    localStorage.setItem('unrelated_pref_key', 'keep');

    expect(localStorage.getItem('kk_sales_preorder_bag_v1:sp-logout-test')).not.toBeNull();

    runSessionCleanup();

    expect(bag.itemCount.value).toBe(0);
    expect(localStorage.getItem('kk_sales_preorder_bag_v1:sp-logout-test')).toBeNull();
    expect(localStorage.getItem('kk_sales_preorder_bag_v1:sp-old')).toBeNull();
    expect(localStorage.getItem('unrelated_pref_key')).toBe('keep');
  });

  it('excludes unavailable items from stock counts, removes them via removeUnavailableItems, and aborts in-flight refresh on clearBag', async () => {
    const bag = useSalesPreorderBag();
    bag.setSalespersonScope('sp-clean');

    bag.addItem({
      productId: 'p-live',
      variantId: 'v-live',
      productName: '在售茶壶',
      availableStock: 5,
      preorderQty: 2,
    });
    bag.addItem({
      productId: 'p-dead',
      variantId: 'v-dead',
      productName: '已停用旧款',
      availableStock: 4,
      preorderQty: 1,
      unavailable: true,
    });

    expect(bag.hasUnavailableItems.value).toBe(true);
    expect(bag.unavailableCount.value).toBe(1);
    expect(bag.inStockLineCount.value).toBe(1);
    expect(bag.outOfStockLineCount.value).toBe(0);

    const removedCount = bag.removeUnavailableItems();
    expect(removedCount).toBe(1);
    expect(bag.hasUnavailableItems.value).toBe(false);
    expect(bag.itemCount.value).toBe(1);

    let capturedSignal: AbortSignal | undefined;
    const pendingRefresh = bag.refreshLiveStocks((_pid, opts) => {
      capturedSignal = opts?.signal;
      return new Promise(() => {});
    });

    expect(bag.refreshingStock.value).toBe(true);
    bag.clearBag();
    expect(capturedSignal?.aborted).toBe(true);
    expect(bag.refreshingStock.value).toBe(false);
    await expect(pendingRefresh).resolves.toBe(false);
  });
});
