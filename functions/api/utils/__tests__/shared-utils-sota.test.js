import { describe, expect, it } from 'vitest';
import {
  MAX_MONEY_AMOUNT,
  toCents,
  fromCents,
  roundMoney,
  addMoney,
  subtractMoney,
  multiplyMoney,
  isValidMoneyAmount,
} from '../../../../shared/utils/money.js';
import {
  computeGrossShortage,
  computeNetShortage,
  computeInventoryGap,
} from '../../../../shared/utils/inventory-gap.js';
import { parseBooleanFlag } from '../../../../shared/utils/boolean.js';
import {
  ORDER_STATUS_ALIASES,
  ORDER_CANONICAL_STATUSES,
  ORDER_ALL_STATUSES,
  ORDER_RESERVATION_ACTIVE_STATUSES,
  ORDER_TERMINAL_STATUSES,
  normalizeOrderStatus,
  projectOrderLineStatus,
  deriveFulfillmentStatus,
} from '../../../../shared/utils/order-state-machine.js';
import { getVariantAvailabilityState } from '../../../../shared/utils/variant-meta.js';
import {
  ORDER_STATUSES,
  ORDER_FILTER_STATUSES,
  ORDER_RESERVATION_ACTIVE_STATUSES as CONST_RESERVATION_ACTIVE,
  normalizeOrderStatusFilter,
  expandOrderStatusFilter,
} from '../constants.js';

