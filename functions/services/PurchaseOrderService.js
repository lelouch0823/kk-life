/**
 * 采购单业务服务 (Purchase Order Service)
 * =========================================
 *
 * 核心业务逻辑层，封装：
 * 1. 状态机级联 (Cascading State Machine) — 全局 purchase_order 锁保护下原子单批提交（状态 + 关联预订单 + 首次成本分摊 + 事务性 Outbox）
 * 2. 原子编辑与成本重分摊 (`updatePurchaseOrder`) — 整单锁内合并头更新、差额 MAC 重分摊与 Outbox
 * 3. 动态成本分摊 (Cost Allocation) — 委托 CostAllocationService（整单锁互斥）
 * 4. 智能建议采购 — 委托 PurchaseSuggestionService
 *
 * @module services/PurchaseOrderService
 */

import { PurchaseOrderRepository } from '../repositories/PurchaseOrderRepository.js';
import { ProductVariantRepository } from '../repositories/ProductVariantRepository.js';
import { VariantDemandProjectionRepository } from '../repositories/VariantDemandProjectionRepository.js';
import { CommandIdempotencyRepository } from '../repositories/CommandIdempotencyRepository.js';
import { DomainOutboxRepository } from '../repositories/DomainOutboxRepository.js';
import {
  buildPurchaseOrderShell,
  normalizePurchaseItemSnapshotSpecs,
} from '../repositories/purchase-order-snapshot.js';
import {
  withProcurementLocks,
  withPurchaseOrderLock,
} from './order-procurement-resource-locks.js';
import { getDomainEventDefinition } from './DomainEventCatalog.js';
import { parseJsonObject } from '../api/utils/json.js';
import { NotFoundError, BadRequestError, ConflictError } from '../lib/hono/errors.js';
import { buildPreviousWriteAssertionStatement } from '../lib/db/assertions.js';
import { chunkArray, executeAtomicBatch, executeBatchChunks } from '../lib/db/batch.js';
import { isPreviousWriteAssertionError } from '../lib/db/errors.js';
import { InventoryService } from './InventoryService.js';
import { DemandService } from './DemandService.js';
import { CostAllocationService } from './CostAllocationService.js';
import { PurchaseSuggestionService } from './PurchaseSuggestionService.js';
import {
  validatePurchaseOrderPreOrderBinding,
  validatePurchaseOrderVariantItems,
} from './purchase-order-item-validation.js';
import {
  getPurchaseOrderOutstandingQty,
  getPurchaseOrderReceivedQty,
} from './purchase-order-projection.js';
import { D1_MAX_BATCH_SIZE, D1_MAX_IN_CLAUSE_SIZE } from '../api/utils/constants.js';

const ALLOCATION_IMPACT_FIELDS = [
  'allocation_method',
  'estimated_shipping_cost',
  'estimated_tariff_cost',
  'actual_shipping_cost',
  'actual_tariff_cost',
];

function hasAllocationImpactFields(body = {}) {
  return ALLOCATION_IMPACT_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(body, field));
}

function buildPurchaseOrderSnapshotSpecsFromData(data = {}) {
  if (!data || typeof data !== 'object') return {};

  return {
    brand: data.brand || '',
    size: data.size || '',
    color: data.color || '',
    material: data.material || '',
    series: data.series || '',
  };
}

function resolveCreateFromOrdersSnapshot(order = {}) {
  const currentData = parseJsonObject(order.current_data, {});
  const originalData = parseJsonObject(order.original_data, {});
  const persistedSnapshotSpecs = parseJsonObject(order.snapshot_specs, {});
  const mergedSnapshotSpecs = {
    ...buildPurchaseOrderSnapshotSpecsFromData(originalData),
    ...buildPurchaseOrderSnapshotSpecsFromData(currentData),
    ...persistedSnapshotSpecs,
  };

  return {
    snapshot_name: order.snapshot_name || currentData.name || originalData.name || order.name || '',
    snapshot_sku:
      order.snapshot_sku ||
      currentData.sku ||
      currentData.variant_sku ||
      currentData.spu ||
      originalData.sku ||
      originalData.variant_sku ||
      originalData.spu ||
      order.sku ||
      '',
    snapshot_specs: normalizePurchaseItemSnapshotSpecs(mergedSnapshotSpecs),
    snapshot_image: order.snapshot_image || order.main_image_id || null,
  };
}

