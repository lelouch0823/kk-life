import { BadRequestError, ConflictError } from '../lib/hono/errors.js';
import { D1_MAX_BATCH_SIZE } from '../api/utils/constants.js';
import { executeAtomicBatch } from '../lib/db/batch.js';
import { CommandIdempotencyRepository } from '../repositories/CommandIdempotencyRepository.js';
import { DomainOutboxRepository } from '../repositories/DomainOutboxRepository.js';
import { getDomainEventDefinition } from './DomainEventCatalog.js';
import { VariantDemandProjectionRefreshService } from './VariantDemandProjectionRefreshService.js';
import { resolveCompatibilityOrderLine } from './order-line-shared.js';
import {
  acquireProcurementLockHierarchy,
  buildProcurementResourceLockReleaseStatements,
  releaseProcurementResourceLocks,
} from './order-procurement-resource-locks.js';
import {
  computePurchaseOrderRemainingReceivable,
  projectCompatibilityProcurementStatus,
  projectPurchaseOrderItemStatus,
  toNonNegativeInt,
} from './purchase-order-projection.js';
import {
  buildCompatibilityOrderProcurementStatusStatement,
  buildOrderLineProjectionStatement,
  buildShortageClosureRequestFingerprint,
  buildPreviousWriteAssertionStatement,
  buildPurchaseOrderItemCancelledQtyStatement,
  buildFinalizeCommandStatements,
  isPreviousWriteAssertionError,
  queryCompatibilityProcurementAggregate,
  queryOrderLineNetProcuredQty,
  replayReservedCommand,
  resolveReservationOwnership,
  requirePurchaseOrder,
  requirePurchaseOrderItemForPo,
  requireOrderLine,
  safeCleanupReservedCommand,
} from './order-procurement-shared.js';
import { projectOrderLineStatus } from './OrderStatusProjectionService.js';

const TERMINAL_ORDER_STATUSES = new Set(['void', 'rejected', 'fulfilled', 'delivered']);

function normalizeClosureEntry(entry = {}) {
  return {
    purchase_order_item_id: String(entry.purchase_order_item_id || '').trim(),
    close_qty: toNonNegativeInt(entry.close_qty),
  };
}

export class PurchaseOrderShortageClosureService {
  constructor(db, deps = {}) {
    this.db = db;
    this.commandIdempotencyRepo =
      deps.commandIdempotencyRepo || new CommandIdempotencyRepository(db, { now: deps.now });
    this.domainOutboxRepo =
      deps.domainOutboxRepo || new DomainOutboxRepository(db, { now: deps.now });
    this.uuid = deps.uuid || (() => crypto.randomUUID());
    this.variantDemandProjectionRefreshService =
      deps.variantDemandProjectionRefreshService || new VariantDemandProjectionRefreshService(db);
    this.now = deps.now || (() => Date.now());
  }

  async _isLinkedOrderProjectable(orderId) {
    if (!orderId) return false;
    try {
      const row = await this.db
        .prepare('SELECT id, status, archived_at FROM orders WHERE id = ?')
        .bind(orderId)
        .first();
      if (!row) return true;
      if (row.archived_at != null) return false;
      if (TERMINAL_ORDER_STATUSES.has(String(row.status || '').trim())) return false;
      return true;
    } catch {
      return true;
    }
  }

