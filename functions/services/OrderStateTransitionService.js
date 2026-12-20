/**
 * 订单原子状态机服务 (OrderStateTransitionService · ORD-02 / ORD-07)
 * =====================================================================
 *
 * 将订单状态转换（单单 `PATCH /:id/status` 与批量 `POST /batch`）收敛为单一原子 D1 Batch：
 * 1. 强制由调用方传入预期前态（`expectedCurrentStatus` / `expectedStatusById`），
 *    杜绝并发请求通过“等值自迁移”击穿乐观锁并双次触发 DemandService；
 * 2. 当 `fromStatus === toStatus` 时严格短路（`transitioned: false`），零写库、零预留、零重复事件；
 * 3. 同一次 `executeAtomicBatch` 原子落盘：
 *    `UPDATE orders (WHERE status = ? AND archived_at IS NULL [guards])` + `changes() = 1`
 *    + `order_lines` 单/多行状态与终态取消同步 + 终态 `order_line_allocations` 全量释放
 *    + `DemandService` 净差额预留变更（`inventory_balances` + `inventory_ledger` + `inventory_events`）
 *    + `order_timeline` + `domain_outbox` + `outbox_consumer_jobs`
 *    + 可选幂等 `finalizeStatement` + `changes() = 1`；
 * 4. 事务提交后统一刷新受影响变体的商品投影与需求投影。
 *
 * @module services/OrderStateTransitionService
 */

import { generateId, now } from '../api/utils/id.js';
import { chunkArray, executeAtomicBatch } from '../lib/db/batch.js';
import { D1_MAX_BATCH_SIZE } from '../api/utils/constants.js';
import { BadRequestError, ConflictError } from '../lib/hono/errors.js';
import { normalizeOrderStatus } from '../../shared/utils/order-state-machine.js';
import { OrderTimelineRepository } from '../repositories/OrderTimelineRepository.js';
import { DomainOutboxRepository } from '../repositories/DomainOutboxRepository.js';
import { DOMAIN_EVENT_CATALOG } from './DomainEventCatalog.js';
import { DemandService } from './DemandService.js';
import {
  buildOrderDemandSyncTransitionsByLines,
  collectAffectedVariantIds,
  normalizeLinesForNextStatus,
} from '../api/utils/order-demand-sync.js';
import {
  assertSingleBatchAtomicity,
  prepareBatchUpdateStatusStatements,
  prepareUpdateStatusStatements,
} from '../repositories/order/mutations.js';
import {
  isPreviousWriteAssertionError,
  normalizeGuardedOrderUpdateError,
} from '../repositories/order/mutation-helpers.js';
import { normalizeInventoryWriteError } from './_shared/inventory-write-statements.js';

function buildOutboxEventRecords(events = [], { timestamp, commandId, correlationId, uuidFn }) {
  const effectiveCommandId = commandId || uuidFn();
  const effectiveCorrelationId = correlationId || effectiveCommandId;
  return events.map((event, index) => ({
    id: uuidFn(),
    command_id: effectiveCommandId,
    sequence_in_command: index + 1,
    event_type: event.event_type,
    event_version: 1,
    aggregate_type: event.aggregate_type,
    aggregate_id: event.aggregate_id,
    correlation_id: effectiveCorrelationId,
    causation_id: effectiveCommandId,
    idempotency_key: `${effectiveCommandId}:${event.aggregate_id}:${event.event_type}:${index + 1}`,
    payload_json: JSON.stringify(event.payload || {}),
    occurred_at: timestamp,
  }));
}

