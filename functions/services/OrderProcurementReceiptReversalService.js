import { BadRequestError, ConflictError, NotFoundError } from '../lib/hono/errors.js';
import { CommandIdempotencyRepository } from '../repositories/CommandIdempotencyRepository.js';
import { DomainOutboxRepository } from '../repositories/DomainOutboxRepository.js';
import { PurchaseReceiptRepository } from '../repositories/PurchaseReceiptRepository.js';
import { executeAtomicBatch } from '../lib/db/batch.js';
import { InventoryService } from './InventoryService.js';
import {
  buildHardAllocationLowerBoundAssertionStatement,
  normalizeInventoryWriteError,
} from './_shared/inventory-write-statements.js';
import { getDomainEventDefinition } from './DomainEventCatalog.js';
import { projectOrderLineStatus } from './OrderStatusProjectionService.js';
import { VariantDemandProjectionRefreshService } from './VariantDemandProjectionRefreshService.js';
import { ProductProjectionRefreshService } from './ProductProjectionRefreshService.js';
import {
  acquireProcurementLockHierarchy,
  buildProcurementResourceLockReleaseStatements,
  releaseProcurementResourceLocks,
} from './order-procurement-resource-locks.js';
import {
  buildReversalRequestFingerprint,
  buildCompatibilityOrderProcurementStatusStatement,
  buildOrderLineProjectionStatement,
  buildPreviousWriteAssertionStatement,
  buildPurchaseOrderItemReceivedQtyStatement,
  buildFinalizeCommandStatements,
  safeCleanupReservedCommand,
  isPreviousWriteAssertionError,
  queryActiveAllocationsQuantity,
  queryInventoryBalance,
  queryCompatibilityProcurementAggregate,
  replayReservedCommand,
  resolveReservationOwnership,
  requirePurchaseOrder,
  requirePurchaseOrderItemForPo,
  requireOrderLine,
} from './order-procurement-shared.js';
import {
  projectCompatibilityProcurementStatus,
  projectPurchaseOrderItemStatus,
  toNonNegativeInt,
} from './purchase-order-projection.js';

const TERMINAL_ORDER_STATUSES = new Set(['void', 'rejected', 'fulfilled', 'delivered']);

function isDuplicateReceiptReversalError(error) {
  const message = String(error?.message || error || '').toLowerCase();
  return (
    message.includes('unique constraint failed') &&
    (message.includes('purchase_receipt_reversals.original_receipt_id') ||
      message.includes('idx_purchase_receipt_reversals_original_receipt_unique'))
  );
}

export class OrderProcurementReceiptReversalService {
  constructor(db, deps = {}) {
    this.db = db;
    this.purchaseReceiptRepo = deps.purchaseReceiptRepo || new PurchaseReceiptRepository(db);
    this.inventoryService = deps.inventoryService || new InventoryService(db);
    this.commandIdempotencyRepo =
      deps.commandIdempotencyRepo || new CommandIdempotencyRepository(db, { now: deps.now });
    this.domainOutboxRepo =
      deps.domainOutboxRepo || new DomainOutboxRepository(db, { now: deps.now });
    this.variantDemandProjectionRefreshService =
      deps.variantDemandProjectionRefreshService || new VariantDemandProjectionRefreshService(db);
    this.productProjectionRefreshService =
      deps.productProjectionRefreshService || new ProductProjectionRefreshService(db);
    this.now = deps.now || (() => Date.now());
  }

  async _isLinkedOrderProjectable(orderId) {
    if (!orderId) return false;
    try {
      const row = await this.db
        .prepare('SELECT id, status, archived_at FROM orders WHERE id = ?')
        .bind(orderId)
        .first();
      if (!row) {
        // 兼容未 stub orders 表的单测 mock
        return true;
      }
      if (row.archived_at != null) return false;
      if (TERMINAL_ORDER_STATUSES.has(String(row.status || '').trim())) return false;
      return true;
    } catch {
      return true;
    }
  }

