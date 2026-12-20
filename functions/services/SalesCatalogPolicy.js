/**
 * 销售端可售商品目录策略 (SalesCatalogPolicy · ORD-08)
 * ====================================================
 *
 * 统一收口销售端“不可售/非卖品（VM / 展示道具 / 试用装及其任意后代子分类）”递归判定逻辑，
 * 供以下 3 处共同消费，彻底消除目录详情、收藏与销售下单口径分裂：
 * 1. `SalesFavoriteRepository`：收藏摘要、列表与添加守卫；
 * 2. `routes/sales/products.js`：商品详情 `GET /:id` 防穿透直查 VM 后代子分类商品；
 * 3. `OrderCreationService`：销售端下单（`prepareCreateOrder`）与重绑商品（`prepareUpdateOrder`）强阻断。
 *
 * @module services/SalesCatalogPolicy
 */

import {
  isNonSellableBoutiqueCategory,
  NON_SELLABLE_CATEGORY_IDS,
  NON_SELLABLE_CATEGORY_NAMES,
} from '../../shared/utils/category-taxonomy.js';
import { chunkArray } from '../lib/db/batch.js';
import { hasColumns, hasTable } from '../lib/db/schema-probe.js';
import { BadRequestError } from '../lib/hono/errors.js';

export const NON_SELLABLE_CATEGORY_TOKENS = Object.freeze([
  ...new Set([...NON_SELLABLE_CATEGORY_IDS, ...NON_SELLABLE_CATEGORY_NAMES]),
]);

const NON_SELLABLE_SEED_JSON = JSON.stringify(NON_SELLABLE_CATEGORY_TOKENS);
const NON_SELLABLE_IDS_JSON = JSON.stringify(NON_SELLABLE_CATEGORY_IDS);

export async function hasProjectionBoutiqueVmColumn(db) {
  return hasColumns(db, 'product_projection', ['is_boutique_vm']);
}

export async function hasOptionalTable(db, tableName) {
  return hasTable(db, tableName, { falseTtlMs: 0 });
}

function buildVmTreeCte() {
  return `WITH RECURSIVE
    vm_seed(val) AS (SELECT value FROM json_each(?)),
    vm_tree(id, name) AS (
      SELECT val, val FROM vm_seed
      UNION
      SELECT c.id, c.name FROM categories c JOIN vm_seed s ON (c.id = s.val OR c.name = s.val)
      UNION
      SELECT child.id, child.name FROM categories child JOIN vm_tree parent ON child.parent_id = parent.id
    )`;
}

/**
 * 构建销售端“活跃且可售商品” SQL WHERE 片段（全链路唯一真源：目录列表/详情、收藏、下单、
 * 快照构建与 FileDeliveryService Tier 2/Tier 4 素材鉴权统一消费）。
 *
 * 注：本仓自 `0043_products_remove_business_fields.sql` 起商品上下架态统一由
 * `product_variants.status = 'active'` 与投影表 `product_projection.active_variant_count > 0`
 * 承载（`products` 表无 `status` 列），非卖品隔离由 `product_projection.is_boutique_vm = 0`
 * （缺列时自动降级递归 `categories` + `product_categories` 树剔除）保证。
 */
