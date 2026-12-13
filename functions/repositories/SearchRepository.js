/**
 * 搜索仓库 (Search Repository)
 * ===================================
 *
 * 负责跨实体全文搜索的数据库查询。
 * 支持 FTS5 全文搜索，自动降级为 LIKE 模糊搜索。
 */
import { sanitizeFts5Query, checkFtsTable } from '../api/utils/fts.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../api/utils/like.js';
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
                WHERE files_fts MATCH ? AND (f.is_deleted IS NULL OR f.is_deleted = 0)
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
            WHERE name LIKE ? ${LIKE_ESCAPE_CLAUSE} AND (is_deleted IS NULL OR is_deleted = 0)
            ORDER BY created_at DESC
            LIMIT ?
        `
      )
      .bind(pattern, limit)
      .all();
    return results;
  }

  /**
   * 搜索商品（FTS5 全文搜索，失败时降级为 LIKE，并过滤已归档商品）
   * @param {string} query
   * @param {Object} [options]
   * @param {number} [options.limit=10]
   * @returns {Promise<Array>}
   */
  async searchProducts(query, { limit = DEFAULT_LIMIT } = {}) {
    const [hasFts, hasUpstream, hasProjection] = await Promise.all([
      checkFtsTable(this.db, 'products_fts'),
      checkFtsTable(this.db, 'variant_upstream_codes'),
      checkFtsTable(this.db, 'product_projection'),
    ]);
    const normToken = hasUpstream ? normalizeLookupToken(query) : '';
    const upstreamOrClause =
      hasUpstream && normToken
        ? ` OR EXISTS (
              SELECT 1 FROM variant_upstream_codes vuc
              WHERE vuc.product_id = p.id
                AND vuc.status = 'active'
                AND (
                  vuc.system_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE}
                  OR vuc.supplier_code_norm LIKE ? ${LIKE_ESCAPE_CLAUSE}
                )
            )`
        : '';
    const upstreamParams =
      hasUpstream && normToken
        ? [buildContainsPattern(normToken), buildContainsPattern(normToken)]
        : [];
    const activeJoin = hasProjection ? 'JOIN product_projection pp ON pp.product_id = p.id' : '';
    const activeFilter = hasProjection ? 'pp.active_variant_count > 0 AND ' : '';

    const pattern = buildContainsPattern(query);
    if (hasFts) {
      const sanitized = sanitizeFts5Query(query);
      if (sanitized) {
        try {
          // FTS5 unicode61 对中文仅支持前缀词元匹配，联合 LIKE 确保非前缀中文子串（如搜「迷宫」命中「小号迷宫」）与品牌/系列不漏召回
          const { results } = await this.db
            .prepare(
              `
                    SELECT p.id, p.name, p.spu, p.created_at,
                           'product' AS result_type
                    FROM products p
                    ${activeJoin}
                    WHERE ${activeFilter}(
                      p.rowid IN (SELECT rowid FROM products_fts WHERE products_fts MATCH ?)
                      OR p.name LIKE ? ${LIKE_ESCAPE_CLAUSE}
                      OR p.brand LIKE ? ${LIKE_ESCAPE_CLAUSE}
                      OR p.series LIKE ? ${LIKE_ESCAPE_CLAUSE}
                      OR p.spu LIKE ? ${LIKE_ESCAPE_CLAUSE}
                      ${upstreamOrClause}
                    )
                    ORDER BY p.created_at DESC
                    LIMIT ?
                `
            )
            .bind(`"${sanitized}"*`, pattern, pattern, pattern, pattern, ...upstreamParams, limit)
            .all();
          return results;
        } catch (err) {
          console.warn(
            '[SearchRepository] Product FTS search failed, falling back to LIKE:',
            err.message
          );
        }
      }
    }

    // 降级为 LIKE
    const { results } = await this.db
      .prepare(
        `
            SELECT p.id, p.name, p.spu, p.created_at,
                   'product' AS result_type
            FROM products p
            ${activeJoin}
            WHERE ${activeFilter}(
              p.name LIKE ? ${LIKE_ESCAPE_CLAUSE}
              OR p.brand LIKE ? ${LIKE_ESCAPE_CLAUSE}
              OR p.series LIKE ? ${LIKE_ESCAPE_CLAUSE}
              OR p.spu LIKE ? ${LIKE_ESCAPE_CLAUSE}
              ${upstreamOrClause}
            )
            ORDER BY p.created_at DESC
            LIMIT ?
        `
      )
      .bind(pattern, pattern, pattern, pattern, ...upstreamParams, limit)
      .all();
    return results;
  }

  /**
   * 搜索订单（FTS5 全文搜索，失败时降级为 LIKE）
   * @param {string} query
   * @param {Object} [options]
   * @param {number} [options.limit=10]
   * @returns {Promise<Array>}
   */
  async searchOrders(query, { limit = DEFAULT_LIMIT, storeIds = null } = {}) {
    let storeClause = '';
    const storeParams = [];
    if (Array.isArray(storeIds)) {
      const scoped = [...new Set(storeIds.filter(Boolean))].slice(0, 50);
      if (scoped.length === 0) return [];
      storeClause = ` AND o.store_id IN (${scoped.map(() => '?').join(', ')})`;
      storeParams.push(...scoped);
    }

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
   * 搜索客户（FTS5 全文搜索，失败时降级为 LIKE；支持按门店作用域过滤）
   * @param {string} query
   * @param {Object} [options]
   * @param {number} [options.limit=10]
   * @param {string[]|null} [options.storeIds=null]
   * @returns {Promise<Array>}
   */
  async searchCustomers(query, { limit = DEFAULT_LIMIT, storeIds = null } = {}) {
    let customerStoreClause = '';
    const storeParams = [];
    if (Array.isArray(storeIds)) {
      const scoped = [...new Set(storeIds.filter(Boolean))].slice(0, 50);
      if (scoped.length === 0) return [];
      customerStoreClause = ` AND EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.id AND o.archived_at IS NULL AND o.store_id IN (${scoped.map(() => '?').join(', ')}))`;
      storeParams.push(...scoped);
    }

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
