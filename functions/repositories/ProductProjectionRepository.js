import { chunkArray, executeBatchChunks } from '../lib/db/batch.js';
import {
  getSalesRecommendedCategoryWeight,
  NON_SELLABLE_CATEGORY_IDS,
  NON_SELLABLE_CATEGORY_NAMES,
  SALES_RECOMMENDED_DEFAULT_WEIGHT,
  SALES_RECOMMENDED_MAJOR_WEIGHTS,
} from '../../shared/utils/category-taxonomy.js';

// D1 单条 SQL 绑定参数硬上限为 100，保守按 90 分块；UPDATE 带 2 个 SET 参数故 IN 列表按 88 分块
const SAFE_D1_IN_CHUNK_SIZE = 90;
const SAFE_D1_UPDATE_IN_CHUNK_SIZE = 88;

const salesFacetColumnsCacheByDb = new WeakMap();

/**
 * 基于 categories 表全量节点在内存中构建非卖品判定集合与一级大类推荐权重映射
 * @param {Array<{id: string, name?: string|null, parent_id?: string|null}>} categoryRows
 */
export function buildCategoryLookupContext(categoryRows = []) {
  const nonSellableIdSet = new Set(NON_SELLABLE_CATEGORY_IDS);
  const nonSellableNameSet = new Set(NON_SELLABLE_CATEGORY_NAMES);
  const byId = new Map();

  for (const row of categoryRows || []) {
    if (!row?.id) continue;
    byId.set(String(row.id), {
      id: String(row.id),
      name: String(row.name || '').trim(),
      parentId: row.parent_id ? String(row.parent_id) : null,
    });
  }

  // 解析每个分类节点的根祖先，并向下传播非卖品子树标记
  const rootIdByCatId = new Map();
  const resolveRootAndNonSellable = (catId) => {
    if (rootIdByCatId.has(catId)) {
      return rootIdByCatId.get(catId);
    }
    const visited = [];
    const seen = new Set();
    let currId = catId;
    let isNonSellableChain = false;

    while (currId && !seen.has(currId)) {
      seen.add(currId);
      const node = byId.get(currId);
      if (!node) break;
      visited.push(node);
      if (nonSellableIdSet.has(node.id) || (node.name && nonSellableNameSet.has(node.name))) {
        isNonSellableChain = true;
      }
      if (!node.parentId || !byId.has(node.parentId)) {
        break;
      }
      currId = node.parentId;
    }

    const rootNode = visited.length > 0 ? visited[visited.length - 1] : null;
    const rootId = rootNode ? rootNode.id : catId;

    for (const node of visited) {
      rootIdByCatId.set(node.id, rootId);
      if (isNonSellableChain) {
        nonSellableIdSet.add(node.id);
        if (node.name) nonSellableNameSet.add(node.name);
      }
    }
    return rootId;
  };

  const weightByCategoryId = new Map();
  const weightByCategoryName = new Map();

  for (const node of byId.values()) {
    const rootId = resolveRootAndNonSellable(node.id);
    if (Object.prototype.hasOwnProperty.call(SALES_RECOMMENDED_MAJOR_WEIGHTS, rootId)) {
      const weight = SALES_RECOMMENDED_MAJOR_WEIGHTS[rootId];
      weightByCategoryId.set(node.id, weight);
      if (node.name && !weightByCategoryName.has(node.name)) {
        weightByCategoryName.set(node.name, weight);
      }
    }
  }

  return {
    nonSellableIdSet,
    nonSellableNameSet,
    weightByCategoryId,
    weightByCategoryName,
  };
}

/**
 * 计算单个商品的销售端投影派生字段（is_boutique_vm 与 recommended_weight）
 * @param {{ primaryCategory?: string|null, categoryIds?: string[] }} productCategoryInfo
 * @param {ReturnType<typeof buildCategoryLookupContext>} categoryCtx
 * @returns {{ isBoutiqueVm: number, recommendedWeight: number }}
 */
