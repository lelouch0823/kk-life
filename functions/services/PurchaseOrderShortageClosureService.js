import { BadRequestError, ConflictError } from '../lib/hono/errors.js';
import { D1_MAX_BATCH_SIZE } from '../api/utils/constants.js';
import { CommandIdempotencyRepository } from '../repositories/CommandIdempotencyRepository.js';
import { DomainOutboxRepository } from '../repositories/DomainOutboxRepository.js';
import { getDomainEventDefinition } from './DomainEventCatalog.js';
import { VariantDemandProjectionRefreshService } from './VariantDemandProjectionRefreshService.js';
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
  cleanupReservedCommand,
  isPreviousWriteAssertionError,
  queryCompatibilityProcurementAggregate,
  replayReservedCommand,
  resolveReservationOwnership,
  requirePurchaseOrder,
  requirePurchaseOrderItemForPo,
  requireOrderLine,
} from './order-procurement-shared.js';
import { projectOrderLineStatus } from './OrderStatusProjectionService.js';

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

  async queryCompatibilityOrderLines(
    orderId,
    { productId = null, variantId = null } = {},
    includeScopedFilters = true
  ) {
    if (!orderId) return [];

    const filters = ['order_id = ?'];
    const params = [orderId];

    if (includeScopedFilters && variantId) {
      filters.push('variant_id = ?');
      params.push(variantId);
    }
    if (includeScopedFilters && productId) {
      filters.push('product_id = ?');
      params.push(productId);
    }

    const { results } = await this.db
      .prepare(
        `SELECT id, order_id, product_id, variant_id, ordered_qty, procured_qty, received_qty, reserved_qty, shipped_qty, cancelled_qty
         FROM order_lines
         WHERE ${filters.join(' AND ')}
         ORDER BY created_at ASC
         LIMIT 2`
      )
      .bind(...params)
      .all();

    return results || [];
  }

  async resolveCompatibilityOrderLine(orderId, criteria = {}) {
    if (!orderId) return null;

    const scopedMatches = await this.queryCompatibilityOrderLines(orderId, criteria, true);
    if (scopedMatches.length === 1) return scopedMatches[0];
    if (scopedMatches.length > 1) {
      throw new BadRequestError('无法确定关联的订单行，请刷新后重试');
    }

    if (criteria?.productId || criteria?.variantId) {
      const fallbackMatches = await this.queryCompatibilityOrderLines(orderId, criteria, false);
      if (fallbackMatches.length === 1) return fallbackMatches[0];
      if (fallbackMatches.length > 1) {
        throw new BadRequestError('无法确定关联的订单行，请刷新后重试');
      }
    }

    return null;
  }

  async closeShortages(poId, payload = {}, options = {}) {
    const items = Array.isArray(payload.items) ? payload.items : null;
    if (!items || items.length === 0) throw new BadRequestError('items is required');

    await requirePurchaseOrder(this.db, poId, {
      allowedStatuses: ['ordered', 'shipping'],
      invalidStatusMessage: '仅 ordered 或 shipping 状态的采购单允许关闭待收',
    });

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
      await cleanupReservedCommand({
        commandIdempotencyRepo: this.commandIdempotencyRepo,
        db: this.db,
        ownsReservation,
        commandId: commandReservation.record?.command_id,
      });
    };

    const statements = [];
    const orderStatements = [];
    const orderLineTransitions = new Map();
    const orderAggregateTransitions = new Map();
    const results = [];
    const changedOrderStatuses = [];
    const changedOrderProgressions = [];
    const guardedItemStatementIndexes = [];
    const guardedOrderStatementIndexes = [];
    const affectedVariantIds = new Set();
    const seenItemIds = new Set();
    const timestamp = this.now();
    let response = null;

    try {
      // batch 内首条语句守卫 PO 状态（与收货 C-L1 / 冲销 R5 对齐），防并发完结/取消穿透
      statements.push(
        this.db
          .prepare(
            "UPDATE purchase_orders SET updated_at = ? WHERE id = ? AND status IN ('ordered', 'shipping')"
          )
          .bind(timestamp, poId),
        buildPreviousWriteAssertionStatement(this.db)
      );

      for (const entry of items) {
        const normalizedEntry = normalizeClosureEntry(entry);
        const purchaseOrderItemId = normalizedEntry.purchase_order_item_id;
        const closeQty = normalizedEntry.close_qty;

        if (!purchaseOrderItemId) throw new BadRequestError('purchase_order_item_id is required');
        if (closeQty <= 0) throw new BadRequestError('close_qty must be greater than 0');
        if (seenItemIds.has(purchaseOrderItemId)) {
          throw new BadRequestError('同一条采购明细不能重复关闭待收');
        }
        seenItemIds.add(purchaseOrderItemId);

        const poItem = await requirePurchaseOrderItemForPo(this.db, poId, purchaseOrderItemId);
        if (poItem.variant_id) affectedVariantIds.add(poItem.variant_id);
        const remainingReceivable = computePurchaseOrderRemainingReceivable(poItem);
        if (closeQty > remainingReceivable) {
          throw new BadRequestError(`关闭数量超过剩余待收数量: ${remainingReceivable}`);
        }

        const nextCancelledQty = toNonNegativeInt(poItem.cancelled_qty) + closeQty;
        const displayStatus = projectPurchaseOrderItemStatus({
          quantity: poItem.quantity,
          received_qty: poItem.received_qty,
          cancelled_qty: nextCancelledQty,
        });
        const remainingReceivableAfter = Math.max(remainingReceivable - closeQty, 0);

        guardedItemStatementIndexes.push(statements.length);
        statements.push(
          buildPurchaseOrderItemCancelledQtyStatement(this.db, poId, poItem, {
            nextCancelledQty,
            nextDisplayStatus: displayStatus,
            requiredRemainingQty: closeQty,
          }),
          buildPreviousWriteAssertionStatement(this.db)
        );

        if (poItem.pre_order_id) {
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
          const nextLineState = {
            ...currentLineState,
            procured_qty: Math.max(
              toNonNegativeInt(currentLineState.received_qty),
              toNonNegativeInt(currentLineState.procured_qty) - closeQty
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
          const procuredDelta = Math.max(
            toNonNegativeInt(currentLineState.procured_qty) -
              toNonNegativeInt(nextLineState.procured_qty),
            0
          );
          aggregateTransition.next = {
            ...aggregateTransition.next,
            procured_qty: Math.max(
              toNonNegativeInt(aggregateTransition.next.procured_qty) - procuredDelta,
              0
            ),
          };
          orderAggregateTransitions.set(poItem.pre_order_id, aggregateTransition);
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
        guardedOrderStatementIndexes.push(orderStatements.length);
        orderStatements.push(
          buildOrderLineProjectionStatement(
            this.db,
            transition.next,
            transition.current,
            timestamp,
            {
              guardProjectionState: true,
              guardActiveOrder: true,
            }
          ),
          buildPreviousWriteAssertionStatement(this.db)
        );
      }

      const orderNextProcurementStatuses = new Map();
      const conditionalResetEntries = [];
      for (const [orderId, transition] of orderAggregateTransitions.entries()) {
        const previousStatus = projectCompatibilityProcurementStatus(transition.current);
        const nextStatus = projectCompatibilityProcurementStatus(transition.next);
        orderNextProcurementStatuses.set(orderId, nextStatus);
        if (nextStatus === previousStatus) {
          // PurchaseOrderService.updateStatus('ordered') 不写 order_lines.procured_qty，
          // 当未收货采购单整单短缺关闭（nextStatus === 'none'）且该订单已无任何未收完的活跃
          // 采购明细时，将滞留在 'ordered' 的订单采购状态回退为 'none'。
          if (nextStatus === 'none') {
            conditionalResetEntries.push({
              orderId,
              orderStatementIndex: orderStatements.length,
            });
            orderStatements.push(
              this.db
                .prepare(
                  `UPDATE orders
                   SET procurement_status = 'none', updated_at = ?
                   WHERE id = ?
                     AND archived_at IS NULL
                     AND status NOT IN ('fulfilled', 'delivered', 'void')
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
                .bind(timestamp, orderId)
            );
          }
          continue;
        }

        guardedOrderStatementIndexes.push(orderStatements.length);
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

      const finalizeStatements = buildFinalizeCommandStatements({
        db: this.db,
        commandIdempotencyRepo: this.commandIdempotencyRepo,
        purchaseOrderId: poId,
        timestamp: this.now(),
        commandId: commandReservation.record?.command_id,
        response,
      });

      // B-M5：短缺关闭是订单采购状态的实质变化，与冲销/收货一样在同一 batch
      // 内写事务性发件箱，保证下游（通知/webhook/审计）至少一次可见
      const commandId = commandReservation.record?.command_id || this.uuid();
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
        // 无关联订单（纯采购明细关闭）也要让下游可见
        pushShortageClosedEvent('purchase_order', poId, {});
      }

      const outboxStatements = this.domainOutboxRepo.buildInsertStatements(
        outboxEvents,
        (event) => getDomainEventDefinition(event.event_type).consumers
      );

      const allStatements = statements.concat(orderStatements, outboxStatements, finalizeStatements, [
        buildPreviousWriteAssertionStatement(this.db),
      ]);

      // R10（发现 10）：语句数预算预检（与收货路径 countReceiptWriteStatements 对齐）
      if (allStatements.length > D1_MAX_BATCH_SIZE) {
        throw new BadRequestError(
          `单次关闭明细过多（产生 ${allStatements.length} 条写入语句，` +
            `超出单事务上限 ${D1_MAX_BATCH_SIZE}），请减少单次关闭明细数后分批提交`
        );
      }

      const batchResults = await this.db.batch(allStatements);

      const failedItemIndexes = [];
      for (const index of guardedItemStatementIndexes) {
        if ((batchResults[index]?.meta?.changes || 0) !== 1) {
          failedItemIndexes.push(index);
        }
      }
      if (failedItemIndexes.length > 0) {
        throw new ConflictError('采购单明细待收进度已变化，请刷新后重试');
      }

      const orderOffset = statements.length;
      const failedOrderIndexes = [];
      for (const index of guardedOrderStatementIndexes) {
        if ((batchResults[orderOffset + index]?.meta?.changes || 0) !== 1) {
          failedOrderIndexes.push(index);
        }
      }
      if (failedOrderIndexes.length > 0) {
        throw new ConflictError('关联订单采购进度已变化，请刷新后重试');
      }

      for (const entry of conditionalResetEntries) {
        if ((batchResults[orderOffset + entry.orderStatementIndex]?.meta?.changes || 0) === 1) {
          changedOrderStatuses.push({
            orderId: entry.orderId,
            procurementStatus: 'none',
          });
        }
      }

      const finalizeOffset = orderOffset + orderStatements.length + outboxStatements.length;
      for (let index = 0; index < finalizeStatements.length; index += 1) {
        if ((batchResults[finalizeOffset + index]?.meta?.changes || 0) !== 1) {
          throw new ConflictError('关闭待收命令提交失败，请重试');
        }
      }
    } catch (error) {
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
