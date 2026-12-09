import { describe, expect, it } from 'vitest';

import {
  toNonNegativeInt,
  getPurchaseOrderCancelledQty,
  getPurchaseOrderOrderedQty,
  getPurchaseOrderOutstandingQty,
  getPurchaseOrderReceivedQty,
  computePurchaseOrderRemainingReceivable,
  projectPurchaseOrderItemStatus,
  projectPurchaseOrderDisplayStatus,
  projectCompatibilityProcurementStatus,
  createReceiptProgressSummaryBuilder,
} from '../purchase-order-progress';

describe('purchase-order-progress', () => {
  it('prefers aggregated outstanding_qty when present', () => {
    expect(
      getPurchaseOrderOutstandingQty({
        outstanding_qty: 3,
        ordered_qty: 10,
        received_qty: 9,
        cancelled_qty: 0,
      })
    ).toBe(3);
  });

  it('falls back to ordered minus received minus cancelled', () => {
    expect(
      getPurchaseOrderOutstandingQty({
        ordered_qty: 10,
        received_qty: 4,
        cancelled_qty: 1,
      })
    ).toBe(5);
  });

  it('sums received quantity from items when header data is absent', () => {
    expect(
      getPurchaseOrderReceivedQty({
        items: [{ received_qty: 2 }, { received_qty: 3 }],
      })
    ).toBe(5);
  });

  it('sums cancelled quantity from items when header data is absent', () => {
    expect(
      getPurchaseOrderCancelledQty({
        items: [{ cancelled_qty: 2 }, { cancelled_qty: 1 }],
      })
    ).toBe(3);
  });

  it('derives ordered and outstanding quantity from items when header aggregates are absent', () => {
    const record = {
      items: [
        { quantity: 10, received_qty: 4, cancelled_qty: 1 },
        { quantity: 2, received_qty: 2, cancelled_qty: 0 },
      ],
    };

    expect(getPurchaseOrderOrderedQty(record)).toBe(12);
    expect(getPurchaseOrderOutstandingQty(record)).toBe(5);
  });

  it('uses quantity for item rows and ordered_qty for header rows', () => {
    expect(getPurchaseOrderOrderedQty({ quantity: 7 })).toBe(7);
    expect(getPurchaseOrderOrderedQty({ ordered_qty: 9 })).toBe(9);
  });

  it('exposes all 9 shared projection exports plus summary builder', () => {
    expect(toNonNegativeInt(-5)).toBe(0);
    expect(computePurchaseOrderRemainingReceivable({ quantity: 10, received_qty: 3, cancelled_qty: 2 })).toBe(5);
    expect(projectPurchaseOrderItemStatus({ quantity: 10, received_qty: 3, cancelled_qty: 0 })).toBe('partially_received');
    expect(projectPurchaseOrderDisplayStatus({ ordered_qty: 10, received_qty: 10, cancelled_qty: 0 })).toBe('received');
    expect(projectCompatibilityProcurementStatus({ ordered_qty: 10, procured_qty: 10, received_qty: 4, cancelled_qty: 0 })).toBe('partially_arrived');
    const summary = createReceiptProgressSummaryBuilder({ t: (_k, f) => f || _k });
    expect(summary({ ordered_qty: 10, received_qty: 4, cancelled_qty: 1 })).toContain('4 / 10');
  });
});
