import {
  ORDER_RESERVATION_ACTIVE_STATUSES,
  normalizeOrderStatus,
} from '../../../shared/utils/order-state-machine.js';

const CANCELLED_ORDER_STATUSES = new Set(['void', 'rejected', 'cancelled']);

function normalizeStatus(status) {
  const normalized = normalizeOrderStatus(status);
  return normalized || null;
}

function normalizeQuantity(quantity) {
  return Math.max(0, Math.trunc(Number(quantity) || 0));
}

/**
 * 当订单从 void/rejected 重开至非取消态时，DB 会同步将 order_lines.cancelled_qty 清零；
 * 传入需求同步的 nextLines 必须同步归零 cancelled_qty / cancelledQuantity，避免重开单丢失库存预留。
 */
export function normalizeLinesForNextStatus(lines = [], nextStatus = null) {
  if (!Array.isArray(lines) || lines.length === 0) return [];
  const normalizedNextStatus = normalizeStatus(nextStatus);
  if (!normalizedNextStatus || CANCELLED_ORDER_STATUSES.has(normalizedNextStatus)) {
    return lines;
  }
  return lines.map((line) => {
    if (!line || typeof line !== 'object') return line;
    const cancelled = normalizeQuantity(line.cancelledQuantity ?? line.cancelled_qty);
    if (cancelled === 0) return line;
    return {
      ...line,
      cancelled_qty: 0,
      cancelledQuantity: 0,
    };
  });
}

function normalizeUnshippedDemandQuantity(line = {}) {
  const ordered = normalizeQuantity(line.quantity ?? line.orderedQuantity ?? line.ordered_qty);
  const cancelled = normalizeQuantity(line.cancelledQuantity ?? line.cancelled_qty);
  const shipped = normalizeQuantity(line.shippedQuantity ?? line.shipped_qty);
  return Math.max(ordered - cancelled - shipped, 0);
}

function normalizeVariantId(variantId) {
  return variantId || null;
}

function normalizeProductId(productId) {
  return productId || null;
}

function normalizeOrderLineId(orderLineId) {
  return orderLineId || null;
}

function normalizeDemandLine(line = {}, index = 0) {
  const variantId = normalizeVariantId(line.variantId ?? line.variant_id);
  if (!variantId) return null;

  return {
    key:
      normalizeOrderLineId(line.id ?? line.orderLineId ?? line.order_line_id) ||
      `${variantId}:${normalizeProductId(line.productId ?? line.product_id) || 'unbound'}:${index}`,
    orderLineId: normalizeOrderLineId(line.id ?? line.orderLineId ?? line.order_line_id),
    productId: normalizeProductId(line.productId ?? line.product_id),
    variantId,
    quantity: normalizeUnshippedDemandQuantity(line),
  };
}

function normalizeDemandLines(lines = [], fallback = {}) {
  const normalizedLines = Array.isArray(lines)
    ? lines.map((line, index) => normalizeDemandLine(line, index)).filter(Boolean)
    : [];

  if (normalizedLines.length > 0) return normalizedLines;

  const fallbackVariantId = normalizeVariantId(fallback.variantId);
  if (!fallbackVariantId) return [];

  return [
    {
      key: normalizeOrderLineId(fallback.orderLineId) || 'fallback',
      orderLineId: normalizeOrderLineId(fallback.orderLineId),
      productId: normalizeProductId(fallback.productId),
      variantId: fallbackVariantId,
      quantity: normalizeUnshippedDemandQuantity(fallback),
    },
  ];
}

/**
 * ORD-02：计算单行/单变体需求净差额，杜绝把同变体改量拆成伪造 void + 重新 hold。
 */
