/**
 * 搜索仓库 (Search Repository)
 * ===================================
 *
 * 负责跨实体全文搜索的数据库查询。
 * - `searchProducts` 采用两阶段 FTS5 召回（Phase 1 纯 `products_fts` 驱动快速命中；
 *   命中数不足 `limit` 时 Phase 2 再执行 LIKE / 上游款号补足），彻底消除 `OR LIKE` 破坏 FTS5 计划；
 * - `searchOrders` / `searchCustomers` 统一接入 `store-scope-sql.js`（`json_each(?)` 单参数绑定），
 *   彻底消除 50 门店静默截断；
 * - 全量使用 `is_deleted = 0`（匹配部分索引，零 `OR is_deleted IS NULL` 破坏）。
 */
import { sanitizeFts5Query, checkFtsTable } from '../api/utils/fts.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../api/utils/like.js';
import { buildStoreScopeInSql } from '../lib/db/store-scope-sql.js';
import { normalizeLookupToken } from '../../shared/utils/upstream-code-normalizer.js';

/** 默认搜索结果条数 */
const DEFAULT_LIMIT = 10;

export class SearchRepository {
  /**
   * @param {import('../types/database.js').D1Database} db
   * @param {object} [deps={}] - 依赖注入
   */
  constructor(db, _deps = {}) {
    this.db = db;
  }

  /**
   * 搜索文件（FTS5 全文搜索，失败时降级为 LIKE）
   * @param {string} query 搜索关键词
   * @param {Object} [options]
   * @param {number} [options.limit=10] 最大返回条数
   * @returns {Promise<Array>}
   */
  async searchFiles(query, { limit = DEFAULT_LIMIT } = {}) {
    const rawQuery = String(query || '').trim();
    if (!rawQuery) return [];
    const sanitized = sanitizeFts5Query(rawQuery);
    if (!sanitized) {
      return this._fallbackSearchFiles(rawQuery, limit);
    }

    try {
      const { results } = await this.db
        .prepare(
          `
                SELECT f.id, f.name, f.size, f.created_at,
                       f.storage_key, f.folder_id, f.mime_type, f.is_public,
                       'file' AS result_type
                FROM files f
                JOIN files_fts ON f.rowid = files_fts.rowid
                WHERE files_fts MATCH ? AND f.is_deleted = 0
                ORDER BY rank
                LIMIT ?
            `
        )
        .bind(`"${sanitized}"*`, limit)
        .all();
      return results;
    } catch (err) {
      // FTS 查询失败，降级为 LIKE
      console.warn('[SearchRepository] FTS search failed, falling back to LIKE:', err.message);
      return this._fallbackSearchFiles(rawQuery, limit);
    }
  }

  /**
   * 搜索文件（LIKE 降级查询）
   * @param {string} query
   * @param {number} limit
   * @returns {Promise<Array>}
   * @private
   */
  async _fallbackSearchFiles(query, limit) {
    const pattern = buildContainsPattern(query);
    const { results } = await this.db
      .prepare(
        `
            SELECT id, name, size, created_at,
                   storage_key, folder_id, mime_type, is_public,
                   'file' AS result_type
            FROM files
            WHERE name LIKE ? ${LIKE_ESCAPE_CLAUSE} AND is_deleted = 0
            ORDER BY created_at DESC
            LIMIT ?
        `
      )
      .bind(pattern, limit)
      .all();
    return results;
  }

