import { describe, expect, it } from 'vitest';

import {
  appendPurchaseOrderCacheBust,
  buildCreatePurchaseItemsPayload,
  buildPurchaseOrderIdempotentJsonHeaders,
  normalizePoNumericValue,
} from '../purchase-order-request.js';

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

  it('coerces string numeric fields to numbers so z.number() backend schemas accept them', () => {
    // 回归：创建抽屉的 AppInput 历史上发射字符串，quantity/unit_cost
    // 原样进载荷导致后端 z.number() 400（主档建好但明细全部落空）
    expect(
      buildCreatePurchaseItemsPayload([
        { product_id: 'p-1', variant_id: 'v-1', quantity: '5', unit_cost: '3.5' },
        { product_id: 'p-2', variant_id: 'v-2', quantity: '', unit_cost: NaN },
        { product_id: 'p-3', variant_id: 'v-3' },
      ])
    ).toEqual([
      { product_id: 'p-1', variant_id: 'v-1', pre_order_id: null, quantity: 5, unit_cost: 3.5 },
      { product_id: 'p-2', variant_id: 'v-2', pre_order_id: null, quantity: 1, unit_cost: 0 },
      { product_id: 'p-3', variant_id: 'v-3', pre_order_id: null, quantity: 1, unit_cost: 0 },
    ]);
  });

  it('normalizePoNumericValue coerces what Number() can, falls back on non-finite input', () => {
    expect(normalizePoNumericValue('12.5', 0)).toBe(12.5);
    expect(normalizePoNumericValue(8, 0)).toBe(8);
    // Number('') === 0：空串语义上等价于 0（可选字段应在调用方提前剔除）
    expect(normalizePoNumericValue('', 7)).toBe(0);
    expect(normalizePoNumericValue('1e', 2)).toBe(2);
    // Number(null) === 0，同为可强制转换值
    expect(normalizePoNumericValue(null, 3)).toBe(0);
  });
});