export function buildOrderDemandSyncTransitions({
  orderId,
  previousStatus,
  nextStatus,
  previousQuantity,
  nextQuantity,
  previousVariantId,
  nextVariantId,
}) {
  const normalizedPreviousStatus = normalizeStatus(previousStatus);
  const normalizedNextStatus = normalizeStatus(nextStatus);
  const normalizedPreviousQuantity = normalizeQuantity(previousQuantity);
  const normalizedNextQuantity = normalizeQuantity(nextQuantity);
  const normalizedPreviousVariantId = normalizeVariantId(previousVariantId);
  const normalizedNextVariantId = normalizeVariantId(nextVariantId);

  const previousProjectionActive =
    ORDER_RESERVATION_ACTIVE_STATUSES.has(normalizedPreviousStatus) &&
    Boolean(normalizedPreviousVariantId);
  const nextProjectionActive =
    ORDER_RESERVATION_ACTIVE_STATUSES.has(normalizedNextStatus) &&
    Boolean(normalizedNextVariantId);

  // 同变体且前后均在活跃预留态：直接下发单条净差额，绝不伪造 void 释放再重新 hold
  if (
    previousProjectionActive &&
    nextProjectionActive &&
    normalizedPreviousVariantId === normalizedNextVariantId
  ) {
    const reservedDelta = normalizedNextQuantity - normalizedPreviousQuantity;
    if (reservedDelta === 0) {
      return [];
    }
    return [
      {
        orderId,
        fromStatus: normalizedPreviousStatus,
        toStatus: normalizedNextStatus,
        quantity: normalizedNextQuantity,
        reservedDelta,
        reason: 'quantity_adjusted',
        variantId: normalizedNextVariantId,
      },
    ];
  }

  // 变体换绑且涉及活跃预留态：显式拆为旧变体净释放 + 新变体净预留（仍携带真实前后态，不伪造 void）
  if (
    normalizedPreviousVariantId !== normalizedNextVariantId &&
    (previousProjectionActive || nextProjectionActive)
  ) {
    const transitions = [];
    if (previousProjectionActive && normalizedPreviousQuantity > 0) {
      transitions.push({
        orderId,
        fromStatus: normalizedPreviousStatus,
        toStatus: normalizedNextStatus,
        quantity: normalizedPreviousQuantity,
        reservedDelta: -normalizedPreviousQuantity,
        reason: 'variant_rebound',
        variantId: normalizedPreviousVariantId,
      });
    }
    if (nextProjectionActive && normalizedNextQuantity > 0) {
      transitions.push({
        orderId,
        fromStatus: normalizedPreviousStatus,
        toStatus: normalizedNextStatus,
        quantity: normalizedNextQuantity,
        reservedDelta: normalizedNextQuantity,
        reason: 'variant_rebound',
        variantId: normalizedNextVariantId,
      });
    }
    return transitions;
  }

  // 常规进入/离开预留态（pending -> confirmed, confirmed -> void/fulfilled 等）
  if (!previousProjectionActive && !nextProjectionActive) {
    return [];
  }

  const effectiveVariantId = nextProjectionActive
    ? normalizedNextVariantId
    : normalizedPreviousVariantId;
  const reservedDelta =
    (nextProjectionActive ? normalizedNextQuantity : 0) -
    (previousProjectionActive ? normalizedPreviousQuantity : 0);

  if (!effectiveVariantId || reservedDelta === 0) {
    return [];
  }

  return [
    {
      orderId,
      fromStatus: normalizedPreviousStatus,
      toStatus: normalizedNextStatus,
      quantity: nextProjectionActive ? normalizedNextQuantity : normalizedPreviousQuantity,
      reservedDelta,
      variantId: effectiveVariantId,
    },
  ];
}

