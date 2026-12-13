import { toNumber } from '../api/utils/number.js';

const STOCK_EVENT_TYPES = new Set([
  'purchase_received',
  'purchase_arrival',
  'manual_adjustment',
  'order_shipment',
  'order_unshipment',
  'order_return_restock',
  // 历史台账只读重放兼容（新写入统一走合法 DB 枚举 inventory_adjusted_reversal）
  'order_return_cancelled',
  'inventory_adjusted_reversal',
  'inventory_correction',
]);

const RESERVATION_EVENT_TYPES = new Set([
  'inventory_reserved',
  'reservation_hold',
  'inventory_released',
  'reservation_release',
]);

function getEventType(event = {}) {
  return String(event.event_type || event.eventType || event.type || '').trim();
}

function getQuantityDelta(event = {}) {
  return toNumber(event.quantity_delta ?? event.quantityDelta ?? 0);
}

function getReservedDelta(event = {}) {
  if (event.reserved_delta != null) return toNumber(event.reserved_delta);
  if (event.reservedDelta != null) return toNumber(event.reservedDelta);
  return getQuantityDelta(event);
}

export function appendInventoryLedgerEvent(ledger = [], event = {}) {
  return [...ledger, { ...event }];
}

/**
 * 检测台账事件流中出现 on_hand 跌破 0 的异常点（与无钳制对账口径一致）。
 *
 * @param {Array<object>} [ledger=[]]
 * @returns {Array<{ index: number, eventType: string, quantityDelta: number, onHandAfter: number }>}
 */
export function detectInventoryLedgerAnomalies(ledger = []) {
  const anomalies = [];
  let runningOnHand = 0;

  for (let index = 0; index < ledger.length; index += 1) {
    const event = ledger[index];
    const eventType = getEventType(event);
    if (!STOCK_EVENT_TYPES.has(eventType)) continue;
    const delta = getQuantityDelta(event);
    runningOnHand += delta;
    if (runningOnHand < 0) {
      anomalies.push({
        index,
        eventType,
        quantityDelta: delta,
        onHandAfter: runningOnHand,
      });
    }
  }

  return anomalies;
}

export function projectInventoryBalances(ledger = []) {
  const projection = ledger.reduce(
    (acc, event) => {
      const eventType = getEventType(event);

      if (STOCK_EVENT_TYPES.has(eventType)) {
        // INV-07：严禁对 on_hand 做 Math.max(..., 0) 静默钳制，
        // 保持 Σ(quantity_delta) = on_hand 恒等式与 cron/reconcile 对账口径一致，
        // 负库存异常必须直接暴露而非被静默吞噬。
        acc.on_hand += getQuantityDelta(event);
      } else if (RESERVATION_EVENT_TYPES.has(eventType)) {
        // 预留释放允许历史漂移自愈钳位至 0（与 buildBalanceReservedClampedReleaseStatement 一致）
        acc.reserved = Math.max(acc.reserved + getReservedDelta(event), 0);
      }

      return acc;
    },
    { on_hand: 0, reserved: 0 }
  );

  return {
    on_hand: projection.on_hand,
    reserved: projection.reserved,
    available: Math.max(projection.on_hand - projection.reserved, 0),
  };
}
