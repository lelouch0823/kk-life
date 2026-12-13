import { buildSetClause, inClause } from '../api/utils/sql.js';
import { chunkArray, executeBatchChunks } from '../lib/db/batch.js';

const SAFE_CATEGORY_BATCH_CHUNK_SIZE = 80;
const SAFE_CATEGORY_IN_CHUNK_SIZE = 90;
const ATOMIC_CATEGORY_REPLACE_LIMIT = 99;
const MAX_CATEGORY_ANCESTOR_DEPTH = 32;

/** 允许动态更新的列名白名单 */
const ALLOWED_UPDATE_COLUMNS = new Set(['name', 'parent_id', 'sort_order']);

/**
 * 分类仓库 (Category Repository)
 * ===================================
 * 支持层级分类树结构，通过 parent_id 实现父子关系
 */

export class CategoryRepository {
  /**
   * 构造函数
   * @param {D1Database} db - Cloudflare D1 数据库实例
   * @param {Object} [deps] - 依赖注入
   * @param {Function} [deps.now] - 时间戳函数，默认 Date.now
   */
  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || Date.now;
  }

  /**
   * 获取所有分类（扁平列表）
   * @returns {Promise<Object[]>}
   */
  async findAll() {
    const { results } = await this.db
      .prepare(
        'SELECT id, name, parent_id, sort_order, created_at FROM categories ORDER BY sort_order ASC, name ASC'
      )
      .all();
    return results || [];
  }

  /**
   * 获取分类树结构（含向上递归汇总的去重商品数量 product_count）
   * @returns {Promise<Object[]>} 根节点数组，每个节点包含 children、direct_product_count 与 product_count
   */
  async getTreeWithCounts() {
    const flat = await this.findAll();
    if (flat.length === 0) return [];

    // 下推 SQL 聚合计算 direct_product_count 与去重后的子树 product_count，避免全量拉表进内存
    const loadAggregatedCounts = async (includeLegacyProductCategory) => {
      const directLinksCte = includeLegacyProductCategory
        ? `
          first_cat_by_name(name, id) AS (
            SELECT name, id
            FROM (
              SELECT name, id,
                     ROW_NUMBER() OVER (PARTITION BY name ORDER BY sort_order ASC, name ASC, id ASC) AS rn
              FROM categories
            )
            WHERE rn = 1
          ),
          direct_links(category_id, product_id) AS (
            SELECT pc.category_id, pc.product_id
            FROM product_categories pc
            UNION
            SELECT fcn.id, p.id
            FROM products p
            JOIN first_cat_by_name fcn ON fcn.name = TRIM(p.category)
            WHERE p.category IS NOT NULL AND TRIM(p.category) != ''
          )`
        : `
          direct_links(category_id, product_id) AS (
            SELECT pc.category_id, pc.product_id
            FROM product_categories pc
          )`;

      const { results = [] } = await this.db
        .prepare(
          `WITH RECURSIVE
             cat_closure(ancestor_id, descendant_id, depth) AS (
               SELECT id, id, 0 FROM categories
               UNION ALL
               SELECT cc.ancestor_id, c.id, cc.depth + 1
               FROM cat_closure cc
               JOIN categories c ON c.parent_id = cc.descendant_id
               WHERE cc.depth < ${MAX_CATEGORY_ANCESTOR_DEPTH}
             ),
             ${directLinksCte},
             direct_counts AS (
               SELECT category_id, COUNT(DISTINCT product_id) AS direct_product_count
               FROM direct_links
               GROUP BY category_id
             ),
             subtree_counts AS (
               SELECT cc.ancestor_id AS category_id, COUNT(DISTINCT dl.product_id) AS product_count
               FROM cat_closure cc
               JOIN direct_links dl ON dl.category_id = cc.descendant_id
               GROUP BY cc.ancestor_id
             )
           SELECT c.id,
                  COALESCE(dc.direct_product_count, 0) AS direct_product_count,
                  COALESCE(sc.product_count, 0) AS product_count
           FROM categories c
           LEFT JOIN direct_counts dc ON dc.category_id = c.id
           LEFT JOIN subtree_counts sc ON sc.category_id = c.id`
        )
        .all();

      const map = new Map();
      for (const row of results || []) {
        if (!row?.id) continue;
        map.set(row.id, {
          direct: Number(row.direct_product_count || 0),
          total: Number(row.product_count || 0),
        });
      }
      return map;
    };

    let countMap = null;
    try {
      countMap = await loadAggregatedCounts(true);
    } catch {
      try {
        countMap = await loadAggregatedCounts(false);
      } catch {
        countMap = null;
      }
    }

    const tree = this._buildTree(flat);
    if (countMap) {
      const attachCounts = (node) => {
        const entry = countMap.get(node.id) || { direct: 0, total: 0 };
        node.direct_product_count = entry.direct;
        node.product_count = entry.total;
        for (const child of node.children || []) {
          attachCounts(child);
        }
      };
      for (const root of tree) {
        attachCounts(root);
      }
      return tree;
    }

    // 兼容精简 mock 测试库：回退到 getProductCounts 数值汇总
    const counts = await this.getProductCounts();
    const attachNumericCounts = (node) => {
      let sum = Number(counts.get(node.id) || 0);
      node.direct_product_count = sum;
      for (const child of node.children || []) {
        sum += attachNumericCounts(child);
      }
      node.product_count = sum;
      return sum;
    };
    for (const root of tree) attachNumericCounts(root);
    return tree;
  }

  /**
   * 获取分类树结构（嵌套）
   * @returns {Promise<Object[]>} 根节点数组，每个节点包含 children
   */
  async getTree() {
    const flat = await this.findAll();
    return this._buildTree(flat);
  }

  /**
   * 将扁平列表构建为树结构
   * @param {Object[]} flat
   * @returns {Object[]}
   */
  _buildTree(flat) {
    const map = new Map();
    const roots = [];

    // 初始化 map
    for (const item of flat) {
      map.set(item.id, { ...item, children: [] });
    }

    // 构建父子关系
    for (const item of flat) {
      const node = map.get(item.id);
      if (item.parent_id && map.has(item.parent_id)) {
        map.get(item.parent_id).children.push(node);
      } else {
        roots.push(node);
      }
    }

    return roots;
  }

  /**
   * 根据 ID 查找分类
   * @param {string} id
   * @returns {Promise<Object|null>}
   */
  async findById(id) {
    const result = await this.db
      .prepare('SELECT id, name, parent_id, sort_order, created_at FROM categories WHERE id = ?')
      .bind(id)
      .first();
    return result || null;
  }

  /**
   * 创建分类
   * @param {{ id: string, name: string, parentId?: string|null, sortOrder?: number, createdAt: number }} data
   * @returns {Promise<Object>}
   */
  async create(data) {
    await this.db
      .prepare(
        'INSERT INTO categories (id, name, parent_id, sort_order, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .bind(data.id, data.name, data.parentId || null, data.sortOrder ?? 0, data.createdAt)
      .run();

    return {
      id: data.id,
      name: data.name,
      parent_id: data.parentId || null,
      sort_order: data.sortOrder ?? 0,
      created_at: data.createdAt,
    };
  }

  /**
   * 更新分类
   * @param {string} id
   * @param {{ name?: string, parentId?: string|null, sortOrder?: number }} updates
   * @returns {Promise<boolean>}
   */
  async update(id, updates) {
    const hasParentUpdate = updates.parentId !== undefined;
    const normalizedParentId = hasParentUpdate
      ? String(updates.parentId ?? '').trim() || null
      : undefined;

    // 防止循环引用与超深度链路：不能将自己或自己的子孙节点设为父分类
    if (normalizedParentId !== undefined && normalizedParentId !== null) {
      if (normalizedParentId === id) {
        throw new Error('不能将分类设为自己的子分类');
      }
      let cursorId = normalizedParentId;
      const visited = new Set([id]);
      for (let depth = 0; cursorId && depth < MAX_CATEGORY_ANCESTOR_DEPTH; depth += 1) {
        if (visited.has(cursorId)) {
          throw new Error('不能将分类设为自身子孙节点的子分类');
        }
        visited.add(cursorId);
        const parentRow = await this.findById(cursorId);
        cursorId = parentRow?.parent_id || null;
      }
      if (cursorId) {
        throw new Error('分类层级超过上限或存在循环引用');
      }
    }

    const dbUpdates = {};
    if (updates.name !== undefined) dbUpdates.name = updates.name;
    if (hasParentUpdate) dbUpdates.parent_id = normalizedParentId;
    if (updates.sortOrder !== undefined) dbUpdates.sort_order = updates.sortOrder;

    const safeKeys = Object.keys(dbUpdates).filter((k) => ALLOWED_UPDATE_COLUMNS.has(k));
    if (safeKeys.length === 0) return false;

    const filteredUpdates = Object.fromEntries(safeKeys.map((k) => [k, dbUpdates[k]]));
    const { clause, values } = buildSetClause(filteredUpdates);
    const result = await this.db
      .prepare(`UPDATE categories SET ${clause} WHERE id = ?`)
      .bind(...values, id)
      .run();

    return result.meta?.changes > 0;
  }

  /**
   * 删除分类（级联删除子分类）
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async delete(id) {
    const result = await this.db.prepare('DELETE FROM categories WHERE id = ?').bind(id).run();
    return result.meta?.changes > 0;
  }

  /**
   * 获取指定分类下的商品 ID 列表
   * @param {string} categoryId
   * @returns {Promise<string[]>}
   */
  async getProductIds(categoryId) {
    const { results } = await this.db
      .prepare('SELECT product_id FROM product_categories WHERE category_id = ?')
      .bind(categoryId)
      .all();
    return (results || []).map((r) => r.product_id);
  }

  /**
   * 获取商品所属的分类 ID 列表
   * @param {string} productId
   * @returns {Promise<string[]>}
   */
  async getCategoryIdsByProduct(productId) {
    const { results } = await this.db
      .prepare('SELECT category_id FROM product_categories WHERE product_id = ?')
      .bind(productId)
      .all();
    return (results || []).map((r) => r.category_id);
  }

  /**
   * 设置分类下的商品（<= 99 项单 batch 原子替换；> 99 项增量 diff：先 INSERT OR IGNORE 新增再分块 DELETE 移除）
   * @param {string} categoryId
   * @param {string[]} productIds
   */
  async setProducts(categoryId, productIds) {
    const uniqueProductIds = [...new Set((productIds || []).filter(Boolean))];
    if (uniqueProductIds.length === 0) {
      await this.db
        .prepare('DELETE FROM product_categories WHERE category_id = ?')
        .bind(categoryId)
        .run();
      return;
    }

    if (uniqueProductIds.length <= ATOMIC_CATEGORY_REPLACE_LIMIT) {
      const stmts = [
        this.db.prepare('DELETE FROM product_categories WHERE category_id = ?').bind(categoryId),
        ...uniqueProductIds.map((productId) =>
          this.db
            .prepare('INSERT INTO product_categories (product_id, category_id) VALUES (?, ?)')
            .bind(productId, categoryId)
        ),
      ];
      await this.db.batch(stmts);
      return;
    }

    const currentIds = await this.getProductIds(categoryId);
    const currentSet = new Set(currentIds);
    const targetSet = new Set(uniqueProductIds);

    const toInsert = uniqueProductIds.filter((id) => !currentSet.has(id));
    const toDelete = currentIds.filter((id) => !targetSet.has(id));

    if (toInsert.length > 0) {
      const insertStmts = toInsert.map((productId) =>
        this.db
          .prepare('INSERT OR IGNORE INTO product_categories (product_id, category_id) VALUES (?, ?)')
          .bind(productId, categoryId)
      );
      await executeBatchChunks(this.db, insertStmts, SAFE_CATEGORY_BATCH_CHUNK_SIZE);
    }

    for (const deleteChunk of chunkArray(toDelete, SAFE_CATEGORY_IN_CHUNK_SIZE)) {
      await this.db
        .prepare(
          `DELETE FROM product_categories WHERE category_id = ? AND product_id IN ${inClause(deleteChunk)}`
        )
        .bind(categoryId, ...deleteChunk)
        .run();
    }
  }

  /**
   * 设置商品的分类（<= 99 项单 batch 原子替换；> 99 项增量 diff：先 INSERT OR IGNORE 新增再分块 DELETE 移除）
   * @param {string} productId
   * @param {string[]} categoryIds
   */
  async setCategoriesForProduct(productId, categoryIds) {
    const uniqueCategoryIds = [...new Set((categoryIds || []).filter(Boolean))];
    if (uniqueCategoryIds.length === 0) {
      await this.db
        .prepare('DELETE FROM product_categories WHERE product_id = ?')
        .bind(productId)
        .run();
      return;
    }

    if (uniqueCategoryIds.length <= ATOMIC_CATEGORY_REPLACE_LIMIT) {
      const stmts = [
        this.db.prepare('DELETE FROM product_categories WHERE product_id = ?').bind(productId),
        ...uniqueCategoryIds.map((categoryId) =>
          this.db
            .prepare('INSERT INTO product_categories (product_id, category_id) VALUES (?, ?)')
            .bind(productId, categoryId)
        ),
      ];
      await this.db.batch(stmts);
      return;
    }

    const currentIds = await this.getCategoryIdsByProduct(productId);
    const currentSet = new Set(currentIds);
    const targetSet = new Set(uniqueCategoryIds);

    const toInsert = uniqueCategoryIds.filter((id) => !currentSet.has(id));
    const toDelete = currentIds.filter((id) => !targetSet.has(id));

    if (toInsert.length > 0) {
      const insertStmts = toInsert.map((categoryId) =>
        this.db
          .prepare('INSERT OR IGNORE INTO product_categories (product_id, category_id) VALUES (?, ?)')
          .bind(productId, categoryId)
      );
      await executeBatchChunks(this.db, insertStmts, SAFE_CATEGORY_BATCH_CHUNK_SIZE);
    }

    for (const deleteChunk of chunkArray(toDelete, SAFE_CATEGORY_IN_CHUNK_SIZE)) {
      await this.db
        .prepare(
          `DELETE FROM product_categories WHERE product_id = ? AND category_id IN ${inClause(deleteChunk)}`
        )
        .bind(productId, ...deleteChunk)
        .run();
    }
  }

  /**
   * 获取每个分类下的商品数量
   * @returns {Promise<Map<string, number>>}
   */
  async getProductCounts() {
    const { results } = await this.db
      .prepare('SELECT category_id, COUNT(*) as count FROM product_categories GROUP BY category_id')
      .all();
    const counts = new Map();
    for (const row of results || []) {
      counts.set(row.category_id, row.count);
    }
    return counts;
  }

  /**
   * 检查是否存在子分类
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async hasChildren(id) {
    const result = await this.db
      .prepare('SELECT COUNT(*) as count FROM categories WHERE parent_id = ?')
      .bind(id)
      .first();
    return (result?.count || 0) > 0;
  }
}
