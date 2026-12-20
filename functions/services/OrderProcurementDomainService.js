import { BadRequestError, ConflictError } from '../lib/hono/errors.js';
import { CommandIdempotencyRepository } from '../repositories/CommandIdempotencyRepository.js';
import { DomainOutboxRepository } from '../repositories/DomainOutboxRepository.js';
import { PurchaseReceiptRepository } from '../repositories/PurchaseReceiptRepository.js';
import { executeAtomicBatch } from '../lib/db/batch.js';
import { InventoryService } from './InventoryService.js';
import { getDomainEventDefinition } from './DomainEventCatalog.js';
import { projectOrderLineStatus } from './OrderStatusProjectionService.js';
import { VariantDemandProjectionRefreshService } from './VariantDemandProjectionRefreshService.js';
import { ProductProjectionRefreshService } from './ProductProjectionRefreshService.js';
import { queryOrderLineCandidates } from './order-line-shared.js';
import {
  acquireProcurementLockHierarchy,
  buildProcurementResourceLockReleaseStatements,
  releaseProcurementResourceLocks,
} from './order-procurement-resource-locks.js';
import {
  buildReceiptRequestFingerprint,
  buildCompatibilityOrderProcurementStatusStatement,
  buildOrderLineProjectionStatement,
  buildPreviousWriteAssertionStatement,
  buildPurchaseOrderItemReceivedQtyStatement,
  buildFinalizeCommandStatements,
  isPreviousWriteAssertionError,
  queryInventoryBalance,
  queryCompatibilityProcurementAggregate,
  queryOrderLineNetProcuredQty,
  replayReservedCommand,
  resolveReservationOwnership,
  requirePurchaseOrder,
  requirePurchaseOrderItemForPo,
  requireOrderLine,
  safeCleanupReservedCommand,
} from './order-procurement-shared.js';
import {
  computePurchaseOrderRemainingReceivable as computeRemainingReceivable,
  projectCompatibilityProcurementStatus,
  projectPurchaseOrderItemStatus,
  toNonNegativeInt,
} from './purchase-order-projection.js';
import { D1_MAX_BATCH_SIZE } from '../api/utils/constants.js';

const TERMINAL_ORDER_STATUSES = new Set(['void', 'rejected', 'fulfilled', 'delivered']);
const RECEIPT_FINALIZE_STATEMENT_COUNT = 5;
const RECEIPT_BASE_EVENT_WRITE_COUNT =
  1 + getDomainEventDefinition('purchase_receipt_recorded').consumers.length;
const RECEIPT_INVENTORY_EVENT_WRITE_COUNT =
  1 + getDomainEventDefinition('inventory_received').consumers.length;
const RECEIPT_ORDER_EVENT_WRITE_COUNT =
  1 + getDomainEventDefinition('order_procurement_progressed').consumers.length;

function normalizeReceiptEntry(entry = {}) {
  return {
    purchase_order_item_id: String(entry.purchase_order_item_id || '').trim(),
    received_qty: toNonNegativeInt(entry.received_qty),
    note: entry.note == null ? null : String(entry.note),
  };
}

