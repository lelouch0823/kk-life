import { describe, expect, it } from 'vitest';
import {
  reconcileVariantSelection,
  countUnavailableSelectedVariants,
} from '../purchase-order-variant-selection.ts';

describe('purchase-order variant selection', () => {
  it('reconciles add/remove by variant_id and keeps pre-order items untouched', () => {
    const currentItems = [
      { id: 'poi-1', variant_id: 'var-a', pre_order_id: null },
      { id: 'poi-2', variant_id: 'var-b', pre_order_id: null },
      { id: 'poi-3', variant_id: 'var-x', pre_order_id: 'ord-1' },
    ];

    const selectedVariants = [
      {
        variant_id: 'var-b',
        product_id: 'prod-1',
        product_name: 'P1',
        sku: 'SKU-B',
        brand: 'B',
        unit_cost: 20,
      },
      {
        variant_id: 'var-c',
        product_id: 'prod-2',
        product_name: 'P2',
        sku: 'SKU-C',
        brand: 'C',
        unit_cost: 30,
      },
    ];

    const result = reconcileVariantSelection({ currentItems, selectedVariants });

    expect(result.toRemoveItemIds).toEqual(['poi-1']);
    expect(result.toRemoveVariantIds).toEqual(['var-a']);
    expect(result.toAdd).toEqual([
      expect.objectContaining({
        variant_id: 'var-c',
        product_id: 'prod-2',
        quantity: 1,
      }),
    ]);
  });

  it('defaults newly added variant quantity using MOQ, pack_size, and order_step constraints', () => {
    const result = reconcileVariantSelection({
      currentItems: [],
      selectedVariants: [
        {
          variant_id: 'var-moq-pack',
          product_id: 'prod-1',
          product_name: 'Carton Item',
          sku: 'SKU-CARTON',
          moq: 10,
          pack_size: 6,
          order_step: 1,
          unit_cost: 12,
        },
        {
          variant_id: 'var-step',
          product_id: 'prod-2',
          product_name: 'Step Item',
          sku: 'SKU-STEP',
          moq: 5,
          pack_size: 4,
          order_step: 3,
          unit_cost: 8,
        },
        {
          variant_id: 'var-moq-only',
          product_id: 'prod-3',
          product_name: 'MOQ Step Item',
          sku: 'SKU-MOQ',
          moq: 5,
          pack_size: 1,
          order_step: 4,
          unit_cost: 9,
        },
      ],
    });

    // MOQ=10 + pack_size=6 => 向上对齐整箱为 12
    expect(result.toAdd[0]).toMatchObject({
      variant_id: 'var-moq-pack',
      quantity: 12,
      moq: 10,
      pack_size: 6,
    });
    // MOQ=5 + order_step=3 + pack_size=4 => 5+3=8 同时满足步长与整箱
    expect(result.toAdd[1]).toMatchObject({
      variant_id: 'var-step',
      quantity: 8,
      moq: 5,
      pack_size: 4,
      order_step: 3,
    });
    // MOQ=5 + order_step=4 + pack_size=1 => 最小合法值为 5 ((5-5)%4===0)
    expect(result.toAdd[2]).toMatchObject({
      variant_id: 'var-moq-only',
      quantity: 5,
      moq: 5,
      order_step: 4,
    });
  });

  it('counts selected variants that are no longer active/available only when full catalog is loaded', () => {
    const initialSelectedVariantIds = ['var-a', 'var-b', 'var-c'];
    const activeVariants = [{ variant_id: 'var-a' }, { variant_id: 'var-c' }];

    expect(countUnavailableSelectedVariants(initialSelectedVariantIds, activeVariants)).toBe(1);
    expect(
      countUnavailableSelectedVariants(initialSelectedVariantIds, activeVariants, {
        searchQuery: 'foo',
      })
    ).toBe(0);
    expect(
      countUnavailableSelectedVariants(initialSelectedVariantIds, activeVariants, {
        isTruncated: true,
      })
    ).toBe(0);
  });
});
