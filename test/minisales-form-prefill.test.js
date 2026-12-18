import { describe, expect, it } from 'vitest';
import { buildDuplicateOrderPlan } from '../minisales/miniprogram/subpackages/orders/pages/detail/controller.ts';
import {
  consumePendingOrderPrefill,
  setPendingOrderPrefill,
} from '../minisales/miniprogram/subpackages/orders/pages/create/controller.ts';

describe('minisales sales form prefill & duplicate order plan', () => {
  it('preserves bound product image and variant summary when duplicating multi-line orders into preorder bag', () => {
    const plan = buildDuplicateOrderPlan({
      id: 'ord-1',
      orderNo: 'ORD-001',
      status: 'confirmed',
      name: 'Tee',
      brand: 'ACME',
      series: 'S1',
      category: '',
      sku: 'SKU-1',
      size: 'L',
      color: 'Red',
      material: 'Cotton',
      remark: 'rush',
      deadline: '2026-04-20',
      quantity: 3,
      totalQuantity: 3,
      lineCount: 2,
      productId: null,
      variantId: null,
      lines: [
        {
          id: 'l-1',
          name: 'Tee',
          brand: 'ACME',
          sku: 'SKU-1',
          specSummary: '颜色: Red / 材质: Cotton / 尺码: L',
          quantity: 2,
          productId: 'p-1',
          variantId: 'v-1',
          stockSnapshot: 5,
          currentAvailableStock: 3,
          replenishmentQuantity: 0,
          snapshotImageUrl: '/file/main-img',
          remark: 'rush',
        },
        {
          id: 'l-2',
          name: 'Coat',
          brand: 'ACME',
          sku: 'SKU-2',
          specSummary: '颜色: Black / 尺码: M',
          quantity: 1,
          productId: 'p-2',
          variantId: 'v-2',
          stockSnapshot: 0,
          currentAvailableStock: 0,
          replenishmentQuantity: 4,
          snapshotImageUrl: '/file/coat-img',
          remark: '',
        },
      ],
    });

    expect(plan.type).toBe('bag_multi');
    expect(plan.entries[0]).toEqual(
      expect.objectContaining({
        productId: 'p-1',
        variantId: 'v-1',
        name: 'Tee',
        sku: 'SKU-1',
        imageRaw: '/file/main-img',
        specLabel: '颜色: Red / 材质: Cotton / 尺码: L',
        quantity: 2,
      })
    );
  });

  it('hands off manual order prefill cleanly via single-use pending prefill store', () => {
    const plan = buildDuplicateOrderPlan({
      id: 'ord-2',
      orderNo: 'ORD-002',
      status: 'pending',
      name: 'Manual Piece',
      brand: 'ACME',
      series: 'S2',
      category: 'Apparel',
      sku: 'MAN-1',
      size: 'M',
      color: 'Ivory',
      material: 'Silk',
      remark: 'urgent',
      deadline: '',
      quantity: 2,
      totalQuantity: 2,
      lineCount: 1,
      productId: null,
      variantId: null,
      lines: [],
    });

    expect(plan.type).toBe('manual_prefill');
    setPendingOrderPrefill(plan.prefill);
    expect(consumePendingOrderPrefill()).toEqual(
      expect.objectContaining({
        name: 'Manual Piece',
        color: 'Ivory',
        material: 'Silk',
        quantity: 2,
      })
    );
    expect(consumePendingOrderPrefill()).toBeNull();
  });
});