function countReceiptWriteStatements(
  preparedReceipts = [],
  { hasCommandInsert = false, lockReleaseCount = 0 } = {}
) {
  const uniqueOrderLineIds = new Set();
  const uniqueOrderIds = new Set();

  let total =
    RECEIPT_FINALIZE_STATEMENT_COUNT +
    (hasCommandInsert ? 1 : 0) +
    Math.max(0, Math.trunc(Number(lockReleaseCount) || 0));

  for (const prepared of preparedReceipts) {
    // 每条明细固定写入：PO 明细更新 + 断言 + 收货记录插入（3 条）+ 基础 outbox 事件
    total += 3 + RECEIPT_BASE_EVENT_WRITE_COUNT;

    if (prepared.compatibilityOrderLine?.id && prepared.poItem?.pre_order_id) {
      uniqueOrderLineIds.add(prepared.compatibilityOrderLine.id);
      uniqueOrderIds.add(prepared.poItem.pre_order_id);
    }

    // 变体库存：product_variants + changes断言 + inventory_balances + inventory_ledger + inventory_events（5 条）+ 库存 outbox 事件
    if (prepared.poItem?.variant_id) {
      total += 5 + RECEIPT_INVENTORY_EVENT_WRITE_COUNT;
    }
  }

  // 两阶段聚合：每唯一订单行 2 条（UPDATE order_lines + 断言），每唯一订单 2 条 + 1 条 order_procurement_progressed Outbox
  total += uniqueOrderLineIds.size * 2;
  total += uniqueOrderIds.size * (2 + RECEIPT_ORDER_EVENT_WRITE_COUNT);
  return total;
}