export class PurchaseOrderService {
  /**
   * @param {D1Database} db
   * @param {Object} deps - 依赖注入（可选，用于测试替换）
   */
  constructor(db, deps = {}) {
    this.db = db;
    this.repo = deps.repo || new PurchaseOrderRepository(db);
    this.variantRepo = deps.variantRepo || new ProductVariantRepository(db);
    this.inventoryService = deps.inventoryService || new InventoryService(db, this.variantRepo);
    this.demandService = deps.demandService || new DemandService(db);
    this.demandProjectionRepo =
      deps.demandProjectionRepo || new VariantDemandProjectionRepository(db);
    this.commandIdempotencyRepo =
      deps.commandIdempotencyRepo || new CommandIdempotencyRepository(db);
    this.domainOutboxRepo = deps.domainOutboxRepo || new DomainOutboxRepository(db);
    this.now = deps.now || (() => Date.now());
    this.uuid = deps.uuid || (() => crypto.randomUUID());

    this.costAllocationService =
      deps.costAllocationService ||
      new CostAllocationService(db, {
        repo: this.repo,
        variantRepo: this.variantRepo,
        now: this.now,
      });
    this.purchaseSuggestionService =
      deps.purchaseSuggestionService ||
      new PurchaseSuggestionService(db, {
        demandProjectionRepo: this.demandProjectionRepo,
        repo: this.repo,
      });
  }

