/**
 * 库存盘点仓储 (Stocktake Repository)
 * ====================================
 *
 * 负责盘点单与盘点明细的纯 SQL 数据访问与原子语句构造（INV-06）。
 * 领域编排（分块建单隔离锁、counted_at 水位重算、过账与 Outbox 发布）
 * 已收敛至 `services/StocktakeService.js`。
 *
 * @module repositories/StocktakeRepository
 */

import { now } from '../api/utils/id.js';
import { buildPreviousWriteAssertionStatement } from '../lib/db/assertions.js';
import { chunkArray } from '../lib/db/batch.js';
import { ConflictError, NotFoundError } from '../lib/hono/errors.js';

export const SAFE_IN_CHUNK_SIZE = 90;
export const MAX_STOCKTAKE_ITEMS_LIMIT = 5000;
export const WATERMARK_JSON_CHUNK_SIZE = 200;

// 仅影响实物 on_hand 的台账事件白名单（与 InventoryProjectionService / cron/reconcile 一致，
// 严格排除 reservation_hold / reservation_release / inventory_reserved / inventory_released）
const PHYSICAL_STOCK_LEDGER_EVENT_SQL = `'purchase_received', 'purchase_arrival', 'manual_adjustment', 'order_shipment', 'order_unshipment', 'order_return_restock', 'order_return_cancelled', 'inventory_adjusted_reversal', 'inventory_correction'`;

// 盘点调整/建单初始化认领的 stale 窗口：持有进程崩溃后遗留的 adjusting_at
// 在该窗口后可被后续请求接管（与 command_idempotency 的 stale steal 语义一致）。
export const ADJUST_CLAIM_STALE_MS = 10 * 60 * 1000;

function isNoSuchTableError(error) {
  return String(error?.message || error)
    .toLowerCase()
    .includes('no such table');
}

export class StocktakeRepository {
  /**
   * @param {D1Database} db
   * @param {Object} [deps={}]
   * @param {Function} [deps.InventoryServiceFactory] - 兼容旧直接调用的 DI 工厂函数
   */
  constructor(db, deps = {}) {
    this.db = db;
    this._InventoryServiceFactory = deps.InventoryServiceFactory || null;
  }

  // ─── 盘点单只读查询 ─────────────────────────────────────────

