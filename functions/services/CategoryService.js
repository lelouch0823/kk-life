/**
 * 商品分类领域服务（CAT-13 单一真源）
 * ======================================
 *
 * 维护 `categories`、`product_categories` 与 `products.category` 之间的跨表一致性与缓存失效：
 * 1. 创建/更新分类：父节点存在性校验、同级同名 UNIQUE 映射 409、改父节点 SQL 递归环断言回滚 409；
 * 2. 分类改名/改父节点：自动同步 `products.category` 主类目列、刷新 `product_projection` 并发布 `product_updated` 缓存失效事件；
 * 3. 删除分类：先采集整棵子树分类名与关联商品，删除后清理/回退 `products.category`、刷新投影并发布 `product_updated`；
 * 4. `setProductCategories`：强校验目标商品与全部分类 ID 存在性（缺失抛 404），同步更新 `products.category`、投影与商品缓存；
 * 5. `setCategoryProducts`：同步刷新新旧关联商品投影并通知刷新缓存。
 */

import { generateId, now } from '../_shared/utils.js';
import { CategoryRepository } from '../repositories/CategoryRepository.js';
import { ProductRepository } from '../repositories/ProductRepository.js';
import { ProductProjectionRefreshService } from './ProductProjectionRefreshService.js';
import { NotFoundError, BadRequestError } from '../lib/hono/errors.js';
import { scheduleProductCacheInvalidation } from './_shared/cache-invalidation.js';

export class CategoryService {
  constructor(db, deps = {}) {
    this.db = db;
    this.categoryRepo = deps.categoryRepo || new CategoryRepository(db);
    this.productRepo = deps.productRepo || new ProductRepository(db);
    this.projectionRefreshService =
      deps.projectionRefreshService || new ProductProjectionRefreshService(db);
  }

  async _refreshAffectedProductProjections(c, productIds = []) {
    const uniqueIds = [...new Set((productIds || []).filter(Boolean))];
    if (
      uniqueIds.length === 0 ||
      !this.db ||
      typeof this.db.prepare !== 'function' ||
      typeof this.db.batch !== 'function'
    ) {
      return;
    }
    let executionCtx = null;
    try {
      executionCtx = c?.executionCtx ?? null;
    } catch {
      executionCtx = null;
    }
    await this.projectionRefreshService.refreshByProductIds(uniqueIds, executionCtx);
  }

  async _notifyAffectedProducts(c, productIds = []) {
    const uniqueIds = [...new Set((productIds || []).filter(Boolean))];
    if (uniqueIds.length === 0 || !c || !this.db || typeof this.db.prepare !== 'function') {
      return;
    }
    await scheduleProductCacheInvalidation(c, {
      eventType: 'product_updated',
      productIds: uniqueIds,
    });
  }

  async createCategory({ name, parentId, sortOrder }) {
    if (parentId) {
      const parent = await this.categoryRepo.findById(parentId);
      if (!parent) {
        throw new NotFoundError('父分类不存在');
      }
    }

    return this.categoryRepo.create({
      id: generateId(),
      name: String(name || '').trim(),
      parentId: parentId || null,
      sortOrder,
      createdAt: now(),
    });
  }

  async updateCategory(c, id, { name, parentId, sortOrder }) {
    const existing = await this.categoryRepo.findById(id);
    if (!existing) {
      throw new NotFoundError('分类不存在');
    }

    if (parentId) {
      const parent = await this.categoryRepo.findById(parentId);
      if (!parent) {
        throw new NotFoundError('父分类不存在');
      }
    }

    const trimmedName = name !== undefined ? String(name).trim() : undefined;
    const isRenamed =
      trimmedName !== undefined && trimmedName !== String(existing.name || '').trim();
    const isParentChanged =
      parentId !== undefined && (parentId || null) !== (existing.parent_id || null);

    let affectedProductIds = [];
    if (
      (isRenamed || isParentChanged) &&
      typeof this.categoryRepo.findAffectedProductIds === 'function'
    ) {
      let targetIds = [id];
      let targetNames = [existing.name];
      if (isParentChanged && typeof this.categoryRepo.findSubtreeCategories === 'function') {
        const subtree = await this.categoryRepo.findSubtreeCategories(id);
        if (Array.isArray(subtree) && subtree.length > 0) {
          targetIds = subtree.map((node) => node.id).filter(Boolean);
          targetNames = subtree.map((node) => node.name).filter(Boolean);
        }
      }
      affectedProductIds = await this.categoryRepo.findAffectedProductIds({
        categoryIds: targetIds,
        categoryNames: targetNames,
      });
    }

    try {
      await this.categoryRepo.update(id, {
        name: trimmedName,
        parentId,
        sortOrder,
      });
    } catch (error) {
      if (
        String(error?.message || '').includes('不能将分类设为') &&
        !(error instanceof BadRequestError)
      ) {
        throw new BadRequestError(error.message);
      }
      throw error;
    }

    if (isRenamed && typeof this.categoryRepo.syncProductPrimaryCategoryOnRename === 'function') {
      await this.categoryRepo.syncProductPrimaryCategoryOnRename(existing.name, trimmedName, now());
    }

    const updated = await this.categoryRepo.findById(id);
    if ((isRenamed || isParentChanged) && affectedProductIds.length > 0) {
      await this._refreshAffectedProductProjections(c, affectedProductIds);
      await this._notifyAffectedProducts(c, affectedProductIds);
    }

    return { existing, updated, affectedProductIds };
  }

