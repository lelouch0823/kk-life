import { generateId } from '../api/utils/id.js';
import { chunkArray } from '../lib/db/batch.js';
import { BadRequestError } from '../lib/hono/errors.js';
import {
  ORDER_RESERVATION_ACTIVE_STATUSES,
  normalizeOrderStatus,
} from '../../shared/utils/order-state-machine.js';
import { VariantDemandProjectionRepository } from '../repositories/VariantDemandProjectionRepository.js';
import { ProductProjectionRefreshService } from './ProductProjectionRefreshService.js';
import {
  buildBalanceDeltaUpsertStatement,
  buildBalanceReservedClampedReleaseStatement,
  buildBalanceReservedNetDeltaStatement,
  buildInventoryEventAndLedgerStatements,
  buildOrderLineReservationDeltaStatements,
  buildOrderReservationClearedAssertionStatement,
  buildUnifiedReservationEventStatements,
  normalizeInventoryWriteError,
} from './_shared/inventory-write-statements.js';
import { queryOrderLineCandidates, resolveOrderLineId } from './order-line-shared.js';

const DEMAND_RELEASE_STATUSES = new Set(['void', 'rejected', 'cancelled']);
const SHIPMENT_PREP_STATUSES = new Set(['shipping', 'fulfilled', 'delivered']);
const SHIPMENT_CONSUME_STATUSES = new Set(['fulfilled', 'delivered']);

function toNonNegativeInt(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.trunc(numeric);
}

function computeLineUnshippedQty(line = {}) {
  const ordered = toNonNegativeInt(line.ordered_qty ?? line.orderedQuantity ?? line.quantity);
  const cancelled = toNonNegativeInt(line.cancelled_qty ?? line.cancelledQuantity);
  const shipped = toNonNegativeInt(line.shipped_qty ?? line.shippedQuantity);
  return Math.max(ordered - cancelled - shipped, 0);
}

function getLineId(line = {}) {
  return line?.id || line?.order_line_id || line?.orderLineId || null;
}

function getLineVariantId(line = {}) {
  return line?.variant_id ?? line?.variantId ?? null;
}

export class DemandService {
  constructor(db, deps = {}) {
    this.db = db;
    this.projectionRepo = new VariantDemandProjectionRepository(db);
    this.productProjectionRefreshService =
      deps.productProjectionRefreshService || new ProductProjectionRefreshService(db);
  }

  async queryOrderLineCandidates(payload = {}, includeScopedFilters = true) {
    return queryOrderLineCandidates(this.db, payload, includeScopedFilters);
  }

  async resolveOrderLineId(payload = {}) {
    return resolveOrderLineId(this.db, payload);
  }

  /**
   * 批量读取订单在 order_line_reservations 台账中的权威预留快照（<= 90 参数分块）。
   *
   * @param {string[]} orderIds
   * @returns {Promise<Map<string, Array<{order_line_id: string, order_id: string, variant_id: string, held_qty: number, version: number}>>>}
   */
  async queryOrderLineReservationsByOrderIds(orderIds = []) {
    const map = new Map();
    const uniqueIds = [...new Set((Array.isArray(orderIds) ? orderIds : []).filter(Boolean))];
    if (uniqueIds.length === 0 || typeof this.db?.prepare !== 'function') {
      return map;
    }

    for (const idChunk of chunkArray(uniqueIds, 90)) {
      const placeholders = idChunk.map(() => '?').join(',');
      const stmt = this.db
        .prepare(
          `SELECT order_line_id, order_id, variant_id, held_qty, version, updated_at
           FROM order_line_reservations
           WHERE order_id IN (${placeholders})
           ORDER BY order_line_id ASC`
        )
        .bind(...idChunk);
      if (typeof stmt?.all !== 'function') continue;
      const { results = [] } = await stmt.all();
      for (const row of results || []) {
        if (!row?.order_id) continue;
        if (!map.has(row.order_id)) map.set(row.order_id, []);
        map.get(row.order_id).push({
          order_line_id: row.order_line_id,
          order_id: row.order_id,
          variant_id: row.variant_id,
          held_qty: toNonNegativeInt(row.held_qty),
          version: toNonNegativeInt(row.version),
          updated_at: Number(row.updated_at) || 0,
        });
      }
    }

    return map;
  }

  getTransitionEffect({ fromStatus = null, toStatus }) {
    const rawTo = String(toStatus || '')
      .trim()
      .toLowerCase();
    if (!rawTo) {
      throw new BadRequestError('toStatus is required');
    }
    const normalizedTo = normalizeOrderStatus(rawTo) || rawTo;
    const rawFrom = String(fromStatus || '')
      .trim()
      .toLowerCase();
    const normalizedFrom = rawFrom ? normalizeOrderStatus(rawFrom) || rawFrom : null;

    const fromActive = ORDER_RESERVATION_ACTIVE_STATUSES.has(normalizedFrom);
    const toActive = ORDER_RESERVATION_ACTIVE_STATUSES.has(normalizedTo);
    const entersReservation = !fromActive && toActive;
    const consumesReservation =
      fromActive && (SHIPMENT_CONSUME_STATUSES.has(rawTo) || normalizedTo === 'fulfilled');
    // 凡离开预留活跃态（含强退 pending、void、rejected、cancelled 等非消费态）均须释放预留，
    // 防止管理员强制回退 pending 后再确认双重预留或归档泄漏死预留。
    const releasesReservation = fromActive && !toActive && !consumesReservation;

    return {
      createsDemand: !fromActive && toActive,
      releasesDemand:
        fromActive &&
        (DEMAND_RELEASE_STATUSES.has(rawTo) ||
          DEMAND_RELEASE_STATUSES.has(normalizedTo) ||
          (!toActive && !consumesReservation)),
      stockDeductionPending: SHIPMENT_PREP_STATUSES.has(rawTo) || normalizedTo === 'fulfilled',
      entersReservation,
      releasesReservation,
      consumesReservation,
    };
  }

