import { generateId, now } from '../api/utils/id.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../api/utils/like.js';
import {
  NON_SELLABLE_CATEGORY_IDS,
  NON_SELLABLE_CATEGORY_NAMES,
} from '../../shared/utils/category-taxonomy.js';
import { BadRequestError, NotFoundError } from '../lib/hono/errors.js';
import { isUniqueConstraintError } from '../lib/db/errors.js';

export const MAX_FAVORITES_PER_SALESPERSON = 1000;

const NON_SELLABLE_CATEGORY_TOKENS = Object.freeze([
  ...new Set([...NON_SELLABLE_CATEGORY_IDS, ...NON_SELLABLE_CATEGORY_NAMES]),
]);
const NON_SELLABLE_SEED_JSON = JSON.stringify(NON_SELLABLE_CATEGORY_TOKENS);
const NON_SELLABLE_IDS_JSON = JSON.stringify(NON_SELLABLE_CATEGORY_IDS);

// 仅缓存确认存在的可选表（绝不将瞬态查询失败缓存为 false 导致永久降级）
const confirmedOptionalTablesByDb = new WeakMap();

async function hasOptionalTable(db, tableName) {
  if (!db) return false;
  let tableSet = confirmedOptionalTablesByDb.get(db);
  if (tableSet?.has(tableName)) return true;
  try {
    const row = await db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .bind(tableName)
      .first();
    if (row) {
      if (!tableSet) {
        tableSet = new Set();
        confirmedOptionalTablesByDb.set(db, tableSet);
      }
      tableSet.add(tableName);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function buildActiveSellableProductClause(db, alias = 'p', projAlias = 'pp') {
  const [hasCategories, hasProductCategories] = await Promise.all([
    hasOptionalTable(db, 'categories'),
    hasOptionalTable(db, 'product_categories'),
  ]);

  const clauses = [`COALESCE(${projAlias}.active_variant_count, 0) > 0`];
  const params = [];

  if (hasCategories) {
    const vmTreeCte = `WITH RECURSIVE
      vm_seed(val) AS (SELECT value FROM json_each(?)),
      vm_tree(id, name) AS (
        SELECT val, val FROM vm_seed
        UNION
        SELECT c.id, c.name FROM categories c JOIN vm_seed s ON (c.id = s.val OR c.name = s.val)
        UNION
        SELECT child.id, child.name FROM categories child JOIN vm_tree parent ON child.parent_id = parent.id
      )`;
    clauses.push(
      `(${alias}.category IS NULL OR ${alias}.category NOT IN (${vmTreeCte} SELECT name FROM vm_tree))`
    );
    params.push(NON_SELLABLE_SEED_JSON);
    if (hasProductCategories) {
      clauses.push(
        `NOT EXISTS (
          SELECT 1 FROM product_categories pc_ex
          WHERE pc_ex.product_id = ${alias}.id
            AND pc_ex.category_id IN (${vmTreeCte} SELECT id FROM vm_tree)
        )`
      );
      params.push(NON_SELLABLE_SEED_JSON);
    }
  } else {
    clauses.push(
      `(${alias}.category IS NULL OR ${alias}.category NOT IN (SELECT value FROM json_each(?)))`
    );
    params.push(NON_SELLABLE_SEED_JSON);
    if (hasProductCategories) {
      clauses.push(
        `NOT EXISTS (
          SELECT 1 FROM product_categories pc_ex
          WHERE pc_ex.product_id = ${alias}.id
            AND pc_ex.category_id IN (SELECT value FROM json_each(?))
        )`
      );
      params.push(NON_SELLABLE_IDS_JSON);
    }
  }

  return {
    clause: clauses.join(' AND '),
    params,
  };
}

/**
 * 销售端商品收藏仓库（单层商品收藏，按 salesperson_id 严格隔离）
 */
export class SalesFavoriteRepository {
  db;

  constructor(db) {
    this.db = db;
  }

  async assertSellableProductExists(productId) {
    const sellable = await buildActiveSellableProductClause(this.db, 'p', 'pp');
    const row = await this.db
      .prepare(
        `SELECT p.id, p.name
         FROM products p
         LEFT JOIN product_projection pp ON pp.product_id = p.id
         WHERE p.id = ? AND ${sellable.clause}
         LIMIT 1`
      )
      .bind(productId, ...sellable.params)
      .first();

    if (!row) {
      throw new NotFoundError('商品不存在或已下架');
    }
    return row;
  }

  /**
   * 轻量收藏摘要（驱动全站商品卡片/详情页心形点亮与底部导航角标）
   */
  async getSummary(salespersonId) {
    const sellable = await buildActiveSellableProductClause(this.db, 'p', 'pp');
    const { results: rows = [] } = await this.db
      .prepare(
        `SELECT sf.product_id
         FROM sales_favorites sf
         JOIN products p ON p.id = sf.product_id
         LEFT JOIN product_projection pp ON pp.product_id = p.id
         WHERE sf.salesperson_id = ? AND ${sellable.clause}
         ORDER BY sf.created_at DESC
         LIMIT ?`
      )
      .bind(salespersonId, ...sellable.params, MAX_FAVORITES_PER_SALESPERSON)
      .all();

    const productIds = rows.map((row) => row.product_id);
    return {
      totalCount: productIds.length,
      productIds,
    };
  }

  /**
   * 收藏商品（幂等 + SQL 原子上限守卫）
   */
  async addFavorite(salespersonId, { productId }) {
    const product = await this.assertSellableProductExists(productId);

    const existing = await this.db
      .prepare(
        `SELECT id, created_at FROM sales_favorites
         WHERE salesperson_id = ? AND product_id = ?
         LIMIT 1`
      )
      .bind(salespersonId, productId)
      .first();

    if (existing) {
      return {
        favoriteId: existing.id,
        productId,
        productName: product.name,
        created: false,
        createdAt: Number(existing.created_at || 0),
      };
    }

    const favoriteId = generateId();
    const ts = now();

    try {
      // 原子条件写入：在单条 SQL 内校验当前销售员收藏数未超上限，消除高并发 check-then-act 超发
      const insertResult = await this.db
        .prepare(
          `INSERT INTO sales_favorites
             (id, salesperson_id, product_id, created_at, updated_at)
           SELECT ?, ?, ?, ?, ?
           WHERE (
             SELECT COUNT(*)
             FROM sales_favorites
             WHERE salesperson_id = ?
           ) < ?`
        )
        .bind(
          favoriteId,
          salespersonId,
          productId,
          ts,
          ts,
          salespersonId,
          MAX_FAVORITES_PER_SALESPERSON
        )
        .run();

      if (Number(insertResult?.meta?.changes || 0) === 0) {
        const concurrent = await this.db
          .prepare(
            `SELECT id, created_at FROM sales_favorites
             WHERE salesperson_id = ? AND product_id = ?
             LIMIT 1`
          )
          .bind(salespersonId, productId)
          .first();
        if (concurrent) {
          return {
            favoriteId: concurrent.id,
            productId,
            productName: product.name,
            created: false,
            createdAt: Number(concurrent.created_at || ts),
          };
        }
        throw new BadRequestError(`最多支持收藏 ${MAX_FAVORITES_PER_SALESPERSON} 款商品`);
      }
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
      const concurrent = await this.db
        .prepare(
          `SELECT id, created_at FROM sales_favorites
           WHERE salesperson_id = ? AND product_id = ?
           LIMIT 1`
        )
        .bind(salespersonId, productId)
        .first();
      if (!concurrent) throw error;
      return {
        favoriteId: concurrent.id,
        productId,
        productName: product.name,
        created: false,
        createdAt: Number(concurrent.created_at || ts),
      };
    }

    return {
      favoriteId,
      productId,
      productName: product.name,
      created: true,
      createdAt: ts,
    };
  }

  /**
   * 取消收藏某商品
   */
  async removeFavorite(salespersonId, productId) {
    const existing = await this.db
      .prepare(
        `SELECT id, product_id FROM sales_favorites
         WHERE salesperson_id = ? AND product_id = ?
         LIMIT 1`
      )
      .bind(salespersonId, productId)
      .first();

    if (!existing) {
      return { removed: false, productId, favoriteId: null };
    }

    await this.db
      .prepare(`DELETE FROM sales_favorites WHERE id = ? AND salesperson_id = ?`)
      .bind(existing.id, salespersonId)
      .run();

    return { removed: true, productId, favoriteId: existing.id };
  }

  /**
   * 分页查询收藏商品（支持关键词筛选，按收藏时间倒序）
   */
  async listFavorites(salespersonId, { search = '', page = 1, limit = 20 } = {}) {
    const sellable = await buildActiveSellableProductClause(this.db, 'p', 'pp');
    const whereClauses = ['sf.salesperson_id = ?', sellable.clause];
    const params = [salespersonId, ...sellable.params];

    const trimmedSearch = String(search || '').trim();
    if (trimmedSearch) {
      const pattern = buildContainsPattern(trimmedSearch);
      whereClauses.push(
        `(
          p.name LIKE ? ${LIKE_ESCAPE_CLAUSE}
          OR p.brand LIKE ? ${LIKE_ESCAPE_CLAUSE}
          OR p.series LIKE ? ${LIKE_ESCAPE_CLAUSE}
          OR p.spu LIKE ? ${LIKE_ESCAPE_CLAUSE}
          OR p.category LIKE ? ${LIKE_ESCAPE_CLAUSE}
          OR EXISTS (
            SELECT 1 FROM product_variants pv_s
            WHERE pv_s.product_id = p.id
              AND pv_s.status = 'active'
              AND pv_s.sku LIKE ? ${LIKE_ESCAPE_CLAUSE}
          )
        )`
      );
      params.push(pattern, pattern, pattern, pattern, pattern, pattern);
    }

    const whereSql = whereClauses.join(' AND ');
    const safePage = Math.max(1, Math.trunc(Number(page) || 1));
    const safeLimit = Math.min(60, Math.max(1, Math.trunc(Number(limit) || 20)));
    const offset = (safePage - 1) * safeLimit;

    const countRow = await this.db
      .prepare(
        `SELECT COUNT(*) AS total
         FROM sales_favorites sf
         JOIN products p ON p.id = sf.product_id
         LEFT JOIN product_projection pp ON pp.product_id = p.id
         WHERE ${whereSql}`
      )
      .bind(...params)
      .first();

    const total = Number(countRow?.total || 0);
    if (total === 0) {
      return {
        items: [],
        total: 0,
        page: safePage,
        limit: safeLimit,
        totalPages: 0,
      };
    }

    const { results: rows = [] } = await this.db
      .prepare(
        `SELECT
           p.id,
           p.name,
           p.brand,
           p.series,
           p.category,
           p.spu,
           COALESCE(pp.min_price, 0) AS price,
           COALESCE(pp.total_stock, 0) AS stock_quantity,
           COALESCE(pp.total_available, COALESCE(pp.total_stock, 0)) AS available_quantity,
           p.currency,
           p.images,
           sf.id AS favorite_id,
           sf.created_at AS favorited_at
         FROM sales_favorites sf
         JOIN products p ON p.id = sf.product_id
         LEFT JOIN product_projection pp ON pp.product_id = p.id
         WHERE ${whereSql}
         ORDER BY sf.created_at DESC, sf.id DESC
         LIMIT ? OFFSET ?`
      )
      .bind(...params, safeLimit, offset)
      .all();

    const items = rows.map((row) => ({
      ...row,
      favoriteMeta: {
        favoriteId: row.favorite_id,
        favoritedAt: Number(row.favorited_at || 0),
      },
    }));

    return {
      items,
      total,
      page: safePage,
      limit: safeLimit,
      totalPages: Math.ceil(total / safeLimit),
    };
  }
}