export function buildOrderDemandSyncTransitionsByLines({
  orderId,
  previousStatus,
  nextStatus,
  previousLines = [],
  nextLines = [],
  previousFallback = {},
  nextFallback = {},
}) {
  const previousDemandLines = normalizeDemandLines(previousLines, previousFallback);
  const nextDemandLines = normalizeDemandLines(nextLines, nextFallback);

  if (previousDemandLines.length === 0 && nextDemandLines.length === 0) {
    return buildOrderDemandSyncTransitions({
      orderId,
      previousStatus,
      nextStatus,
      previousQuantity: normalizeUnshippedDemandQuantity(previousFallback),
      nextQuantity: normalizeUnshippedDemandQuantity(nextFallback),
      previousVariantId: previousFallback.variantId,
      nextVariantId: nextFallback.variantId,
    }).filter((transition) => Boolean(transition.variantId));
  }

  const normalizedPreviousStatus = normalizeStatus(previousStatus);
  const normalizedNextStatus = normalizeStatus(nextStatus);
  const previousActive = ORDER_RESERVATION_ACTIVE_STATUSES.has(normalizedPreviousStatus);
  const nextActive = ORDER_RESERVATION_ACTIVE_STATUSES.has(normalizedNextStatus);

  if (!previousActive && !nextActive) {
    return [];
  }

  // 按变体汇总净持有差额，同时保留逐行明细 lineDeltas，
  // 确保多行同变体订单也能在 order_line_reservations 台账中精准记录每行 held_qty。
  const variantTotals = new Map();
  const ensureEntry = (variantId) => {
    if (!variantTotals.has(variantId)) {
      variantTotals.set(variantId, {
        variantId,
        previousQty: 0,
        nextQty: 0,
        lineIds: new Set(),
        lineById: new Map(),
        productId: null,
      });
    }
    return variantTotals.get(variantId);
  };

  for (const line of previousDemandLines) {
    const entry = ensureEntry(line.variantId);
    const prevHeld = previousActive ? line.quantity : 0;
    entry.previousQty += prevHeld;
    if (line.orderLineId) {
      entry.lineIds.add(line.orderLineId);
      const lineEntry = entry.lineById.get(line.orderLineId) || {
        orderLineId: line.orderLineId,
        variantId: line.variantId,
        previousQty: 0,
        nextQty: 0,
      };
      lineEntry.previousQty += prevHeld;
      entry.lineById.set(line.orderLineId, lineEntry);
    }
    if (line.productId && !entry.productId) entry.productId = line.productId;
  }
  for (const line of nextDemandLines) {
    const entry = ensureEntry(line.variantId);
    const nextHeld = nextActive ? line.quantity : 0;
    entry.nextQty += nextHeld;
    if (line.orderLineId) {
      entry.lineIds.add(line.orderLineId);
      const lineEntry = entry.lineById.get(line.orderLineId) || {
        orderLineId: line.orderLineId,
        variantId: line.variantId,
        previousQty: 0,
        nextQty: 0,
      };
      lineEntry.nextQty += nextHeld;
      entry.lineById.set(line.orderLineId, lineEntry);
    }
    if (line.productId) entry.productId = line.productId;
  }

  const transitions = [];
  for (const entry of variantTotals.values()) {
    const reservedDelta = entry.nextQty - entry.previousQty;
    const lineDeltas = [...entry.lineById.values()]
      .map((item) => ({
        ...item,
        delta: item.nextQty - item.previousQty,
      }))
      .filter((item) => item.delta !== 0);
    if (reservedDelta === 0 && lineDeltas.length === 0) continue;
    const lineIdList = [...entry.lineIds];
    transitions.push({
      orderId,
      orderLineId: lineIdList.length === 1 ? lineIdList[0] : null,
      productId: entry.productId,
      variantId: entry.variantId,
      fromStatus: normalizedPreviousStatus,
      toStatus: normalizedNextStatus,
      quantity: reservedDelta > 0 ? entry.nextQty : entry.previousQty,
      reservedDelta,
      ...(lineDeltas.length > 0 ? { lineDeltas } : {}),
      ...(previousActive && nextActive ? { reason: 'quantity_adjusted' } : {}),
    });
  }

  return transitions;
}

/**
 * 收集受状态或行变更影响的去重 variantId 列表（用于事务提交后的投影刷新与精确缓存失效）。
 */
export function collectAffectedVariantIds({
  previousLines = [],
  nextLines = [],
  previousVariantId = null,
  nextVariantId = null,
} = {}) {
  const ids = new Set();
  for (const line of Array.isArray(previousLines) ? previousLines : []) {
    const vid = line?.variantId ?? line?.variant_id;
    if (vid) ids.add(vid);
  }
  for (const line of Array.isArray(nextLines) ? nextLines : []) {
    const vid = line?.variantId ?? line?.variant_id;
    if (vid) ids.add(vid);
  }
  if (previousVariantId) ids.add(previousVariantId);
  if (nextVariantId) ids.add(nextVariantId);
  return [...ids];
}

export async function syncOrderDemandTransitions(demandService, payload) {
  const transitions = buildOrderDemandSyncTransitions(payload);
  for (const transition of transitions) {
    await demandService.syncOrderTransition(transition);
  }
  return transitions;
}

export async function syncOrderDemandTransitionsByLines(demandService, payload) {
  const transitions = buildOrderDemandSyncTransitionsByLines(payload);
  for (const transition of transitions) {
    await demandService.syncOrderTransition(transition);
  }
  return transitions;
}