  /**
   * P0-1 / ORD-02：经由 B1 单一原子库存引擎构建净差额预留变更语句组
   * （order_line_reservations + inventory_balances + inventory_ledger + inventory_events），
   * 供 OrderStateTransitionService / OrderCommandService / OrderCreationService 直接并入单一原子 D1 batch。
   */
  buildNetReservationDeltaStatements(payload = {}) {
    if (typeof this.db?.prepare !== 'function' || !payload?.variantId) {
      return [];
    }
    const timestamp = Number(payload.timestamp) || Date.now();
    const lineDeltas = Array.isArray(payload.lineDeltas)
      ? payload.lineDeltas.filter((item) => item?.orderLineId && Number(item?.delta))
      : [];

    // 若携带多行同变体行级差额（lineDeltas），逐行更新 order_line_reservations 并写入精确 order_line_id 的
    // inventory_events，同时将 inventory_balances.reserved 与 variant 级 inventory_ledger 合并为单条净差额写入，
    // 兼顾行粒度事件溯源与 D1 单 batch 语句数预算。
    if (lineDeltas.length > 0 && payload.orderId) {
      const statements = [];
      let totalDelta = 0;
      const metadataObj = {
        fromStatus: payload.fromStatus || null,
        toStatus: payload.toStatus || null,
        ...(payload.reason ? { reason: payload.reason } : {}),
      };
      const serializedMetadata = JSON.stringify(metadataObj);

      for (const lineItem of lineDeltas) {
        const delta = Math.trunc(Number(lineItem.delta) || 0);
        if (delta === 0) continue;
        totalDelta += delta;
        if (payload.updateLineReservation !== false) {
          statements.push(
            ...buildOrderLineReservationDeltaStatements(this.db, {
              orderLineId: lineItem.orderLineId,
              orderId: payload.orderId,
              variantId: payload.variantId,
              reservedDelta: delta,
              expectedHeldQty: lineItem.expectedHeldQty ?? null,
              expectedVersion: lineItem.expectedVersion ?? null,
              timestamp,
            })
          );
        }
        const lineEventType = delta > 0 ? 'reservation_hold' : 'reservation_release';
        statements.push(
          this.db
            .prepare(
              `INSERT INTO inventory_events (
                 id, variant_id, order_line_id, purchase_receipt_id, event_type, quantity_delta,
                 source_type, source_id, metadata, occurred_at, created_at
               ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              generateId(),
              payload.variantId,
              lineItem.orderLineId,
              lineEventType,
              delta,
              'order',
              payload.orderId,
              serializedMetadata,
              timestamp,
              timestamp
            )
        );
      }

      if (totalDelta !== 0) {
        const netEventType = totalDelta > 0 ? 'reservation_hold' : 'reservation_release';
        statements.push(
          buildBalanceReservedNetDeltaStatement(this.db, {
            variantId: payload.variantId,
            reservedDelta: totalDelta,
            timestamp,
          }),
          this.db
            .prepare(
              `INSERT INTO inventory_ledger (
                 id, variant_id, event_type, quantity_delta, reference_type, reference_id, occurred_at, metadata, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              generateId(),
              payload.variantId,
              netEventType,
              totalDelta,
              'order',
              payload.orderId,
              timestamp,
              serializedMetadata,
              timestamp
            )
        );
      }
      return statements;
    }

    const reservedDelta = Math.trunc(Number(payload.reservedDelta) || 0);
    if (!Number.isFinite(reservedDelta) || reservedDelta === 0) {
      return [];
    }

    return buildUnifiedReservationEventStatements(this.db, {
      orderId: payload.orderId || null,
      orderLineId: payload.orderLineId || null,
      variantId: payload.variantId,
      reservedDelta,
      expectedHeldQty: payload.expectedHeldQty ?? null,
      expectedVersion: payload.expectedVersion ?? null,
      updateLineReservation: payload.updateLineReservation !== false,
      fromStatus: payload.fromStatus || null,
      toStatus: payload.toStatus || null,
      reason: payload.reason || null,
      timestamp,
    });
  }

  /**
   * P0-1 订单行粒度权威预留同步引擎（基于实时 order_line_reservations 台账）：
   * - 离开活跃态（confirmed/production/shipping/arrived -> pending/void/rejected/fulfilled）：
   *   直接以 order_line_reservations 当前 held_qty & version 为权威真源逐行 CAS 清零并扣减
   *   inventory_balances.reserved + 写入精确 reservation_release 事件，末尾追加整单预留归零断言，
   *   彻底消灭多行订单强退并发盗扣他单预留；
   * - 进入活跃态：以库内实时未发量写入 order_line_reservations + reservation_hold；
   * - 活跃态改量/换绑/行重写：同 batch 精确差额对账并维护每行 order_line_reservations。
   */
  buildOrderLineReservationSyncStatements({
    orderId,
    previousStatus = null,
    nextStatus,
    previousLines = [],
    nextLines = [],
    existingReservations = [],
    previousFallback = {},
    nextFallback = {},
    linesRewritten = false,
    reason = null,
    timestamp = Date.now(),
  }) {
    if (typeof this.db?.prepare !== 'function' || !orderId) {
      return { statements: [], affectedVariantIds: [] };
    }

    const normalizedPrev = previousStatus ? normalizeOrderStatus(previousStatus) || previousStatus : null;
    const normalizedNext = normalizeOrderStatus(nextStatus) || nextStatus;
    const prevActive = ORDER_RESERVATION_ACTIVE_STATUSES.has(normalizedPrev);
    const nextActive = ORDER_RESERVATION_ACTIVE_STATUSES.has(normalizedNext);
    const reservations = Array.isArray(existingReservations) ? existingReservations : [];

    if (!prevActive && !nextActive && reservations.every((r) => toNonNegativeInt(r.held_qty) === 0)) {
      return { statements: [], affectedVariantIds: [] };
    }

    const statements = [];
    const affectedVariantIds = new Set();

    // 1. 离开预留活跃态（含强退 pending、作废 void、驳回 rejected、完成 fulfilled）
    if (!nextActive) {
      if (reservations.length > 0) {
        const variantReleaseTotals = new Map();
        for (const row of reservations) {
          const held = toNonNegativeInt(row.held_qty);
          if (held <= 0 || !row.variant_id) continue;
          affectedVariantIds.add(row.variant_id);
          // 逐行以 (held_qty, version) 严格 CAS 清零，若并发 shipLine 改动过本行，整批 409 回滚！
          statements.push(
            ...buildOrderLineReservationDeltaStatements(this.db, {
              orderLineId: row.order_line_id,
              orderId,
              variantId: row.variant_id,
              reservedDelta: -held,
              expectedHeldQty: held,
              expectedVersion: toNonNegativeInt(row.version),
              timestamp,
            }),
            ...buildInventoryEventAndLedgerStatements(this.db, {
              variantId: row.variant_id,
              orderLineId: row.order_line_id,
              eventType: 'reservation_release',
              quantityDelta: -held,
              referenceType: 'order',
              referenceId: orderId,
              metadata: {
                fromStatus: normalizedPrev,
                toStatus: normalizedNext,
                ...(reason ? { reason } : {}),
              },
              timestamp,
            }).statements
          );
          variantReleaseTotals.set(
            row.variant_id,
            (variantReleaseTotals.get(row.variant_id) || 0) + held
          );
        }

        for (const [variantId, totalRelease] of variantReleaseTotals.entries()) {
          if (totalRelease <= 0) continue;
          statements.push(
            buildBalanceReservedNetDeltaStatement(this.db, {
              variantId,
              reservedDelta: -totalRelease,
              timestamp,
            })
          );
        }
        statements.push(buildOrderReservationClearedAssertionStatement(this.db, orderId));
        return { statements, affectedVariantIds: [...affectedVariantIds] };
      }

      // 兼容：若历史/直插订单尚未在 order_line_reservations 建行，按实时未发量温和释放并仍断言台账为空
      if (prevActive) {
        const legacyLines =
          Array.isArray(previousLines) && previousLines.length > 0
            ? previousLines
            : previousFallback?.variantId
              ? [
                  {
                    id: previousFallback.orderLineId || null,
                    variant_id: previousFallback.variantId,
                    ordered_qty: previousFallback.quantity || 0,
                    cancelled_qty: 0,
                    shipped_qty: 0,
                  },
                ]
              : [];
        const variantTotals = new Map();
        for (const line of legacyLines) {
          const variantId = getLineVariantId(line);
          const unshipped = computeLineUnshippedQty(line);
          if (!variantId || unshipped <= 0) continue;
          affectedVariantIds.add(variantId);
          variantTotals.set(variantId, (variantTotals.get(variantId) || 0) + unshipped);
          statements.push(
            ...buildInventoryEventAndLedgerStatements(this.db, {
              variantId,
              orderLineId: getLineId(line),
              eventType: 'reservation_release',
              quantityDelta: -unshipped,
              referenceType: 'order',
              referenceId: orderId,
              metadata: {
                fromStatus: normalizedPrev,
                toStatus: normalizedNext,
                ...(reason ? { reason } : {}),
              },
              timestamp,
            }).statements
          );
        }
        for (const [variantId, totalRelease] of variantTotals.entries()) {
          statements.push(
            buildBalanceReservedNetDeltaStatement(this.db, {
              variantId,
              reservedDelta: -totalRelease,
              timestamp,
            })
          );
        }
        statements.push(buildOrderReservationClearedAssertionStatement(this.db, orderId));
      }
      return { statements, affectedVariantIds: [...affectedVariantIds] };
    }

    // 2. 活跃态下整单重写行（DELETE order_lines 级联清掉旧 order_line_reservations 后重新建行）
    if (linesRewritten) {
      const oldByVariant = new Map();
      if (prevActive) {
        if (reservations.length > 0) {
          for (const row of reservations) {
            const held = toNonNegativeInt(row.held_qty);
            if (!row.variant_id || held <= 0) continue;
            affectedVariantIds.add(row.variant_id);
            oldByVariant.set(row.variant_id, (oldByVariant.get(row.variant_id) || 0) + held);
          }
        } else {
          for (const line of Array.isArray(previousLines) ? previousLines : []) {
            const variantId = getLineVariantId(line);
            const qty = computeLineUnshippedQty(line);
            if (!variantId || qty <= 0) continue;
            affectedVariantIds.add(variantId);
            oldByVariant.set(variantId, (oldByVariant.get(variantId) || 0) + qty);
          }
        }
      }

      const newByVariant = new Map();
      for (const line of Array.isArray(nextLines) ? nextLines : []) {
        const lineId = getLineId(line);
        const variantId = getLineVariantId(line);
        const qty = computeLineUnshippedQty(line);
        if (!variantId || qty <= 0) continue;
        affectedVariantIds.add(variantId);
        newByVariant.set(variantId, (newByVariant.get(variantId) || 0) + qty);
        if (lineId) {
          statements.push(
            ...buildOrderLineReservationDeltaStatements(this.db, {
              orderLineId: lineId,
              orderId,
              variantId,
              reservedDelta: qty,
              timestamp,
            })
          );
        }
      }

      const allVariants = new Set([...oldByVariant.keys(), ...newByVariant.keys()]);
      for (const variantId of allVariants) {
        const netDelta = (newByVariant.get(variantId) || 0) - (oldByVariant.get(variantId) || 0);
        if (netDelta === 0) continue;
        statements.push(
          ...buildUnifiedReservationEventStatements(this.db, {
            orderId,
            orderLineId: null,
            variantId,
            reservedDelta: netDelta,
            updateLineReservation: false,
            fromStatus: normalizedPrev,
            toStatus: normalizedNext,
            reason: reason || (prevActive ? 'lines_rewritten' : null),
            timestamp,
          })
        );
      }
      return { statements, affectedVariantIds: [...affectedVariantIds] };
    }

    // 3. 进入活跃态或活跃态常规行更新（按行与既有 order_line_reservations 对账）
    const existingByLineId = new Map(reservations.map((r) => [r.order_line_id, r]));
    const targetLines =
      Array.isArray(nextLines) && nextLines.length > 0
        ? nextLines
        : nextFallback?.variantId
          ? [
              {
                id: nextFallback.orderLineId || null,
                variant_id: nextFallback.variantId,
                ordered_qty: nextFallback.quantity || 0,
                cancelled_qty: 0,
                shipped_qty: 0,
              },
            ]
          : [];

    const variantNetDeltas = new Map();
    const handledLineIds = new Set();

    for (const line of targetLines) {
      const lineId = getLineId(line);
      const nextVariantId = getLineVariantId(line);
      const desiredHeld = nextVariantId ? computeLineUnshippedQty(line) : 0;
      const existing = lineId ? existingByLineId.get(lineId) : null;
      if (lineId) handledLineIds.add(lineId);

      // 若行原本持有旧变体预留且本次换绑变体或解绑：先按 CAS 清零旧变体预留
      if (existing && existing.held_qty > 0 && existing.variant_id !== nextVariantId) {
        affectedVariantIds.add(existing.variant_id);
        statements.push(
          ...buildOrderLineReservationDeltaStatements(this.db, {
            orderLineId: existing.order_line_id,
            orderId,
            variantId: existing.variant_id,
            reservedDelta: -existing.held_qty,
            expectedHeldQty: existing.held_qty,
            expectedVersion: existing.version,
            timestamp,
          }),
          ...buildInventoryEventAndLedgerStatements(this.db, {
            variantId: existing.variant_id,
            orderLineId: existing.order_line_id,
            eventType: 'reservation_release',
            quantityDelta: -existing.held_qty,
            referenceType: 'order',
            referenceId: orderId,
            metadata: {
              fromStatus: normalizedPrev,
              toStatus: normalizedNext,
              reason: reason || 'variant_rebound',
            },
            timestamp,
          }).statements
        );
        variantNetDeltas.set(
          existing.variant_id,
          (variantNetDeltas.get(existing.variant_id) || 0) - existing.held_qty
        );

        if (nextVariantId && desiredHeld > 0) {
          affectedVariantIds.add(nextVariantId);
          statements.push(
            ...buildOrderLineReservationDeltaStatements(this.db, {
              orderLineId: lineId,
              orderId,
              variantId: nextVariantId,
              reservedDelta: desiredHeld,
              expectedHeldQty: 0,
              expectedVersion: existing.version + 1,
              timestamp,
            }),
            ...buildInventoryEventAndLedgerStatements(this.db, {
              variantId: nextVariantId,
              orderLineId: lineId,
              eventType: 'reservation_hold',
              quantityDelta: desiredHeld,
              referenceType: 'order',
              referenceId: orderId,
              metadata: {
                fromStatus: normalizedPrev,
                toStatus: normalizedNext,
                reason: reason || 'variant_rebound',
              },
              timestamp,
            }).statements
          );
          variantNetDeltas.set(
            nextVariantId,
            (variantNetDeltas.get(nextVariantId) || 0) + desiredHeld
          );
        }
        continue;
      }

      if (!nextVariantId) continue;

      const prevLine = lineId
        ? (Array.isArray(previousLines) ? previousLines : []).find((l) => getLineId(l) === lineId)
        : null;
      const currentHeld = existing
        ? existing.held_qty
        : prevActive && prevLine && getLineVariantId(prevLine) === nextVariantId
          ? computeLineUnshippedQty(prevLine)
          : 0;
      const delta = desiredHeld - currentHeld;
      if (delta === 0) continue;

      affectedVariantIds.add(nextVariantId);
      if (lineId) {
        if (existing) {
          statements.push(
            ...buildOrderLineReservationDeltaStatements(this.db, {
              orderLineId: lineId,
              orderId,
              variantId: nextVariantId,
              reservedDelta: delta,
              expectedHeldQty: existing.held_qty,
              expectedVersion: existing.version,
              timestamp,
            })
          );
        } else if (desiredHeld > 0) {
          // 首次建行或未在台账中存在：若为增量加锁则幂等写入期望持有量
          statements.push(
            ...buildOrderLineReservationDeltaStatements(this.db, {
              orderLineId: lineId,
              orderId,
              variantId: nextVariantId,
              reservedDelta: delta > 0 ? desiredHeld : delta,
              expectedHeldQty: prevActive ? null : 0,
              timestamp,
            })
          );
        }
      }

      const eventType = delta > 0 ? 'reservation_hold' : 'reservation_release';
      statements.push(
        ...buildInventoryEventAndLedgerStatements(this.db, {
          variantId: nextVariantId,
          orderLineId: lineId,
          eventType,
          quantityDelta: delta,
          referenceType: 'order',
          referenceId: orderId,
          metadata: {
            fromStatus: normalizedPrev,
            toStatus: normalizedNext,
            ...(reason ? { reason } : prevActive ? { reason: 'quantity_adjusted' } : {}),
          },
          timestamp,
        }).statements
      );
      variantNetDeltas.set(nextVariantId, (variantNetDeltas.get(nextVariantId) || 0) + delta);
    }

    // 清理未出现在 targetLines 中的遗留台账行（如旧行解绑变体）
    for (const row of reservations) {
      if (handledLineIds.has(row.order_line_id)) continue;
      if (row.held_qty <= 0 || !row.variant_id) continue;
      affectedVariantIds.add(row.variant_id);
      statements.push(
        ...buildOrderLineReservationDeltaStatements(this.db, {
          orderLineId: row.order_line_id,
          orderId,
          variantId: row.variant_id,
          reservedDelta: -row.held_qty,
          expectedHeldQty: row.held_qty,
          expectedVersion: row.version,
          timestamp,
        }),
        ...buildInventoryEventAndLedgerStatements(this.db, {
          variantId: row.variant_id,
          orderLineId: row.order_line_id,
          eventType: 'reservation_release',
          quantityDelta: -row.held_qty,
          referenceType: 'order',
          referenceId: orderId,
          metadata: {
            fromStatus: normalizedPrev,
            toStatus: normalizedNext,
            reason: reason || 'line_removed',
          },
          timestamp,
        }).statements
      );
      variantNetDeltas.set(
        row.variant_id,
        (variantNetDeltas.get(row.variant_id) || 0) - row.held_qty
      );
    }

    for (const [variantId, netDelta] of variantNetDeltas.entries()) {
      if (netDelta === 0) continue;
      statements.push(
        buildBalanceReservedNetDeltaStatement(this.db, {
          variantId,
          reservedDelta: netDelta,
          timestamp,
        })
      );
    }

    return { statements, affectedVariantIds: [...affectedVariantIds] };
  }

  /**
   * 批量构建多个订单/行需求净差额同步语句，用于单 batch 原子提交。
   */
  buildSyncStatements(transitions = [], { timestamp = Date.now() } = {}) {
    const statements = [];
    const affectedVariantIds = new Set();

    for (const transition of Array.isArray(transitions) ? transitions : []) {
      if (!transition?.variantId) continue;

      let reservedDelta;
      if (transition.reservedDelta !== undefined && transition.reservedDelta !== null) {
        reservedDelta = Math.trunc(Number(transition.reservedDelta) || 0);
      } else {
        const effect = this.getTransitionEffect(transition);
        const quantity = Math.max(0, Math.trunc(Number(transition.quantity) || 0));
        reservedDelta = 0;
        if (effect.entersReservation) reservedDelta += quantity;
        if (effect.releasesReservation || effect.consumesReservation) reservedDelta -= quantity;
      }

      const hasLineDeltas =
        Array.isArray(transition.lineDeltas) && transition.lineDeltas.length > 0;
      if (reservedDelta === 0 && !hasLineDeltas) continue;

      affectedVariantIds.add(transition.variantId);
      statements.push(
        ...this.buildNetReservationDeltaStatements({
          orderId: transition.orderId || null,
          orderLineId: transition.orderLineId || null,
          variantId: transition.variantId,
          reservedDelta,
          lineDeltas: transition.lineDeltas || null,
          updateLineReservation: transition.updateLineReservation,
          fromStatus: transition.fromStatus || null,
          toStatus: transition.toStatus || null,
          reason: transition.reason || null,
          timestamp,
        })
      );
    }

    return {
      statements,
      affectedVariantIds: [...affectedVariantIds],
    };
  }

  /**
   * 事务提交后统一刷新受影响变体的商品投影与需求投影。
   */
  async refreshProjectionsByVariantIds(variantIds = []) {
    const uniqueIds = [...new Set((Array.isArray(variantIds) ? variantIds : []).filter(Boolean))];
    if (uniqueIds.length === 0) return;

    await this.productProjectionRefreshService.refreshByVariantIds(uniqueIds);
    for (const variantId of uniqueIds) {
      await this.projectionRepo.refreshByVariantId(variantId);
    }
  }

  async syncOrderTransition(payload = {}) {
    const effect = this.getTransitionEffect(payload);
    const hasExplicitDelta =
      payload?.reservedDelta !== undefined &&
      payload?.reservedDelta !== null &&
      Number.isFinite(Number(payload.reservedDelta));
    const quantity = Math.max(0, Number(payload?.quantity) || 0);

    let reservationDelta = 0;
    if (hasExplicitDelta) {
      reservationDelta = Math.trunc(Number(payload.reservedDelta));
    } else {
      if (effect.entersReservation) reservationDelta += quantity;
      if (effect.releasesReservation || effect.consumesReservation) reservationDelta -= quantity;
    }

    const result = {
      ...effect,
      reservationDelta,
      shipmentDelta: effect.consumesReservation ? -quantity : 0,
    };

    const hasMultiLineDeltas =
      Array.isArray(payload?.lineDeltas) &&
      payload.lineDeltas.length > 0 &&
      Boolean(payload?.orderId);

    if (
      typeof this.db?.prepare === 'function' &&
      payload?.variantId &&
      (reservationDelta !== 0 || hasMultiLineDeltas)
    ) {
      const timestamp = Date.now();
      const sourceId = payload.orderId || payload.variantId;
      const reservationMetadata = JSON.stringify({
        fromStatus: payload.fromStatus || null,
        toStatus: payload.toStatus || null,
        ...(payload.reason ? { reason: payload.reason } : {}),
      });

      // 多行同变体路径（如 OrderCreationService / syncOrderDemandTransitionsByLines）：
      // 跳过单行 resolveOrderLineId，按每行 lineDeltas 批量维护 order_line_reservations 与逐行 inventory_events，
      // 与变体级 inventory_balances + inventory_ledger 同 batch 原子落盘。
      if (hasMultiLineDeltas) {
        const mergedLineDeltas = new Map();
        for (const entry of payload.lineDeltas) {
          const lid = entry?.orderLineId ? String(entry.orderLineId) : null;
          const delta = Math.trunc(Number(entry?.reservedDelta ?? entry?.delta) || 0);
          if (!lid || delta === 0) continue;
          mergedLineDeltas.set(lid, (mergedLineDeltas.get(lid) || 0) + delta);
        }

        if (mergedLineDeltas.size > 0) {
          const existingReservationsByLine = new Map();
          let hasReservationTable = true;
          try {
            const byOrder = await this.queryOrderLineReservationsByOrderIds([payload.orderId]);
            const rows = byOrder.get(payload.orderId) || [];
            for (const row of rows) {
              if (row?.order_line_id) {
                existingReservationsByLine.set(String(row.order_line_id), row);
              }
            }
          } catch (queryErr) {
            const msg = String(queryErr?.message || queryErr || '').toLowerCase();
            if (msg.includes('no such table') || msg.includes('unexpected sql')) {
              hasReservationTable = false;
            } else {
              throw queryErr;
            }
          }

          const lineReservationStatements = [];
          const lineEventStatements = [];
          let effectiveVariantDelta = 0;

          for (const [lineId, rawDelta] of mergedLineDeltas.entries()) {
            if (rawDelta === 0) continue;
            const existingRow = existingReservationsByLine.get(lineId) || null;
            let effectiveLineDelta = rawDelta;

            if (hasReservationTable) {
              if (rawDelta > 0) {
                lineReservationStatements.push(
                  ...buildOrderLineReservationDeltaStatements(this.db, {
                    orderLineId: lineId,
                    orderId: payload.orderId,
                    variantId: payload.variantId,
                    reservedDelta: rawDelta,
                    expectedHeldQty: existingRow ? toNonNegativeInt(existingRow.held_qty) : null,
                    expectedVersion: existingRow ? toNonNegativeInt(existingRow.version) : null,
                    timestamp,
                  })
                );
              } else {
                const currentHeld = existingRow ? toNonNegativeInt(existingRow.held_qty) : 0;
                const boundedRelease = Math.min(Math.abs(rawDelta), currentHeld);
                effectiveLineDelta = -boundedRelease;
                if (boundedRelease > 0) {
                  lineReservationStatements.push(
                    ...buildOrderLineReservationDeltaStatements(this.db, {
                      orderLineId: lineId,
                      orderId: payload.orderId,
                      variantId: payload.variantId,
                      reservedDelta: -boundedRelease,
                      expectedHeldQty: currentHeld,
                      expectedVersion: toNonNegativeInt(existingRow.version),
                      timestamp,
                    })
                  );
                }
              }
            }

            if (effectiveLineDelta !== 0) {
              effectiveVariantDelta += effectiveLineDelta;
              const lineEventType =
                effectiveLineDelta > 0 ? 'reservation_hold' : 'reservation_release';
              lineEventStatements.push(
                this.db
                  .prepare(
                    `INSERT INTO inventory_events (
                      id, variant_id, order_line_id, purchase_receipt_id, event_type, quantity_delta,
                      source_type, source_id, metadata, occurred_at, created_at
                    ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`
                  )
                  .bind(
                    generateId(),
                    payload.variantId,
                    lineId,
                    lineEventType,
                    effectiveLineDelta,
                    'order',
                    sourceId,
                    reservationMetadata,
                    timestamp,
                    timestamp
                  )
              );
            }
          }

          if (effectiveVariantDelta !== 0 || lineReservationStatements.length > 0) {
            try {
              const isRelease = effectiveVariantDelta < 0;
              const variantEventType =
                effectiveVariantDelta > 0 ? 'reservation_hold' : 'reservation_release';
              const readReservedBefore = this.db
                .prepare('SELECT reserved FROM inventory_balances WHERE variant_id = ?')
                .bind(payload.variantId);
              const balanceStatement =
                effectiveVariantDelta !== 0
                  ? hasExplicitDelta
                    ? buildBalanceReservedNetDeltaStatement(this.db, {
                        variantId: payload.variantId,
                        reservedDelta: effectiveVariantDelta,
                        timestamp,
                      })
                    : isRelease
                      ? buildBalanceReservedClampedReleaseStatement(this.db, {
                          variantId: payload.variantId,
                          reservedDelta: effectiveVariantDelta,
                          timestamp,
                        })
                      : buildBalanceDeltaUpsertStatement(this.db, {
                          variantId: payload.variantId,
                          onHandDelta: 0,
                          reservedDelta: effectiveVariantDelta,
                          timestamp,
                        })
                  : null;
              const readReservedAfter = this.db
                .prepare('SELECT reserved FROM inventory_balances WHERE variant_id = ?')
                .bind(payload.variantId);

              const batchStatements = [
                ...(isRelease ? [readReservedBefore] : []),
                ...lineReservationStatements,
                ...(balanceStatement ? [balanceStatement] : []),
                ...(effectiveVariantDelta !== 0
                  ? [
                      this.db
                        .prepare(
                          `INSERT INTO inventory_ledger (id, variant_id, event_type, quantity_delta, reference_type, reference_id, occurred_at, metadata, created_at)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
                        )
                        .bind(
                          generateId(),
                          payload.variantId,
                          variantEventType,
                          effectiveVariantDelta,
                          'order',
                          sourceId,
                          timestamp,
                          reservationMetadata,
                          timestamp
                        ),
                    ]
                  : []),
                ...lineEventStatements,
                ...(isRelease ? [readReservedAfter] : []),
              ];

              const batchResults = await this.db.batch(batchStatements);
              if (isRelease) {
                const reservedBefore = Number(batchResults?.[0]?.results?.[0]?.reserved ?? 0);
                const reservedAfter = Number(
                  batchResults?.[batchResults.length - 1]?.results?.[0]?.reserved ?? 0
                );
                const actualDelta = reservedAfter - reservedBefore;
                if (actualDelta !== effectiveVariantDelta) {
                  console.warn(
                    `[DemandService] reservation release clamped: variant=${payload.variantId} ` +
                      `order=${sourceId} requested=${effectiveVariantDelta} actual=${actualDelta} ` +
                      `(pool ${reservedBefore} -> ${reservedAfter}); ` +
                      `reservation ledger drift detected — needs reconciliation`
                  );
                }
              }
            } catch (error) {
              throw normalizeInventoryWriteError(error, '库存预留越限，操作已回滚');
            }
          }

          await this.refreshProjectionsByVariantIds([payload.variantId]);
          return {
            ...result,
            reservationDelta: effectiveVariantDelta,
          };
        }
      }

      const orderLineId = await this.resolveOrderLineId(payload);
      const eventType = reservationDelta > 0 ? 'reservation_hold' : 'reservation_release';

      // 若存在 orderLineId 与 orderId，优先同步更新 order_line_reservations（兼容无该表的轻量单测）
      let lineReservationStatements = [];
      if (orderLineId && payload.orderId) {
        let existingLineReservation = null;
        try {
          const checkStmt = this.db
            .prepare(
              'SELECT held_qty, version FROM order_line_reservations WHERE order_line_id = ?'
            )
            .bind(orderLineId);
          if (typeof checkStmt?.first === 'function') {
            existingLineReservation = await checkStmt.first();
          }
        } catch {
          existingLineReservation = null;
        }
        if (reservationDelta > 0) {
          lineReservationStatements = buildOrderLineReservationDeltaStatements(this.db, {
            orderLineId,
            orderId: payload.orderId,
            variantId: payload.variantId,
            reservedDelta: reservationDelta,
            expectedHeldQty: existingLineReservation ? toNonNegativeInt(existingLineReservation.held_qty) : null,
            expectedVersion: existingLineReservation ? toNonNegativeInt(existingLineReservation.version) : null,
            timestamp,
          });
        } else if (existingLineReservation && toNonNegativeInt(existingLineReservation.held_qty) > 0) {
          const boundedRelease = Math.min(
            Math.abs(reservationDelta),
            toNonNegativeInt(existingLineReservation.held_qty)
          );
          lineReservationStatements = buildOrderLineReservationDeltaStatements(this.db, {
            orderLineId,
            orderId: payload.orderId,
            variantId: payload.variantId,
            reservedDelta: -boundedRelease,
            expectedHeldQty: toNonNegativeInt(existingLineReservation.held_qty),
            expectedVersion: toNonNegativeInt(existingLineReservation.version),
            timestamp,
          });
        }
      }

      try {
        const isRelease = reservationDelta < 0;
        const readReservedBefore = this.db
          .prepare('SELECT reserved FROM inventory_balances WHERE variant_id = ?')
          .bind(payload.variantId);
        const balanceStatement = hasExplicitDelta
          ? buildBalanceReservedNetDeltaStatement(this.db, {
              variantId: payload.variantId,
              reservedDelta: reservationDelta,
              timestamp,
            })
          : isRelease
            ? buildBalanceReservedClampedReleaseStatement(this.db, {
                variantId: payload.variantId,
                reservedDelta: reservationDelta,
                timestamp,
              })
            : buildBalanceDeltaUpsertStatement(this.db, {
                variantId: payload.variantId,
                onHandDelta: 0,
                reservedDelta: reservationDelta,
                timestamp,
              });
        const readReservedAfter = this.db
          .prepare('SELECT reserved FROM inventory_balances WHERE variant_id = ?')
          .bind(payload.variantId);

        const batchResults = await this.db.batch([
          ...(isRelease ? [readReservedBefore] : []),
          ...lineReservationStatements,
          balanceStatement,
          this.db
            .prepare(
              `INSERT INTO inventory_ledger (id, variant_id, event_type, quantity_delta, reference_type, reference_id, occurred_at, metadata, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              generateId(),
              payload.variantId,
              eventType,
              reservationDelta,
              'order',
              sourceId,
              timestamp,
              reservationMetadata,
              timestamp
            ),
          this.db
            .prepare(
              `INSERT INTO inventory_events (
            id, variant_id, order_line_id, purchase_receipt_id, event_type, quantity_delta,
            source_type, source_id, metadata, occurred_at, created_at
          ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              generateId(),
              payload.variantId,
              orderLineId,
              eventType,
              reservationDelta,
              'order',
              sourceId,
              reservationMetadata,
              timestamp,
              timestamp
            ),
          ...(isRelease ? [readReservedAfter] : []),
        ]);

        if (isRelease) {
          const reservedBefore = Number(batchResults?.[0]?.results?.[0]?.reserved ?? 0);
          const reservedAfter = Number(
            batchResults?.[batchResults.length - 1]?.results?.[0]?.reserved ?? 0
          );
          const actualDelta = reservedAfter - reservedBefore;
          if (actualDelta !== reservationDelta) {
            console.warn(
              `[DemandService] reservation release clamped: variant=${payload.variantId} ` +
                `order=${sourceId} requested=${reservationDelta} actual=${actualDelta} ` +
                `(pool ${reservedBefore} -> ${reservedAfter}); ` +
                `reservation ledger drift detected — needs reconciliation`
            );
          }
        }
      } catch (error) {
        throw normalizeInventoryWriteError(error, '库存预留越限，操作已回滚');
      }
      await this.productProjectionRefreshService.refreshByVariantIds([payload.variantId]);
    }

    const fromStatus = normalizeOrderStatus(payload?.fromStatus) || '';
    const toStatus = normalizeOrderStatus(payload?.toStatus) || '';
    const projectionNeedsRefresh =
      Boolean(payload?.variantId) &&
      (reservationDelta !== 0 ||
        (fromStatus !== toStatus &&
          (ORDER_RESERVATION_ACTIVE_STATUSES.has(fromStatus) ||
            ORDER_RESERVATION_ACTIVE_STATUSES.has(toStatus) ||
            effect.createsDemand ||
            effect.releasesDemand)));
    if (projectionNeedsRefresh) {
      await this.projectionRepo.refreshByVariantId(payload.variantId);
    }

    return result;
  }

  async getDemandSummaryByVariant() {
    const rows = await this.projectionRepo.listAll();
    return rows.map((row) => ({
      variant_id: row.variant_id,
      total_demand: Number(row.total_demand || 0),
      order_count: Number(row.order_count || 0),
      order_ids: Array.isArray(row.order_ids) ? row.order_ids : [],
    }));
  }
}