export function computeProductSalesFacets(
  { primaryCategory = null, categoryIds = [] } = {},
  categoryCtx = buildCategoryLookupContext([])
) {
  const normalizedPrimary = String(primaryCategory ?? '').trim();
  const normalizedCatIds = Array.isArray(categoryIds)
    ? categoryIds.map((id) => String(id ?? '').trim()).filter(Boolean)
    : [];

  let isBoutiqueVm = 0;
  if (
    normalizedPrimary &&
    (categoryCtx.nonSellableIdSet.has(normalizedPrimary) ||
      categoryCtx.nonSellableNameSet.has(normalizedPrimary))
  ) {
    isBoutiqueVm = 1;
  } else if (normalizedCatIds.some((cid) => categoryCtx.nonSellableIdSet.has(cid))) {
    isBoutiqueVm = 1;
  }

  let recommendedWeight = SALES_RECOMMENDED_DEFAULT_WEIGHT;
  if (normalizedPrimary) {
    if (categoryCtx.weightByCategoryName.has(normalizedPrimary)) {
      recommendedWeight = categoryCtx.weightByCategoryName.get(normalizedPrimary);
    } else if (categoryCtx.weightByCategoryId.has(normalizedPrimary)) {
      recommendedWeight = categoryCtx.weightByCategoryId.get(normalizedPrimary);
    } else {
      recommendedWeight = getSalesRecommendedCategoryWeight(normalizedPrimary);
    }
  } else if (normalizedCatIds.length > 0) {
    let bestWeight = null;
    for (const cid of normalizedCatIds) {
      let candidate = null;
      if (categoryCtx.weightByCategoryId.has(cid)) {
        candidate = categoryCtx.weightByCategoryId.get(cid);
      } else {
        const staticWeight = getSalesRecommendedCategoryWeight(cid);
        if (staticWeight !== SALES_RECOMMENDED_DEFAULT_WEIGHT) {
          candidate = staticWeight;
        }
      }
      if (candidate !== null && (bestWeight === null || candidate > bestWeight)) {
        bestWeight = candidate;
      }
    }
    recommendedWeight = bestWeight !== null ? bestWeight : SALES_RECOMMENDED_DEFAULT_WEIGHT;
  }

  return { isBoutiqueVm, recommendedWeight };
}

/**
 * 商品投影表 Repository
 * 预计算的变体聚合数据（价格、库存、活跃变体数、专柜物料标记、综合推荐权重），替代查询期全表扫描
 */
export class ProductProjectionRepository {
  constructor(db) {
    this.db = db;
  }

  /**
   * 探测 product_projection 是否已包含 0127 派生列（is_boutique_vm + recommended_weight）
   * 仅缓存确认存在的 true，瞬态异常不写入 false 缓存
   */
  async _hasSalesFacetColumns() {
    if (!this.db || typeof this.db !== 'object' || typeof this.db.prepare !== 'function') {
      return false;
    }
    if (salesFacetColumnsCacheByDb.get(this.db) === true) {
      return true;
    }
    try {
      await this.db
        .prepare('SELECT is_boutique_vm, recommended_weight FROM product_projection LIMIT 0')
        .all();
      salesFacetColumnsCacheByDb.set(this.db, true);
      return true;
    } catch {
      return false;
    }
  }

  async _loadCategoryLookupContext() {
    if (!this.db || typeof this.db.prepare !== 'function') {
      return buildCategoryLookupContext([]);
    }
    try {
      const { results = [] } = await this.db
        .prepare('SELECT id, name, parent_id FROM categories')
        .all();
      return buildCategoryLookupContext(results);
    } catch {
      return buildCategoryLookupContext([]);
    }
  }