export async function buildActiveSellableProductClause(db, alias = 'p', projAlias = 'pp') {
  if (await hasProjectionBoutiqueVmColumn(db)) {
    return {
      clause: `${projAlias}.active_variant_count > 0 AND ${projAlias}.is_boutique_vm = 0`,
      params: [],
    };
  }

  const [hasCategories, hasProductCategories, hasProductCategoryColumn] = await Promise.all([
    hasOptionalTable(db, 'categories'),
    hasOptionalTable(db, 'product_categories'),
    hasColumns(db, 'products', ['category']),
  ]);

  const clauses = [`COALESCE(${projAlias}.active_variant_count, 0) > 0`];
  const params = [];

  if (hasCategories) {
    const vmTreeCte = buildVmTreeCte();
    if (hasProductCategoryColumn) {
      clauses.push(
        `(${alias}.category IS NULL OR ${alias}.category NOT IN (${vmTreeCte} SELECT name FROM vm_tree))`
      );
      params.push(NON_SELLABLE_SEED_JSON);
    }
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
    if (hasProductCategoryColumn) {
      clauses.push(
        `(${alias}.category IS NULL OR ${alias}.category NOT IN (SELECT value FROM json_each(?)))`
      );
      params.push(NON_SELLABLE_SEED_JSON);
    }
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
 * 构建销售端素材（商品图集 / 变体图）可见性 SQL 谓词片段（与目录可售策略 100% 同源）。
 * @param {any} db
 * @param {{ productAlias?: string, projectionAlias?: string, variantAlias?: string | null }} [options]
 */
export async function buildSellableMediaVisibilityPredicate(
  db,
  { productAlias = 'p', projectionAlias = 'pp', variantAlias = null } = {}
) {
  const base = await buildActiveSellableProductClause(db, productAlias, projectionAlias);
  if (variantAlias) {
    return {
      clause: `${variantAlias}.status = 'active' AND ${base.clause}`,
      params: [...base.params],
    };
  }
  return base;
}

/**
 * 判断单个商品是否命中非卖品分类或其任意后代子分类（同时检查 `products.category` 与 `product_categories`）。
 */
export async function isProductInNonSellableCategory(db, productId, productCategory = null) {
  if (productCategory && isNonSellableBoutiqueCategory(productCategory)) {
    return true;
  }
  if (!productId || !db || typeof db.prepare !== 'function') {
    return false;
  }

  const [hasCategories, hasProductCategories] = await Promise.all([
    hasOptionalTable(db, 'categories'),
    hasOptionalTable(db, 'product_categories'),
  ]);

  try {
    if (hasCategories) {
      const vmTreeCte = buildVmTreeCte();
      const catConditions = ['p.category IN (SELECT name FROM vm_tree)'];
      if (hasProductCategories) {
        catConditions.push(
          `EXISTS (
            SELECT 1 FROM product_categories pc
            WHERE pc.product_id = p.id
              AND pc.category_id IN (SELECT id FROM vm_tree)
          )`
        );
      }
      const row = await db
        .prepare(
          `${vmTreeCte}
           SELECT 1 AS hit
           FROM products p
           WHERE p.id = ?
             AND (${catConditions.join(' OR ')})
           LIMIT 1`
        )
        .bind(NON_SELLABLE_SEED_JSON, productId)
        .first();
      return Boolean(row?.hit);
    }

    if (hasProductCategories) {
      const row = await db
        .prepare(
          `SELECT 1 AS hit
           FROM product_categories
           WHERE product_id = ?
             AND category_id IN (SELECT value FROM json_each(?))
           LIMIT 1`
        )
        .bind(productId, NON_SELLABLE_IDS_JSON)
        .first();
      return Boolean(row?.hit);
    }

    return false;
  } catch (error) {
    if (!/no such (table|column|function)/i.test(String(error?.message || ''))) {
      throw error;
    }
    return false;
  }
}

/**
 * 批量断言商品 ID 集合均允许在销售端下单（阻断非卖品/VM 根分类及其任意后代子分类商品）。
 *
 * @param {D1Database} db
 * @param {Array<string>} productIds
 * @param {{ productRowsById?: Map<string, Object>|null }} [options]
 */
export async function assertSellableProducts(db, productIds = [], { productRowsById = null } = {}) {
  const uniqueIds = [...new Set((Array.isArray(productIds) ? productIds : []).filter(Boolean))];
  if (uniqueIds.length === 0) return;

  // 第一道防线：直接校验已知商品行 category 名称/ID
  if (productRowsById && typeof productRowsById.get === 'function') {
    for (const id of uniqueIds) {
      const row = productRowsById.get(id);
      if (row?.category && isNonSellableBoutiqueCategory(row.category)) {
        throw new BadRequestError('该商品属于非卖品或专柜道具，不允许在销售端下单');
      }
    }
  }

  if (!db || typeof db.prepare !== 'function') return;

  const [hasCategories, hasProductCategories] = await Promise.all([
    hasOptionalTable(db, 'categories'),
    hasOptionalTable(db, 'product_categories'),
  ]);

  if (!hasCategories && !hasProductCategories) {
    // 兼容极简测试库（仅含 products 表而无 categories/product_categories）
    try {
      for (const idChunk of chunkArray(uniqueIds, 80)) {
        const placeholders = idChunk.map(() => '?').join(', ');
        const hit = await db
          .prepare(
            `SELECT p.id
             FROM products p
             WHERE p.id IN (${placeholders})
               AND p.category IN (SELECT value FROM json_each(?))
             LIMIT 1`
          )
          .bind(...idChunk, NON_SELLABLE_SEED_JSON)
          .first();
        if (hit?.id) {
          throw new BadRequestError('该商品属于非卖品或专柜道具，不允许在销售端下单');
        }
      }
    } catch (error) {
      if (error instanceof BadRequestError) throw error;
    }
    return;
  }

  try {
    const vmTreeCte = hasCategories ? buildVmTreeCte() : '';
    for (const idChunk of chunkArray(uniqueIds, 80)) {
      const placeholders = idChunk.map(() => '?').join(', ');
      let hit = null;

      if (hasCategories) {
        const catConditions = ['p.category IN (SELECT name FROM vm_tree)'];
        if (hasProductCategories) {
          catConditions.push(
            `EXISTS (
              SELECT 1 FROM product_categories pc
              WHERE pc.product_id = p.id
                AND pc.category_id IN (SELECT id FROM vm_tree)
            )`
          );
        }
        hit = await db
          .prepare(
            `${vmTreeCte}
             SELECT p.id
             FROM products p
             WHERE p.id IN (${placeholders})
               AND (${catConditions.join(' OR ')})
             LIMIT 1`
          )
          .bind(NON_SELLABLE_SEED_JSON, ...idChunk)
          .first();
      } else if (hasProductCategories) {
        hit = await db
          .prepare(
            `SELECT p.id
             FROM products p
             WHERE p.id IN (${placeholders})
               AND (
                 p.category IN (SELECT value FROM json_each(?))
                 OR EXISTS (
                   SELECT 1 FROM product_categories pc
                   WHERE pc.product_id = p.id
                     AND pc.category_id IN (SELECT value FROM json_each(?))
                 )
               )
             LIMIT 1`
          )
          .bind(...idChunk, NON_SELLABLE_SEED_JSON, NON_SELLABLE_IDS_JSON)
          .first();
      }

      if (hit?.id) {
        throw new BadRequestError('该商品属于非卖品或专柜道具，不允许在销售端下单');
      }
    }
  } catch (error) {
    if (error instanceof BadRequestError) throw error;
    if (!/no such (table|column|function)/i.test(String(error?.message || ''))) {
      throw error;
    }
  }
}
