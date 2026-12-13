import { describe, expect, it } from 'vitest';
import {
  appendInventoryLedgerEvent,
  detectInventoryLedgerAnomalies,
  projectInventoryBalances,
} from '../InventoryProjectionService.js';

describe('InventoryProjectionService', () => {
  it('derives balances from event stream deltas without silently clamping on_hand and keeps ledger append-only', () => {
    const originalLedger = Object.freeze([
      Object.freeze({ event_type: 'purchase_received', quantity_delta: 10 }),
      Object.freeze({ event_type: 'inventory_reserved', quantity_delta: 4 }),
      Object.freeze({ event_type: 'inventory_released', quantity_delta: -1 }),
      Object.freeze({ event_type: 'order_shipment', quantity_delta: -3 }),
    ]);

    const nextLedger = appendInventoryLedgerEvent(
      originalLedger,
      Object.freeze({ event_type: 'manual_adjustment', quantity_delta: -20 })
    );
    const projection = projectInventoryBalances(nextLedger);

    expect(nextLedger).toHaveLength(originalLedger.length + 1);
    expect(nextLedger.slice(0, originalLedger.length)).toEqual(originalLedger);
    expect(projection).toEqual({
      on_hand: -13,
      reserved: 3,
      available: 0,
    });
    expect(detectInventoryLedgerAnomalies(nextLedger)).toEqual([
      expect.objectContaining({
        index: 4,
        eventType: 'manual_adjustment',
        quantityDelta: -20,
        onHandAfter: -13,
      }),
    ]);
  });

  it('supports camelCase event fields and reservedDelta fallback behavior', () => {
    const projection = projectInventoryBalances([
      { eventType: 'purchase_arrival', quantityDelta: 5 },
      { eventType: 'reservation_hold', quantityDelta: 2 },
      { eventType: 'inventory_reserved', quantityDelta: 2, reservedDelta: 1 },
      { eventType: 'reservation_release', quantityDelta: -1 },
    ]);

    expect(projection).toEqual({
      on_hand: 5,
      reserved: 2,
      available: 3,
    });
  });

  it('preserves strict sum conservation on on_hand while clamping reservation floor and exposing negative anomalies', () => {
    const ledger = [
      { event_type: 'order_shipment', quantity_delta: -5 },
      { event_type: 'purchase_arrival', quantity_delta: 2 },
      { event_type: 'reservation_release', quantity_delta: -4 },
      { event_type: 'reservation_hold', quantity_delta: 1 },
    ];
    const projection = projectInventoryBalances(ledger);

    expect(projection).toEqual({
      on_hand: -3,
      reserved: 1,
      available: 0,
    });
    expect(detectInventoryLedgerAnomalies(ledger)).toEqual([
      expect.objectContaining({ index: 0, onHandAfter: -5 }),
      expect.objectContaining({ index: 1, onHandAfter: -3 }),
    ]);
  });

  it('applies reversal-style stock events when replaying balances', () => {
    const projection = projectInventoryBalances([
      { event_type: 'purchase_received', quantity_delta: 5 },
      { event_type: 'inventory_adjusted_reversal', quantity_delta: -2 },
      { event_type: 'order_unshipment', quantity_delta: 1 },
    ]);

    expect(projection).toEqual({
      on_hand: 4,
      reserved: 0,
      available: 4,
    });
  });

  it('restocks on-hand inventory when order returns are replayed from the ledger', () => {
    const projection = projectInventoryBalances([
      { event_type: 'purchase_received', quantity_delta: 5 },
      { event_type: 'order_shipment', quantity_delta: -3 },
      { event_type: 'order_return_restock', quantity_delta: 2 },
    ]);

    expect(projection).toEqual({
      on_hand: 4,
      reserved: 0,
      available: 4,
    });
  });

  it('deducts on-hand inventory when order_return_cancelled events are replayed from the ledger', () => {
    const projection = projectInventoryBalances([
      { event_type: 'purchase_received', quantity_delta: 5 },
      { event_type: 'order_shipment', quantity_delta: -3 },
      { event_type: 'order_return_restock', quantity_delta: 2 },
      { event_type: 'order_return_cancelled', quantity_delta: -2 },
    ]);

    expect(projection).toEqual({
      on_hand: 2,
      reserved: 0,
      available: 2,
    });
  });
});