async function fetchOrderLinesByOrderIds(db, orderIds = []) {
  const uniqueIds = [...new Set((Array.isArray(orderIds) ? orderIds : []).filter(Boolean))];
  const map = new Map();
  if (uniqueIds.length === 0 || typeof db?.prepare !== 'function') return map;

  for (const idChunk of chunkArray(uniqueIds, 90)) {
    const placeholders = idChunk.map(() => '?').join(',');
    const { results = [] } = await db
      .prepare(
        `SELECT id, order_id, product_id, variant_id, ordered_qty, shipped_qty, cancelled_qty
         FROM order_lines
         WHERE order_id IN (${placeholders})
         ORDER BY created_at ASC, id ASC`
      )
      .bind(...idChunk)
      .all();

    for (const row of results) {
      if (!row?.order_id) continue;
      if (!map.has(row.order_id)) map.set(row.order_id, []);
      map.get(row.order_id).push(row);
    }
  }
  return map;
}

export class OrderStateTransitionService {
  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || now;
    this.uuid = deps.uuid || generateId;
    this.timelineRepo = deps.timelineRepo || new OrderTimelineRepository(db);
    this.demandService = deps.demandService || new DemandService(db);
    this.domainOutboxRepo =
      deps.domainOutboxRepo ||
      new DomainOutboxRepository(db, {
        now: this.now,
        uuid: this.uuid,
      });
  }

  mapTransitionBatchError(error, conflictMessage = 'order status was modified concurrently') {
    if (isPreviousWriteAssertionError(error)) {
      return new ConflictError(conflictMessage);
    }
    return normalizeInventoryWriteError(error, '库存预留越限，操作已回滚');
  }

  /**
   * 准备单订单状态流转的完整单 batch 语句列表（供直接执行或 runIdempotentCommand 原子提交）。
   */
  async prepareSingleTransition({
    order,
    targetStatus,
    actor = { id: 'admin', name: 'Admin' },
    actorType = 'admin',
    eventType = null,
    note = '',
    forceStatusTransition = false,
    expectedCurrentStatus = undefined,
    commandId = null,
    correlationId = null,
    extraStatementSlots = 0,
  }) {
    const timestamp = this.now();
    const expectedFrom = normalizeOrderStatus(expectedCurrentStatus ?? order?.status);
    const normalizedTarget = normalizeOrderStatus(targetStatus);

    const statusPrepared = await prepareUpdateStatusStatements(
      this.db,
      order.id,
      normalizedTarget,
      actorType,
      {
        forceStatusTransition,
        expectedCurrentStatus: expectedFrom,
        timestamp,
      }
    );

    if (!statusPrepared.transitioned) {
      return {
        transitioned: false,
        fromStatus: statusPrepared.fromStatus,
        toStatus: statusPrepared.toStatus,
        statements: [],
        affectedVariantIds: [],
        timestamp,
      };
    }

    // P0-1：严禁盲信调用方入参 order.lines 旧快照！必须从 DB 实时重查 order_lines 与 order_line_reservations，
    // 防止多行订单在并发 shipLine 后仍按旧 shipped_qty=0 释放全额 ordered_qty 盗扣他单预留。
    const freshOrderLines = (await fetchOrderLinesByOrderIds(this.db, [order.id])).get(order.id) || [];
    const orderLines =
      freshOrderLines.length > 0
        ? freshOrderLines
        : Array.isArray(order?.lines) && order.lines.length > 0
          ? order.lines
          : [];
    const existingReservations =
      typeof this.demandService.queryOrderLineReservationsByOrderIds === 'function'
        ? (await this.demandService.queryOrderLineReservationsByOrderIds([order.id])).get(order.id) || []
        : [];

    const nextOrderLines = normalizeLinesForNextStatus(orderLines, statusPrepared.toStatus);
    let demandStatements = [];
    if (typeof this.demandService.buildOrderLineReservationSyncStatements === 'function') {
      const builtDemand = this.demandService.buildOrderLineReservationSyncStatements({
        orderId: order.id,
        previousStatus: statusPrepared.fromStatus,
        nextStatus: statusPrepared.toStatus,
        previousLines: orderLines,
        nextLines: nextOrderLines,
        existingReservations,
        previousFallback: {
          productId: order.productId ?? null,
          variantId: order.variantId ?? statusPrepared.currentOrder?.variant_id ?? null,
          quantity: order.quantity ?? statusPrepared.currentOrder?.quantity ?? 0,
        },
        nextFallback: {
          productId: order.productId ?? null,
          variantId: order.variantId ?? statusPrepared.currentOrder?.variant_id ?? null,
          quantity: order.quantity ?? statusPrepared.currentOrder?.quantity ?? 0,
        },
        timestamp,
      });
      demandStatements = builtDemand.statements;
    } else {
      const demandTransitions = buildOrderDemandSyncTransitionsByLines({
        orderId: order.id,
        previousStatus: statusPrepared.fromStatus,
        nextStatus: statusPrepared.toStatus,
        previousLines: orderLines,
        nextLines: nextOrderLines,
        previousFallback: {
          productId: order.productId ?? null,
          variantId: order.variantId ?? statusPrepared.currentOrder?.variant_id ?? null,
          quantity: order.quantity ?? statusPrepared.currentOrder?.quantity ?? 0,
        },
        nextFallback: {
          productId: order.productId ?? null,
          variantId: order.variantId ?? statusPrepared.currentOrder?.variant_id ?? null,
          quantity: order.quantity ?? statusPrepared.currentOrder?.quantity ?? 0,
        },
      });
      demandStatements = this.demandService.buildSyncStatements(demandTransitions, { timestamp })
        .statements;
    }
    const affectedVariantIds = collectAffectedVariantIds({
      previousLines: orderLines,
      nextLines: orderLines,
      previousVariantId: order.variantId ?? statusPrepared.currentOrder?.variant_id ?? null,
      nextVariantId: order.variantId ?? statusPrepared.currentOrder?.variant_id ?? null,
    });

    const timelineActorType =
      actor?.type || (actorType === 'sales' ? 'salesperson' : actorType);
    const timelineStmt = this.timelineRepo.createInsertStatement(order.id, {
      actionType: 'status_changed',
      actorType: timelineActorType,
      actorId: actor?.id || null,
      actorName: actor?.name || 'Admin',
      oldValue: statusPrepared.fromStatus,
      newValue: statusPrepared.toStatus,
      reason: note || '',
    });

    const effectiveEventType =
      eventType ||
      (actorType === 'sales'
        ? 'order_status_changed_by_sales'
        : 'order_status_changed_by_admin');
    const outboxRecords = buildOutboxEventRecords(
      [
        {
          event_type: effectiveEventType,
          aggregate_type: 'order',
          aggregate_id: order.id,
          payload: {
            order_id: order.id,
            order_no: order.orderNo || order.order_no || '',
            salesperson_id: order.salespersonId || order.salesperson_id || null,
            actor_name: actor?.name || 'Admin',
            status: statusPrepared.toStatus,
            ...(actorType === 'admin' ? { force: Boolean(forceStatusTransition) } : {}),
            variant_ids: affectedVariantIds,
          },
        },
      ],
      { timestamp, commandId, correlationId, uuidFn: this.uuid }
    );
    const outboxStatements = this.domainOutboxRepo.buildInsertStatements(
      outboxRecords,
      (event) => DOMAIN_EVENT_CATALOG?.[event.event_type]?.consumers || []
    );

    const statements = [
      ...statusPrepared.statements,
      ...demandStatements,
      ...(timelineStmt ? [timelineStmt] : []),
      ...outboxStatements,
    ];
    assertSingleBatchAtomicity(statements.length + extraStatementSlots, '更新订单状态');

    return {
      transitioned: true,
      fromStatus: statusPrepared.fromStatus,
      toStatus: statusPrepared.toStatus,
      statements,
      affectedVariantIds,
      timestamp,
    };
  }

  /**
   * 执行单订单原子状态转换并刷新受影响变体投影。
   */
  async transitionOrderStatus(params) {
    const prepared = await this.prepareSingleTransition(params);
    if (!prepared.transitioned) {
      return {
        success: true,
        transitioned: false,
        fromStatus: prepared.fromStatus,
        toStatus: prepared.toStatus,
        affectedVariantIds: [],
      };
    }

    try {
      await executeAtomicBatch(this.db, prepared.statements);
    } catch (error) {
      throw this.mapTransitionBatchError(error, 'order status was modified concurrently');
    }

    await this.demandService.refreshProjectionsByVariantIds(prepared.affectedVariantIds);
    return {
      success: true,
      transitioned: true,
      fromStatus: prepared.fromStatus,
      toStatus: prepared.toStatus,
      affectedVariantIds: prepared.affectedVariantIds,
    };
  }

  /**
   * 准备批量订单状态流转的完整单 batch 语句列表（ORD-02：全部订单状态+行+需求+时间轴+Outbox 同批原子提交）。
   */
  async prepareBatchTransition({
    orders = [],
    ids = [],
    targetStatus,
    actor = { id: 'admin', name: 'Admin' },
    reason = '',
    forceStatusTransition = false,
    commandId = null,
    correlationId = null,
    extraStatementSlots = 0,
  }) {
    const timestamp = this.now();
    const normalizedTarget = normalizeOrderStatus(targetStatus);
    const expectedStatusById = new Map(
      (Array.isArray(orders) ? orders : [])
        .filter((order) => order?.id)
        .map((order) => [order.id, order.status])
    );
    const orderInfoById = new Map(
      (Array.isArray(orders) ? orders : [])
        .filter((order) => order?.id)
        .map((order) => [order.id, order])
    );

    const timeline = {
      actionType: 'status_changed',
      actorType: 'admin',
      actorId: actor?.id || null,
      actorName: actor?.name || 'Admin',
      newValue: normalizedTarget,
      reason: reason || '',
    };

    const batchPrepared = await prepareBatchUpdateStatusStatements(
      this.db,
      this.timelineRepo,
      ids,
      normalizedTarget,
      timeline,
      {
        forceStatusTransition,
        expectedStatusById,
        timestamp,
      }
    );

    if (batchPrepared.transitionedOrders.length === 0) {
      return {
        transitionedCount: 0,
        skippedCount: batchPrepared.skippedOrders.length,
        transitionedOrderIds: [],
        statements: [],
        affectedVariantIds: [],
        timestamp,
      };
    }

    const transitionedIds = batchPrepared.transitionedOrders.map((row) => row.id);
    const linesByOrderId = await fetchOrderLinesByOrderIds(this.db, transitionedIds);
    const reservationsByOrderId =
      typeof this.demandService.queryOrderLineReservationsByOrderIds === 'function'
        ? await this.demandService.queryOrderLineReservationsByOrderIds(transitionedIds)
        : new Map();
    const demandStatements = [];
    const affectedVariantIdsSet = new Set();
    const rawOutboxEvents = [];

    for (const orderRow of batchPrepared.transitionedOrders) {
      const orderId = orderRow.id;
      const fromStatus = normalizeOrderStatus(expectedStatusById.get(orderId) ?? orderRow.status);
      const orderMeta = orderInfoById.get(orderId) || orderRow;
      const orderLines = linesByOrderId.get(orderId) || [];
      const existingReservations = reservationsByOrderId.get(orderId) || [];

      const nextOrderLines = normalizeLinesForNextStatus(orderLines, normalizedTarget);
      if (typeof this.demandService.buildOrderLineReservationSyncStatements === 'function') {
        const builtDemand = this.demandService.buildOrderLineReservationSyncStatements({
          orderId,
          previousStatus: fromStatus,
          nextStatus: normalizedTarget,
          previousLines: orderLines,
          nextLines: nextOrderLines,
          existingReservations,
          previousFallback: {
            variantId: orderRow.variant_id ?? null,
            quantity: orderRow.quantity ?? 0,
          },
          nextFallback: {
            variantId: orderRow.variant_id ?? null,
            quantity: orderRow.quantity ?? 0,
          },
          timestamp,
        });
        demandStatements.push(...builtDemand.statements);
      } else {
        const demandTransitions = buildOrderDemandSyncTransitionsByLines({
          orderId,
          previousStatus: fromStatus,
          nextStatus: normalizedTarget,
          previousLines: orderLines,
          nextLines: nextOrderLines,
          previousFallback: {
            variantId: orderRow.variant_id ?? null,
            quantity: orderRow.quantity ?? 0,
          },
          nextFallback: {
            variantId: orderRow.variant_id ?? null,
            quantity: orderRow.quantity ?? 0,
          },
        });
        const builtDemand = this.demandService.buildSyncStatements(demandTransitions, { timestamp });
        demandStatements.push(...builtDemand.statements);
      }

      const orderVariantIds = collectAffectedVariantIds({
        previousLines: orderLines,
        nextLines: orderLines,
        previousVariantId: orderRow.variant_id ?? null,
        nextVariantId: orderRow.variant_id ?? null,
      });
      for (const vid of orderVariantIds) affectedVariantIdsSet.add(vid);

      rawOutboxEvents.push({
        event_type: 'order_status_changed_by_admin',
        aggregate_type: 'order',
        aggregate_id: orderId,
        payload: {
          order_id: orderId,
          order_no: orderMeta.order_no || orderMeta.orderNo || '',
          salesperson_id: orderMeta.salesperson_id || orderMeta.salespersonId || null,
          actor_name: actor?.name || 'Admin',
          status: normalizedTarget,
          force: Boolean(forceStatusTransition),
          batch: true,
          variant_ids: orderVariantIds,
        },
      });
    }

    const outboxRecords = buildOutboxEventRecords(rawOutboxEvents, {
      timestamp,
      commandId,
      correlationId,
      uuidFn: this.uuid,
    });
    const outboxStatements = this.domainOutboxRepo.buildInsertStatements(
      outboxRecords,
      (event) => DOMAIN_EVENT_CATALOG?.[event.event_type]?.consumers || []
    );

    const statements = [
      ...batchPrepared.statements,
      ...demandStatements,
      ...outboxStatements,
    ];
    if (statements.length + extraStatementSlots > D1_MAX_BATCH_SIZE) {
      throw new BadRequestError(
        `单次批量更新产生 ${statements.length + extraStatementSlots} 条写入语句，超出单事务上限 ${D1_MAX_BATCH_SIZE}，请减少单批订单数后重试`
      );
    }

    return {
      transitionedCount: batchPrepared.transitionedOrders.length,
      skippedCount: batchPrepared.skippedOrders.length,
      transitionedOrderIds: transitionedIds,
      statements,
      affectedVariantIds: [...affectedVariantIdsSet],
      timestamp,
    };
  }

  /**
   * 执行批量订单原子状态转换并刷新受影响变体投影。
   */
  async batchTransitionOrderStatus(params) {
    const prepared = await this.prepareBatchTransition(params);
    if (prepared.statements.length === 0) {
      return {
        success: true,
        transitionedCount: 0,
        skippedCount: prepared.skippedCount,
        transitionedOrderIds: [],
        affectedVariantIds: [],
      };
    }

    try {
      await executeAtomicBatch(this.db, prepared.statements);
    } catch (error) {
      normalizeGuardedOrderUpdateError(
        normalizeInventoryWriteError(error, '库存预留越限，操作已回滚'),
        { message: '订单状态已变化、已归档或发货进度已变更，请刷新后重试' }
      );
    }

    await this.demandService.refreshProjectionsByVariantIds(prepared.affectedVariantIds);
    return {
      success: true,
      transitionedCount: prepared.transitionedCount,
      skippedCount: prepared.skippedCount,
      transitionedOrderIds: prepared.transitionedOrderIds,
      affectedVariantIds: prepared.affectedVariantIds,
    };
  }
}