  /**
   * 加载指定商品 ID 集合的分类信息并计算销售端派生列
   * @param {string[]} productIds
   * @param {ReturnType<typeof buildCategoryLookupContext>} categoryCtx
   * @returns {Promise<Map<string, { isBoutiqueVm: number, recommendedWeight: number }>>}
   */
  async _computeSalesFacetsByProductIds(productIds, categoryCtx) {
    const primaryByProductId = new Map();
    const catIdsByProductId = new Map();

    for (const chunk of chunkArray(productIds, SAFE_D1_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(',');
      try {
        const { results: prodRows = [] } = await this.db
          .prepare(`SELECT id, category FROM products WHERE id IN (${placeholders})`)
          .bind(...chunk)
          .all();
        for (const row of prodRows) {
          if (row?.id) primaryByProductId.set(row.id, row.category ?? null);
        }
      } catch {
        // 极简测试 DB 缺少 products 表时优雅降级
      }

      try {
        const { results: pcRows = [] } = await this.db
          .prepare(
            `SELECT product_id, category_id FROM product_categories WHERE product_id IN (${placeholders})`
          )
          .bind(...chunk)
          .all();
        for (const row of pcRows) {
          if (!row?.product_id || !row?.category_id) continue;
          let list = catIdsByProductId.get(row.product_id);
          if (!list) {
            list = [];
            catIdsByProductId.set(row.product_id, list);
          }
          list.push(row.category_id);
        }
      } catch {
        // 极简测试 DB 缺少 product_categories 表时优雅降级
      }
    }

    const facetsByProductId = new Map();
    for (const pid of productIds) {
      facetsByProductId.set(
        pid,
        computeProductSalesFacets(
          {
            primaryCategory: primaryByProductId.get(pid) ?? null,
            categoryIds: catIdsByProductId.get(pid) || [],
          },
          categoryCtx
        )
      );
    }
    return facetsByProductId;
  }

  /**
   * 全量加载所有商品的分类信息并计算销售端派生列
   * @param {ReturnType<typeof buildCategoryLookupContext>} categoryCtx
   */
  async _computeAllSalesFacets(categoryCtx) {
    const primaryByProductId = new Map();
    const catIdsByProductId = new Map();

    try {
      const { results: prodRows = [] } = await this.db
        .prepare('SELECT id, category FROM products')
        .all();
      for (const row of prodRows) {
        if (row?.id) primaryByProductId.set(row.id, row.category ?? null);
      }
    } catch {
      // 极简测试 DB 缺少 products 表时优雅降级
    }

    try {
      const { results: pcRows = [] } = await this.db
        .prepare('SELECT product_id, category_id FROM product_categories')
        .all();
      for (const row of pcRows) {
        if (!row?.product_id || !row?.category_id) continue;
        let list = catIdsByProductId.get(row.product_id);
        if (!list) {
          list = [];
          catIdsByProductId.set(row.product_id, list);
        }
        list.push(row.category_id);
      }
    } catch {
      // 极简测试 DB 缺少 product_categories 表时优雅降级
    }

    const allProductIds = new Set([...primaryByProductId.keys(), ...catIdsByProductId.keys()]);
    const facetsByProductId = new Map();
    for (const pid of allProductIds) {
      facetsByProductId.set(
        pid,
        computeProductSalesFacets(
          {
            primaryCategory: primaryByProductId.get(pid) ?? null,
            categoryIds: catIdsByProductId.get(pid) || [],
          },
          categoryCtx
        )
      );
    }
    return facetsByProductId;
  }

  /**
   * 将非默认值的 (is_boutique_vm, recommended_weight) 分组生成 chunked UPDATE 语句列表
   */
  _buildSalesFacetUpdateStatements(productIds, facetsByProductId) {
    const groups = new Map();
    for (const pid of productIds) {
      const facet = facetsByProductId.get(pid);
      if (!facet) continue;
      if (
        facet.isBoutiqueVm === 0 &&
        facet.recommendedWeight === SALES_RECOMMENDED_DEFAULT_WEIGHT
      ) {
        continue;
      }
      const key = `${facet.isBoutiqueVm}:${facet.recommendedWeight}`;
      let list = groups.get(key);
      if (!list) {
        list = {
          isBoutiqueVm: facet.isBoutiqueVm,
          recommendedWeight: facet.recommendedWeight,
          ids: [],
        };
        groups.set(key, list);
      }
      list.ids.push(pid);
    }

    const statements = [];
    for (const group of groups.values()) {
      for (const idChunk of chunkArray(group.ids, SAFE_D1_UPDATE_IN_CHUNK_SIZE)) {
        const placeholders = idChunk.map(() => '?').join(',');
        statements.push(
          this.db
            .prepare(
              `UPDATE product_projection
               SET is_boutique_vm = ?, recommended_weight = ?
               WHERE product_id IN (${placeholders})`
            )
            .bind(group.isBoutiqueVm, group.recommendedWeight, ...idChunk)
        );
      }
    }
    return statements;
  }

  /**
   * 查询单个商品的投影
   * @param {string} productId
   * @returns {Promise<Object|null>}
   */
  async findByProductId(productId) {
    const result = await this.db
      .prepare('SELECT * FROM product_projection WHERE product_id = ?')
      .bind(productId)
      .first();
    return result || null;
  }

  /**
   * 批量查询商品投影
   * @param {string[]} productIds
   * @returns {Promise<Map<string, Object>>}
   */
  async findByProductIds(productIds = []) {
    const ids = productIds.filter(Boolean);
    if (ids.length === 0) return new Map();

    const map = new Map();
    for (const chunk of chunkArray(ids, SAFE_D1_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(',');
      const { results } = await this.db
        .prepare(`SELECT * FROM product_projection WHERE product_id IN (${placeholders})`)
        .bind(...chunk)
        .all();
      for (const row of results || []) {
        map.set(row.product_id, row);
      }
    }
    return map;
  }

  /**
   * 刷新单个商品的投影
   * @param {string} productId
   */
  async refreshByProductId(productId) {
    await this.refreshByProductIds([productId]);
  }

  /**
   * 批量刷新商品投影（chunked DELETE + INSERT [+ 派生列原子 UPDATE]）
   * @param {string[]} productIds
   */
  async refreshByProductIds(productIds = []) {
    const ids = [...new Set(productIds.filter(Boolean))];
    if (ids.length === 0) return;

    const hasSalesColumns = await this._hasSalesFacetColumns();
    let facetsByProductId = null;
    if (hasSalesColumns) {
      const categoryCtx = await this._loadCategoryLookupContext();
      facetsByProductId = await this._computeSalesFacetsByProductIds(ids, categoryCtx);
    }

    for (const chunk of chunkArray(ids, SAFE_D1_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(',');
      const batchStmts = [
        this.db
          .prepare(`DELETE FROM product_projection WHERE product_id IN (${placeholders})`)
          .bind(...chunk),
        this.db
          .prepare(
            hasSalesColumns
              ? `
                        INSERT INTO product_projection (
                            product_id, min_price, min_cost_price, total_stock, total_available,
                            min_alert_threshold, active_variant_count, updated_at,
                            is_boutique_vm, recommended_weight
                        )
                        SELECT
                            pv.product_id,
                            MIN(CASE WHEN pv.status = 'active' THEN pv.price END) AS min_price,
                            MIN(CASE WHEN pv.status = 'active' THEN COALESCE(pv.cost_price, 0) END) AS min_cost_price,
                            SUM(CASE WHEN pv.status = 'active' THEN COALESCE(ib.on_hand, pv.stock_quantity, 0) ELSE 0 END) AS total_stock,
                            SUM(CASE WHEN pv.status = 'active' THEN COALESCE(ib.available, pv.stock_quantity, 0) ELSE 0 END) AS total_available,
                            MIN(CASE WHEN pv.status = 'active' THEN COALESCE(pv.alert_threshold, 10) END) AS min_alert_threshold,
                            SUM(CASE WHEN pv.status = 'active' THEN 1 ELSE 0 END) AS active_variant_count,
                            unixepoch() * 1000,
                            0,
                            ${SALES_RECOMMENDED_DEFAULT_WEIGHT}
                        FROM product_variants pv
                        LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
                        WHERE pv.product_id IN (${placeholders})
                        GROUP BY pv.product_id
                    `
              : `
                        INSERT INTO product_projection (
                            product_id, min_price, min_cost_price, total_stock, total_available,
                            min_alert_threshold, active_variant_count, updated_at
                        )
                        SELECT
                            pv.product_id,
                            MIN(CASE WHEN pv.status = 'active' THEN pv.price END) AS min_price,
                            MIN(CASE WHEN pv.status = 'active' THEN COALESCE(pv.cost_price, 0) END) AS min_cost_price,
                            SUM(CASE WHEN pv.status = 'active' THEN COALESCE(ib.on_hand, pv.stock_quantity, 0) ELSE 0 END) AS total_stock,
                            SUM(CASE WHEN pv.status = 'active' THEN COALESCE(ib.available, pv.stock_quantity, 0) ELSE 0 END) AS total_available,
                            MIN(CASE WHEN pv.status = 'active' THEN COALESCE(pv.alert_threshold, 10) END) AS min_alert_threshold,
                            SUM(CASE WHEN pv.status = 'active' THEN 1 ELSE 0 END) AS active_variant_count,
                            unixepoch() * 1000
                        FROM product_variants pv
                        LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
                        WHERE pv.product_id IN (${placeholders})
                        GROUP BY pv.product_id
                    `
          )
          .bind(...chunk),
      ];

      if (hasSalesColumns && facetsByProductId) {
        batchStmts.push(...this._buildSalesFacetUpdateStatements(chunk, facetsByProductId));
      }

      await this.db.batch(batchStmts);
    }
  }

  /**
   * 全量刷新（用于初始迁移或数据修复）
   * DELETE 与 INSERT 放入同一 batch 原子执行，避免对账期间并发读看到空投影
   */
  async refreshAll() {
    const hasSalesColumns = await this._hasSalesFacetColumns();
    if (!hasSalesColumns) {
      await this.db.batch([
        this.db.prepare('DELETE FROM product_projection'),
        this.db.prepare(`
          INSERT INTO product_projection (
            product_id, min_price, min_cost_price, total_stock, total_available,
            min_alert_threshold, active_variant_count, updated_at
          )
          SELECT
            pv.product_id,
            MIN(CASE WHEN pv.status = 'active' THEN pv.price END) AS min_price,
            MIN(CASE WHEN pv.status = 'active' THEN COALESCE(pv.cost_price, 0) END) AS min_cost_price,
            SUM(CASE WHEN pv.status = 'active' THEN COALESCE(ib.on_hand, pv.stock_quantity, 0) ELSE 0 END) AS total_stock,
            SUM(CASE WHEN pv.status = 'active' THEN COALESCE(ib.available, pv.stock_quantity, 0) ELSE 0 END) AS total_available,
            MIN(CASE WHEN pv.status = 'active' THEN COALESCE(pv.alert_threshold, 10) END) AS min_alert_threshold,
            SUM(CASE WHEN pv.status = 'active' THEN 1 ELSE 0 END) AS active_variant_count,
            unixepoch() * 1000
          FROM product_variants pv
          LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
          GROUP BY pv.product_id
        `),
      ]);
      return;
    }

    const categoryCtx = await this._loadCategoryLookupContext();
    const facetsByProductId = await this._computeAllSalesFacets(categoryCtx);
    const updateStatements = this._buildSalesFacetUpdateStatements(
      [...facetsByProductId.keys()],
      facetsByProductId
    );

    const coreStatements = [
      this.db.prepare('DELETE FROM product_projection'),
      this.db.prepare(`
        INSERT INTO product_projection (
          product_id, min_price, min_cost_price, total_stock, total_available,
          min_alert_threshold, active_variant_count, updated_at,
          is_boutique_vm, recommended_weight
        )
        SELECT
          pv.product_id,
          MIN(CASE WHEN pv.status = 'active' THEN pv.price END) AS min_price,
          MIN(CASE WHEN pv.status = 'active' THEN COALESCE(pv.cost_price, 0) END) AS min_cost_price,
          SUM(CASE WHEN pv.status = 'active' THEN COALESCE(ib.on_hand, pv.stock_quantity, 0) ELSE 0 END) AS total_stock,
          SUM(CASE WHEN pv.status = 'active' THEN COALESCE(ib.available, pv.stock_quantity, 0) ELSE 0 END) AS total_available,
          MIN(CASE WHEN pv.status = 'active' THEN COALESCE(pv.alert_threshold, 10) END) AS min_alert_threshold,
          SUM(CASE WHEN pv.status = 'active' THEN 1 ELSE 0 END) AS active_variant_count,
          unixepoch() * 1000,
          0,
          ${SALES_RECOMMENDED_DEFAULT_WEIGHT}
        FROM product_variants pv
        LEFT JOIN inventory_balances ib ON ib.variant_id = pv.id
        GROUP BY pv.product_id
      `),
    ];

    if (coreStatements.length + updateStatements.length <= 100) {
      await this.db.batch([...coreStatements, ...updateStatements]);
    } else {
      await this.db.batch(coreStatements);
      await executeBatchChunks(this.db, updateStatements, 100);
    }
  }

  /**
   * 根据 variant_id 刷新关联的商品投影
   * @param {string[]} variantIds
   */
  async refreshByVariantIds(variantIds = []) {
    const ids = [...new Set(variantIds.filter(Boolean))];
    if (ids.length === 0) return;

    // 查找 variant 关联的 product_id
    const productIds = new Set();
    for (const chunk of chunkArray(ids, SAFE_D1_IN_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(',');
      const { results } = await this.db
        .prepare(`SELECT DISTINCT product_id FROM product_variants WHERE id IN (${placeholders})`)
        .bind(...chunk)
        .all();
      for (const row of results || []) {
        productIds.add(row.product_id);
      }
    }

    await this.refreshByProductIds([...productIds]);
  }
}