  async deleteCategory(c, id) {
    const existing = await this.categoryRepo.findById(id);
    if (!existing) {
      throw new NotFoundError('分类不存在');
    }

    let subtree = [{ id: existing.id, name: existing.name }];
    if (typeof this.categoryRepo.findSubtreeCategories === 'function') {
      const loadedSubtree = await this.categoryRepo.findSubtreeCategories(id);
      if (Array.isArray(loadedSubtree) && loadedSubtree.length > 0) {
        subtree = loadedSubtree;
      }
    }

    const subtreeIds = subtree.map((node) => node.id).filter(Boolean);
    const subtreeNames = subtree.map((node) => node.name).filter(Boolean);

    let affectedProductIds = [];
    if (typeof this.categoryRepo.findAffectedProductIds === 'function') {
      affectedProductIds = await this.categoryRepo.findAffectedProductIds({
        categoryIds: subtreeIds,
        categoryNames: subtreeNames,
      });
    }

    await this.categoryRepo.delete(id);

    if (typeof this.categoryRepo.clearProductPrimaryCategoryOnDelete === 'function') {
      await this.categoryRepo.clearProductPrimaryCategoryOnDelete(subtreeNames, now());
    }

    if (affectedProductIds.length > 0) {
      await this._refreshAffectedProductProjections(c, affectedProductIds);
      await this._notifyAffectedProducts(c, affectedProductIds);
    }

    return { existing, affectedProductIds };
  }

  async setCategoryProducts(c, id, productIds = []) {
    const existing = await this.categoryRepo.findById(id);
    if (!existing) {
      throw new NotFoundError('分类不存在');
    }

    const beforeProductIds =
      typeof this.categoryRepo.getProductIds === 'function'
        ? await this.categoryRepo.getProductIds(id)
        : [];
    await this.categoryRepo.setProducts(id, productIds);

    const affectedProductIds = [...new Set([...(beforeProductIds || []), ...(productIds || [])])];
    if (affectedProductIds.length > 0) {
      await this._refreshAffectedProductProjections(c, affectedProductIds);
      await this._notifyAffectedProducts(c, affectedProductIds);
    }

    return { existing, affectedProductIds };
  }

  async setProductCategories(c, productId, categoryIds = []) {
    const uniqueCategoryIds = [
      ...new Set((categoryIds || []).map((id) => String(id || '').trim()).filter(Boolean)),
    ];

    // 校验目标商品存在性（当 DB 可查询时强制校验，防止孤儿关联）
    if (this.db && typeof this.db.prepare === 'function') {
      const product = await this.productRepo.findById(productId);
      if (!product) {
        throw new NotFoundError('商品不存在');
      }
    }

    let primaryCategoryName = null;
    if (uniqueCategoryIds.length > 0 && typeof this.categoryRepo.findByIds === 'function') {
      const foundCategories = await this.categoryRepo.findByIds(uniqueCategoryIds);
      if (foundCategories.length !== uniqueCategoryIds.length) {
        throw new NotFoundError('部分目标分类不存在');
      }
      const categoryById = new Map(foundCategories.map((cat) => [cat.id, cat]));
      primaryCategoryName = categoryById.get(uniqueCategoryIds[0])?.name || null;
    }

    await this.categoryRepo.setCategoriesForProduct(productId, uniqueCategoryIds);

    if (typeof this.categoryRepo.syncProductPrimaryCategory === 'function') {
      await this.categoryRepo.syncProductPrimaryCategory(productId, primaryCategoryName, now());
    }

    await this._refreshAffectedProductProjections(c, [productId]);
    await this._notifyAffectedProducts(c, [productId]);
    return { categoryIds: uniqueCategoryIds, primaryCategoryName };
  }
}
