import { describe, expect, it } from 'vitest';

import {
  appendPurchaseOrderCacheBust,
  buildCreatePurchaseItemsPayload,
  buildPurchaseOrderIdempotentJsonHeaders,
  chunkPurchaseOrderWriteItems,
  normalizePoNumericValue,
  resolvePurchaseOrderMediaUrl,
} from '../purchase-order-request.ts';

describe('purchase-order-request helpers', () => {
  it('appends _ts only when forceRefresh is true', () => {
    expect(appendPurchaseOrderCacheBust('/api/manage/purchase-orders')).toBe(
      '/api/manage/purchase-orders'
    );

    expect(
      appendPurchaseOrderCacheBust('/api/manage/purchase-orders?page=1', {
        forceRefresh: true,
        now: () => 123,
      })
    ).toBe('/api/manage/purchase-orders?page=1&_ts=123');
  });

  it('builds idempotent json headers from a supplied id creator', () => {
    expect(buildPurchaseOrderIdempotentJsonHeaders({ createId: () => 'idem-1' })).toEqual({
      'Content-Type': 'application/json',
      'Idempotency-Key': 'idem-1',
    });
  });

  it('resolves media URLs without duplicating /file/ prefix or breaking absolute URLs', () => {
    expect(resolvePurchaseOrderMediaUrl('/file/img-123')).toBe('/file/img-123');
    expect(resolvePurchaseOrderMediaUrl('https://cdn.example.com/a.png')).toBe(
      'https://cdn.example.com/a.png'
    );
    expect(resolvePurchaseOrderMediaUrl('img-123')).toBe('/file/img-123');
    expect(resolvePurchaseOrderMediaUrl('')).toBe('');
    expect(resolvePurchaseOrderMediaUrl(null)).toBe('');
  });

  it('coerces valid string numeric fields to numbers and rejects decimals, negatives, and out-of-range values', () => {
    expect(
      buildCreatePurchaseItemsPayload([
        { product_id: 'p-1', variant_id: 'v-1', quantity: '5', unit_cost: '3.5' },
        { product_id: 'p-2', variant_id: 'v-2', quantity: '', unit_cost: '' },
        { product_id: 'p-3', variant_id: 'v-3', order_line_id: 'ol-3', pre_order_id: 'ord-3', quantity: 2, unit_cost: 0 },
      ])
    ).toEqual([
      { product_id: 'p-1', variant_id: 'v-1', pre_order_id: null, quantity: 5, unit_cost: 3.5 },
      { product_id: 'p-2', variant_id: 'v-2', pre_order_id: null, quantity: 1, unit_cost: 0 },
      {
        product_id: 'p-3',
        variant_id: 'v-3',
        pre_order_id: 'ord-3',
        order_line_id: 'ol-3',
        quantity: 2,
        unit_cost: 0,
      },
    ]);

    expect(() =>
      buildCreatePurchaseItemsPayload([{ product_id: 'p-1', variant_id: 'v-1', quantity: 1.5 }])
    ).toThrow(/Invalid quantity/);
    expect(() =>
      buildCreatePurchaseItemsPayload([{ product_id: 'p-1', variant_id: 'v-1', quantity: -2 }])
    ).toThrow(/Invalid quantity/);
    expect(() =>
      buildCreatePurchaseItemsPayload([{ product_id: 'p-1', variant_id: 'v-1', quantity: 100000 }])
    ).toThrow(/Invalid quantity/);
    expect(() =>
      buildCreatePurchaseItemsPayload([
        { product_id: 'p-1', variant_id: 'v-1', quantity: 2, unit_cost: -1 },
      ])
    ).toThrow(/Invalid unit_cost/);
    expect(() =>
      buildCreatePurchaseItemsPayload([
        { product_id: 'p-1', variant_id: 'v-1', quantity: 2, unit_cost: Number.NaN },
      ])
    ).toThrow(/Invalid unit_cost/);
  });

  it('chunks mixed linked-order and stock items under D1 batch safety limits', () => {
    const linked = Array.from({ length: 5 }, (_, i) => ({
      purchase_order_item_id: `l-${i}`,
      pre_order_id: `o-${i}`,
    }));
    expect(chunkPurchaseOrderWriteItems(linked).map((c) => c.length)).toEqual([4, 1]);

    const stock = Array.from({ length: 7 }, (_, i) => ({
      purchase_order_item_id: `s-${i}`,
      pre_order_id: null,
    }));
    expect(chunkPurchaseOrderWriteItems(stock).map((c) => c.length)).toEqual([6, 1]);
  });

  it('normalizePoNumericValue coerces what Number() can, falls back on non-finite input', () => {
    expect(normalizePoNumericValue('12.5', 0)).toBe(12.5);
    expect(normalizePoNumericValue(8, 0)).toBe(8);
    expect(normalizePoNumericValue('', 7)).toBe(0);
    expect(normalizePoNumericValue('1e', 2)).toBe(2);
    expect(normalizePoNumericValue(null, 3)).toBe(0);
  });
});