describe('shared/utils SOTA primitives (Wave 1A)', () => {
  describe('money.js', () => {
    it('eliminates IEEE 754 floating-point drift using exact integer cents', () => {
      expect(MAX_MONEY_AMOUNT).toBe(99_999_999.99);
      expect(toCents(0.1) + toCents(0.2)).toBe(30);
      expect(addMoney(0.1, 0.2)).toBe(0.3);
      expect(subtractMoney(1.0, 0.9)).toBe(0.1);
      expect(multiplyMoney(19.99, 3)).toBe(59.97);
      expect(roundMoney(1.005)).toBe(1.01);
      expect(fromCents(12345)).toBe(123.45);
      expect(fromCents(-250)).toBe(-2.5);
    });

    it('validates money bounds and rejects invalid values', () => {
      expect(isValidMoneyAmount(0, { allowZero: true })).toBe(true);
      expect(isValidMoneyAmount(0, { allowZero: false })).toBe(false);
      expect(isValidMoneyAmount(-1)).toBe(false);
      expect(isValidMoneyAmount(-1, { allowNegative: true })).toBe(true);
      expect(isValidMoneyAmount(MAX_MONEY_AMOUNT)).toBe(true);
      expect(isValidMoneyAmount(MAX_MONEY_AMOUNT + 0.01)).toBe(false);
      expect(isValidMoneyAmount(Number.NaN)).toBe(false);
      expect(toCents('not-a-number')).toBe(0);
      expect(toCents('not-a-number', 50)).toBe(50);
    });
  });

  describe('inventory-gap.js', () => {
    it('prevents double-deducting active demand that is already reflected in reserved', () => {
      // onHand=100, reserved=60 (same active orders as totalDemand=60), inTransit=0
      // Old broken formula used totalDemand - available (60 - 40 = 20 false shortage!).
      // SOTA formula computes grossShortage = MAX(60 - 100, 0) = 0, netShortage = 0.
      const gap = computeInventoryGap({
        onHand: 100,
        reserved: 60,
        totalDemand: 60,
        inTransitQty: 0,
      });
      expect(gap).toEqual({
        onHand: 100,
        reserved: 60,
        available: 40,
        totalDemand: 60,
        inTransitQty: 0,
        grossShortage: 0,
        netShortage: 0,
        shortage: 0,
      });
    });

    it('computes accurate gross and net shortage under backorder and in-transit supply', () => {
      const gap = computeInventoryGap({
        onHand: 30,
        reserved: 60,
        totalDemand: 60,
        inTransitQty: 10,
      });
      expect(gap).toEqual({
        onHand: 30,
        reserved: 60,
        available: 0,
        totalDemand: 60,
        inTransitQty: 10,
        grossShortage: 30,
        netShortage: 20,
        shortage: 20,
      });
      expect(computeGrossShortage(60, 30)).toBe(30);
      expect(computeNetShortage(60, 30, 10)).toBe(20);
    });
  });

  describe('boolean.js', () => {
    it('parses truthy and falsy flags without z.coerce.boolean("false") traps', () => {
      expect(parseBooleanFlag(true)).toBe(true);
      expect(parseBooleanFlag('true')).toBe(true);
      expect(parseBooleanFlag('TRUE')).toBe(true);
      expect(parseBooleanFlag('1')).toBe(true);
      expect(parseBooleanFlag('yes')).toBe(true);
      expect(parseBooleanFlag('on')).toBe(true);
      expect(parseBooleanFlag(1)).toBe(true);

      expect(parseBooleanFlag(false)).toBe(false);
      expect(parseBooleanFlag('false')).toBe(false);
      expect(parseBooleanFlag('FALSE')).toBe(false);
      expect(parseBooleanFlag('0')).toBe(false);
      expect(parseBooleanFlag('no')).toBe(false);
      expect(parseBooleanFlag('off')).toBe(false);
      expect(parseBooleanFlag(0)).toBe(false);

      expect(parseBooleanFlag(undefined, true)).toBe(true);
      expect(parseBooleanFlag('', false)).toBe(false);
      expect(parseBooleanFlag('unknown', true)).toBe(true);
    });
  });

  describe('order-state-machine.js & constants.js single source of truth', () => {
    it('derives constants.js status sets directly from shared/utils/order-state-machine.js', () => {
      expect(ORDER_STATUS_ALIASES).toEqual({ delivered: 'fulfilled' });
      expect(ORDER_CANONICAL_STATUSES).toContain('fulfilled');
      expect(ORDER_ALL_STATUSES).toContain('delivered');
      expect(ORDER_RESERVATION_ACTIVE_STATUSES.has('confirmed')).toBe(true);
      expect(ORDER_RESERVATION_ACTIVE_STATUSES.has('pending')).toBe(false);
      expect(ORDER_TERMINAL_STATUSES).toEqual(['fulfilled', 'void', 'rejected']);

      expect(ORDER_STATUSES).toEqual(ORDER_ALL_STATUSES);
      expect(ORDER_FILTER_STATUSES).toEqual(ORDER_CANONICAL_STATUSES);
      expect([...CONST_RESERVATION_ACTIVE]).toEqual([...ORDER_RESERVATION_ACTIVE_STATUSES]);
      expect(normalizeOrderStatus('delivered')).toBe('fulfilled');
      expect(normalizeOrderStatusFilter('delivered')).toBe('fulfilled');
      expect(expandOrderStatusFilter('fulfilled')).toEqual(['fulfilled', 'delivered']);
    });

    it('projects order line display status and fulfillment summary deterministically', () => {
      expect(projectOrderLineStatus({ ordered_qty: 10, cancelled_qty: 10 })).toBe('cancelled');
      expect(projectOrderLineStatus({ ordered_qty: 10, shipped_qty: 10 })).toBe('completed');
      expect(projectOrderLineStatus({ ordered_qty: 10, shipped_qty: 4 })).toBe('partially_shipped');
      expect(projectOrderLineStatus({ ordered_qty: 10, received_qty: 10 })).toBe('ready');
      expect(projectOrderLineStatus({ ordered_qty: 10, received_qty: 4 })).toBe('partially_received');
      expect(projectOrderLineStatus({ ordered_qty: 10, procured_qty: 10 })).toBe('fully_procured');
      expect(projectOrderLineStatus({ ordered_qty: 10, procured_qty: 3 })).toBe('partially_procured');
      expect(projectOrderLineStatus({ ordered_qty: 10 })).toBe('unprocured');

      expect(deriveFulfillmentStatus({ orderedQty: 10, shippedQty: 10 })).toBe('fulfilled');
      expect(deriveFulfillmentStatus({ orderedQty: 10, shippedQty: 4 })).toBe('partially_fulfilled');
      expect(deriveFulfillmentStatus({ orderedQty: 10, shippedQty: 0 })).toBe('unfulfilled');
      expect(deriveFulfillmentStatus({ orderedQty: 10, cancelledQty: 10, shippedQty: 0 })).toBe(
        'unfulfilled'
      );
    });
  });

  describe('variant-meta.js', () => {
    it('prioritizes B1 available_quantity / availableQuantity over raw stock_quantity', () => {
      expect(
        getVariantAvailabilityState({
          stock_quantity: 20,
          available_quantity: 0,
        })
      ).toBe('disabled_out_of_stock');

      expect(
        getVariantAvailabilityState({
          stock_quantity: 20,
          availableQuantity: 3,
          alert_threshold: 5,
        })
      ).toBe('low_stock');

      expect(
        getVariantAvailabilityState({
          stock_quantity: 12,
          alert_threshold: 5,
        })
      ).toBe('available');
    });
  });
});
