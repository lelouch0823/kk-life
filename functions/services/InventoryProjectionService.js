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

function getOrderLineId(event = {}) {
  const raw = event.order_line_id ?? event.orderLineId ?? null;
  return raw ? String(raw) : null;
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

/**
 * 检测预留事件流中出现 reserved 跌破 0 的异常点（暴露跨单盗扣或重复释放）。
 *
 * @param {Array<object>} [ledger=[]]
 * @returns {Array<{ index: number, eventType: string, reservedDelta: number, reservedAfter: number, orderLineId: string|null }>}
 */
export function detectReservationLedgerAnomalies(ledger = []) {
  const anomalies = [];
  let runningReserved = 0;

  for (let index = 0; index < ledger.length; index += 1) {
    const event = ledger[index];
    const eventType = getEventType(event);
    if (!RESERVATION_EVENT_TYPES.has(eventType)) continue;
    const delta = getReservedDelta(event);
    runningReserved += delta;
    if (runningReserved < 0) {
      anomalies.push({
        index,
        eventType,
        reservedDelta: delta,
        reservedAfter: runningReserved,
        orderLineId: getOrderLineId(event),
      });
    }
  }

  return anomalies;
}

/**
 * 按订单行粒度重放预留事件，返回 Map<orderLineId, heldQty> 与汇总 reserved，
 * 用于对拍 order_line_reservations 台账与事件流的确定性一致。
 *
 * @param {Array<object>} [ledger=[]]
 * @returns {{ byLine: Record<string, number>, totalReserved: number }}
 */
export function projectOrderLineReservations(ledger = []) {
  const byLine = {};
  let totalReserved = 0;

  for (const event of Array.isArray(ledger) ? ledger : []) {
    const eventType = getEventType(event);
    if (!RESERVATION_EVENT_TYPES.has(eventType)) continue;
    const delta = getReservedDelta(event);
    totalReserved = Math.max(totalReserved + delta, 0);
    const lineId = getOrderLineId(event);
    if (lineId) {
      byLine[lineId] = Math.max((byLine[lineId] || 0) + delta, 0);
    }
  }

  return { byLine, totalReserved };
}

/**
 * 确定性库存余额事件溯源投影：
 * - 物理事件（STOCK_EVENT_TYPES）无钳制累加至 on_hand；
 * - 预留事件（RESERVATION_EVENT_TYPES，包含发货成对写入的 reservation_release 与撤发成对写入的
 *   reservation_hold）累加至 reserved；
 * - 与 B1 单一原子事件引擎保持严格 1:1 确定性对齐。
 */
export function projectInventoryBalances(ledger = []) {
  const projection = (Array.isArray(ledger) ? ledger : []).reduce(
    (acc, event) => {
      const eventType = getEventType(event);

      if (STOCK_EVENT_TYPES.has(eventType)) {
        // INV-07：严禁对 on_hand 做 Math.max(..., 0) 静默钳制，
        // 保持 Σ(quantity_delta) = on_hand 恒等式与 cron/reconcile 对账口径一致，
        // 负库存异常必须直接暴露而非被静默吞噬。
        acc.on_hand += getQuantityDelta(event);
      } else if (RESERVATION_EVENT_TYPES.has(eventType)) {
        // 预留释放允许历史漂移自愈钳位至 0（配合 detectReservationLedgerAnomalies 暴露负越限）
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