  /**
   * 按可选筛选范围查询待盘点的活跃变体快照
   */
  async queryActiveVariantsForCreate(filters = {}) {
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
   * 兼容旧私有方法名
   * @private
   */
  async _queryActiveVariantsForCreate(filters = {}) {
    return this.queryActiveVariantsForCreate(filters);
  }

  /**
   * 查询盘点单中已发生库存调整或存在差异的关联商品 ID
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
   * 按变体 ID 批量反查所属商品 ID（分块 <= 90 参数）
   */
  async findProductIdsByVariantIds(variantIds = []) {
    const ids = [...new Set((variantIds || []).filter(Boolean))];
    if (ids.length === 0) return [];
    const productIds = new Set();
    for (const idChunk of chunkArray(ids, SAFE_IN_CHUNK_SIZE)) {
      const placeholders = idChunk.map(() => '?').join(',');
      const { results = [] } = await this.db
        .prepare(
          `SELECT DISTINCT product_id FROM product_variants WHERE id IN (${placeholders}) AND product_id IS NOT NULL`
        )
        .bind(...idChunk)
        .all();
      for (const row of results || []) {
        if (row?.product_id) productIds.add(row.product_id);
      }
    }
    return [...productIds];
  }

  /**
   * 全量概览统计（不受筛选/分页影响）：各状态数量与差异项总数。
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

  /**
   * 查询盘点单列表
   */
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
   * 查询盘点单头部状态与锁字段
   */
  async findHeaderById(id) {
    if (!id) return null;
    return this.db
      .prepare('SELECT status, adjusting_at FROM stocktakes WHERE id = ?')
      .bind(id)
      .first();
  }

  /**
   * 查询盘点单详情（含明细）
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
      LEFT JOIN product_variants pv ON pv.id = si.variant_id
      LEFT JOIN products p ON p.id = pv.product_id
      WHERE si.stocktake_id = ?
      ORDER BY COALESCE(p.name, '') ASC, COALESCE(pv.sku, si.variant_id) ASC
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
        sku: item.sku ?? null,
        productName: item.product_name ?? null,
        optionsValues: item.options_values ?? null,
        systemQty: item.system_qty,
        actualQty: item.actual_qty,
        difference: item.difference,
        countedAt: item.counted_at ?? null,
        adjustedAt: item.adjusted_at ?? null,
        resolutionStatus:
          item.resolution_status || (item.adjusted_at != null ? 'adjusted' : 'pending'),
        notes: item.notes,
      })),
    };
  }

  /**
   * 更新盘点单备注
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

    return Number(result?.meta?.changes || 0) > 0;
  }

  // ─── 原子写入语句与底层数据访问（供 StocktakeService 编排） ───

  buildInsertHeaderStatement({ id, notes = null, createdAt, createdBy = null, adjustingAt = null }) {
    return this.db
      .prepare(
        `INSERT INTO stocktakes (id, status, notes, created_at, created_by, adjusting_at)
         VALUES (?, 'draft', ?, ?, ?, ?)`
      )
      .bind(id, notes || null, createdAt, createdBy || null, adjustingAt);
  }

  buildInsertItemStatement({ id, stocktakeId, variantId, systemQty }) {
    return this.db
      .prepare(
        `INSERT INTO stocktake_items (id, stocktake_id, variant_id, system_qty)
         VALUES (?, ?, ?, ?)`
      )
      .bind(id, stocktakeId, variantId, systemQty);
  }

  async deleteInitializingStocktake(stocktakeId, claimTimestamp) {
    await this.db.batch([
      this.db.prepare('DELETE FROM stocktake_items WHERE stocktake_id = ?').bind(stocktakeId),
      this.db
        .prepare(
          "DELETE FROM stocktakes WHERE id = ? AND status = 'draft' AND (adjusting_at = ? OR adjusting_at IS NULL)"
        )
        .bind(stocktakeId, claimTimestamp),
    ]);
  }

  async transitionDraftToCounting(stocktakeId, staleCutoff) {
    const result = await this.db
      .prepare(
        `UPDATE stocktakes
         SET status = 'counting'
         WHERE id = ?
           AND status = 'draft'
           AND (adjusting_at IS NULL OR adjusting_at < ?)`
      )
      .bind(stocktakeId, staleCutoff)
      .run();
    return Number(result?.meta?.changes || 0) === 1;
  }

  async findAdjustedItemIds(stocktakeId, itemIds = []) {
    const adjustedItemIds = new Set();
    for (const idChunk of chunkArray(itemIds, SAFE_IN_CHUNK_SIZE)) {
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
        if (row?.id) adjustedItemIds.add(row.id);
      }
    }
    return adjustedItemIds;
  }

  async findItemSystemQtys(stocktakeId, itemIds = []) {
    const systemQtyMap = new Map();
    for (const idChunk of chunkArray(itemIds, SAFE_IN_CHUNK_SIZE)) {
      if (idChunk.length === 0) continue;
      const placeholders = idChunk.map(() => '?').join(',');
      const { results = [] } = await this.db
        .prepare(
          `SELECT id, system_qty FROM stocktake_items WHERE id IN (${placeholders}) AND stocktake_id = ?`
        )
        .bind(...idChunk, stocktakeId)
        .all();
      for (const item of results || []) {
        if (item?.id) systemQtyMap.set(item.id, item.system_qty);
      }
    }
    return systemQtyMap;
  }

  buildUpdateItemStatement({
    stocktakeId,
    itemId,
    actualQty,
    difference,
    countedAt,
    notes,
    claimCutoff,
  }) {
    const setClauses = ['actual_qty = ?', 'difference = ?', 'counted_at = ?'];
    const values = [actualQty, difference, countedAt];

    if (notes !== undefined) {
      setClauses.push('notes = ?');
      values.push(notes);
    }

    return this.db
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
      .bind(...values, itemId, stocktakeId, claimCutoff);
  }

  async claimAdjustingLock(stocktakeId, claimTimestamp, staleCutoff) {
    const result = await this.db
      .prepare(
        `UPDATE stocktakes
         SET adjusting_at = ?
         WHERE id = ?
           AND status = 'counting'
           AND (adjusting_at IS NULL OR adjusting_at < ?)`
      )
      .bind(claimTimestamp, stocktakeId, staleCutoff)
      .run();
    return Number(result?.meta?.changes || 0) === 1;
  }

  async clearAdjustingClaim(stocktakeId, claimTimestamp) {
    await this.db
      .prepare('UPDATE stocktakes SET adjusting_at = NULL WHERE id = ? AND adjusting_at = ?')
      .bind(stocktakeId, claimTimestamp)
      .run();
  }

  /**
   * 读取所有已实盘且尚未过账的明细（INV-06：不再按过期快照 difference != 0 过滤，
   * 确保实盘等于快照但库存随后漂移的明细不会被漏算）。
   */
  async findPendingAdjustItems(stocktakeId) {
    const { results = [] } = await this.db
      .prepare(
        `
      SELECT
        si.id AS item_id,
        si.variant_id,
        si.system_qty,
        si.actual_qty,
        si.difference,
        si.counted_at
      FROM stocktake_items si
      WHERE si.stocktake_id = ?
        AND si.actual_qty IS NOT NULL
        AND si.adjusted_at IS NULL
      LIMIT ${MAX_STOCKTAKE_ITEMS_LIMIT}
    `
      )
      .bind(stocktakeId)
      .all();
    return results;
  }

  /**
   * 批量读取变体当前库存基线与余额行存在标记（<= 90 参数分块）
   */
  async findVariantBaselines(variantIds = []) {
    const baselineMap = new Map();
    for (const idChunk of chunkArray(variantIds, SAFE_IN_CHUNK_SIZE)) {
      if (idChunk.length === 0) continue;
      const placeholders = idChunk.map(() => '?').join(',');
      const { results: baselineRows = [] } = await this.db
        .prepare(
          `SELECT
             pv.id AS variant_id,
             pv.product_id,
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
          productId: row.product_id || null,
          onHand: Number(row.on_hand) || 0,
          hasBalanceRow:
            row.has_balance_row === undefined ? true : Boolean(row.has_balance_row),
        });
      }
    }
    return baselineMap;
  }

  /**
   * INV-06：按盘点明细 `counted_at` 水位在 SQL 层汇总盘点后的合法台账增量，
   * 使用 `json_each(?)` 下推聚合（仅 2 个绑定参数），严防大表拉内存且保留盘后收货/出库。
   *
   * @param {string} stocktakeId
   * @param {Array<{ item_id: string, variant_id: string, counted_at: number }>} watermarkedItems
   * @returns {Promise<Map<string, number>>} item_id -> post_count_delta
   */
  async findPostCountLedgerDeltas(stocktakeId, watermarkedItems = []) {
    const deltaMap = new Map();
    if (!Array.isArray(watermarkedItems) || watermarkedItems.length === 0) {
      return deltaMap;
    }

    for (const itemChunk of chunkArray(watermarkedItems, WATERMARK_JSON_CHUNK_SIZE)) {
      const payload = JSON.stringify(
        itemChunk.map((item) => ({
          item_id: item.item_id,
          variant_id: item.variant_id,
          counted_at: Number(item.counted_at),
        }))
      );
      const { results = [] } = await this.db
        .prepare(
          `WITH item_watermarks AS (
             SELECT
               json_extract(value, '$.item_id') AS item_id,
               json_extract(value, '$.variant_id') AS variant_id,
               CAST(json_extract(value, '$.counted_at') AS INTEGER) AS counted_at
             FROM json_each(?)
           )
           SELECT
             iw.item_id AS item_id,
             COALESCE(SUM(il.quantity_delta), 0) AS post_count_delta
           FROM item_watermarks iw
           LEFT JOIN inventory_ledger il
             ON il.variant_id = iw.variant_id
            AND il.event_type IN (${PHYSICAL_STOCK_LEDGER_EVENT_SQL})
            AND il.occurred_at > iw.counted_at
            AND NOT (
              COALESCE(il.reference_type, '') = 'stocktake'
              AND COALESCE(il.reference_id, '') = ?
            )
           GROUP BY iw.item_id`
        )
        .bind(payload, stocktakeId)
        .all();

      for (const row of results || []) {
        if (row?.item_id) {
          deltaMap.set(row.item_id, Number(row.post_count_delta) || 0);
        }
      }
    }

    return deltaMap;
  }

  buildMarkItemAdjustedStatement({ itemId, adjustedAt, systemQty, difference }) {
    return this.db
      .prepare(
        "UPDATE stocktake_items SET adjusted_at = ?, system_qty = ?, difference = ?, resolution_status = 'adjusted' WHERE id = ? AND adjusted_at IS NULL"
      )
      .bind(adjustedAt, systemQty, difference, itemId);
  }

  /**
   * P2-1：将硬删除缺失变体的盘点明细标记为可审计终态 `skipped_missing_variant`，
   * 避免回退 baselineOnHand = 0 或写入不存在的 product_variants 行卡死整张盘点单。
   */
  buildMarkItemSkippedMissingVariantStatement({ itemId, adjustedAt }) {
    return this.db
      .prepare(
        "UPDATE stocktake_items SET adjusted_at = ?, difference = 0, resolution_status = 'skipped_missing_variant' WHERE id = ? AND adjusted_at IS NULL"
      )
      .bind(adjustedAt, itemId);
  }

  /**
   * INV-06：基线 CAS 守卫——无论 `inventory_balances` 行是否存在，均强制守卫读取基线，
   * 缺失余额行时守卫 `product_variants.stock_quantity`，彻底消除无守卫窗口。
   */
  buildBaselineGuardStatements({ variantId, hasBalanceRow, baselineOnHand }) {
    if (hasBalanceRow) {
      return [
        this.db
          .prepare(
            'UPDATE inventory_balances SET updated_at = updated_at WHERE variant_id = ? AND on_hand = ?'
          )
          .bind(variantId, baselineOnHand),
        buildPreviousWriteAssertionStatement(this.db),
      ];
    }
    return [
      this.db
        .prepare(
          'UPDATE product_variants SET updated_at = updated_at WHERE id = ? AND COALESCE(stock_quantity, 0) = ?'
        )
        .bind(variantId, baselineOnHand),
      buildPreviousWriteAssertionStatement(this.db),
    ];
  }

  buildFinalizeAdjustedStatement({ stocktakeId, completedAt, claimTimestamp }) {
    return this.db
      .prepare(
        "UPDATE stocktakes SET status = 'adjusted', completed_at = ?, adjusting_at = NULL WHERE id = ? AND status = 'counting' AND adjusting_at = ?"
      )
      .bind(completedAt, stocktakeId, claimTimestamp);
  }

  /**
   * 取消盘点单（CAS 守卫：活跃调整/初始化认领期间拒绝取消）
   */
  async cancel(id, options = {}) {
    if (!id) return false;
    const currentNow = Number.isFinite(Number(options?.nowTs)) ? Number(options.nowTs) : now();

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
      .bind(id, currentNow - ADJUST_CLAIM_STALE_MS)
      .run();

    if (Number(result?.meta?.changes || 0) !== 1) {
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
        (current.status === 'counting' || current.status === 'draft') &&
        current.adjusting_at != null &&
        Number(current.adjusting_at) >= currentNow - ADJUST_CLAIM_STALE_MS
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

  // ─── 兼容旧直接调用桥接（不引入静态循环依赖，供历史回归测试过渡） ───

  async _getCompatService() {
    const { StocktakeService } = await import('../services/StocktakeService.js');
    return new StocktakeService(this.db, {
      repo: this,
      InventoryServiceFactory: this._InventoryServiceFactory,
    });
  }

  async create(data = {}) {
    const service = await this._getCompatService();
    return service.create(data);
  }

  async updateItems(stocktakeId, updates = []) {
    const service = await this._getCompatService();
    return service.updateItems(stocktakeId, updates);
  }

  async adjustInventory(stocktakeId, options = {}) {
    const service = await this._getCompatService();
    return service.adjustInventory(stocktakeId, options);
  }
}
