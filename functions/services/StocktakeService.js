/**
 * 库存盘点领域服务 (Stocktake Service)
 * =====================================
 *
 * 承载盘点单全生命周期领域编排（INV-06）：
 * 1. 创建盘点单：≤99 项单批原子写入；≥100 项先持 `adjusting_at` 隔离锁再分块落库，
 *    失败清理半成品草稿，防止并发请求可见/推进残缺盘点单；
 * 2. 录入实盘：持久化 `counted_at` 盘点时点水位，防并发调整修改与已调整项覆写；
 * 3. 盘点过账：
 *    - Read-Under-Lock：先获 `adjusting_at` CAS 锁再读明细与基线；
 *    - 扫描全部 `actual_qty IS NOT NULL AND adjusted_at IS NULL`（不依赖过期 `difference != 0`）；
 *    - 按 `counted_at` 水位保留盘点后的合法收货/出库：`targetOnHand = actualQty + postCountLedgerDelta`；
 *    - 缺失 `inventory_balances` 行时守卫 `product_variants.stock_quantity`，彻底消除无守卫窗口；
 *    - 终态推进与 `stocktake_adjusted` Durable Outbox 事件同批原子提交（部分提交亦补刷投影并写部分事件）。
 *
 * @module services/StocktakeService
 */