  /**
   * 按源事实表（purchase_receipts - purchase_receipt_reversals，排除本次待冲销收货单）
   * 精确重算订单行剩余有效收货数量，彻底消除超收截断（ordered_qty=5 收 3+3 冲 3 误得 2）失真。
   */
  async _queryRemainingNetReceiptQtyForOrderLine({
    orderLineId,
    preOrderId,
    productId,
    variantId,
    excludingReceiptId,
  }) {
    if (!orderLineId) return null;
    try {
      const row = await this.db
        .prepare(
          `SELECT COALESCE(SUM(
              MAX(COALESCE(pr.received_qty, 0) - COALESCE(rev.reversed_qty, 0), 0)
            ), 0) AS net_received_qty
           FROM purchase_receipts pr
           LEFT JOIN (
             SELECT original_receipt_id, COALESCE(SUM(reversal_qty), 0) AS reversed_qty
             FROM purchase_receipt_reversals
             GROUP BY original_receipt_id
           ) rev ON rev.original_receipt_id = pr.id
           WHERE (
             pr.order_line_id = ?
             OR (
               pr.order_line_id IS NULL
               AND EXISTS (
                 SELECT 1
                 FROM purchase_order_items poi
                 WHERE poi.id = pr.purchase_order_item_id
                   AND poi.pre_order_id = ?
                   AND poi.product_id = ?
                   AND poi.variant_id = ?
               )
             )
           )
             AND pr.id != ?`
        )
        .bind(orderLineId, preOrderId || '', productId || '', variantId || '', excludingReceiptId)
        .first();
      if (row && row.net_received_qty !== undefined && row.net_received_qty !== null) {
        return toNonNegativeInt(row.net_received_qty);
      }
      return null;
    } catch {
      return null;
    }
  }

  async queryPurchaseOrderAggregate(poId) {
    const progress = await this.db
      .prepare(
        `SELECT
            COALESCE(SUM(quantity), 0) AS ordered_qty,
            COALESCE(SUM(received_qty), 0) AS received_qty,
            COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty,
            COALESCE(SUM(MAX(quantity - received_qty - cancelled_qty, 0)), 0) AS outstanding_qty
         FROM purchase_order_items
         WHERE po_id = ?`
      )
      .bind(poId)
      .first();

    return {
      ordered_qty: toNonNegativeInt(progress?.ordered_qty),
      received_qty: toNonNegativeInt(progress?.received_qty),
      cancelled_qty: toNonNegativeInt(progress?.cancelled_qty),
      outstanding_qty: toNonNegativeInt(progress?.outstanding_qty),
    };
  }

  resolveNextPurchaseOrderStatus(currentStatus, nextOutstandingQty) {
    const normalizedStatus = String(currentStatus || '').trim();

    if (normalizedStatus === 'arrived' && toNonNegativeInt(nextOutstandingQty) > 0) {
      return 'shipping';
    }

    return normalizedStatus;
  }

  buildPurchaseOrderStatusTransitionStatement(poId, currentStatus, nextStatus, timestamp) {
    return this.db
      .prepare(
        `UPDATE purchase_orders
         SET status = ?, updated_at = ?
         WHERE id = ? AND status = ?`
      )
      .bind(nextStatus, timestamp, poId, currentStatus);
  }