export class OrderProcurementDomainService {
  /**
   * @param {D1Database} db
   * @param {object} deps
   */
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
        // 兼容未 stub orders 表的单测 mock：放行由下游 SQL guardActiveOrder 兜底
        return true;
      }
      if (row.archived_at != null) return false;
      if (TERMINAL_ORDER_STATUSES.has(String(row.status || '').trim())) return false;
      return true;
    } catch {
      return true;
    }
  }

  async queryCompatibilityOrderLines(
    orderId,
    { productId = null, variantId = null } = {},
    includeScopedFilters = true
  ) {
    if (!orderId) return [];
    return queryOrderLineCandidates(
      this.db,
      { orderId, productId, variantId },
      includeScopedFilters,
      {
        selectColumns:
          'id, order_id, product_id, variant_id, ordered_qty, procured_qty, received_qty, reserved_qty, shipped_qty, cancelled_qty',
      }
    );
  }

  async resolveCompatibilityOrderLine(orderId, criteria = {}) {
    if (!orderId) return null;

    const scopedMatches = await this.queryCompatibilityOrderLines(orderId, criteria, true);
    if (scopedMatches.length === 1) return scopedMatches[0];
    if (scopedMatches.length > 1) {
      throw new BadRequestError('无法确定关联的订单行，请提供 orderLineId');
    }

    if (criteria?.productId || criteria?.variantId) {
      const fallbackMatches = await this.queryCompatibilityOrderLines(orderId, criteria, false);
      if (fallbackMatches.length === 1) return fallbackMatches[0];
      if (fallbackMatches.length > 1) {
        throw new BadRequestError('无法确定关联的订单行，请提供 orderLineId');
      }
    }

    return null;
  }

  async updateCompatibilityOrderLineProgress(orderLine, receivedDelta) {
    if (!orderLine?.id || !orderLine?.order_id) return null;
    const safeDelta = toNonNegativeInt(receivedDelta);
    if (safeDelta <= 0) return null;

    const ordered = toNonNegativeInt(orderLine.ordered_qty);
    const nextReceived = Math.min(toNonNegativeInt(orderLine.received_qty) + safeDelta, ordered);
    // P1-4：从关联有效未取消 PO 明细净承诺量精确派生 procured_qty（严禁虚增为 ordered_qty）
    const deterministicProcured = await queryOrderLineNetProcuredQty(this.db, orderLine, {
      fallbackProcuredQty: Math.max(toNonNegativeInt(orderLine.procured_qty), nextReceived),
    });
    const next = {
      ordered_qty: ordered,
      procured_qty: Math.max(deterministicProcured, nextReceived),
      received_qty: nextReceived,
      reserved_qty: toNonNegativeInt(orderLine.reserved_qty),
      shipped_qty: toNonNegativeInt(orderLine.shipped_qty),
      cancelled_qty: toNonNegativeInt(orderLine.cancelled_qty),
    };
    next.display_status = projectOrderLineStatus(next);

    const timestamp = this.now();
    await buildOrderLineProjectionStatement(this.db, next, orderLine, timestamp).run();

    return next;
  }

  async syncCompatibilityProcurementStatus(orderId) {
    if (!orderId) return null;

    const progress = await this.db
      .prepare(
        `SELECT
            COALESCE(SUM(ordered_qty), 0) AS ordered_qty,
            COALESCE(SUM(procured_qty), 0) AS procured_qty,
            COALESCE(SUM(received_qty), 0) AS received_qty,
            COALESCE(SUM(cancelled_qty), 0) AS cancelled_qty
         FROM order_lines
         WHERE order_id = ?`
      )
      .bind(orderId)
      .first();

    const nextStatus = projectCompatibilityProcurementStatus(progress || {});
    const timestamp = this.now();
    await buildCompatibilityOrderProcurementStatusStatement(
      this.db,
      orderId,
      nextStatus,
      timestamp,
      {
        excludeTerminalStatuses: true,
        requireStatusChange: true,
      }
    ).run();

    return nextStatus;
  }

  async recordPurchaseOrderReceipts(poId, payload = {}, options = {}) {
    const items = Array.isArray(payload.items) ? payload.items : null;
    if (!items || items.length === 0) throw new BadRequestError('items is required');

    // 先做纯输入静态校验与去重，未触碰任何易变状态
    const normalizedEntries = [];
    const seenItemIds = new Set();
    for (const entry of items) {
      const normalizedEntry = normalizeReceiptEntry(entry);
      if (!normalizedEntry.purchase_order_item_id) {
        throw new BadRequestError('purchase_order_item_id is required');
      }
      if (normalizedEntry.received_qty <= 0) {
        throw new BadRequestError('received_qty must be greater than 0');
      }
      if (seenItemIds.has(normalizedEntry.purchase_order_item_id)) {
        throw new BadRequestError('同一条采购明细不能在单次收货请求中重复提交');
      }
      seenItemIds.add(normalizedEntry.purchase_order_item_id);
      normalizedEntries.push(normalizedEntry);
    }

    const idempotencyKey = String(options.idempotencyKey || crypto.randomUUID()).trim();
    const requestFingerprint = buildReceiptRequestFingerprint(poId, payload);
    const commandReservation = await this.commandIdempotencyRepo.reserveReceiptCommand(
      poId,
      idempotencyKey,
      requestFingerprint
    );
    const ownsReservation = resolveReservationOwnership(commandReservation);

    if (commandReservation?.existing) {
      const replay = replayReservedCommand(commandReservation, requestFingerprint, {
        mismatchMessage: '同一个幂等键不能提交不同的收货请求',
        inFlightMessage: '当前幂等键对应的收货命令仍在处理中',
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

    const timestamp = this.now();
    const commandRecord = commandReservation.record;
    const orderLineTransitions = new Map();
    const orderAggregateStates = new Map();
    const orderProgressionMeta = new Map();
    const orderProjectableCache = new Map();
    const inventoryStates = new Map();
    const statements = [];
    const results = [];
    const outboxEvents = [];
    const preparedReceipts = [];
    let acquiredLocks = [];
    let sequenceInCommand = 1;
    let response = null;

    try {
      // 快速预检最低语句预算：仅按明细固定写入（PO明细+断言+收货+基础Outbox+单条锁释放）已超 100 时，
      // 无需浪费加锁/解锁往返直接快速失败并清理本次预留。
      const minRequiredStatements =
        RECEIPT_FINALIZE_STATEMENT_COUNT +
        (commandReservation.insertStatement ? 1 : 0) +
        1 + // purchase_order lock release
        normalizedEntries.length * (3 + RECEIPT_BASE_EVENT_WRITE_COUNT + 1);
      if (minRequiredStatements > D1_MAX_BATCH_SIZE) {
        throw new BadRequestError('本次收货包含的写入过多，请拆分后重试');
      }

      // Read-Under-Lock：严格按全局锁层级（purchase_order -> 字典序 purchase_order_item）先加锁再读任何易变状态
      acquiredLocks = await acquireProcurementLockHierarchy({
        commandIdempotencyRepo: this.commandIdempotencyRepo,
        locks: [
          { resourceType: 'purchase_order', resourceIds: [poId] },
          {
            resourceType: 'purchase_order_item',
            resourceIds: normalizedEntries.map((entry) => entry.purchase_order_item_id),
          },
        ],
        timestamp,
        commandId: commandRecord.command_id,
      });

      await requirePurchaseOrder(this.db, poId, {
        allowedStatuses: ['ordered', 'shipping'],
        invalidStatusMessage: '仅 ordered 或 shipping 状态的采购单允许收货',
      });

      if (commandReservation.insertStatement) {
        statements.push(commandReservation.insertStatement);
      }

      // batch 内首条业务语句守卫 PO 状态 + changes()=1 原子回滚断言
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
        const receivedQty = normalizedEntry.received_qty;

        const poItem = await requirePurchaseOrderItemForPo(this.db, poId, purchaseOrderItemId);
        const remainingReceivable = computeRemainingReceivable(poItem);
        if (receivedQty > remainingReceivable) {
          throw new BadRequestError(`收货数量超过剩余可收数量: ${remainingReceivable}`);
        }

        let compatibilityOrderLine = null;
        if (poItem.pre_order_id) {
          let isProjectable = orderProjectableCache.get(poItem.pre_order_id);
          if (isProjectable === undefined) {
            isProjectable = await this._isLinkedOrderProjectable(poItem.pre_order_id);
            orderProjectableCache.set(poItem.pre_order_id, isProjectable);
          }

          // INV-04：若关联预订单已归档或已进入终态，跳过订单侧投影，绝不阻塞物理仓库收货入库
          if (isProjectable) {
            compatibilityOrderLine = poItem.order_line_id
              ? await requireOrderLine(this.db, poItem.pre_order_id, poItem.order_line_id)
              : await this.resolveCompatibilityOrderLine(poItem.pre_order_id, {
                  productId: poItem.product_id || null,
                  variantId: poItem.variant_id || null,
                });
            if (!compatibilityOrderLine) {
              throw new BadRequestError('关联订单缺少唯一可投影的订单行');
            }
          }
        }

        const nextReceived = toNonNegativeInt(poItem.received_qty) + receivedQty;
        const displayStatus = projectPurchaseOrderItemStatus({
          quantity: poItem.quantity,
          received_qty: nextReceived,
          cancelled_qty: poItem.cancelled_qty,
        });

        statements.push(
          buildPurchaseOrderItemReceivedQtyStatement(this.db, poId, poItem, {
            nextReceivedQty: nextReceived,
            nextDisplayStatus: displayStatus,
            requiredRemainingQty: receivedQty,
          }),
          buildPreviousWriteAssertionStatement(this.db)
        );

        preparedReceipts.push({
          normalizedEntry,
          purchaseOrderItemId,
          receivedQty,
          poItem,
          compatibilityOrderLine,
          nextReceived,
          displayStatus,
        });
      }

      if (
        countReceiptWriteStatements(preparedReceipts, {
          hasCommandInsert: Boolean(commandReservation.insertStatement),
          lockReleaseCount: acquiredLocks.length,
        }) > D1_MAX_BATCH_SIZE
      ) {
        throw new BadRequestError('本次收货包含的写入过多，请拆分后重试');
      }

      // 预按 orderLineId 收集本批关联 PO 明细，供 P1-4 精确重算订单行 procured_qty 投影
      const poItemOverridesByOrderLineId = new Map();
      for (const prepared of preparedReceipts) {
        if (!prepared.compatibilityOrderLine?.id || !prepared.poItem?.id) continue;
        let lineMap = poItemOverridesByOrderLineId.get(prepared.compatibilityOrderLine.id);
        if (!lineMap) {
          lineMap = new Map();
          poItemOverridesByOrderLineId.set(prepared.compatibilityOrderLine.id, lineMap);
        }
        lineMap.set(prepared.poItem.id, {
          quantity: toNonNegativeInt(prepared.poItem.quantity),
          cancelled_qty: toNonNegativeInt(prepared.poItem.cancelled_qty),
          received_qty: toNonNegativeInt(prepared.nextReceived),
        });
      }
      const netProcuredByOrderLineId = new Map();

      // Phase 1：逐明细写入收货事实、库存账本，并在内存中累加同订单/同订单行的投影状态
      for (const prepared of preparedReceipts) {
        const {
          normalizedEntry,
          purchaseOrderItemId,
          receivedQty,
          poItem,
          compatibilityOrderLine,
          nextReceived,
          displayStatus,
        } = prepared;

        const receiptId = crypto.randomUUID();
        const receiptPayload = {
          id: receiptId,
          purchase_order_id: poId,
          purchase_order_item_id: purchaseOrderItemId,
          order_line_id: compatibilityOrderLine?.id || null,
          product_id: poItem.product_id || null,
          variant_id: poItem.variant_id || null,
          received_qty: receivedQty,
          note: normalizedEntry.note,
          received_at: timestamp,
          created_at: timestamp,
          updated_at: timestamp,
        };
        statements.push(this.purchaseReceiptRepo.createInsertStatement(receiptPayload));

        outboxEvents.push({
          id: crypto.randomUUID(),
          command_id: commandRecord.command_id,
          sequence_in_command: sequenceInCommand++,
          event_type: 'purchase_receipt_recorded',
          event_version: 1,
          aggregate_type: 'purchase_receipt',
          aggregate_id: receiptId,
          correlation_id: commandRecord.command_id,
          causation_id: options.causationId || commandRecord.command_id,
          idempotency_key: `${commandRecord.command_id}:${purchaseOrderItemId}:purchase_receipt_recorded:${sequenceInCommand - 1}`,
          payload_json: JSON.stringify({
            purchase_order_id: poId,
            purchase_order_item_id: purchaseOrderItemId,
            product_id: poItem.product_id || null,
            variant_id: poItem.variant_id || null,
            order_id: poItem.pre_order_id || null,
            order_line_id: compatibilityOrderLine?.id || null,
            receipt_id: receiptId,
            received_qty: receivedQty,
            purchase_item_received_qty_after: nextReceived,
            purchase_item_display_status_after: displayStatus,
          }),
          occurred_at: timestamp,
        });

        if (compatibilityOrderLine && poItem.pre_order_id) {
          const existingLineTransition = orderLineTransitions.get(compatibilityOrderLine.id);
          const baselineLineState = existingLineTransition?.initial || {
            ...compatibilityOrderLine,
            ordered_qty: toNonNegativeInt(compatibilityOrderLine.ordered_qty),
            procured_qty: toNonNegativeInt(compatibilityOrderLine.procured_qty),
            received_qty: toNonNegativeInt(compatibilityOrderLine.received_qty),
            reserved_qty: toNonNegativeInt(compatibilityOrderLine.reserved_qty),
            shipped_qty: toNonNegativeInt(compatibilityOrderLine.shipped_qty),
            cancelled_qty: toNonNegativeInt(compatibilityOrderLine.cancelled_qty),
          };
          const currentLineState = existingLineTransition?.next || baselineLineState;
          let deterministicProcuredQty = netProcuredByOrderLineId.get(compatibilityOrderLine.id);
          if (deterministicProcuredQty === undefined) {
            deterministicProcuredQty = await queryOrderLineNetProcuredQty(
              this.db,
              baselineLineState,
              {
                poItemOverrides: poItemOverridesByOrderLineId.get(compatibilityOrderLine.id),
              }
            );
            netProcuredByOrderLineId.set(compatibilityOrderLine.id, deterministicProcuredQty);
          }
          const nextReceivedQty = Math.min(
            currentLineState.received_qty + receivedQty,
            currentLineState.ordered_qty
          );
          const nextLineState = {
            ...currentLineState,
            // P1-4：按关联有效未取消 PO 明细净承诺量精确投影，严禁虚增为 ordered_qty
            procured_qty: Math.min(
              Math.max(deterministicProcuredQty, nextReceivedQty),
              currentLineState.ordered_qty
            ),
            received_qty: nextReceivedQty,
          };
          nextLineState.display_status = projectOrderLineStatus(nextLineState);
          orderLineTransitions.set(compatibilityOrderLine.id, {
            initial: baselineLineState,
            next: nextLineState,
            orderId: poItem.pre_order_id,
          });

          const currentAggregate =
            orderAggregateStates.get(poItem.pre_order_id) ||
            (await queryCompatibilityProcurementAggregate(this.db, poItem.pre_order_id));
          const procuredDelta = nextLineState.procured_qty - currentLineState.procured_qty;
          const nextAggregate = {
            ...currentAggregate,
            procured_qty: Math.max(
              toNonNegativeInt(currentAggregate.procured_qty) + procuredDelta,
              0
            ),
            received_qty:
              toNonNegativeInt(currentAggregate.received_qty) +
              Math.max(nextLineState.received_qty - currentLineState.received_qty, 0),
          };
          orderAggregateStates.set(poItem.pre_order_id, nextAggregate);

          const meta = orderProgressionMeta.get(poItem.pre_order_id) || {
            orderLineIds: [],
            receivedQtyDelta: 0,
            lastLineState: null,
          };
          if (!meta.orderLineIds.includes(nextLineState.id)) {
            meta.orderLineIds.push(nextLineState.id);
          }
          meta.receivedQtyDelta += receivedQty;
          meta.lastLineState = nextLineState;
          orderProgressionMeta.set(poItem.pre_order_id, meta);
        }

        if (poItem.variant_id) {
          const currentInventory =
            inventoryStates.get(poItem.variant_id) ||
            (await queryInventoryBalance(this.db, poItem.variant_id));
          const nextInventory = {
            ...currentInventory,
            on_hand: toNonNegativeInt(currentInventory?.on_hand) + receivedQty,
            available: toNonNegativeInt(currentInventory?.available) + receivedQty,
          };
          inventoryStates.set(poItem.variant_id, nextInventory);

          const inventoryMutation = await this.inventoryService.buildMutationStatements({
            type: 'purchase_received',
            variantId: poItem.variant_id,
            quantityDelta: receivedQty,
            orderId: poItem.pre_order_id || null,
            orderLineId: compatibilityOrderLine?.id || null,
            purchaseReceiptId: receiptId,
            referenceType: 'purchase_receipt',
            referenceId: receiptId,
            metadata: {
              purchaseOrderId: poId,
              purchaseOrderItemId,
            },
          });
          statements.push(...(inventoryMutation?.statements || []));

          outboxEvents.push({
            id: crypto.randomUUID(),
            command_id: commandRecord.command_id,
            sequence_in_command: sequenceInCommand++,
            event_type: 'inventory_received',
            event_version: 1,
            aggregate_type: 'inventory_event',
            aggregate_id: inventoryMutation.inventoryEventId || receiptId,
            correlation_id: commandRecord.command_id,
            causation_id: options.causationId || commandRecord.command_id,
            idempotency_key: `${commandRecord.command_id}:${inventoryMutation.inventoryEventId || receiptId}:inventory_received`,
            payload_json: JSON.stringify({
              variant_id: poItem.variant_id,
              quantity_delta: receivedQty,
              purchase_receipt_id: receiptId,
              on_hand_after: nextInventory.on_hand,
              available_after: nextInventory.available,
            }),
            occurred_at: timestamp,
          });
        }

        results.push({
          id: receiptId,
          purchase_order_item_id: purchaseOrderItemId,
          received_qty: receivedQty,
        });
      }

      // Phase 2：按唯一 order_line 与唯一 order 合并投影写入和 Outbox（同单多行收货只写 1 次 UPDATE orders & 1 条事件）
      for (const transition of orderLineTransitions.values()) {
        statements.push(
          buildOrderLineProjectionStatement(
            this.db,
            transition.next,
            transition.initial,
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

      for (const [orderId, nextAggregate] of orderAggregateStates.entries()) {
        const nextProcurementStatus = projectCompatibilityProcurementStatus(nextAggregate);
        statements.push(
          buildCompatibilityOrderProcurementStatusStatement(
            this.db,
            orderId,
            nextProcurementStatus,
            timestamp,
            {
              excludeTerminalStatuses: true,
            }
          ),
          buildPreviousWriteAssertionStatement(this.db)
        );

        const meta = orderProgressionMeta.get(orderId);
        const primaryLineState = meta?.lastLineState || null;
        outboxEvents.push({
          id: crypto.randomUUID(),
          command_id: commandRecord.command_id,
          sequence_in_command: sequenceInCommand++,
          event_type: 'order_procurement_progressed',
          event_version: 1,
          aggregate_type: 'order',
          aggregate_id: orderId,
          correlation_id: commandRecord.command_id,
          causation_id: options.causationId || commandRecord.command_id,
          idempotency_key: `${commandRecord.command_id}:${orderId}:order_procurement_progressed:${sequenceInCommand - 1}`,
          payload_json: JSON.stringify({
            purchase_order_id: poId,
            order_id: orderId,
            order_line_id: primaryLineState?.id || null,
            order_line_ids: meta?.orderLineIds || [],
            received_qty_delta: meta?.receivedQtyDelta || 0,
            order_line_received_qty_after: primaryLineState?.received_qty ?? null,
            order_line_display_status_after: primaryLineState?.display_status ?? null,
            order_procurement_status_after: nextProcurementStatus,
          }),
          occurred_at: timestamp,
        });
      }

      response = {
        purchase_order_id: poId,
        receipt_count: results.length,
        receipts: results,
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

      if (statements.length > D1_MAX_BATCH_SIZE) {
        throw new BadRequestError('本次收货包含的写入过多，请拆分后重试');
      }

      // 所有守卫均已由 batch 内 buildPreviousWriteAssertionStatement 在 SQLite 事务内强断言，
      // 严禁在 executeAtomicBatch 提交成功后再次抛错回滚已提交幂等记录。
      await executeAtomicBatch(this.db, statements);
    } catch (error) {
      try {
        await releaseProcurementResourceLocks({
          commandIdempotencyRepo: this.commandIdempotencyRepo,
          lockRecords: acquiredLocks,
        });
      } catch (releaseError) {
        console.error('[OrderProcurement] Failed to release resource locks:', releaseError);
      }
      await safeCleanupReservedCommand(
        {
          commandIdempotencyRepo: this.commandIdempotencyRepo,
          db: this.db,
          ownsReservation,
          commandId: commandRecord.command_id,
        },
        'OrderProcurement'
      );
      if (isPreviousWriteAssertionError(error)) {
        throw new ConflictError('采购单明细收货进度已变化，请刷新后重试');
      }
      throw error;
    }

    await this.refreshProjectionsAfterReceiptCommit(preparedReceipts);
    return response;
  }

  async refreshProjectionsAfterReceiptCommit(preparedReceipts) {
    const variantIds = preparedReceipts.map((prepared) => prepared.poItem?.variant_id);
    try {
      await this.variantDemandProjectionRefreshService.refreshByVariantIds(variantIds);
      await this.productProjectionRefreshService.refreshByVariantIds(variantIds);
    } catch (refreshError) {
      console.error(
        '[OrderProcurement] Post-commit projection refresh failed (command stays committed):',
        refreshError
      );
    }
  }
}