  /**
   * 搜索商品（两阶段 FTS5 召回：Phase 1 纯 `products_fts` 驱动 `LIMIT ?`，命中不足再 Phase 2
   * LIKE / 上游款号补足，避免 `OR LIKE` 破坏 FTS5 虚拟表驱动计划并兼顾中文非前缀子串）
   * @param {string} query
   * @param {Object} [options]
   * @param {number} [options.limit=10]
   * @returns {Promise<Array>}
   */
  async searchProducts(query, { limit = DEFAULT_LIMIT } = {}) {
    const rawQuery = String(query || '').trim();
    if (!rawQuery || limit <= 0) return [];

    const [hasFts, hasUpstream, hasProjection] = await Promise.all([
      checkFtsTable(this.db, 'products_fts'),
      checkFtsTable(this.db, 'variant_upstream_codes'),
      checkFtsTable(this.db, 'product_projection'),
    ]);
    const activeJoin = hasProjection ? 'JOIN product_projection pp ON pp.product_id = p.id' : '';
    const activeWherePrefix = hasProjection ? 'pp.active_variant_count > 0 AND ' : '';
    const activeAndSuffix = hasProjection ? ' AND pp.active_variant_count > 0' : '';

    // Phase 1：纯 FTS5 驱动（无 OR LIKE，直接命中 VIRTUAL TABLE INDEX 0:M1，高命中词 O(log N) 返回）
    const ftsHits = [];
    const seenIds = new Set();
    if (hasFts) {
      const sanitized = sanitizeFts5Query(rawQuery);
      if (sanitized) {
        try {
          const { results = [] } = await this.db
            .prepare(
              `
                SELECT p.id, p.name, p.spu, p.created_at,
                       'product' AS result_type
                FROM products_fts
                JOIN products p ON p.rowid = products_fts.rowid
                ${activeJoin}
                WHERE products_fts MATCH ?${activeAndSuffix}
                ORDER BY products_fts.rank
                LIMIT ?
              `
            )
            .bind(`"${sanitized}"*`, limit)
            .all();
          for (const row of results) {
            if (row?.id && !seenIds.has(row.id)) {
              seenIds.add(row.id);
              ftsHits.push(row);
            }
          }
          if (ftsHits.length >= limit) {
            return ftsHits.slice(0, limit);
          }
        } catch (err) {
          console.warn(
            '[SearchRepository] Product FTS search failed, falling back to LIKE:',
            err.message
          );
        }
      }
    }

    // Phase 2：命中不足时再做 LIKE / 上游款号补足（自动排除 Phase 1 已召回 ID）
    const remaining = limit - ftsHits.length;
    if (remaining <= 0) {
      return ftsHits.slice(0, limit);
    }

    const normToken = hasUpstream ? normalizeLookupToken(rawQuery) : '';
    const upstreamOrClause =
      hasUpstream && normToken
        ? ` OR p.id IN (
              SELECT product_id FROM variant_upstream_codes
              WHERE status = 'active'
                AND (
                  system_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE}
                  OR supplier_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE}
                )
              LIMIT 200
            )`
        : '';
    const upstreamParams =
      hasUpstream && normToken
        ? [buildContainsPattern(normToken), buildContainsPattern(normToken)]
        : [];
    const excludeClause =
      seenIds.size > 0 ? ' AND p.id NOT IN (SELECT value FROM json_each(?))' : '';
    const excludeParams = seenIds.size > 0 ? [JSON.stringify([...seenIds])] : [];

    const pattern = buildContainsPattern(rawQuery);
    const { results: supplementHits = [] } = await this.db
      .prepare(
        `
          SELECT p.id, p.name, p.spu, p.created_at,
                 'product' AS result_type
          FROM products p
          ${activeJoin}
          WHERE ${activeWherePrefix}(
            p.name LIKE ? ${LIKE_ESCAPE_CLAUSE}
            OR p.brand LIKE ? ${LIKE_ESCAPE_CLAUSE}
            OR p.series LIKE ? ${LIKE_ESCAPE_CLAUSE}
            OR p.spu LIKE ? ${LIKE_ESCAPE_CLAUSE}
            ${upstreamOrClause}
          )${excludeClause}
          ORDER BY p.created_at DESC
          LIMIT ?
        `
      )
      .bind(pattern, pattern, pattern, pattern, ...upstreamParams, ...excludeParams, remaining)
      .all();

    const merged = [...ftsHits];
    for (const row of supplementHits) {
      if (row?.id && !seenIds.has(row.id)) {
        seenIds.add(row.id);
        merged.push(row);
      }
    }
    return merged.slice(0, limit);
  }

  /**
   * 搜索订单（FTS5 全文搜索，失败时降级为 LIKE；统一 json_each(?) 门店作用域零截断）
   * @param {string} query
   * @param {Object} [options]
   * @param {number} [options.limit=10]
   * @param {string[]|null} [options.storeIds=null]
   * @returns {Promise<Array>}
   */
  async searchOrders(query, { limit = DEFAULT_LIMIT, storeIds = null } = {}) {
    const storeScope = buildStoreScopeInSql('o.store_id', storeIds);
    if (storeScope.empty) return [];
    const storeClause = storeScope.active ? ` AND ${storeScope.clause}` : '';
    const storeParams = storeScope.params;

    const hasFts = await checkFtsTable(this.db, 'orders_fts');
    if (hasFts) {
      const sanitized = sanitizeFts5Query(query);
      if (sanitized) {
        try {
          const { results } = await this.db
            .prepare(
              `
                    SELECT o.id, o.order_no, o.status, o.created_at,
                           c.name AS customer_name,
                           'order' AS result_type
                    FROM orders o
                    LEFT JOIN customers c ON o.customer_id = c.id
                    WHERE o.archived_at IS NULL${storeClause}
                      AND o.rowid IN (SELECT rowid FROM orders_fts WHERE orders_fts MATCH ?)
                    ORDER BY o.created_at DESC
                    LIMIT ?
                `
            )
            .bind(...storeParams, `"${sanitized}"*`, limit)
            .all();
          return results;
        } catch (err) {
          console.warn(
            '[SearchRepository] Order FTS search failed, falling back to LIKE:',
            err.message
          );
        }
      }
    }

    // 降级为 LIKE
    const pattern = buildContainsPattern(query);
    const { results } = await this.db
      .prepare(
        `
            SELECT o.id, o.order_no, o.status, o.created_at,
                   c.name AS customer_name,
                   'order' AS result_type
            FROM orders o
            LEFT JOIN customers c ON o.customer_id = c.id
            WHERE o.archived_at IS NULL${storeClause}
              AND (o.order_no LIKE ? ${LIKE_ESCAPE_CLAUSE} OR o.summary_name LIKE ? ${LIKE_ESCAPE_CLAUSE})
            ORDER BY o.created_at DESC
            LIMIT ?
        `
      )
      .bind(...storeParams, pattern, pattern, limit)
      .all();
    return results;
  }