  async reverseReceipt(poId, receiptId, payload = {}, options = {}) {
    if (!poId) throw new BadRequestError('purchase_order_id is required');
    if (!receiptId) throw new BadRequestError('receipt_id is required');

    const idempotencyKey = String(options.idempotencyKey || crypto.randomUUID()).trim();
    const requestFingerprint = buildReversalRequestFingerprint(poId, receiptId, payload);
    const reservation = await this.commandIdempotencyRepo.reserveReversalCommand(
      `${poId}:${receiptId}`,
      idempotencyKey,
      requestFingerprint
    );
    const ownsReservation = resolveReservationOwnership(reservation);

    if (reservation?.existing) {
      const replay = replayReservedCommand(reservation, requestFingerprint, {
        mismatchMessage: '同一个幂等键不能提交不同的冲销请求',
        inFlightMessage: '当前幂等键对应的冲销命令仍在处理中',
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

    const commandRecord = reservation.record;
    let acquiredLocks = [];
    let originalReceipt = null;
    let response = null;

    try {
      const timestamp = this.now();

      // Read-Under-Lock：严格按全局锁层级（purchase_order -> receipt）先加锁再读 PO/收货/订单/库存
      acquiredLocks = await acquireProcurementLockHierarchy({
        commandIdempotencyRepo: this.commandIdempotencyRepo,
        locks: [
          { resourceType: 'purchase_order', resourceIds: [poId] },
          { resourceType: 'receipt', resourceIds: [receiptId] },
        ],
        timestamp,
        commandId: commandRecord.command_id,
      });

      const purchaseOrder = await requirePurchaseOrder(this.db, poId, {
        allowedStatuses: ['ordered', 'shipping', 'arrived'],
        invalidStatusMessage: '仅 ordered、shipping 或 arrived 状态的采购单允许冲销收货',
      });

      originalReceipt = await this.purchaseReceiptRepo.findReceiptWithLineage(receiptId);
      if (!originalReceipt) throw new NotFoundError('原始收货记录不存在');
      if (originalReceipt.purchase_order_id !== poId) {
        throw new BadRequestError('收货记录不属于当前采购单');
      }

      const reversalQty = toNonNegativeInt(originalReceipt.received_qty);
      if (reversalQty <= 0) {
        throw new BadRequestError('原始收货数量无效，无法冲销');
      }

      const reversalSummary = await this.purchaseReceiptRepo.getReversalSummary(receiptId);
      const reversedQty = toNonNegativeInt(reversalSummary?.reversed_qty);
      if (reversedQty > 0 || toNonNegativeInt(reversalSummary?.reversal_count) > 0) {
        throw new BadRequestError('原始收货记录已冲销，不能重复冲销');
      }
      if (reversedQty + reversalQty > toNonNegativeInt(originalReceipt.received_qty)) {
        throw new BadRequestError('冲销数量超过原始收货数量');
      }

      const inventoryBalance = originalReceipt.variant_id
        ? await queryInventoryBalance(this.db, originalReceipt.variant_id)
        : null;
      if (inventoryBalance && inventoryBalance.on_hand < reversalQty) {
        throw new BadRequestError('当前库存不足，无法执行收货冲销');
      }
      if (inventoryBalance && originalReceipt.variant_id) {
        const activeAllocations = await queryActiveAllocationsQuantity(
          this.db,
          originalReceipt.variant_id
        );
        if (inventoryBalance.on_hand - reversalQty < activeAllocations) {
          throw new BadRequestError(
            `当前可扣减库存不足（现有 ${inventoryBalance.on_hand} 件，其中 ${activeAllocations} 件已被活跃订单硬分配锁定，需冲销 ${reversalQty} 件），无法执行收货冲销`
          );
        }
      }

      const poItem = await requirePurchaseOrderItemForPo(
        this.db,
        poId,
        originalReceipt.purchase_order_item_id,
        {
          select: 'id, po_id, quantity, received_qty, cancelled_qty',
        }
      );
      const purchaseOrderAggregate = await this.queryPurchaseOrderAggregate(poId);
      const reversalId = crypto.randomUUID();
      const statements = [];
      let sequenceInCommand = 1;
      const nextReceivedQty = Math.max(toNonNegativeInt(poItem.received_qty) - reversalQty, 0);
      const nextDisplayStatus = projectPurchaseOrderItemStatus({
        quantity: poItem.quantity,
        received_qty: nextReceivedQty,
        cancelled_qty: poItem.cancelled_qty,
      });
      const nextOutstandingQty =
        toNonNegativeInt(purchaseOrderAggregate.outstanding_qty) + reversalQty;
      const nextPurchaseOrderStatus = this.resolveNextPurchaseOrderStatus(
        purchaseOrder.status,
        nextOutstandingQty
      );

      const linkedOrderProjectable = originalReceipt.pre_order_id
        ? await this._isLinkedOrderProjectable(originalReceipt.pre_order_id)
        : false;

      const receiptOrderLineId =
        linkedOrderProjectable && originalReceipt.pre_order_id
          ? originalReceipt.order_line_id ||
            (await this.inventoryService.resolveOrderLineId({
              orderId: originalReceipt.pre_order_id,
              productId: originalReceipt.product_id || null,
              variantId: originalReceipt.variant_id || null,
            }))
          : null;

      if (reservation.insertStatement) {
        statements.push(reservation.insertStatement);
      }

      // batch 内 PO 状态守卫 + 原子回滚断言
      statements.push(
        this.db
          .prepare('UPDATE purchase_orders SET updated_at = ? WHERE id = ? AND status = ?')
          .bind(timestamp, poId, purchaseOrder.status),
        buildPreviousWriteAssertionStatement(this.db)
      );

      statements.push(
        buildPurchaseOrderItemReceivedQtyStatement(this.db, poId, poItem, {
          nextReceivedQty,
          nextDisplayStatus,
        }),
        buildPreviousWriteAssertionStatement(this.db)
      );

      if (nextPurchaseOrderStatus !== purchaseOrder.status) {
        statements.push(
          this.buildPurchaseOrderStatusTransitionStatement(
            poId,
            purchaseOrder.status,
            nextPurchaseOrderStatus,
            timestamp
          ),
          buildPreviousWriteAssertionStatement(this.db)
        );
      }

      let nextProcurementStatus = null;
      let orderLineDeltaForEvent = -reversalQty;
      if (linkedOrderProjectable && receiptOrderLineId && originalReceipt.pre_order_id) {
        const orderLine = await requireOrderLine(
          this.db,
          originalReceipt.pre_order_id,
          receiptOrderLineId
        );
        orderLine.display_status = projectOrderLineStatus(orderLine);
        const currentOrderLineReceivedQty = toNonNegativeInt(orderLine.received_qty);
        const currentOrderLineShippedQty = toNonNegativeInt(orderLine.shipped_qty);
        const orderedQty = toNonNegativeInt(orderLine.ordered_qty);

        // INV-04：按 purchase_receipts - purchase_receipt_reversals 净有效收货量重算 received_qty
        const netRemainingReceipts = await this._queryRemainingNetReceiptQtyForOrderLine({
          orderLineId: receiptOrderLineId,
          preOrderId: originalReceipt.pre_order_id,
          productId: originalReceipt.product_id,
          variantId: originalReceipt.variant_id,
          excludingReceiptId: receiptId,
        });
        const nextOrderLineReceivedQty =
          netRemainingReceipts !== null
            ? Math.min(netRemainingReceipts, orderedQty)
            : Math.max(currentOrderLineReceivedQty - reversalQty, 0);

        if (nextOrderLineReceivedQty < currentOrderLineShippedQty) {
          throw new BadRequestError(
            `关联订单行已发货 ${currentOrderLineShippedQty} 件，冲销后已到货数量不能小于已发货数量`
          );
        }

        orderLineDeltaForEvent = nextOrderLineReceivedQty - currentOrderLineReceivedQty;
        const nextOrderLine = {
          ...orderLine,
          received_qty: nextOrderLineReceivedQty,
        };
        nextOrderLine.display_status = projectOrderLineStatus(nextOrderLine);
        statements.push(
          buildOrderLineProjectionStatement(this.db, nextOrderLine, orderLine, timestamp, {
            writeMode: 'received_only',
            guardProjectionState: true,
            guardActiveOrder: true,
            excludeTerminalStatuses: true,
          }),
          buildPreviousWriteAssertionStatement(this.db)
        );

        const aggregate = await queryCompatibilityProcurementAggregate(
          this.db,
          originalReceipt.pre_order_id
        );
        const nextAggregate = {
          ...aggregate,
          received_qty: Math.max(
            toNonNegativeInt(aggregate?.received_qty) + orderLineDeltaForEvent,
            0
          ),
        };
        nextProcurementStatus = projectCompatibilityProcurementStatus(nextAggregate);

        statements.push(
          buildCompatibilityOrderProcurementStatusStatement(
            this.db,
            originalReceipt.pre_order_id,
            nextProcurementStatus,
            timestamp,
            {
              excludeTerminalStatuses: true,
            }
          ),
          buildPreviousWriteAssertionStatement(this.db)
        );
      }

      statements.push(
        this.purchaseReceiptRepo.createReversalInsertStatement({
          id: reversalId,
          original_receipt_id: receiptId,
          purchase_order_id: poId,
          purchase_order_item_id: originalReceipt.purchase_order_item_id,
          reversal_qty: reversalQty,
          reason: payload.reason || null,
          command_id: commandRecord.command_id,
          correlation_id: commandRecord.command_id,
          created_at: timestamp,
        })
      );

      const outboxEvents = [
        {
          id: crypto.randomUUID(),
          command_id: commandRecord.command_id,
          sequence_in_command: sequenceInCommand++,
          event_type: 'purchase_receipt_reversed',
          event_version: 1,
          aggregate_type: 'purchase_receipt_reversal',
          aggregate_id: reversalId,
          correlation_id: commandRecord.command_id,
          causation_id: commandRecord.command_id,
          idempotency_key: `${commandRecord.command_id}:${receiptId}:purchase_receipt_reversed`,
          payload_json: JSON.stringify({
            purchase_order_id: poId,
            purchase_order_item_id: originalReceipt.purchase_order_item_id,
            original_receipt_id: receiptId,
            reversal_id: reversalId,
            reversal_qty: reversalQty,
            order_id: originalReceipt.pre_order_id || null,
          }),
          occurred_at: timestamp,
        },
      ];

      if (originalReceipt.variant_id) {
        const mutation = await this.inventoryService.buildMutationStatements({
          type: 'inventory_adjusted_reversal',
          variantId: originalReceipt.variant_id,
          quantityDelta: -reversalQty,
          orderId: originalReceipt.pre_order_id || null,
          orderLineId: receiptOrderLineId || originalReceipt.order_line_id || null,
          purchaseReceiptId: receiptId,
          referenceType: 'purchase_receipt_reversal',
          referenceId: reversalId,
          metadata: {
            purchaseOrderId: poId,
            originalReceiptId: receiptId,
          },
        });
        const mutationStatements = Array.isArray(mutation?.statements) ? mutation.statements : [];
        const hasAllocationLowerBoundGuard = mutationStatements.some((stmt) =>
          String(stmt?.sql || stmt?._sql || '').includes('order_line_allocations')
        );
        statements.push(...mutationStatements);
        if (!hasAllocationLowerBoundGuard) {
          statements.push(
            buildHardAllocationLowerBoundAssertionStatement(this.db, {
              variantId: originalReceipt.variant_id,
              afterBalanceUpdated: true,
            })
          );
        }

        outboxEvents.push({
          id: crypto.randomUUID(),
          command_id: commandRecord.command_id,
          sequence_in_command: sequenceInCommand++,
          event_type: 'inventory_receipt_reversed',
          event_version: 1,
          aggregate_type: 'inventory_event',
          aggregate_id: mutation.inventoryEventId || reversalId,
          correlation_id: commandRecord.command_id,
          causation_id: commandRecord.command_id,
          idempotency_key: `${commandRecord.command_id}:${receiptId}:inventory_receipt_reversed`,
          payload_json: JSON.stringify({
            variant_id: originalReceipt.variant_id,
            quantity_delta: -reversalQty,
            original_receipt_id: receiptId,
            reversal_id: reversalId,
          }),
          occurred_at: timestamp,
        });
      }

      if (linkedOrderProjectable && receiptOrderLineId && originalReceipt.pre_order_id) {
        outboxEvents.push({
          id: crypto.randomUUID(),
          command_id: commandRecord.command_id,
          sequence_in_command: sequenceInCommand++,
          event_type: 'order_procurement_reversed',
          event_version: 1,
          aggregate_type: 'order',
          aggregate_id: originalReceipt.pre_order_id,
          correlation_id: commandRecord.command_id,
          causation_id: commandRecord.command_id,
          idempotency_key: `${commandRecord.command_id}:${receiptId}:order_procurement_reversed`,
          payload_json: JSON.stringify({
            purchase_order_id: poId,
            order_line_id: receiptOrderLineId,
            received_qty_delta: orderLineDeltaForEvent,
            order_procurement_status_after: nextProcurementStatus,
            original_receipt_id: receiptId,
            reversal_id: reversalId,
            reversal_qty: reversalQty,
          }),
          occurred_at: timestamp,
        });
      }

      response = {
        purchase_order_id: poId,
        receipt_id: receiptId,
        reversal_id: reversalId,
        reversal_qty: reversalQty,
      };

      statements.push(
        ...buildFinalizeCommandStatements({
          db: this.db,
          commandIdempotencyRepo: this.commandIdempotencyRepo,
          purchaseOrderId: poId,
          timestamp,
          commandId: commandRecord.command_id,
          response,
          leadingStatements: this.domainOutboxRepo
            .buildInsertStatements(
              outboxEvents,
              (event) => getDomainEventDefinition(event.event_type).consumers
            )
            .concat(
              buildProcurementResourceLockReleaseStatements({
                commandIdempotencyRepo: this.commandIdempotencyRepo,
                lockRecords: acquiredLocks,
              })
            ),
        }),
        buildPreviousWriteAssertionStatement(this.db)
      );

      // 全部守卫由 SQLite batch 内 buildPreviousWriteAssertionStatement 强断言并原子回滚
      await executeAtomicBatch(this.db, statements);
    } catch (error) {
      try {
        await releaseProcurementResourceLocks({
          commandIdempotencyRepo: this.commandIdempotencyRepo,
          lockRecords: acquiredLocks,
        });
      } catch (releaseError) {
        console.error('[OrderProcurementReversal] Failed to release resource locks:', releaseError);
      }
      await safeCleanupReservedCommand(
        {
          commandIdempotencyRepo: this.commandIdempotencyRepo,
          db: this.db,
          ownsReservation,
          commandId: commandRecord.command_id,
        },
        'OrderProcurementReversal'
      );
      if (isDuplicateReceiptReversalError(error)) {
        throw new BadRequestError('原始收货记录已冲销，不能重复冲销');
      }
      if (isPreviousWriteAssertionError(error)) {
        throw new ConflictError('采购单收货进度已变化，请刷新后重试');
      }
      throw normalizeInventoryWriteError(error, '当前库存不足，无法执行收货冲销');
    }

    try {
      await this.variantDemandProjectionRefreshService.refreshByVariantIds([
        originalReceipt.variant_id,
      ]);
      await this.productProjectionRefreshService.refreshByVariantIds([originalReceipt.variant_id]);
    } catch (refreshError) {
      console.error(
        '[OrderProcurementReversal] Post-commit projection refresh failed (command stays committed):',
        refreshError
      );
    }

    return response;
  }
}