  _buildStatusChangeOutboxStatements({ poId, newStatus, changedOrderStatuses, timestamp, commandId }) {
    let sequence = 1;
    const events = [
      {
        id: this.uuid(),
        command_id: commandId,
        sequence_in_command: sequence++,
        event_type: 'purchase_order_status_changed',
        event_version: 1,
        aggregate_type: 'purchase_order',
        aggregate_id: poId,
        correlation_id: commandId,
        causation_id: commandId,
        idempotency_key: `${commandId}:${poId}:purchase_order_status_changed`,
        payload_json: JSON.stringify({
          purchase_order_id: poId,
          status: newStatus,
          cascaded_orders: changedOrderStatuses.length,
        }),
        occurred_at: timestamp,
      },
      ...changedOrderStatuses.map(({ orderId, procurementStatus }) => ({
        id: this.uuid(),
        command_id: commandId,
        sequence_in_command: sequence++,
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
          trigger: 'purchase_order_status_changed',
        }),
        occurred_at: timestamp,
      })),
    ];

    return this.domainOutboxRepo.buildInsertStatements(
      events,
      (event) => getDomainEventDefinition(event.event_type).consumers
    );
  }

  _buildPoUpdatedOutboxStatements({ poId, fields, reallocatedCosts, timestamp, commandId }) {
    const events = [
      {
        id: this.uuid(),
        command_id: commandId,
        sequence_in_command: 1,
        event_type: 'purchase_order_updated',
        event_version: 1,
        aggregate_type: 'purchase_order',
        aggregate_id: poId,
        correlation_id: commandId,
        causation_id: commandId,
        idempotency_key: `${commandId}:${poId}:purchase_order_updated`,
        payload_json: JSON.stringify({
          purchase_order_id: poId,
          fields,
          reallocated_costs: Boolean(reallocatedCosts),
        }),
        occurred_at: timestamp,
      },
    ];
    return this.domainOutboxRepo.buildInsertStatements(
      events,
      (event) => getDomainEventDefinition(event.event_type).consumers
    );
  }

  _canAcquireLock() {
    return typeof this.commandIdempotencyRepo?.buildInsertStatement === 'function';
  }

  async _withPoLock(poId, fn, { preOrderIds = [], commandId = this.uuid() } = {}) {
    if (!this._canAcquireLock()) {
      return fn({
        lockRecords: [],
        lockReleaseStatements: [],
        markReleasedInBatch: () => {},
      });
    }
    return withPurchaseOrderLock({
      commandIdempotencyRepo: this.commandIdempotencyRepo,
      poId,
      preOrderIds,
      timestamp: this.now(),
      commandId,
      uuid: this.uuid,
      fn,
    });
  }

  // ─── 状态机级联 (Cascading State Machine) ────────────

  /**
   * 变更采购单状态，并在整单锁保护下原子级联预订单、首次成本分摊及事务性 Outbox。
   */
  async updateStatus(poId, newStatus, options = {}) {
    const commandId = options.commandId || this.uuid();

    return this._withPoLock(
      poId,
      async ({ lockReleaseStatements, markReleasedInBatch }) => {
        // 1. Read-Under-Lock 校验当前状态与流转不变量
        const po = await this.repo.findById(poId);
        if (!po) throw new NotFoundError('采购单不存在');

        const validTransitions = {
          draft: ['ordered', 'cancelled'],
          ordered: ['shipping', 'cancelled'],
          shipping: ['arrived'],
          arrived: ['completed'],
        };

        const allowed = validTransitions[po.status] || [];
        if (!allowed.includes(newStatus)) {
          throw new BadRequestError(
            `无法从 "${po.status}" 转换到 "${newStatus}"。允许的目标状态: ${allowed.join(', ')}`
          );
        }

        if (po.status === 'shipping' && newStatus === 'arrived') {
          const outstandingQty = getPurchaseOrderOutstandingQty(po);
          if (outstandingQty > 0) {
            throw new BadRequestError(`采购单仍有待收数量 ${outstandingQty}，不能标记为已入库`);
          }
        }

        if (newStatus === 'cancelled') {
          const receivedQty = getPurchaseOrderReceivedQty(po);
          if (receivedQty > 0) {
            throw new BadRequestError(`采购单已有收货数量 ${receivedQty}，不能直接取消`);
          }
        }

        const timestamp = this.now();
        const isCancellation = newStatus === 'cancelled';
        const targetProcurementStatus = ['ordered', 'shipping'].includes(newStatus)
          ? 'ordered'
          : null;

        const linkedOrderIds =
          isCancellation || targetProcurementStatus ? await this.repo.getLinkedOrderIds(poId) : [];

        // 2. 尝试单批原子提交（支持 buildUpdateStatusIfCurrentStatement 且总语句 <= 100 时）：
        //    PO 状态 CAS + 断言 + 关联预订单更新 + (completed 时)首次成本分摊 + 事务性 Outbox + 释放锁
        const canComposeAtomicStatus =
          typeof this.repo.buildUpdateStatusIfCurrentStatement === 'function' &&
          typeof this.db?.batch === 'function';

        if (canComposeAtomicStatus) {
          const statusStatement = this.repo.buildUpdateStatusIfCurrentStatement(
            poId,
            po.status,
            newStatus,
            { timestamp }
          );

          let allocationPlan = null;
          if (newStatus === 'completed') {
            allocationPlan = await this.costAllocationService.prepareAllocationPlan(poId, {
              poOverride: { ...po, status: 'completed' },
              requireCompleted: false,
              includeVersionGuard: true,
              expectedPoStatus: 'completed',
              timestamp,
            });
          }

          // 在已持有的 purchase_order 整单锁内，按与 UPDATE orders 一致的 SQL 谓词先筛选真正符合
          // 状态推进/回滚资格的订单 ID，并附带 changes()=1 断言，杜绝向未变态订单发射虚假 Outbox 事件。
          let eligibleOrderIds = [];
          const orderUpdateStatements = [];
          if (isCancellation && linkedOrderIds.length > 0) {
            const { results: eligibleRows = [] } = await this.db
              .prepare(
                `SELECT o.id
                 FROM orders o
                 WHERE o.id IN (SELECT value FROM json_each(?))
                   AND o.archived_at IS NULL
                   AND o.status NOT IN ('fulfilled', 'delivered', 'void', 'rejected')
                   AND COALESCE(o.procurement_status, 'none') = 'ordered'
                   AND NOT EXISTS (
                     SELECT 1
                     FROM purchase_order_items poi
                     JOIN purchase_orders po ON po.id = poi.po_id
                     WHERE poi.pre_order_id = o.id
                       AND poi.po_id != ?
                       AND po.status NOT IN ('draft', 'cancelled')
                   )`
              )
              .bind(JSON.stringify(linkedOrderIds), poId)
              .all();
            eligibleOrderIds = (eligibleRows || []).map((row) => row?.id).filter(Boolean);

            for (const orderId of eligibleOrderIds) {
              orderUpdateStatements.push(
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
                           AND poi.po_id != ?
                           AND po.status NOT IN ('draft', 'cancelled')
                       )`
                  )
                  .bind(timestamp, orderId, poId),
                buildPreviousWriteAssertionStatement(this.db)
              );
            }
          } else if (targetProcurementStatus && linkedOrderIds.length > 0) {
            const { results: eligibleRows = [] } = await this.db
              .prepare(
                `SELECT o.id
                 FROM orders o
                 WHERE o.id IN (SELECT value FROM json_each(?))
                   AND o.archived_at IS NULL
                   AND o.status NOT IN ('fulfilled', 'delivered', 'void', 'rejected')
                   AND COALESCE(o.procurement_status, 'none') = 'none'`
              )
              .bind(JSON.stringify(linkedOrderIds))
              .all();
            eligibleOrderIds = (eligibleRows || []).map((row) => row?.id).filter(Boolean);

            for (const orderId of eligibleOrderIds) {
              orderUpdateStatements.push(
                this.db
                  .prepare(
                    `UPDATE orders
                     SET procurement_status = ?, updated_at = ?
                     WHERE id = ?
                       AND archived_at IS NULL
                       AND status NOT IN ('fulfilled', 'delivered', 'void', 'rejected')
                       AND COALESCE(procurement_status, 'none') = 'none'`
                  )
                  .bind(targetProcurementStatus, timestamp, orderId),
                buildPreviousWriteAssertionStatement(this.db)
              );
            }
          }

          // 仅对真实符合资格的订单构造 order_procurement_progressed Outbox 事件
          const predictedChangedStatuses = eligibleOrderIds.map((orderId) => ({
            orderId,
            procurementStatus: isCancellation ? 'none' : targetProcurementStatus,
          }));
          const outboxStatements = this._buildStatusChangeOutboxStatements({
            poId,
            newStatus,
            changedOrderStatuses: predictedChangedStatuses,
            timestamp,
            commandId,
          });
          const allocationStatements = allocationPlan?.allocated ? allocationPlan.allStatements : [];
          const singleBatchStatements = [
            statusStatement,
            buildPreviousWriteAssertionStatement(this.db),
            ...orderUpdateStatements,
            ...allocationStatements,
            ...outboxStatements,
            ...lockReleaseStatements,
          ];

          if (singleBatchStatements.length <= D1_MAX_BATCH_SIZE) {
            try {
              await executeAtomicBatch(this.db, singleBatchStatements);
              markReleasedInBatch();
            } catch (error) {
              if (isPreviousWriteAssertionError(error)) {
                throw new ConflictError('采购单或关联订单状态已变化，请刷新后重试');
              }
              throw error;
            }

            const changedOrderIds = [...eligibleOrderIds];
            const changedOrderStatuses = predictedChangedStatuses;

            if (
              allocationPlan?.variantIds?.length > 0 &&
              this.costAllocationService?.productProjectionRefreshService
            ) {
              try {
                await this.costAllocationService.productProjectionRefreshService.refreshByVariantIds(
                  allocationPlan.variantIds
                );
              } catch (refreshError) {
                console.error(
                  '[PurchaseOrderService] post-commit product projection refresh failed:',
                  refreshError
                );
              }
            }

            return {
              success: true,
              cascadedOrders: changedOrderIds.length,
              changedOrderIds,
              changedOrderStatuses,
              targetProcurementStatus: targetProcurementStatus || null,
              allocatedProductIds: allocationPlan?.productIds || [],
              stockUpdated: 0,
              totalStockAdded: 0,
              outboxPublished: true,
            };
          }
        }

        // 3. 大批量或精简测试 repo 回退路径（仍在整单锁保护下执行）
        const updated =
          typeof this.repo.updateStatusIfCurrent === 'function'
            ? await this.repo.updateStatusIfCurrent(poId, po.status, newStatus)
            : await this.repo.updateStatus(poId, newStatus);
        if (!updated) {
          throw new BadRequestError('采购单状态已变化，请刷新后重试');
        }

        let cascadedOrders = 0;
        const changedOrderIds = [];
        let changedOrderStatuses = [];

        if (isCancellation && linkedOrderIds.length > 0) {
          for (const orderIdChunk of chunkArray(linkedOrderIds, 90)) {
            const stmts = orderIdChunk.map((orderId) =>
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
                         AND poi.po_id != ?
                         AND po.status NOT IN ('draft', 'cancelled')
                     )`
                )
                .bind(timestamp, orderId, poId)
            );
            const results = await executeAtomicBatch(this.db, stmts);
            const changedChunkIds = orderIdChunk.filter(
              (_orderId, index) => (results[index]?.meta?.changes || 0) > 0
            );
            cascadedOrders += changedChunkIds.length;
            changedOrderIds.push(...changedChunkIds);
          }
          changedOrderStatuses = changedOrderIds.map((orderId) => ({
            orderId,
            procurementStatus: 'none',
          }));
        }

        if (targetProcurementStatus && linkedOrderIds.length > 0) {
          try {
            for (const orderIdChunk of chunkArray(linkedOrderIds, D1_MAX_IN_CLAUSE_SIZE)) {
              const stmts = orderIdChunk.map((orderId) =>
                this.db
                  .prepare(
                    `UPDATE orders
                     SET procurement_status = ?, updated_at = ?
                     WHERE id = ?
                       AND archived_at IS NULL
                       AND status NOT IN ('fulfilled', 'delivered', 'void', 'rejected')
                       AND COALESCE(procurement_status, 'none') = 'none'`
                  )
                  .bind(targetProcurementStatus, timestamp, orderId)
              );
              const results = await executeAtomicBatch(this.db, stmts);
              const changedChunkIds = orderIdChunk.filter(
                (_orderId, index) => (results[index]?.meta?.changes || 0) > 0
              );
              cascadedOrders += changedChunkIds.length;
              changedOrderIds.push(...changedChunkIds);
            }
          } catch (error) {
            if (changedOrderIds.length > 0) {
              const rollbackNow = this.now();
              const rollbackStatements = changedOrderIds.map((orderId) =>
                this.db
                  .prepare(
                    `UPDATE orders
                     SET procurement_status = ?, updated_at = ?
                     WHERE id = ?
                       AND archived_at IS NULL
                       AND status NOT IN ('fulfilled', 'delivered', 'void', 'rejected')
                       AND COALESCE(procurement_status, 'none') = ?`
                  )
                  .bind('none', rollbackNow, orderId, targetProcurementStatus)
              );
              await executeBatchChunks(this.db, rollbackStatements);
            }
            await this.repo.updateStatusIfCurrent(poId, newStatus, po.status);
            throw error;
          }

          changedOrderStatuses = changedOrderIds.map((orderId) => ({
            orderId,
            procurementStatus: targetProcurementStatus,
          }));
        }

        let allocationResult = null;
        if (newStatus === 'completed') {
          try {
            // 已持有整单 purchase_order 锁，直接委托 costAllocationService，避免重复重入锁
            allocationResult = await this.costAllocationService.allocateCosts(poId);
          } catch (error) {
            // P1-5：仅当尚未应用任何分块 MAC 时才回退 PO 状态；
            // 若已有分块成功落账（partialApplied），严禁回退状态破坏已完成账本与 MAC 一致性，
            // 保持 completed 且 cost_allocation_version 未推进，重试 allocateCosts 即可断点续跑！
            if (!error?.partialApplied) {
              try {
                await this.repo.updateStatusIfCurrent(poId, newStatus, po.status);
              } catch (rollbackError) {
                console.error(
                  '[PurchaseOrderService] status rollback after allocation failed:',
                  rollbackError
                );
              }
            }
            throw error;
          }
        }

        // 大批量回退路径结束后将状态变更事件写入 Outbox
        let outboxPublished = false;
        if (typeof this.db?.batch === 'function') {
          try {
            const outboxStmts = this._buildStatusChangeOutboxStatements({
              poId,
              newStatus,
              changedOrderStatuses,
              timestamp,
              commandId,
            });
            await executeBatchChunks(this.db, outboxStmts);
            outboxPublished = true;
          } catch (outboxError) {
            console.error('[PurchaseOrderService] fallback outbox publish failed:', outboxError);
          }
        }

        return {
          success: true,
          cascadedOrders,
          changedOrderIds,
          changedOrderStatuses,
          targetProcurementStatus: targetProcurementStatus || null,
          allocatedProductIds: allocationResult?.productIds || [],
          stockUpdated: 0,
          totalStockAdded: 0,
          outboxPublished,
        };
      },
      { commandId }
    );
  }

  /**
   * 原子更新采购单头信息：
   * 在 purchase_order 整单锁保护下校验 expectedUpdatedAt；
   * 若为 completed 且触及分摊字段，在同一原子 batch 内同步完成头更新、差额 MAC 重分摊与 Outbox。
   */
  async updatePurchaseOrder(poId, body = {}, options = {}) {
    const commandId = options.commandId || this.uuid();

    return this._withPoLock(
      poId,
      async ({ lockReleaseStatements, markReleasedInBatch }) => {
        const currentPo = await this.repo.findById(poId);
        if (!currentPo) throw new NotFoundError('采购单不存在');

        const { expectedUpdatedAt, ...updates } = body || {};
        if (
          expectedUpdatedAt != null &&
          Number(currentPo.updated_at || 0) !== Number(expectedUpdatedAt)
        ) {
          throw new ConflictError('采购单已被其他用户修改，请刷新后重试（乐观并发冲突）');
        }

        const timestamp = this.now();
        const poUpdateStatement = this.repo.buildUpdateStatement?.(poId, updates, {
          expectedUpdatedAt,
          timestamp,
        });
        if (!poUpdateStatement) {
          throw new NotFoundError('未找到采购单或无有效字段更新');
        }

        const shouldReallocateCosts =
          currentPo.status === 'completed' && hasAllocationImpactFields(updates);
        const fields = Object.keys(body || {});
        const outboxStatements = this._buildPoUpdatedOutboxStatements({
          poId,
          fields,
          reallocatedCosts: shouldReallocateCosts,
          timestamp,
          commandId,
        });

        let allocationPlan = null;
        if (shouldReallocateCosts) {
          allocationPlan = await this.costAllocationService.prepareAllocationPlan(poId, {
            poOverride: { ...currentPo, ...updates },
            requireCompleted: true,
            includeVersionGuard: true,
            expectedPoStatus: 'completed',
            timestamp,
          });
        }

        const allocationStatements = allocationPlan?.allocated ? allocationPlan.allStatements : [];
        const singleBatchStatements = [
          poUpdateStatement,
          buildPreviousWriteAssertionStatement(this.db),
          ...allocationStatements,
          ...outboxStatements,
          ...lockReleaseStatements,
        ];

        if (singleBatchStatements.length <= D1_MAX_BATCH_SIZE) {
          try {
            await executeAtomicBatch(this.db, singleBatchStatements);
            markReleasedInBatch();
          } catch (error) {
            if (isPreviousWriteAssertionError(error)) {
              throw new ConflictError('采购单已被其他用户修改，请刷新后重试（乐观并发冲突）');
            }
            throw error;
          }

          if (
            allocationPlan?.variantIds?.length > 0 &&
            this.costAllocationService?.productProjectionRefreshService
          ) {
            try {
              await this.costAllocationService.productProjectionRefreshService.refreshByVariantIds(
                allocationPlan.variantIds
              );
            } catch (refreshError) {
              console.error(
                '[PurchaseOrderService] post-update product projection refresh failed:',
                refreshError
              );
            }
          }
        } else {
          // 超大采购单（>50 变体）仍在整单锁内串行执行：先更新头，再分块分摊，失败回滚头
          const updated = await this.repo.update(poId, updates, { expectedUpdatedAt, timestamp });
          if (!updated) {
            if (expectedUpdatedAt != null) {
              throw new ConflictError('采购单已被其他用户修改，请刷新后重试（乐观并发冲突）');
            }
            throw new NotFoundError('未找到采购单或无有效字段更新');
          }
          if (shouldReallocateCosts) {
            try {
              await this.costAllocationService.allocateCosts(poId);
            } catch (error) {
              // P1-5：仅当 0 个分块落账时才安全回滚 PO 头费用；
              // 若已有部分变体应用了新费用 MAC（partialApplied），保留 PO 头新费用与未推进的
              // cost_allocation_version，重试 allocateCosts 即可无损续跑剩余变体。
              if (!error?.partialApplied) {
                const rollbackPayload = Object.fromEntries(
                  Object.keys(updates).map((field) => [field, currentPo?.[field] ?? null])
                );
                try {
                  await this.repo.update(poId, rollbackPayload);
                } catch (rollbackError) {
                  console.error('Purchase-order update rollback failed:', rollbackError);
                }
              }
              throw error;
            }
          }
          await executeBatchChunks(this.db, outboxStatements);
        }

        const refreshedPo = (await this.repo.findById(poId)) || { ...currentPo, ...updates };
        return {
          po: refreshedPo,
          reallocatedCosts: shouldReallocateCosts,
          outboxPublished: true,
        };
      },
      { commandId }
    );
  }

  // ─── 动态成本分摊 (委托 CostAllocationService) ────────

  /**
   * 分摊运费和关税到各明细项（统一收口至全局 purchase_order 整单锁）
   */
  async allocateCosts(poId, options = {}) {
    return this._withPoLock(poId, async () =>
      this.costAllocationService.allocateCosts(poId, options)
    );
  }

  // ─── 智能采购建议 (委托 PurchaseSuggestionService) ────

  async getSuggestions() {
    return this.purchaseSuggestionService.getSuggestions();
  }

  // ─── 创建采购单 ─────────────────────────────────────

  async createManual(poData = {}, items = []) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new BadRequestError('请提供至少一条明细项');
    }

    await validatePurchaseOrderVariantItems(this.db, items);

    const preOrderIds = [
      ...new Set(items.map((item) => item?.pre_order_id).filter(Boolean)),
    ];

    const runCreate = async () => {
      await validatePurchaseOrderPreOrderBinding(this.db, items, { repo: this.repo });

      const po = await this.repo.create(poData);
      try {
        await this.repo.addItems(po.id, items);
      } catch (error) {
        if (typeof this.repo.deleteIfEmptyDraft === 'function') {
          try {
            const deleted = await this.repo.deleteIfEmptyDraft(po.id);
            if (!deleted && error && typeof error === 'object') {
              error.createdPo = po;
            }
          } catch (cleanupError) {
            if (error && typeof error === 'object') {
              error.createdPo = po;
            }
            console.error('Purchase-order draft cleanup failed:', cleanupError);
          }
        }
        throw error;
      }

      return (await this.repo.findById(po.id)) || buildPurchaseOrderShell(po, items);
    };

    if (preOrderIds.length === 0 || !this._canAcquireLock()) {
      return runCreate();
    }

    return withProcurementLocks({
      commandIdempotencyRepo: this.commandIdempotencyRepo,
      locks: [{ resourceType: 'pre_order', resourceIds: preOrderIds }],
      timestamp: this.now(),
      commandId: this.uuid(),
      uuid: this.uuid,
      fn: runCreate,
    });
  }

  /**
   * 从预订单快速创建采购单（P1-6：先按字典序锁定 pre_order，锁内重查订单状态与待采量，同 batch 原子建单+断言）
   */
  async createFromOrders(orderIds, poData = {}) {
    if (!orderIds || orderIds.length === 0) {
      throw new BadRequestError('请至少选择一个预订单');
    }

    const uniqueOrderIds = [...new Set((orderIds || []).filter(Boolean))].sort();
    if (uniqueOrderIds.length === 0) {
      throw new BadRequestError('请至少选择一个预订单');
    }

    const runCreateFromOrders = async () => {
      // P1-6 Read-Under-Lock：在 pre_order 锁内重查订单实时状态（confirmed 且未归档）与待采数量
      const orders = [];
      const snapshotScopedChunkSize = Math.max(1, Math.floor(D1_MAX_IN_CLAUSE_SIZE / 2));
      for (const orderIdChunk of chunkArray(uniqueOrderIds, snapshotScopedChunkSize)) {
        const placeholders = orderIdChunk.map(() => '?').join(',');
        const { results } = await this.db
          .prepare(
            `
          SELECT o.id, o.order_no, ol.order_line_id, ol.product_id, ol.variant_id, ol.quantity,
                 o.current_data, o.original_data, o.main_image_id,
                 p.name, pv.sku AS sku,
                 COALESCE(pv.cost_price, 0) AS cost_price,
                 ol.snapshot_name,
                 ol.snapshot_sku,
                 ol.snapshot_specs,
                 ol.snapshot_image
          FROM orders o
          JOIN (
            SELECT
              ol.id AS order_line_id,
              order_id,
              product_id,
              variant_id,
              MAX(ol.ordered_qty - ol.cancelled_qty - ol.shipped_qty, 0) AS quantity,
              ol.snapshot_name,
              ol.snapshot_sku,
              ol.snapshot_specs,
              ol.snapshot_image
            FROM order_lines ol
            WHERE order_id IN (${placeholders})
              AND ol.product_id IS NOT NULL
              AND ol.variant_id IS NOT NULL
          ) ol ON ol.order_id = o.id
          LEFT JOIN products p ON ol.product_id = p.id
          LEFT JOIN product_variants pv ON pv.id = ol.variant_id
          WHERE o.id IN (${placeholders})
            AND o.archived_at IS NULL
            AND o.status = 'confirmed'
            AND ol.quantity > 0
        `
          )
          .bind(...orderIdChunk, ...orderIdChunk)
          .all();
        orders.push(...(results || []));
      }

      const foundOrderIdSet = new Set(orders.map((order) => order.id).filter(Boolean));
      const missingOrderIds = uniqueOrderIds.filter((orderId) => !foundOrderIdSet.has(orderId));

      if (orders.length === 0) {
        throw new NotFoundError('未找到符合条件的已确认订单 (需为已确认状态且已绑定变体)');
      }
      if (missingOrderIds.length > 0) {
        throw new BadRequestError(`以下预订单不存在或已不再可采购: ${missingOrderIds.join(', ')}`);
      }

      const activeBindings =
        typeof this.repo.findActiveBindingsByPreOrderIds === 'function'
          ? await this.repo.findActiveBindingsByPreOrderIds(uniqueOrderIds)
          : [];
      if (activeBindings.length > 0) {
        const bindingsByOrderId = new Map();
        for (const binding of activeBindings) {
          if (!binding?.pre_order_id) continue;
          const list = bindingsByOrderId.get(binding.pre_order_id) || [];
          list.push(binding);
          bindingsByOrderId.set(binding.pre_order_id, list);
        }

        for (const order of orders) {
          const orderBindings = bindingsByOrderId.get(order.id) || [];
          const conflict = orderBindings.find((binding) => {
            if (binding.order_line_id && order.order_line_id) {
              return binding.order_line_id === order.order_line_id;
            }
            return true;
          });
          if (conflict) {
            const orderLabel = order.order_no || conflict.pre_order_id;
            const poLabel = conflict.po_no || conflict.po_id;
            throw new BadRequestError(`${orderLabel} 已在采购单 ${poLabel} 中`);
          }
        }
      }

      const items = orders.map((order) => ({
        product_id: order.product_id,
        variant_id: order.variant_id,
        pre_order_id: order.id,
        order_line_id: order.order_line_id || null,
        quantity: order.quantity || 1,
        unit_cost: order.cost_price || 0,
        ...resolveCreateFromOrdersSnapshot(order),
      }));

      let po;
      if (
        typeof this.repo.createWithItemsAtomic === 'function' &&
        typeof this.db?.batch === 'function'
      ) {
        po = await this.repo.createWithItemsAtomic(poData, items, {
          requiredConfirmedOrderIds: uniqueOrderIds,
        });
      } else {
        po = await this.repo.create(poData);
        try {
          await this.repo.addItems(po.id, items);
        } catch (error) {
          if (typeof this.repo.deleteIfEmptyDraft === 'function') {
            try {
              await this.repo.deleteIfEmptyDraft(po.id);
            } catch (cleanupError) {
              console.error('Purchase-order draft cleanup failed:', cleanupError);
            }
          }
          throw error;
        }
      }

      return (await this.repo.findById(po.id)) || buildPurchaseOrderShell(po, items);
    };

    if (!this._canAcquireLock()) {
      return runCreateFromOrders();
    }

    return withProcurementLocks({
      commandIdempotencyRepo: this.commandIdempotencyRepo,
      locks: [{ resourceType: 'pre_order', resourceIds: uniqueOrderIds }],
      timestamp: this.now(),
      commandId: this.uuid(),
      uuid: this.uuid,
      fn: runCreateFromOrders,
    });
  }
}