  /**
   * 锁内预计算订单是否需要把滞留在 ordered 的 procurement_status 回退为 none：
   * 必须在序列化 response 写入 command_idempotency 前判定，保证首次响应与幂等重放 100% 一致。
   */
  async _shouldResetOrderedStatusToNone(orderId, closingQtyByItemId) {
    try {
      const orderRow = await this.db
        .prepare(
          `SELECT id, status, archived_at, COALESCE(procurement_status, 'none') AS procurement_status
           FROM orders
           WHERE id = ?`
        )
        .bind(orderId)
        .first();
      if (
        !orderRow ||
        orderRow.archived_at != null ||
        TERMINAL_ORDER_STATUSES.has(String(orderRow.status || '').trim()) ||
        orderRow.procurement_status !== 'ordered'
      ) {
        return false;
      }

      const { results } = await this.db
        .prepare(
          `SELECT poi.id, poi.quantity, poi.received_qty, poi.cancelled_qty
           FROM purchase_order_items poi
           JOIN purchase_orders po ON po.id = poi.po_id
           WHERE poi.pre_order_id = ?
             AND po.status NOT IN ('draft', 'cancelled')`
        )
        .bind(orderId)
        .all();

      for (const row of results || []) {
        const extraClose = closingQtyByItemId.get(row.id) || 0;
        const remainingAfter =
          toNonNegativeInt(row.quantity) -
          toNonNegativeInt(row.received_qty) -
          toNonNegativeInt(row.cancelled_qty) -
          extraClose;
        if (remainingAfter > 0) {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  async resolveCompatibilityOrderLine(orderId, criteria = {}) {
    return resolveCompatibilityOrderLine(this.db, orderId, criteria, {
      ambiguousMessage: '无法确定关联的订单行，请刷新后重试',
    });
  }

  async closeShortages(poId, payload = {}, options = {}) {
    const items = Array.isArray(payload.items) ? payload.items : null;
    if (!items || items.length === 0) throw new BadRequestError('items is required');

    const normalizedEntries = [];
    const seenItemIds = new Set();
    for (const entry of items) {
      const normalizedEntry = normalizeClosureEntry(entry);
      if (!normalizedEntry.purchase_order_item_id) {
        throw new BadRequestError('purchase_order_item_id is required');
      }
      if (normalizedEntry.close_qty <= 0) {
        throw new BadRequestError('close_qty must be greater than 0');
      }
      if (seenItemIds.has(normalizedEntry.purchase_order_item_id)) {
        throw new BadRequestError('同一条采购明细不能重复关闭待收');
      }
      seenItemIds.add(normalizedEntry.purchase_order_item_id);
      normalizedEntries.push(normalizedEntry);
    }

    const idempotencyKey = String(options.idempotencyKey || crypto.randomUUID()).trim();
    const requestFingerprint = buildShortageClosureRequestFingerprint(poId, payload);
    const commandReservation = await this.commandIdempotencyRepo.reserveShortageClosureCommand(
      poId,
      idempotencyKey,
      requestFingerprint
    );
    const ownsReservation = resolveReservationOwnership(commandReservation);

    if (commandReservation?.existing) {
      const replay = replayReservedCommand(commandReservation, requestFingerprint, {
        mismatchMessage: '同一个幂等键不能提交不同的关闭待收请求',
        inFlightMessage: '当前幂等键对应的关闭待收命令仍在处理中',
      });
      if (replay && typeof replay === 'object') {
        Object.defineProperty(replay, 'replayed', {
          value: true,
          enumerable: false,
          configurable: true,
        });
      }
      return replay;
    }

    let cleanedUpReservation = false;
    const cleanupReservation = async () => {
      if (cleanedUpReservation) return;
      cleanedUpReservation = true;
      await safeCleanupReservedCommand(
        {
          commandIdempotencyRepo: this.commandIdempotencyRepo,
          db: this.db,
          ownsReservation,
          commandId: commandReservation.record?.command_id,
        },
        'ShortageClosure'
      );
    };

    const statements = [];
    const orderStatements = [];
    const orderLineTransitions = new Map();
    const orderLineOverridesByLineId = new Map();
    const orderAggregateTransitions = new Map();
    const orderProjectableCache = new Map();
    const closingQtyByItemId = new Map();
    const results = [];
    const changedOrderStatuses = [];
    const changedOrderProgressions = [];
    const affectedVariantIds = new Set();
    const timestamp = this.now();
    const commandId = commandReservation.record?.command_id || this.uuid();
    let acquiredLocks = [];
    let response = null;

    try {
      // Read-Under-Lock：获取全局 purchase_order 整单锁后再读 PO/明细/订单状态
      if (typeof this.commandIdempotencyRepo?.buildInsertStatement === 'function') {
        acquiredLocks = await acquireProcurementLockHierarchy({
          commandIdempotencyRepo: this.commandIdempotencyRepo,
          locks: [{ resourceType: 'purchase_order', resourceIds: [poId] }],
          timestamp,
          commandId,
          uuid: this.uuid,
        });
      }

      await requirePurchaseOrder(this.db, poId, {
        allowedStatuses: ['ordered', 'shipping'],
        invalidStatusMessage: '仅 ordered 或 shipping 状态的采购单允许关闭待收',
      });

      if (commandReservation.insertStatement) {
        statements.push(commandReservation.insertStatement);
      }

      // batch 内首条语句守卫 PO 状态 + 原子回滚断言
      statements.push(
        this.db
          .prepare(
            "UPDATE purchase_orders SET updated_at = ? WHERE id = ? AND status IN ('ordered', 'shipping')"
          )
          .bind(timestamp, poId),
        buildPreviousWriteAssertionStatement(this.db)
      );

      for (const normalizedEntry of normalizedEntries) {
        const purchaseOrderItemId = normalizedEntry.purchase_order_item_id;
        const closeQty = normalizedEntry.close_qty;

        const poItem = await requirePurchaseOrderItemForPo(this.db, poId, purchaseOrderItemId);
        if (poItem.variant_id) affectedVariantIds.add(poItem.variant_id);
        const remainingReceivable = computePurchaseOrderRemainingReceivable(poItem);
        if (closeQty > remainingReceivable) {
          throw new BadRequestError(`关闭数量超过剩余待收数量: ${remainingReceivable}`);
        }

        closingQtyByItemId.set(purchaseOrderItemId, closeQty);

        const nextCancelledQty = toNonNegativeInt(poItem.cancelled_qty) + closeQty;
        const displayStatus = projectPurchaseOrderItemStatus({
          quantity: poItem.quantity,
          received_qty: poItem.received_qty,
          cancelled_qty: nextCancelledQty,
        });
        const remainingReceivableAfter = Math.max(remainingReceivable - closeQty, 0);

        statements.push(
          buildPurchaseOrderItemCancelledQtyStatement(this.db, poId, poItem, {
            nextCancelledQty,
            nextDisplayStatus: displayStatus,
            requiredRemainingQty: closeQty,
          }),
          buildPreviousWriteAssertionStatement(this.db)
        );

        if (poItem.pre_order_id) {
          let isProjectable = orderProjectableCache.get(poItem.pre_order_id);
          if (isProjectable === undefined) {
            isProjectable = await this._isLinkedOrderProjectable(poItem.pre_order_id);
            orderProjectableCache.set(poItem.pre_order_id, isProjectable);
          }

          if (isProjectable) {
            const compatibilityOrderLine = poItem.order_line_id
              ? await requireOrderLine(this.db, poItem.pre_order_id, poItem.order_line_id)
              : await this.resolveCompatibilityOrderLine(poItem.pre_order_id, {
                  productId: poItem.product_id || null,
                  variantId: poItem.variant_id || null,
                });
            if (!compatibilityOrderLine) {
              throw new BadRequestError('关联订单缺少唯一可投影的订单行');
            }

            const existingLineTransition = orderLineTransitions.get(compatibilityOrderLine.id);
            const currentLineState = existingLineTransition?.next || compatibilityOrderLine;
            let lineOverrides = orderLineOverridesByLineId.get(compatibilityOrderLine.id);
            if (!lineOverrides) {
              lineOverrides = new Map();
              orderLineOverridesByLineId.set(compatibilityOrderLine.id, lineOverrides);
            }
            lineOverrides.set(purchaseOrderItemId, {
              quantity: toNonNegativeInt(poItem.quantity),
              cancelled_qty: nextCancelledQty,
              received_qty: toNonNegativeInt(poItem.received_qty),
            });

            // P1-4：从关联有效未取消 PO 明细精确聚合关闭后的净承诺量，彻底告别在虚增 procured_qty 上盲减
            const deterministicProcuredQty = await queryOrderLineNetProcuredQty(
              this.db,
              compatibilityOrderLine,
              { poItemOverrides: lineOverrides }
            );
            const nextLineState = {
              ...currentLineState,
              procured_qty: Math.max(
                toNonNegativeInt(currentLineState.received_qty),
                deterministicProcuredQty
              ),
            };
            nextLineState.display_status = projectOrderLineStatus(nextLineState);
            orderLineTransitions.set(compatibilityOrderLine.id, {
              current: existingLineTransition?.current || compatibilityOrderLine,
              next: nextLineState,
            });

            let aggregateTransition = orderAggregateTransitions.get(poItem.pre_order_id);
            if (!aggregateTransition) {
              const currentAggregate = await queryCompatibilityProcurementAggregate(
                this.db,
                poItem.pre_order_id
              );
              aggregateTransition = {
                current: currentAggregate,
                next: { ...currentAggregate },
              };
            }
            const procuredDelta =
              toNonNegativeInt(nextLineState.procured_qty) -
              toNonNegativeInt(currentLineState.procured_qty);
            aggregateTransition.next = {
              ...aggregateTransition.next,
              procured_qty: Math.max(
                toNonNegativeInt(aggregateTransition.next.procured_qty) + procuredDelta,
                0
              ),
            };
            orderAggregateTransitions.set(poItem.pre_order_id, aggregateTransition);
          }
        }

        results.push({
          purchase_order_item_id: purchaseOrderItemId,
          close_qty: closeQty,
          cancelled_qty_after: nextCancelledQty,
          remaining_receivable_after: remainingReceivableAfter,
          display_status: displayStatus,
        });
      }

      for (const transition of orderLineTransitions.values()) {
        orderStatements.push(
          buildOrderLineProjectionStatement(
            this.db,
            transition.next,
            transition.current,
            timestamp,
            {
              guardProjectionState: true,
              guardActiveOrder: true,
              excludeTerminalStatuses: true,
            }
          ),
          buildPreviousWriteAssertionStatement(this.db)
        );
      }

      const orderNextProcurementStatuses = new Map();
      for (const [orderId, transition] of orderAggregateTransitions.entries()) {
        const previousStatus = projectCompatibilityProcurementStatus(transition.current);
        const nextStatus = projectCompatibilityProcurementStatus(transition.next);
        orderNextProcurementStatuses.set(orderId, nextStatus);

        if (nextStatus === previousStatus) {
          // 锁内预判定 conditionalReset：在序列化 response 前决定是否回退为 none，确保首次响应与重放完全一致
          if (
            nextStatus === 'none' &&
            (await this._shouldResetOrderedStatusToNone(orderId, closingQtyByItemId))
          ) {
            orderStatements.push(
              this.db
                .prepare(
                  `UPDATE orders
                   SET procurement_status = 'none', updated_at = ?
                   WHERE id = ?
                     AND archived_at IS NULL
                     AND status NOT IN ('fulfilled', 'delivered', 'void', 'rejected')
                     AND COALESCE(procurement_status, 'none') = 'ordered'
                     AND NOT EXISTS (
                       SELECT 1
                       FROM purchase_order_items poi
                       JOIN purchase_orders po ON po.id = poi.po_id
                       WHERE poi.pre_order_id = orders.id
                         AND po.status NOT IN ('draft', 'cancelled')
                         AND MAX(COALESCE(poi.quantity, 0) - COALESCE(poi.received_qty, 0) - COALESCE(poi.cancelled_qty, 0), 0) > 0
                     )`
                )
                .bind(timestamp, orderId),
              buildPreviousWriteAssertionStatement(this.db)
            );
            changedOrderStatuses.push({
              orderId,
              procurementStatus: 'none',
            });
          }
          continue;
        }

        orderStatements.push(
          buildCompatibilityOrderProcurementStatusStatement(
            this.db,
            orderId,
            nextStatus,
            timestamp,
            {
              excludeTerminalStatuses: true,
              requireStatusChange: true,
            }
          ),
          buildPreviousWriteAssertionStatement(this.db)
        );
        changedOrderStatuses.push({
          orderId,
          procurementStatus: nextStatus,
        });
      }

      for (const transition of orderLineTransitions.values()) {
        const orderId = transition.next.order_id || transition.current.order_id || null;
        if (!orderId) continue;
        changedOrderProgressions.push({
          orderId,
          orderLineId: transition.next.id,
          orderLineDisplayStatus: transition.next.display_status,
          procurementStatus:
            orderNextProcurementStatuses.get(orderId) ||
            projectCompatibilityProcurementStatus(
              orderAggregateTransitions.get(orderId)?.next || {}
            ),
        });
      }

      response = {
        purchase_order_id: poId,
        closed_count: results.length,
        items: results,
        changedOrderStatuses,
        changedOrderProgressions,
      };

      // 单批事务性 Outbox：短缺关闭业务事件 + purchase_order_updated + order_procurement_progressed 全下沉服务层同批提交
      const outboxEvents = [];
      let sequenceInCommand = 1;
      const pushShortageClosedEvent = (aggregateType, aggregateId, extraPayload) => {
        outboxEvents.push({
          id: this.uuid(),
          command_id: commandId,
          sequence_in_command: sequenceInCommand++,
          event_type: 'order_procurement_shortage_closed',
          event_version: 1,
          aggregate_type: aggregateType,
          aggregate_id: aggregateId,
          correlation_id: commandId,
          causation_id: commandId,
          idempotency_key: `${commandId}:${aggregateId}:order_procurement_shortage_closed`,
          payload_json: JSON.stringify({
            purchase_order_id: poId,
            closed_count: results.length,
            close_qty_total: results.reduce((sum, item) => sum + item.close_qty, 0),
            ...extraPayload,
          }),
          occurred_at: timestamp,
        });
      };

      for (const orderId of orderAggregateTransitions.keys()) {
        pushShortageClosedEvent('order', orderId, {
          order_id: orderId,
          order_procurement_status_after: orderNextProcurementStatuses.get(orderId) || null,
        });
      }
      if (outboxEvents.length === 0) {
        pushShortageClosedEvent('purchase_order', poId, {});
      }

      outboxEvents.push({
        id: this.uuid(),
        command_id: commandId,
        sequence_in_command: sequenceInCommand++,
        event_type: 'purchase_order_updated',
        event_version: 1,
        aggregate_type: 'purchase_order',
        aggregate_id: poId,
        correlation_id: commandId,
        causation_id: commandId,
        idempotency_key: `${commandId}:${poId}:purchase_order_updated`,
        payload_json: JSON.stringify({
          purchase_order_id: poId,
          shortage_closed_count: results.length,
          shortage_closed_items: results.length,
        }),
        occurred_at: timestamp,
      });

      if (changedOrderProgressions.length > 0) {
        for (const progression of changedOrderProgressions) {
          outboxEvents.push({
            id: this.uuid(),
            command_id: commandId,
            sequence_in_command: sequenceInCommand++,
            event_type: 'order_procurement_progressed',
            event_version: 1,
            aggregate_type: 'order',
            aggregate_id: progression.orderId,
            correlation_id: commandId,
            causation_id: commandId,
            idempotency_key: `${commandId}:${progression.orderLineId}:order_procurement_progressed`,
            payload_json: JSON.stringify({
              purchase_order_id: poId,
              order_id: progression.orderId,
              order_line_id: progression.orderLineId,
              order_line_display_status_after: progression.orderLineDisplayStatus,
              procurement_status_after: progression.procurementStatus,
              order_procurement_status_after: progression.procurementStatus,
              trigger: 'purchase_order_shortage_closed',
            }),
            occurred_at: timestamp,
          });
        }
      } else if (changedOrderStatuses.length > 0) {
        for (const { orderId, procurementStatus } of changedOrderStatuses) {
          outboxEvents.push({
            id: this.uuid(),
            command_id: commandId,
            sequence_in_command: sequenceInCommand++,
            event_type: 'order_procurement_progressed',
            event_version: 1,
            aggregate_type: 'order',
            aggregate_id: orderId,
            correlation_id: commandId,
            causation_id: commandId,
            idempotency_key: `${commandId}:${orderId}:order_procurement_progressed`,
            payload_json: JSON.stringify({
              purchase_order_id: poId,
              order_id: orderId,
              procurement_status_after: procurementStatus,
              order_procurement_status_after: procurementStatus,
              trigger: 'purchase_order_shortage_closed',
            }),
            occurred_at: timestamp,
          });
        }
      }

      const outboxStatements = this.domainOutboxRepo.buildInsertStatements(
        outboxEvents,
        (event) => getDomainEventDefinition(event.event_type).consumers
      );
      const lockReleaseStatements = buildProcurementResourceLockReleaseStatements({
        commandIdempotencyRepo: this.commandIdempotencyRepo,
        lockRecords: acquiredLocks,
      });

      const finalizeStatements = buildFinalizeCommandStatements({
        db: this.db,
        commandIdempotencyRepo: this.commandIdempotencyRepo,
        purchaseOrderId: poId,
        timestamp: this.now(),
        commandId,
        response,
        leadingStatements: [...outboxStatements, ...lockReleaseStatements],
      });

      const allStatements = statements.concat(orderStatements, finalizeStatements, [
        buildPreviousWriteAssertionStatement(this.db),
      ]);

      if (allStatements.length > D1_MAX_BATCH_SIZE) {
        throw new BadRequestError(
          `单次关闭明细过多（产生 ${allStatements.length} 条写入语句，` +
            `超出单事务上限 ${D1_MAX_BATCH_SIZE}），请减少单次关闭明细数后分批提交`
        );
      }

      await executeAtomicBatch(this.db, allStatements);
    } catch (error) {
      if (acquiredLocks.length > 0) {
        try {
          await releaseProcurementResourceLocks({
            commandIdempotencyRepo: this.commandIdempotencyRepo,
            lockRecords: acquiredLocks,
          });
        } catch (releaseError) {
          console.error('[ShortageClosure] Failed to release resource locks:', releaseError);
        }
      }
      await cleanupReservation();
      if (isPreviousWriteAssertionError(error)) {
        throw new ConflictError('采购单明细待收进度已变化，请刷新后重试');
      }
      throw error;
    }

    try {
      await this.variantDemandProjectionRefreshService.refreshByVariantIds([...affectedVariantIds]);
    } catch (refreshError) {
      console.error(
        '[ShortageClosure] Post-commit projection refresh failed (command stays committed):',
        refreshError
      );
    }

    return response;
  }
}