  /**
   * 搜索客户（FTS5 全文搜索，失败时降级为 LIKE；统一 json_each(?) 门店作用域零截断）
   * @param {string} query
   * @param {Object} [options]
   * @param {number} [options.limit=10]
   * @param {string[]|null} [options.storeIds=null]
   * @returns {Promise<Array>}
   */
  async searchCustomers(query, { limit = DEFAULT_LIMIT, storeIds = null } = {}) {
    const storeScope = buildStoreScopeInSql('o.store_id', storeIds);
    if (storeScope.empty) return [];
    const customerStoreClause = storeScope.active
      ? ` AND EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.id AND o.archived_at IS NULL AND ${storeScope.clause})`
      : '';
    const storeParams = storeScope.params;

    const hasFts = await checkFtsTable(this.db, 'customers_fts');
    if (hasFts) {
      const sanitized = sanitizeFts5Query(query);
      if (sanitized) {
        try {
          const { results } = await this.db
            .prepare(
              `
                    SELECT c.id, c.name, c.phone, c.created_at,
                           'customer' AS result_type
                    FROM customers c
                    JOIN customers_fts ON c.rowid = customers_fts.rowid
                    WHERE customers_fts MATCH ?${customerStoreClause}
                    ORDER BY rank
                    LIMIT ?
                `
            )
            .bind(`"${sanitized}"*`, ...storeParams, limit)
            .all();
          return results;
        } catch (err) {
          console.warn(
            '[SearchRepository] Customer FTS search failed, falling back to LIKE:',
            err.message
          );
        }
      }
    }

    // 降级为 LIKE
    const pattern = buildContainsPattern(query);
    const { results } = await this.db
      .prepare(
        `
            SELECT c.id, c.name, c.phone, c.created_at,
                   'customer' AS result_type
            FROM customers c
            WHERE (c.name LIKE ? ${LIKE_ESCAPE_CLAUSE} OR c.phone LIKE ? ${LIKE_ESCAPE_CLAUSE})${customerStoreClause}
            ORDER BY c.created_at DESC
            LIMIT ?
        `
      )
      .bind(pattern, pattern, ...storeParams, limit)
      .all();
    return results;
  }

  /**
   * 跨实体搜索（并行查询已授权实体）
   * @param {string} query
   * @param {Object} [options]
   * @param {number} [options.limit=10] 每个实体的最大返回条数
   * @param {string[]|null} [options.storeIds=null]
   * @param {boolean} [options.includeFiles=true]
   * @param {boolean} [options.includeProducts=true]
   * @param {boolean} [options.includeOrders=true]
   * @param {boolean} [options.includeCustomers=true]
   * @returns {Promise<Array>}
   */
  async searchAll(
    query,
    {
      limit = DEFAULT_LIMIT,
      storeIds = null,
      includeFiles = true,
      includeProducts = true,
      includeOrders = true,
      includeCustomers = true,
    } = {}
  ) {
    const [files, products, orders, customers] = await Promise.all([
      includeFiles ? this.searchFiles(query, { limit }) : Promise.resolve([]),
      includeProducts ? this.searchProducts(query, { limit }) : Promise.resolve([]),
      includeOrders ? this.searchOrders(query, { limit, storeIds }) : Promise.resolve([]),
      includeCustomers ? this.searchCustomers(query, { limit, storeIds }) : Promise.resolve([]),
    ]);
    return [...files, ...products, ...orders, ...customers];
  }
}
