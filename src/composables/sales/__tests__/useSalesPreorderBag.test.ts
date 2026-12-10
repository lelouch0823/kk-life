import { beforeEach, describe, expect, it, vi } from 'vitest';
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
});