import { generateId, now as defaultNow } from '../api/utils/id.js';
import { D1_MAX_BATCH_SIZE } from '../api/utils/constants.js';
import { buildPreviousWriteAssertionStatement } from '../lib/db/assertions.js';
import { executeAtomicBatch } from '../lib/db/batch.js';
import { isPreviousWriteAssertionError } from '../lib/db/errors.js';
import {
  AppError,
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '../lib/hono/errors.js';
import {
  ADJUST_CLAIM_STALE_MS,
  MAX_STOCKTAKE_ITEMS_LIMIT,
  StocktakeRepository,
} from '../repositories/StocktakeRepository.js';
import { DomainOutboxRepository } from '../repositories/DomainOutboxRepository.js';
import { getDomainEventDefinition } from './DomainEventCatalog.js';
import { InventoryService } from './InventoryService.js';

function normalizeAdjustOptions(options) {
  if (typeof options === 'string') {
    return { adjustedBy: options };
  }
  return options && typeof options === 'object' ? options : {};
}

export class StocktakeService {
  /**
   * @param {D1Database} db
   * @param {Object} [deps={}]
   */
  constructor(db, deps = {}) {
    this.db = db;
    this.repo = deps.repo || new StocktakeRepository(db);
    this._inventoryService = deps.inventoryService || null;
    this._InventoryServiceFactory = deps.InventoryServiceFactory;
    this.domainOutboxRepo = deps.domainOutboxRepo || new DomainOutboxRepository(db);
    this.now = deps.now || defaultNow;
    this.uuid = deps.uuid || (() => crypto.randomUUID());
  }

  _resolveInventoryService() {
    if (this._inventoryService) return this._inventoryService;
    if (this._InventoryServiceFactory === null) return null;
    if (typeof this._InventoryServiceFactory === 'function') {
      return this._InventoryServiceFactory(this.db);
    }
    return new InventoryService(this.db);
  }

  _buildStocktakeAdjustedOutboxStatements({
    stocktakeId,
    adjustedBy = null,
    adjustedCount = 0,
    totalDelta = 0,
    variantIds = [],
    productIds = [],
    partial = false,
    commandId = null,
    correlationId = null,
    occurredAt,
  }) {
    const resolvedCommandId = commandId || `stocktake_adjust:${stocktakeId}:${this.uuid()}`;
    const resolvedCorrelationId = correlationId || resolvedCommandId;
    const definition = getDomainEventDefinition('stocktake_adjusted');
    const event = {
      id: this.uuid(),
      command_id: resolvedCommandId,
      sequence_in_command: 1,
      event_type: 'stocktake_adjusted',
      event_version: definition.version ?? 1,
      aggregate_type: 'stocktake',
      aggregate_id: stocktakeId,
      correlation_id: resolvedCorrelationId,
      causation_id: resolvedCommandId,
      idempotency_key: `stocktake_adjusted:${stocktakeId}:${resolvedCommandId}:${partial ? 'partial' : 'final'}`,
      payload_json: JSON.stringify({
        stocktake_id: stocktakeId,
        stocktakeId,
        adjusted_by: adjustedBy,
        adjusted_count: adjustedCount,
        total_delta: totalDelta,
        partial,
        variant_ids: variantIds,
        variantIds,
        product_ids: productIds,
        productIds,
      }),
      occurred_at: occurredAt,
      created_at: occurredAt,
    };
    return this.domainOutboxRepo.buildInsertStatements([event], (ev) =>
      getDomainEventDefinition(ev.event_type).consumers
    );
  }

  // ─── 透传只读与基础维护 ─────────────────────────────────────

  async list(filters = {}) {
    return this.repo.list(filters);
  }

  async summary() {
    return this.repo.summary();
  }

  async findById(id) {
    return this.repo.findById(id);
  }

  async update(id, data = {}) {
    return this.repo.update(id, data);
  }

  async findAffectedProductIds(stocktakeId) {
    return this.repo.findAffectedProductIds(stocktakeId);
  }

  async cancel(id) {
    return this.repo.cancel(id, { nowTs: this.now() });
  }

  // ─── 创建盘点单（多块建单锁隔离） ─────────────────────────

  async create(data = {}) {
    const id = generateId();
    const timestamp = this.now();
    const variants = await this.repo.queryActiveVariantsForCreate(data);

    if (variants.length > MAX_STOCKTAKE_ITEMS_LIMIT) {
      throw new BadRequestError(
        `活跃变体数量过多（超过 ${MAX_STOCKTAKE_ITEMS_LIMIT} 个上限），请按分类或商品缩小盘点范围`
      );
    }

    const notes = data.notes ?? data.note ?? null;
    const itemStatements = variants.map((v) =>
      this.repo.buildInsertItemStatement({
        id: generateId(),
        stocktakeId: id,
        variantId: v.variant_id,
        systemQty: v.system_qty,
      })
    );

    if (itemStatements.length + 1 <= D1_MAX_BATCH_SIZE) {
      const headerStatement = this.repo.buildInsertHeaderStatement({
        id,
        notes,
        createdAt: timestamp,
        createdBy: data.createdBy || null,
        adjustingAt: null,
      });
      await executeAtomicBatch(this.db, [headerStatement, ...itemStatements]);
    } else {
      // INV-06：>= 100 项跨块初始化期间持有 adjusting_at 隔离锁，
      // 阻止并发 updateItems / adjust / cancel 触碰半成品草稿；全部块完成后再释放。
      const lockedHeaderStatement = this.repo.buildInsertHeaderStatement({
        id,
        notes,
        createdAt: timestamp,
        createdBy: data.createdBy || null,
        adjustingAt: timestamp,
      });
      await lockedHeaderStatement.run();
      try {
        for (let offset = 0; offset < itemStatements.length; offset += D1_MAX_BATCH_SIZE) {
          const chunk = itemStatements.slice(offset, offset + D1_MAX_BATCH_SIZE);
          await executeAtomicBatch(this.db, chunk);
        }
        await this.repo.clearAdjustingClaim(id, timestamp);
      } catch (error) {
        try {
          await this.repo.deleteInitializingStocktake(id, timestamp);
        } catch (cleanupError) {
          console.error('[StocktakeService.create] rollback cleanup failed:', cleanupError);
        }
        throw error;
      }
    }

    return {
      id,
      status: 'draft',
      notes,
      createdBy: data.createdBy || null,
      createdAt: timestamp,
      completedAt: null,
      itemCount: variants.length,
    };
  }

  // ─── 录入实盘数量（写入 counted_at 水位） ─────────────────

  async updateItems(stocktakeId, updates = []) {
    if (!stocktakeId || !Array.isArray(updates) || updates.length === 0) return 0;

    const stocktake = await this.repo.findHeaderById(stocktakeId);
    if (!stocktake) {
      throw new NotFoundError('盘点单不存在');
    }
    if (stocktake.status !== 'draft' && stocktake.status !== 'counting') {
      throw new ConflictError('盘点单状态不允许修改明细');
    }

    const currentTs = this.now();
    const claimCutoff = currentTs - ADJUST_CLAIM_STALE_MS;
    if (stocktake.adjusting_at != null && Number(stocktake.adjusting_at) >= claimCutoff) {
      throw new ConflictError('盘点调整正在执行中，无法修改明细');
    }

    if (stocktake.status === 'draft') {
      const transitioned = await this.repo.transitionDraftToCounting(stocktakeId, claimCutoff);
      if (!transitioned) {
        const latest = await this.repo.findHeaderById(stocktakeId);
        if (!latest) throw new NotFoundError('盘点单不存在');
        if (latest.adjusting_at != null && Number(latest.adjusting_at) >= claimCutoff) {
          throw new ConflictError('盘点调整正在执行中，无法修改明细');
        }
        if (latest.status !== 'counting') {
          throw new ConflictError('盘点单状态不允许修改明细');
        }
      }
    }

    const requestedItemIds = updates.map((u) => u?.itemId).filter(Boolean);
    const adjustedItemIds = await this.repo.findAdjustedItemIds(stocktakeId, requestedItemIds);
    if (adjustedItemIds.size > 0) {
      throw new BadRequestError(
        `以下盘点明细已完成库存调整，不允许再修改：${[...adjustedItemIds].join(', ')}`
      );
    }

    const itemIds = [...new Set(requestedItemIds)];
    const systemQtyMap = await this.repo.findItemSystemQtys(stocktakeId, itemIds);

    const countedAt = this.now();
    const writeClaimCutoff = countedAt - ADJUST_CLAIM_STALE_MS;
    const statementGroups = [];

    for (const update of updates) {
      const actualQty = Number(update.actualQty);
      if (!Number.isFinite(actualQty) || actualQty < 0) continue;

      const systemQty = systemQtyMap.get(update.itemId);
      if (systemQty === undefined) continue;

      const difference = actualQty - systemQty;
      statementGroups.push([
        this.repo.buildUpdateItemStatement({
          stocktakeId,
          itemId: update.itemId,
          actualQty,
          difference,
          countedAt,
          notes: update.notes,
          claimCutoff: writeClaimCutoff,
        }),
        buildPreviousWriteAssertionStatement(this.db),
      ]);
    }

    if (statementGroups.length === 0) return 0;

    // 按 [UPDATE, changes()=1 断言] 原子对装箱，严禁跨 100 语句边界拆裂
    try {
      let chunk = [];
      for (const group of statementGroups) {
        if (chunk.length > 0 && chunk.length + group.length > D1_MAX_BATCH_SIZE) {
          await executeAtomicBatch(this.db, chunk);
          chunk = [];
        }
        chunk.push(...group);
      }
      if (chunk.length > 0) {
        await executeAtomicBatch(this.db, chunk);
      }
    } catch (error) {
      if (isPreviousWriteAssertionError(error)) {
        throw new ConflictError(
          '盘点单状态或明细已被并发修改（正在调整或已完成过账），请刷新后重试'
        );
      }
      throw error;
    }

    return statementGroups.length;
  }

  // ─── 执行库存调整（counted_at 水位重算 + 全基线 CAS + 事务性 Outbox） ───

  async adjustInventory(stocktakeId, rawOptions = {}) {
    if (!stocktakeId) throw new BadRequestError('stocktakeId is required');
    const options = normalizeAdjustOptions(rawOptions);
    const claimTimestamp = this.now();

    // Read-Under-Lock：先获取 adjusting_at CAS 锁，再读取待调整明细与库存基线
    const claimed = await this.repo.claimAdjustingLock(
      stocktakeId,
      claimTimestamp,
      claimTimestamp - ADJUST_CLAIM_STALE_MS
    );
    if (!claimed) {
      const stocktake = await this.repo.findHeaderById(stocktakeId);
      if (!stocktake) throw new NotFoundError('盘点单不存在');
      if (stocktake.status === 'adjusted') throw new ConflictError('盘点单已完成调整');
      if (stocktake.status !== 'counting') throw new ConflictError('盘点单状态不允许调整库存');
      throw new ConflictError('盘点调整正在执行中，请稍后重试');
    }

    const inventoryService = this._resolveInventoryService();
    if (!inventoryService) {
      await this.repo.clearAdjustingClaim(stocktakeId, claimTimestamp);
      throw new AppError('InventoryServiceFactory is required for inventory adjustment', 500);
    }

    let pendingItems = [];
    try {
      pendingItems = await this.repo.findPendingAdjustItems(stocktakeId);
    } catch (error) {
      await this.repo.clearAdjustingClaim(stocktakeId, claimTimestamp);
      throw error;
    }

    let processedItemCount = 0;
    let skippedMissingCount = 0;
    let appliedDeltaTotal = 0;
    const appliedVariantIds = [];
    const affectedProductIdSet = new Set();

    if (pendingItems.length > 0) {
      const variantIds = [
        ...new Set(pendingItems.map((item) => item.variant_id).filter(Boolean)),
      ];
      const watermarkedItems = pendingItems.filter(
        (item) => item.counted_at != null && Number.isFinite(Number(item.counted_at))
      );

      let baselineMap;
      let postCountDeltaMap;
      try {
        baselineMap = await this.repo.findVariantBaselines(variantIds);
        postCountDeltaMap =
          watermarkedItems.length > 0
            ? await this.repo.findPostCountLedgerDeltas(stocktakeId, watermarkedItems)
            : new Map();
      } catch (error) {
        await this.repo.clearAdjustingClaim(stocktakeId, claimTimestamp);
        throw error;
      }

      const itemGroups = [];
      try {
        for (const item of pendingItems) {
          const baselineEntry = baselineMap.get(item.variant_id);
          // P2-1：过账前识别已被硬删的缺失变体，标记为可审计终态 skipped_missing_variant，
          // 绝不回退 baselineOnHand = 0 或尝试写入缺失的 product_variants 导致整单失败
          if (!baselineEntry) {
            itemGroups.push({
              item,
              productId: null,
              statements: [
                this.repo.buildMarkItemSkippedMissingVariantStatement({
                  itemId: item.item_id,
                  adjustedAt: claimTimestamp,
                }),
                buildPreviousWriteAssertionStatement(this.db),
              ],
              variantWritten: false,
              skippedMissingVariant: true,
              absDelta: 0,
            });
            skippedMissingCount += 1;
            processedItemCount += 1;
            continue;
          }

          const hasBalanceRow = Boolean(baselineEntry.hasBalanceRow);
          const baselineOnHand = Math.max(0, baselineEntry.onHand ?? 0);
          const actualQty = Number(item.actual_qty) || 0;
          const hasCountWatermark =
            item.counted_at != null && Number.isFinite(Number(item.counted_at));
          const postCountDelta = hasCountWatermark
            ? Number(postCountDeltaMap.get(item.item_id) || 0)
            : 0;

          // INV-06：以 counted_at 水位保留盘点后的合法收货/出库，避免抹掉盘后增量
          const targetOnHand = actualQty + postCountDelta;
          if (targetOnHand < 0) {
            throw new ConflictError(
              `变体 ${item.variant_id} 盘点后出库净额已超实盘数量（实盘 ${actualQty}，盘后变动 ${postCountDelta}），无法调负，请核实后重新盘点`
            );
          }

          const rebasedDelta = targetOnHand - baselineOnHand;
          const markerStatement = this.repo.buildMarkItemAdjustedStatement({
            itemId: item.item_id,
            adjustedAt: claimTimestamp,
            systemQty: baselineOnHand,
            difference: rebasedDelta,
          });
          const markerAssertionStatement = buildPreviousWriteAssertionStatement(this.db);

          if (rebasedDelta === 0) {
            itemGroups.push({
              item,
              productId: baselineEntry?.productId || null,
              statements: [markerStatement, markerAssertionStatement],
              variantWritten: false,
              absDelta: 0,
            });
            processedItemCount += 1;
            continue;
          }

          const built = await inventoryService.buildMutationStatements({
            type: 'manual_adjustment',
            variantId: item.variant_id,
            quantityDelta: rebasedDelta,
            referenceType: 'stocktake',
            referenceId: stocktakeId,
            metadata: {
              source: 'stocktake',
              stocktakeId,
              baseline_on_hand: baselineOnHand,
              snapshot_system_qty: item.system_qty,
              ...(hasCountWatermark
                ? {
                    counted_at: Number(item.counted_at),
                    post_count_ledger_delta: postCountDelta,
                    target_on_hand: targetOnHand,
                  }
                : {}),
            },
          });

          const guardStatements = this.repo.buildBaselineGuardStatements({
            variantId: item.variant_id,
            hasBalanceRow,
            baselineOnHand,
          });

          itemGroups.push({
            item,
            productId: baselineEntry?.productId || null,
            statements: [
              markerStatement,
              markerAssertionStatement,
              ...guardStatements,
              ...built.statements,
            ],
            variantWritten: true,
            absDelta: Math.abs(rebasedDelta),
          });
          processedItemCount += 1;
        }
      } catch (error) {
        await this.repo.clearAdjustingClaim(stocktakeId, claimTimestamp);
        throw error;
      }

      let appliedCount = 0;
      let chunkOutboxEmittedCount = 0;
      const chunkOutboxStatementCount =
        1 + (getDomainEventDefinition('stocktake_adjusted')?.consumers?.length || 0);
      const finalizeStatementCount = 2 + chunkOutboxStatementCount;
      const totalItemStatementCount = itemGroups.reduce(
        (sum, group) => sum + group.statements.length,
        0
      );

      // P2-1 彻底根治尾块 409 零 Outbox 盲区：
      // 1) 当明细 + 终态推进 + 完整 stocktake_adjusted Outbox 总语句 <= 100 时，合并进唯一单次 executeAtomicBatch，
      //    彻底消除“第 1 批改库存成功、第 2 批 finalize 409 导致零缓存失效事件”的窗口；
      // 2) 当总语句 > 100 必须分批时，强制开启 usePerChunkOutbox = true，每一块独立提交的明细批均自带事务性 Outbox 失效事件！
      if (totalItemStatementCount + finalizeStatementCount <= D1_MAX_BATCH_SIZE) {
        const completedAt = this.now();
        const singleBatchItemStatements = [];
        let singleBatchDelta = 0;
        const singleBatchVariantIds = [];
        const singleBatchProductIdSet = new Set();

        for (const group of itemGroups) {
          singleBatchItemStatements.push(...group.statements);
          singleBatchDelta += Number(group.absDelta || 0);
          if (group.variantWritten && group.item.variant_id) {
            singleBatchVariantIds.push(group.item.variant_id);
            if (group.productId) singleBatchProductIdSet.add(group.productId);
          }
        }

        const affectedProductIds =
          singleBatchProductIdSet.size > 0
            ? [...singleBatchProductIdSet]
            : await this.repo.findAffectedProductIds(stocktakeId);

        const singleFinalizeStatements = [
          this.repo.buildFinalizeAdjustedStatement({
            stocktakeId,
            completedAt,
            claimTimestamp,
          }),
          buildPreviousWriteAssertionStatement(this.db),
          ...this._buildStocktakeAdjustedOutboxStatements({
            stocktakeId,
            adjustedBy: options.adjustedBy || null,
            adjustedCount: processedItemCount,
            totalDelta: singleBatchDelta,
            variantIds: singleBatchVariantIds,
            productIds: affectedProductIds,
            partial: false,
            commandId: options.commandId || null,
            correlationId: options.correlationId || null,
            occurredAt: completedAt,
          }),
        ];

        try {
          await executeAtomicBatch(this.db, [
            ...singleBatchItemStatements,
            ...singleFinalizeStatements,
          ]);
        } catch (error) {
          await this.repo.clearAdjustingClaim(stocktakeId, claimTimestamp);
          const baselineDrifted = isPreviousWriteAssertionError(error);
          const conflictError = new ConflictError(
            `盘点调整部分完成（0/${itemGroups.length} 项）：` +
              (baselineDrifted
                ? '盘点调整期间库存已变动，请重试（重试将按最新库存重基线）。'
                : `${error?.message || error}。`) +
              '重试将从剩余未调整项继续，已调整项不会重复计入'
          );
          conflictError.appliedVariantIds = [];
          conflictError.affectedProductIds = [];
          throw conflictError;
        }

        try {
          await inventoryService.refreshProjections(singleBatchVariantIds);
        } catch (refreshError) {
          console.error(
            '[StocktakeService.adjustInventory] post-commit projection refresh failed:',
            refreshError
          );
        }

        return {
          adjustedCount: processedItemCount,
          skippedMissingCount,
          totalDelta: singleBatchDelta,
          appliedVariantIds: singleBatchVariantIds,
          affectedProductIds,
        };
      }

      const usePerChunkOutbox = true;
      const maxChunkPayloadStatements = D1_MAX_BATCH_SIZE - chunkOutboxStatementCount;

      try {
        let chunk = [];
        let chunkItemCount = 0;
        let chunkDelta = 0;
        let chunkVariantIds = [];
        let chunkProductIds = [];
        let chunkSeq = 0;

        const flushChunk = async () => {
          if (chunk.length === 0) return;
          chunkSeq += 1;
          let batchStatements = chunk;
          let emittedChunkOutbox = false;

          // P2-1：必须分批提交时，每一块自带事务性 stocktake_adjusted Outbox 失效事件，
          // 即使后续块或末尾 finalize 遭遇 409/崩溃，已提交块的边缘缓存与看板仍保证即时失效。
          if (usePerChunkOutbox && chunkVariantIds.length > 0) {
            const uniqueChunkProducts = [...new Set(chunkProductIds.filter(Boolean))];
            const chunkOutboxStmts = this._buildStocktakeAdjustedOutboxStatements({
              stocktakeId,
              adjustedBy: options.adjustedBy || null,
              adjustedCount: chunkItemCount,
              totalDelta: chunkDelta,
              variantIds: chunkVariantIds,
              productIds: uniqueChunkProducts,
              partial: true,
              commandId: `${options.commandId || `stocktake_adjust:${stocktakeId}:${claimTimestamp}`}:chunk-${chunkSeq}`,
              correlationId: options.correlationId || options.commandId || null,
              occurredAt: this.now(),
            });
            batchStatements = [...chunk, ...chunkOutboxStmts];
            emittedChunkOutbox = true;
          }

          await executeAtomicBatch(this.db, batchStatements);
          if (emittedChunkOutbox) {
            chunkOutboxEmittedCount += 1;
          }
          appliedCount += chunkItemCount;
          appliedDeltaTotal += chunkDelta;
          if (chunkVariantIds.length > 0) {
            appliedVariantIds.push(...chunkVariantIds);
          }
          for (const pid of chunkProductIds) {
            affectedProductIdSet.add(pid);
          }
          chunk = [];
          chunkItemCount = 0;
          chunkDelta = 0;
          chunkVariantIds = [];
          chunkProductIds = [];
        };

        for (const group of itemGroups) {
          if (group.statements.length > maxChunkPayloadStatements) {
            throw new BadRequestError('单条盘点明细写入语句超出 D1 事务上限');
          }
          if (chunk.length > 0 && chunk.length + group.statements.length > maxChunkPayloadStatements) {
            await flushChunk();
          }
          chunk.push(...group.statements);
          chunkItemCount += 1;
          chunkDelta += Number(group.absDelta || 0);
          if (group.variantWritten && group.item.variant_id) {
            chunkVariantIds.push(group.item.variant_id);
            if (group.productId) chunkProductIds.push(group.productId);
          }
        }
        await flushChunk();
        await inventoryService.refreshProjections(appliedVariantIds);
      } catch (error) {
        const partialProductIds = [...affectedProductIdSet];
        if (appliedVariantIds.length > 0) {
          try {
            await inventoryService.refreshProjections(appliedVariantIds);
          } catch (refreshError) {
            console.error(
              '[StocktakeService.adjustInventory] partial projection refresh failed:',
              refreshError
            );
          }
          // 若此前已随分块同批落盘 chunk-level Outbox，则无需重复补发；否则兜底补发一条 partial 事件
          if (chunkOutboxEmittedCount === 0) {
            try {
              const partialOutboxStatements = this._buildStocktakeAdjustedOutboxStatements({
                stocktakeId,
                adjustedBy: options.adjustedBy || null,
                adjustedCount: appliedCount,
                totalDelta: appliedDeltaTotal,
                variantIds: appliedVariantIds,
                productIds: partialProductIds,
                partial: true,
                commandId: options.commandId || null,
                correlationId: options.correlationId || null,
                occurredAt: this.now(),
              });
              await executeAtomicBatch(this.db, partialOutboxStatements);
            } catch (outboxError) {
              console.error(
                '[StocktakeService.adjustInventory] partial outbox emit failed:',
                outboxError
              );
            }
          }
        }

        await this.repo.clearAdjustingClaim(stocktakeId, claimTimestamp);
        const baselineDrifted = isPreviousWriteAssertionError(error);
        const conflictError = new ConflictError(
          `盘点调整部分完成（${appliedCount}/${itemGroups.length} 项）：` +
            (baselineDrifted
              ? '盘点调整期间库存已变动，请重试（重试将按最新库存重基线）。'
              : `${error?.message || error}。`) +
            '重试将从剩余未调整项继续，已调整项不会重复计入'
        );
        conflictError.appliedVariantIds = [...appliedVariantIds];
        conflictError.affectedProductIds = partialProductIds;
        throw conflictError;
      }
    }

    // 终态推进 + stocktake_adjusted Outbox 同批原子提交
    const completedAt = this.now();
    const affectedProductIds =
      affectedProductIdSet.size > 0
        ? [...affectedProductIdSet]
        : await this.repo.findAffectedProductIds(stocktakeId);

    const finalizeStatements = [
      this.repo.buildFinalizeAdjustedStatement({
        stocktakeId,
        completedAt,
        claimTimestamp,
      }),
      buildPreviousWriteAssertionStatement(this.db),
      ...this._buildStocktakeAdjustedOutboxStatements({
        stocktakeId,
        adjustedBy: options.adjustedBy || null,
        adjustedCount: processedItemCount,
        totalDelta: appliedDeltaTotal,
        variantIds: appliedVariantIds,
        productIds: affectedProductIds,
        partial: false,
        commandId: options.commandId || null,
        correlationId: options.correlationId || null,
        occurredAt: completedAt,
      }),
    ];

    try {
      await executeAtomicBatch(this.db, finalizeStatements);
    } catch (error) {
      await this.repo.clearAdjustingClaim(stocktakeId, claimTimestamp);
      if (isPreviousWriteAssertionError(error)) {
        throw new ConflictError('盘点单状态在调整过程中被并发修改，请核对明细后重试');
      }
      throw error;
    }

    return {
      adjustedCount: processedItemCount,
      skippedMissingCount,
      totalDelta: appliedDeltaTotal,
      appliedVariantIds,
      affectedProductIds,
    };
  }
}
