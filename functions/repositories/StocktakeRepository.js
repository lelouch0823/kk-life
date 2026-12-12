/**
 * 库存盘点仓储 (Stocktake Repository)
 * ====================================
 *
 * 负责盘点单的 CRUD 操作、盘点明细管理、库存调整。
 * 遵循项目 Repository 模式，只做数据访问，不做业务逻辑。
 *
 * @module repositories/StocktakeRepository
 */

import { generateId, now } from '../api/utils/id.js';
import { chunkArray, executeBatchChunks } from '../lib/db/batch.js';
import { isPreviousWriteAssertionError } from '../lib/db/errors.js';
import { D1_MAX_BATCH_SIZE } from '../api/utils/constants.js';
import {
  AppError,
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '../lib/hono/errors.js';

const SAFE_IN_CHUNK_SIZE = 90;
const MAX_STOCKTAKE_ITEMS_LIMIT = 5000;

// 盘点调整认领的 stale 窗口：持有进程崩溃后遗留的 adjusting_at 在该窗口后
// 可被后续请求接管（与 command_idempotency 的 stale steal 语义一致）。
// cancel/updateItems 的并发守卫（审查发现 4）使用同一阈值。
const ADJUST_CLAIM_STALE_MS = 10 * 60 * 1000;

function isNoSuchTableError(error) {
  return String(error?.message || error)
    .toLowerCase()
    .includes('no such table');
}

/**
 * changes() 断言语句：与前一条 UPDATE/UPSERT 组对使用，前一条 0 命中时
 * json_extract 解析 'not-json' 抛 "malformed JSON" 使整个 batch 回滚。
 * 与 services/_shared/inventory-write-statements.buildChangesAssertionStatement /
 * order-procurement-shared.buildPreviousWriteAssertionStatement 同一模式
 * （仓库层不引入 services 依赖，故内联同一 SQL）。
 */
function buildChangesAssertionStatement(db) {
  return db.prepare(
    "SELECT json_extract(CASE WHEN changes() = 1 THEN '{}' ELSE 'not-json' END, '$') AS guard_ok"
  );
}

export class StocktakeRepository {
  /**
   * @param {D1Database} db
   * @param {Object} [deps={}]
   * @param {Function} [deps.InventoryServiceFactory] - 工厂函数，接收 db 返回 InventoryService 实例
   */
  constructor(db, deps = {}) {
    this.db = db;
    this._InventoryServiceFactory = deps.InventoryServiceFactory || null;
  }

  // ─── 盘点单 CRUD ─────────────────────────────────────────

  /**
   * 按可选筛选范围查询待盘点的活跃变体快照
   * @private
   */
  async _queryActiveVariantsForCreate(filters = {}) {
    const normalizedCategory =
      typeof filters.category === 'string' ? filters.category.trim() : '';
    const normalizedProductIds = Array.isArray(filters.productIds)
      ? [...new Set(filters.productIds.map((v) => String(v || '').trim()).filter(Boolean))]
      : [];
    const normalizedVariantIds = Array.isArray(filters.variantIds)
      ? [...new Set(filters.variantIds.map((v) => String(v || '').trim()).filter(Boolean))]
      : [];

    const hasScopeFilter =
      Boolean(normalizedCategory) ||
      normalizedProductIds.length > 0 ||
      normalizedVariantIds.length > 0;

    if (!hasScopeFilter) {
      const { results = [] } = await this.db
        .prepare(
          `
        SELECT
          pv.id AS variant_id,
          COALESCE(ib.on_hand, pv.stock_quantity, 0) AS system_qty
        FROM product_variants pv
        LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
        WHERE pv.status = 'active'
        ORDER BY pv.created_at ASC, pv.id ASC
        LIMIT ${MAX_STOCKTAKE_ITEMS_LIMIT + 1}
      `
        )
        .bind()
        .all();
      return results;
    }

    const categoryNames = new Set();
    const categoryIds = new Set();
    if (normalizedCategory) {
      categoryNames.add(normalizedCategory);
      try {
        const { results: catRows = [] } = await this.db
          .prepare(
            `SELECT id, name FROM categories
             WHERE id = ? OR name = ?
                OR parent_id IN (SELECT id FROM categories WHERE id = ? OR name = ?)`
          )
          .bind(
            normalizedCategory,
            normalizedCategory,
            normalizedCategory,
            normalizedCategory
          )
          .all();
        for (const row of catRows || []) {
          if (row?.id) categoryIds.add(row.id);
          if (row?.name) categoryNames.add(row.name);
        }
      } catch (error) {
        if (!isNoSuchTableError(error)) {
          throw error;
        }
        // 兼容未初始化 categories 表的精简测试库，退化为直接匹配 products.category
      }
    }

    let categoryMatchedProductIds = null;
    if (normalizedCategory) {
      const matchedIds = new Set();
      const nameList = [...categoryNames];
      for (const nameChunk of chunkArray(nameList, SAFE_IN_CHUNK_SIZE)) {
        const placeholders = nameChunk.map(() => '?').join(',');
        const { results: rows = [] } = await this.db
          .prepare(`SELECT id FROM products WHERE category IN (${placeholders})`)
          .bind(...nameChunk)
          .all();
        for (const row of rows || []) {
          if (row?.id) matchedIds.add(row.id);
        }
      }
      if (categoryIds.size > 0) {
        try {
          for (const catIdChunk of chunkArray([...categoryIds], SAFE_IN_CHUNK_SIZE)) {
            const placeholders = catIdChunk.map(() => '?').join(',');
            const { results: rows = [] } = await this.db
              .prepare(
                `SELECT DISTINCT product_id FROM product_categories WHERE category_id IN (${placeholders})`
              )
              .bind(...catIdChunk)
              .all();
            for (const row of rows || []) {
              if (row?.product_id) matchedIds.add(row.product_id);
            }
          }
        } catch (error) {
          if (!isNoSuchTableError(error)) {
            throw error;
          }
          // 兼容无 product_categories 表的测试环境
        }
      }
      categoryMatchedProductIds = matchedIds;
      if (categoryMatchedProductIds.size === 0) {
        return [];
      }
    }

    let effectiveProductIds = null;
    if (normalizedProductIds.length > 0 && categoryMatchedProductIds) {
      effectiveProductIds = normalizedProductIds.filter((pid) =>
        categoryMatchedProductIds.has(pid)
      );
      if (effectiveProductIds.length === 0) return [];
    } else if (normalizedProductIds.length > 0) {
      effectiveProductIds = normalizedProductIds;
    } else if (categoryMatchedProductIds) {
      effectiveProductIds = [...categoryMatchedProductIds];
    }

    const effectiveProductIdSet = effectiveProductIds ? new Set(effectiveProductIds) : null;
    const collected = [];
    const seenVariantIds = new Set();

    if (normalizedVariantIds.length > 0) {
      for (const idChunk of chunkArray(normalizedVariantIds, SAFE_IN_CHUNK_SIZE)) {
        const placeholders = idChunk.map(() => '?').join(',');
        const { results: rows = [] } = await this.db
          .prepare(
            `SELECT
               pv.id AS variant_id,
               pv.product_id,
               pv.created_at,
               COALESCE(ib.on_hand, pv.stock_quantity, 0) AS system_qty
             FROM product_variants pv
             LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
             WHERE pv.status = 'active' AND pv.id IN (${placeholders})`
          )
          .bind(...idChunk)
          .all();
        for (const row of rows || []) {
          if (!row?.variant_id || seenVariantIds.has(row.variant_id)) continue;
          if (effectiveProductIdSet && !effectiveProductIdSet.has(row.product_id)) continue;
          seenVariantIds.add(row.variant_id);
          collected.push(row);
        }
      }
    } else if (effectiveProductIds && effectiveProductIds.length > 0) {
      for (const pidChunk of chunkArray(effectiveProductIds, SAFE_IN_CHUNK_SIZE)) {
        const placeholders = pidChunk.map(() => '?').join(',');
        const { results: rows = [] } = await this.db
          .prepare(
            `SELECT
               pv.id AS variant_id,
               pv.product_id,
               pv.created_at,
               COALESCE(ib.on_hand, pv.stock_quantity, 0) AS system_qty
             FROM product_variants pv
             LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
             WHERE pv.status = 'active' AND pv.product_id IN (${placeholders})`
          )
          .bind(...pidChunk)
          .all();
        for (const row of rows || []) {
          if (!row?.variant_id || seenVariantIds.has(row.variant_id)) continue;
          seenVariantIds.add(row.variant_id);
          collected.push(row);
        }
      }
    }

    collected.sort((a, b) => {
      const timeDiff = (Number(a.created_at) || 0) - (Number(b.created_at) || 0);
      if (timeDiff !== 0) return timeDiff;
      return String(a.variant_id).localeCompare(String(b.variant_id));
    });

    return collected;
  }

  /**
   * 创建盘点单并自动填充当前库存快照
   * @param {Object} data - { notes, category, productIds, variantIds, createdBy }
   * @returns {Promise<Object>} 创建的盘点单
   */
  async create(data = {}) {
    const id = generateId();
    const timestamp = now();

    const variants = await this._queryActiveVariantsForCreate(data);

    if (variants.length > MAX_STOCKTAKE_ITEMS_LIMIT) {
      throw new BadRequestError(
        `活跃变体数量过多（超过 ${MAX_STOCKTAKE_ITEMS_LIMIT} 个上限），请按分类或商品缩小盘点范围`
      );
    }

    const headerStatement = this.db
      .prepare(
        `INSERT INTO stocktakes (id, status, notes, created_at, created_by)
         VALUES (?, 'draft', ?, ?, ?)`
      )
      .bind(id, data.notes || null, timestamp, data.createdBy || null);

    const itemStatements = variants.map((v) =>
      this.db
        .prepare(
          `INSERT INTO stocktake_items (id, stocktake_id, variant_id, system_qty)
           VALUES (?, ?, ?, ?)`
        )
        .bind(generateId(), id, v.variant_id, v.system_qty)
    );

    if (itemStatements.length + 1 <= D1_MAX_BATCH_SIZE) {
      await executeBatchChunks(this.db, [headerStatement, ...itemStatements]);
    } else {
      // 活跃变体 >= 100 时安全分块初始化快照：若后续任一明细块失败，补偿清理主表与半成品明细，杜绝残缺盘点单
      await headerStatement.run();
      try {
        await executeBatchChunks(this.db, itemStatements, D1_MAX_BATCH_SIZE);
      } catch (error) {
        try {
          await this.db.batch([
            this.db.prepare('DELETE FROM stocktake_items WHERE stocktake_id = ?').bind(id),
            this.db.prepare('DELETE FROM stocktakes WHERE id = ?').bind(id),
          ]);
        } catch (cleanupError) {
          console.error('[StocktakeRepository.create] rollback cleanup failed:', cleanupError);
        }
        throw error;
      }
    }

    return {
      id,
      status: 'draft',
      notes: data.notes || null,
      createdBy: data.createdBy || null,
      createdAt: timestamp,
      completedAt: null,
      itemCount: variants.length,
    };
  }

  /**
   * 查询盘点单中已发生库存调整或存在差异的关联商品 ID（供商品表面缓存失效使用）
   * @param {string} stocktakeId
   * @returns {Promise<string[]>}
   */
  async findAffectedProductIds(stocktakeId) {
    if (!stocktakeId) return [];
    const { results = [] } = await this.db
      .prepare(
        `SELECT DISTINCT pv.product_id
         FROM stocktake_items si
         JOIN product_variants pv ON pv.id = si.variant_id
         WHERE si.stocktake_id = ?
           AND (si.adjusted_at IS NOT NULL OR (si.difference IS NOT NULL AND si.difference != 0))
         LIMIT ${MAX_STOCKTAKE_ITEMS_LIMIT}`
      )
      .bind(stocktakeId)
      .all();
    return [...new Set((results || []).map((row) => row?.product_id).filter(Boolean))];
  }

  /**
   * 查询盘点单列表
   * @param {Object} filters - { status, page, limit }
   * @returns {Promise<{ items: Array, total: number }>}
   */
  /**
   * 全量概览统计（不受筛选/分页影响）：各状态数量与差异项总数。
   * 差异项只统计未取消的盘点单，避免已取消会话的临时差异干扰总览。
   */
  async summary() {
    const row = await this.db
      .prepare(
        `
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN s.status = 'counting' THEN 1 ELSE 0 END) AS counting,
        SUM(CASE WHEN s.status = 'adjusted' THEN 1 ELSE 0 END) AS adjusted,
        (
          SELECT COUNT(*)
          FROM stocktake_items si
          JOIN stocktakes s2 ON s2.id = si.stocktake_id
          WHERE si.difference IS NOT NULL AND si.difference != 0 AND s2.status != 'cancelled'
        ) AS diff_items
      FROM stocktakes s
    `
      )
      .first();

    return {
      total: row?.total || 0,
      counting: row?.counting || 0,
      adjusted: row?.adjusted || 0,
      diffItems: row?.diff_items || 0,
    };
  }

  async list(filters = {}) {
    const page = Math.max(1, Number(filters.page) || 1);
    const limit = Math.min(Math.max(1, Number(filters.limit) || 20), 100);
    const offset = (page - 1) * limit;

    const conditions = [];
    const params = [];

    if (filters.status) {
      conditions.push('s.status = ?');
      params.push(filters.status);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countResult = await this.db
      .prepare(`SELECT COUNT(*) as total FROM stocktakes s ${whereClause}`)
      .bind(...params)
      .first();

    const { results = [] } = await this.db
      .prepare(
        `
      SELECT
        s.*,
        COUNT(si.id) AS item_count,
        SUM(CASE WHEN si.actual_qty IS NOT NULL THEN 1 ELSE 0 END) AS counted_items,
        SUM(CASE WHEN si.difference IS NOT NULL AND si.difference != 0 THEN 1 ELSE 0 END) AS diff_items
      FROM stocktakes s
      LEFT JOIN stocktake_items si ON si.stocktake_id = s.id
      ${whereClause}
      GROUP BY s.id
      ORDER BY s.created_at DESC, s.id DESC
      LIMIT ? OFFSET ?
    `
      )
      .bind(...params, limit, offset)
      .all();

    return {
      items: results.map((row) => ({
        id: row.id,
        status: row.status,
        notes: row.notes,
        createdBy: row.created_by,
        createdAt: row.created_at,
        completedAt: row.completed_at,
        itemCount: row.item_count || 0,
        countedItems: row.counted_items || 0,
        diffItems: row.diff_items || 0,
      })),
      total: countResult?.total || 0,
    };
  }

  /**
   * 查询盘点单详情（含明细）
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  async findById(id) {
    if (!id) return null;

    const stocktake = await this.db
      .prepare('SELECT * FROM stocktakes WHERE id = ?')
      .bind(id)
      .first();

    if (!stocktake) return null;

    const { results: items = [] } = await this.db
      .prepare(
        `
      SELECT
        si.*,
        pv.sku,
        p.name AS product_name,
        pv.options_values
      FROM stocktake_items si
      JOIN product_variants pv ON pv.id = si.variant_id
      JOIN products p ON p.id = pv.product_id
      WHERE si.stocktake_id = ?
      ORDER BY p.name ASC, pv.sku ASC
      LIMIT ${MAX_STOCKTAKE_ITEMS_LIMIT}
    `
      )
      .bind(id)
      .all();

    return {
      id: stocktake.id,
      status: stocktake.status,
      notes: stocktake.notes,
      createdBy: stocktake.created_by,
      createdAt: stocktake.created_at,
      completedAt: stocktake.completed_at,
      items: items.map((item) => ({
        id: item.id,
        variantId: item.variant_id,
        sku: item.sku,
        productName: item.product_name,
        optionsValues: item.options_values,
        systemQty: item.system_qty,
        actualQty: item.actual_qty,
        difference: item.difference,
        notes: item.notes,
      })),
    };
  }

  /**
   * 更新盘点单备注
   * @param {string} id
   * @param {Object} data - { notes }
   * @returns {Promise<boolean>}
   */
  async update(id, data = {}) {
    if (!id) return false;
    const updates = [];
    const values = [];

    if (data.notes !== undefined) {
      updates.push('notes = ?');
      values.push(data.notes);
    }

    if (updates.length === 0) return false;

    values.push(id);
    const result = await this.db
      .prepare(`UPDATE stocktakes SET ${updates.join(', ')} WHERE id = ?`)
      .bind(...values)
      .run();

    return result?.meta?.changes > 0;
  }

  /**
   * 更新盘点明细的实际数量
   * @param {string} stocktakeId
   * @param {Array<{ itemId, actualQty, notes }>} updates
   * @returns {Promise<number>} 更新行数
   */
  async updateItems(stocktakeId, updates = []) {
    if (!stocktakeId || !Array.isArray(updates) || updates.length === 0) return 0;

    // 验证盘点单状态
    const stocktake = await this.db
      .prepare('SELECT status, adjusting_at FROM stocktakes WHERE id = ?')
      .bind(stocktakeId)
      .first();

    if (!stocktake) {
      throw new NotFoundError('盘点单不存在');
    }
    if (stocktake.status !== 'draft' && stocktake.status !== 'counting') {
      throw new ConflictError('盘点单状态不允许修改明细');
    }

    // R4（审查发现 4）：调整过账执行中拒绝修改明细——过账中的项可能已
    // 按"旧差额"写入库存并标记 adjusted_at，随后改数既不会二次过账，
    // 也会让明细差额与实际过账口径背离
    const claimCutoff = now() - ADJUST_CLAIM_STALE_MS;
    if (stocktake.adjusting_at != null && Number(stocktake.adjusting_at) >= claimCutoff) {
      throw new ConflictError('盘点调整正在执行中，无法修改明细');
    }

    // 如果是 draft 状态，自动切换到 counting
    if (stocktake.status === 'draft') {
      await this.db
        .prepare("UPDATE stocktakes SET status = 'counting' WHERE id = ? AND status = 'draft'")
        .bind(stocktakeId)
        .run();
    }

    // R4：已调整（adjusted_at 已置）的项拒绝修改——重试续跑只认
    // adjusted_at IS NULL 的项，改已调整项的差额不会重新过账
    const requestedItemIds = updates.map((u) => u?.itemId).filter(Boolean);
    const adjustedItemIds = new Set();
    for (const idChunk of chunkArray(requestedItemIds, SAFE_IN_CHUNK_SIZE)) {
      if (idChunk.length === 0) continue;
      const placeholders = idChunk.map(() => '?').join(',');
      const { results: adjustedRows = [] } = await this.db
        .prepare(
          `SELECT id FROM stocktake_items
           WHERE id IN (${placeholders}) AND stocktake_id = ? AND adjusted_at IS NOT NULL`
        )
        .bind(...idChunk, stocktakeId)
        .all();
      for (const row of adjustedRows || []) {
        adjustedItemIds.add(row.id);
      }
    }
    if (adjustedItemIds.size > 0) {
      throw new BadRequestError(
        `以下盘点明细已完成库存调整，不允许再修改：${[...adjustedItemIds].join(', ')}`
      );
    }

    // 批量获取所有需要更新的 item 的 system_qty（<= 90 分块，严守 D1 100 绑定参数上限）
    const itemIds = [...new Set(updates.map((u) => u.itemId).filter(Boolean))];
    const existingItems = [];
    for (const idChunk of chunkArray(itemIds, SAFE_IN_CHUNK_SIZE)) {
      if (idChunk.length === 0) continue;
      const placeholders = idChunk.map(() => '?').join(',');
      const { results = [] } = await this.db
        .prepare(
          `SELECT id, system_qty FROM stocktake_items WHERE id IN (${placeholders}) AND stocktake_id = ?`
        )
        .bind(...idChunk, stocktakeId)
        .all();
      existingItems.push(...results);
    }
    const systemQtyMap = new Map(existingItems.map((item) => [item.id, item.system_qty]));

    const statementGroups = [];
    const writeClaimCutoff = now() - ADJUST_CLAIM_STALE_MS;
    for (const update of updates) {
      const actualQty = Number(update.actualQty);
      if (!Number.isFinite(actualQty)) continue;

      const systemQty = systemQtyMap.get(update.itemId);
      if (systemQty === undefined) continue;

      const difference = actualQty - systemQty;

      const setClauses = ['actual_qty = ?', 'difference = ?'];
      const values = [actualQty, difference];

      if (update.notes !== undefined) {
        setClauses.push('notes = ?');
        values.push(update.notes);
      }

      statementGroups.push([
        this.db
          .prepare(
            `UPDATE stocktake_items
             SET ${setClauses.join(', ')}
             WHERE id = ?
               AND stocktake_id = ?
               AND adjusted_at IS NULL
               AND EXISTS (
                 SELECT 1 FROM stocktakes s
                 WHERE s.id = stocktake_items.stocktake_id
                   AND s.status IN ('draft', 'counting')
                   AND (s.adjusting_at IS NULL OR s.adjusting_at < ?)
               )`
          )
          .bind(...values, update.itemId, stocktakeId, writeClaimCutoff),
        buildChangesAssertionStatement(this.db),
      ]);
    }

    if (statementGroups.length === 0) return 0;

    // 按 [UPDATE, changes()=1 断言] 原子组打包，严禁跨 100 语句边界拆裂
    try {
      let chunk = [];
      for (const group of statementGroups) {
        if (chunk.length > 0 && chunk.length + group.length > D1_MAX_BATCH_SIZE) {
          await this.db.batch(chunk);
          chunk = [];
        }
        chunk.push(...group);
      }
      if (chunk.length > 0) {
        await this.db.batch(chunk);
      }
    } catch (error) {
      if (isPreviousWriteAssertionError(error)) {
        throw new ConflictError('盘点单状态或明细已被并发修改（正在调整或已完成过账），请刷新后重试');
      }
      throw error;
    }
    return statementGroups.length;
  }

  /**
   * 执行库存调整（根据盘点差异创建 inventory_events）
   * @param {string} stocktakeId
   * @param {Object} options - { adjustedBy }
   * @returns {Promise<{ adjustedCount: number, totalDelta: number }>}
   */
  async adjustInventory(stocktakeId, _options = {}) {
    if (!stocktakeId) throw new BadRequestError('stocktakeId is required');

    const claimTimestamp = now();

    // 先获取 adjusting_at CAS 锁，再读取 pendingItems，消除并发超时窗口下的旧快照重读
    const claimResult = await this.db
      .prepare(
        `UPDATE stocktakes
         SET adjusting_at = ?
         WHERE id = ?
           AND status = 'counting'
           AND (adjusting_at IS NULL OR adjusting_at < ?)`
      )
      .bind(claimTimestamp, stocktakeId, claimTimestamp - ADJUST_CLAIM_STALE_MS)
      .run();
    if (Number(claimResult?.meta?.changes || 0) !== 1) {
      const stocktake = await this.db
        .prepare('SELECT status FROM stocktakes WHERE id = ?')
        .bind(stocktakeId)
        .first();
      if (!stocktake) throw new NotFoundError('盘点单不存在');
      if (stocktake.status === 'adjusted') throw new ConflictError('盘点单已完成调整');
      if (stocktake.status !== 'counting') throw new ConflictError('盘点单状态不允许调整库存');
      throw new ConflictError('盘点调整正在执行中，请稍后重试');
    }

    // 通过 DI 工厂函数创建 InventoryService，避免 Repository 直接依赖 Service
    const inventoryService = this._InventoryServiceFactory
      ? this._InventoryServiceFactory(this.db)
      : null;

    if (!inventoryService) {
      await this._clearAdjustingClaim(stocktakeId, claimTimestamp);
      throw new AppError('InventoryServiceFactory is required for inventory adjustment', 500);
    }

    let pendingItems = [];
    try {
      // 只读取尚未调整的有差异明细：adjusted_at 是项级幂等标记（审查 B3）
      const { results = [] } = await this.db
        .prepare(
          `
        SELECT si.id AS item_id, si.variant_id, si.system_qty, si.actual_qty, si.difference
        FROM stocktake_items si
        WHERE si.stocktake_id = ? AND si.actual_qty IS NOT NULL AND si.difference != 0
          AND si.adjusted_at IS NULL
        LIMIT ${MAX_STOCKTAKE_ITEMS_LIMIT}
      `
        )
        .bind(stocktakeId)
        .all();
      pendingItems = results;
    } catch (error) {
      await this._clearAdjustingClaim(stocktakeId, claimTimestamp);
      throw error;
    }

    // R1 返回口径：adjustedCount = 本次实际处理的明细数、totalDelta =
    // 重基线后实际过账的差额绝对值合计（≠ 旧口径的快照差额合计）
    let processedItemCount = 0;
    let appliedDeltaTotal = 0;

    if (pendingItems.length > 0) {
      const variantIds = [
        ...new Set(pendingItems.map((item) => item.variant_id).filter(Boolean)),
      ];
      const baselineMap = new Map();
      try {
        for (const idChunk of chunkArray(variantIds, SAFE_IN_CHUNK_SIZE)) {
          const placeholders = idChunk.map(() => '?').join(',');
          const { results: baselineRows = [] } = await this.db
            .prepare(
              `SELECT
                 pv.id AS variant_id,
                 CASE WHEN ib.variant_id IS NOT NULL THEN 1 ELSE 0 END AS has_balance_row,
                 COALESCE(ib.on_hand, pv.stock_quantity, 0) AS on_hand
               FROM product_variants pv
               LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
               WHERE pv.id IN (${placeholders})`
            )
            .bind(...idChunk)
            .all();
          for (const row of baselineRows || []) {
            baselineMap.set(row.variant_id, {
              onHand: Number(row.on_hand) || 0,
              hasBalanceRow:
                row.has_balance_row === undefined ? true : Boolean(row.has_balance_row),
            });
          }
        }
      } catch (error) {
        await this._clearAdjustingClaim(stocktakeId, claimTimestamp);
        throw error;
      }

      const itemGroups = [];
      try {
        for (const item of pendingItems) {
          const baselineEntry = baselineMap.get(item.variant_id);
          const hasBaselineRow = Boolean(baselineEntry?.hasBalanceRow);
          const baselineOnHand = Math.max(0, baselineEntry?.onHand ?? 0);
          const actualQty = Number(item.actual_qty) || 0;
          const rebasedDelta = actualQty - baselineOnHand;
          const rebasedDifference = rebasedDelta;

          // 项级幂等认领置为每组首位：WHERE adjusted_at IS NULL + changes()=1 断言，
          // 即使发生超时接管并发执行，已认领项也会立即回滚，绝不重复调账
          const markerStatement = this.db
            .prepare(
              'UPDATE stocktake_items SET adjusted_at = ?, system_qty = ?, difference = ? WHERE id = ? AND adjusted_at IS NULL'
            )
            .bind(claimTimestamp, baselineOnHand, rebasedDifference, item.item_id);
          const markerAssertionStatement = buildChangesAssertionStatement(this.db);

          if (rebasedDelta === 0) {
            // 重基线后账实相符：不再产生库存写入，只标记已处理
            itemGroups.push({
              item,
              statements: [markerStatement, markerAssertionStatement],
              variantWritten: false,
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
            },
          });

          // R1 基线 CAS 守卫：余额行存在时才需要守卫（行不存在则 UPSERT 从
          // 零建账，无"读后被改"的基线可言；0099 迁移已为全部变体回填）
          const guardStatements = hasBaselineRow
            ? [
                this.db
                  .prepare(
                    'UPDATE inventory_balances SET updated_at = updated_at WHERE variant_id = ? AND on_hand = ?'
                  )
                  .bind(item.variant_id, baselineOnHand),
                buildChangesAssertionStatement(this.db),
              ]
            : [];

          itemGroups.push({
            item,
            statements: [
              markerStatement,
              markerAssertionStatement,
              ...guardStatements,
              ...built.statements,
            ],
            variantWritten: true,
          });
          processedItemCount += 1;
          appliedDeltaTotal += Math.abs(rebasedDelta);
        }
      } catch (error) {
        await this._clearAdjustingClaim(stocktakeId, claimTimestamp);
        throw error;
      }

      let appliedCount = 0;
      const appliedVariantIds = [];
      try {
        let chunk = [];
        let chunkItemCount = 0;
        let chunkVariantIds = [];
        const flushChunk = async () => {
          if (chunk.length === 0) return;
          await this.db.batch(chunk);
          appliedCount += chunkItemCount;
          if (chunkVariantIds.length > 0) {
            appliedVariantIds.push(...chunkVariantIds);
          }
          chunk = [];
          chunkItemCount = 0;
          chunkVariantIds = [];
        };
        for (const group of itemGroups) {
          if (chunk.length + group.statements.length > D1_MAX_BATCH_SIZE) {
            await flushChunk();
          }
          chunk.push(...group.statements);
          chunkItemCount += 1;
          if (group.variantWritten && group.item.variant_id) {
            chunkVariantIds.push(group.item.variant_id);
          }
        }
        await flushChunk();
        await inventoryService.refreshProjections(appliedVariantIds);
      } catch (error) {
        // 已提交块的库存已生效：先补刷已提交变体的商品投影，避免读模型滞后
        if (appliedVariantIds.length > 0) {
          try {
            await inventoryService.refreshProjections(appliedVariantIds);
          } catch (refreshError) {
            console.error(
              '[StocktakeRepository.adjustInventory] partial projection refresh failed:',
              refreshError
            );
          }
        }
        // 不回滚已完成项（项级标记保证幂等）：释放认领，重试从剩余项续跑。
        // R1：基线 CAS 断言失败（"malformed json"）= 调整期间库存已变动，
        // 明确提示重试（重试会对剩余项重新读基线，不会拿旧基线硬过账）
        await this._clearAdjustingClaim(stocktakeId, claimTimestamp);
        const baselineDrifted = isPreviousWriteAssertionError(error);
        throw new ConflictError(
          `盘点调整部分完成（${appliedCount}/${itemGroups.length} 项）：` +
            (baselineDrifted
              ? '盘点调整期间库存已变动，请重试（重试将按最新库存重基线）。'
              : `${error?.message || error}。`) +
            '重试将从剩余未调整项继续，已调整项不会重复计入'
        );
      }
    }

    // 全部项已应用（或本就无待调整项）：仅在仍持有本次 adjusting_at 认领时推进到 adjusted
    const finalizeResult = await this.db
      .prepare(
        "UPDATE stocktakes SET status = 'adjusted', completed_at = ?, adjusting_at = NULL WHERE id = ? AND status = 'counting' AND adjusting_at = ?"
      )
      .bind(now(), stocktakeId, claimTimestamp)
      .run();
    if (Number(finalizeResult?.meta?.changes || 0) !== 1) {
      throw new ConflictError('盘点单状态在调整过程中被并发修改，请核对明细后重试');
    }

    return {
      adjustedCount: processedItemCount,
      totalDelta: appliedDeltaTotal,
    };
  }

  /**
   * 释放 adjustInventory 的执行认领（仅清除自己设置的 adjusting_at，
   * 不会误清并发接管者的新认领）
   * @private
   */
  async _clearAdjustingClaim(stocktakeId, claimTimestamp) {
    await this.db
      .prepare('UPDATE stocktakes SET adjusting_at = NULL WHERE id = ? AND adjusting_at = ?')
      .bind(stocktakeId, claimTimestamp)
      .run();
  }

  /**
   * 取消盘点单
   *
   * R4（审查发现 4）：活跃调整认领（adjusting_at 未超时）期间拒绝取消——
   * 取消后调整块仍在提交会让"已取消"的盘点单产生库存变动，且 finalize 因
   * 状态谓词失败留下不可解释的中间态。认领超过 stale 窗口（持进程崩溃）
   * 仍允许取消，与 adjustInventory 的接管语义一致。
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async cancel(id) {
    if (!id) return false;

    const stocktake = await this.db
      .prepare('SELECT status FROM stocktakes WHERE id = ?')
      .bind(id)
      .first();

    if (!stocktake) throw new NotFoundError('盘点单不存在');
    if (stocktake.status === 'adjusted') {
      throw new ConflictError('已调整的盘点单不能取消');
    }

    const result = await this.db
      .prepare(
        `UPDATE stocktakes SET status = 'cancelled'
         WHERE id = ?
           AND status NOT IN ('adjusted', 'cancelled')
           AND (adjusting_at IS NULL OR adjusting_at < ?)`
      )
      .bind(id, now() - ADJUST_CLAIM_STALE_MS)
      .run();

    if (Number(result?.meta?.changes || 0) !== 1) {
      // CAS 未命中：并发把状态推进/取消，或调整认领仍活跃——读回真实状态
      // 给出可行动的错误
      const current = await this.db
        .prepare('SELECT status, adjusting_at FROM stocktakes WHERE id = ?')
        .bind(id)
        .first();
      if (!current) {
        throw new NotFoundError('盘点单不存在');
      }
      if (current.status === 'adjusted') {
        throw new ConflictError('已调整的盘点单不能取消');
      }
      if (
        current.status === 'counting' &&
        current.adjusting_at != null &&
        Number(current.adjusting_at) >= now() - ADJUST_CLAIM_STALE_MS
      ) {
        throw new ConflictError('盘点调整正在执行中，无法取消');
      }
      if (current.status === 'cancelled') {
        return true;
      }
      throw new ConflictError('盘点单状态不允许取消');
    }

    return true;
  }
}
