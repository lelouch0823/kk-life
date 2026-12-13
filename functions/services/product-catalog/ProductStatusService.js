/**
 * 商品与变体状态变更统一服务（CAT-12 单一真源）
 * ================================================
 *
 * 统一收口管理端：
 * - `POST /api/manage/products/batch/status`（按变体批量上下架）
 * - `POST /api/manage/products/batch/product-status`（按商品批量上下架）
 * - `DELETE /api/manage/products/:id`（归档商品全部变体）
 *
 * 核心不变量：
 * 1. 所有状态写入均同步更新 `products.updated_at`，确保按更新时间排序、增量同步与缓存一致；
 * 2. 严格遵守 `D1_MAX_BATCH_SIZE <= 100` 与 `IN <= 90` 参数硬上限；
 * 3. 先刷新 `product_projection`（部分块失败时补刷已提交块），再发布商品缓存失效事件；
 * 4. 尽可能返回真实变更行数（兼容无 `meta.changes` 的轻量 mock）。
 */

import { chunkArray } from '../../lib/db/batch.js';
import { safeWaitUntil } from '../../lib/async/wait-until.js';
import { NotFoundError } from '../../lib/hono/errors.js';
import { ProductProjectionRefreshService } from '../ProductProjectionRefreshService.js';

const SAFE_D1_IN_CHUNK_SIZE = 90;

export function createSafeExecutionCtxAdapter(c, label = 'products/status') {
  let hasCtx = false;
  try {
    hasCtx = Boolean(c?.executionCtx && typeof c.executionCtx.waitUntil === 'function');
  } catch {
    hasCtx = false;
  }
  if (!hasCtx) return null;
  return {
    waitUntil(promise) {
      safeWaitUntil(c, promise, label);
    },
  };
}

export async function findExistingProductIds(db, productIds = []) {
  const existing = [];
  const seen = new Set();
  const uniqueIds = [
    ...new Set((productIds || []).map((id) => String(id || '').trim()).filter(Boolean)),
  ];
  for (const chunk of chunkArray(uniqueIds, SAFE_D1_IN_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => '?').join(',');
    const result = await db
      .prepare(`SELECT id FROM products WHERE id IN (${placeholders})`)
      .bind(...chunk)
      .all();
    for (const row of result?.results || []) {
      if (row?.id && !seen.has(row.id)) {
        seen.add(row.id);
        existing.push(row.id);
      }
    }
  }
  return existing;
}

export async function findProductIdsByVariantIds(db, variantIds = []) {
  const productIds = new Set();
  const ids = [...new Set((variantIds || []).filter(Boolean))];
  for (const chunk of chunkArray(ids, SAFE_D1_IN_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => '?').join(',');
    const result = await db
      .prepare(
        `SELECT DISTINCT product_id FROM product_variants WHERE id IN (${placeholders}) AND product_id IS NOT NULL`
      )
      .bind(...chunk)
      .all();
    for (const row of result?.results || []) {
      if (row?.product_id) productIds.add(row.product_id);
    }
  }
  return [...productIds];
}

async function touchProductsUpdatedAt(db, productIds = [], timestamp = Date.now()) {
  if (!db || typeof db.prepare !== 'function') return;
  const uniqueIds = [...new Set((productIds || []).filter(Boolean))];
  for (const chunk of chunkArray(uniqueIds, SAFE_D1_IN_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => '?').join(',');
    const stmt = db
      .prepare(`UPDATE products SET updated_at = ? WHERE id IN (${placeholders})`)
      .bind(timestamp, ...chunk);
    if (stmt && typeof stmt.run === 'function') {
      await stmt.run();
    }
  }
}

export class ProductStatusService {
  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || Date.now;
  }

  /**
   * 按变体 ID 批量上下架，同步 touch `products.updated_at` 并刷新投影
   */
  async batchUpdateVariantStatus(c, { variantIds = [], status, publishCacheEvent }) {
    const timestamp = this.now();
    const committedVariantIds = [];
    let actualChanged = 0;
    let sawChangesMeta = false;

    try {
      for (const idChunk of chunkArray(variantIds, 100)) {
        const chunkStatements = idChunk.map((variantId) =>
          this.db
            .prepare('UPDATE product_variants SET status = ?, updated_at = ? WHERE id = ?')
            .bind(status, timestamp, variantId)
        );
        const batchResults = await this.db.batch(chunkStatements);
        committedVariantIds.push(...idChunk);
        for (const res of batchResults || []) {
          if (res?.meta?.changes !== undefined) {
            sawChangesMeta = true;
            actualChanged += Number(res.meta.changes || 0);
          }
        }
      }
    } catch (error) {
      if (committedVariantIds.length > 0) {
        try {
          const committedProductIds = await findProductIdsByVariantIds(this.db, committedVariantIds);
          await touchProductsUpdatedAt(this.db, committedProductIds, timestamp);
          await new ProductProjectionRefreshService(this.db).refreshByVariantIds(
            committedVariantIds,
            createSafeExecutionCtxAdapter(c, 'products/batch-status-partial'),
            { strict: false }
          );
          if (committedProductIds.length > 0 && typeof publishCacheEvent === 'function') {
            await publishCacheEvent(c, `product_batch_${status}`, committedProductIds);
          }
        } catch (refreshError) {
          console.error(
            '[ProductStatusService] partial batch variant status projection refresh failed:',
            refreshError
          );
        }
      }
      throw error;
    }

    const productIds = await findProductIdsByVariantIds(this.db, variantIds);
    await touchProductsUpdatedAt(this.db, productIds, timestamp);
    await new ProductProjectionRefreshService(this.db).refreshByVariantIds(
      variantIds,
      createSafeExecutionCtxAdapter(c, 'products/batch-status'),
      { strict: true }
    );

    if (typeof publishCacheEvent === 'function') {
      await publishCacheEvent(c, `product_batch_${status}`, productIds);
    }

    return {
      productIds,
      requestedCount: variantIds.length,
      count: sawChangesMeta ? actualChanged : variantIds.length,
    };
  }

  /**
   * 按商品 ID 批量上下架，单块同步更新变体与 `products.updated_at`（<= 100 语句），刷新投影并发布缓存事件
   */
  async batchUpdateProductStatus(c, { productIds = [], status, publishCacheEvent }) {
    const existingProductIds = await findExistingProductIds(this.db, productIds);
    if (existingProductIds.length === 0) {
      throw new NotFoundError('未找到可操作的商品');
    }

    const timestamp = this.now();
    const committedProductIds = [];
    let actualVariantChanges = 0;
    let sawChangesMeta = false;

    try {
      for (const idChunk of chunkArray(existingProductIds, 50)) {
        const chunkStatements = [];
        for (const productId of idChunk) {
          chunkStatements.push(
            this.db
              .prepare('UPDATE product_variants SET status = ?, updated_at = ? WHERE product_id = ?')
              .bind(status, timestamp, productId),
            this.db.prepare('UPDATE products SET updated_at = ? WHERE id = ?').bind(timestamp, productId)
          );
        }
        const batchResults = await this.db.batch(chunkStatements);
        committedProductIds.push(...idChunk);
        for (let i = 0; i < (batchResults || []).length; i += 2) {
          if (batchResults[i]?.meta?.changes !== undefined) {
            sawChangesMeta = true;
            actualVariantChanges += Number(batchResults[i].meta.changes || 0);
          }
        }
      }
    } catch (error) {
      if (committedProductIds.length > 0) {
        try {
          await new ProductProjectionRefreshService(this.db).refreshByProductIds(
            committedProductIds,
            createSafeExecutionCtxAdapter(c, 'products/batch-product-status-partial'),
            { strict: false }
          );
          if (typeof publishCacheEvent === 'function') {
            await publishCacheEvent(c, `product_batch_${status}`, committedProductIds);
          }
        } catch (refreshError) {
          console.error(
            '[ProductStatusService] partial batch product status projection refresh failed:',
            refreshError
          );
        }
      }
      throw error;
    }

    await new ProductProjectionRefreshService(this.db).refreshByProductIds(
      existingProductIds,
      createSafeExecutionCtxAdapter(c, 'products/batch-product-status'),
      { strict: true }
    );
    if (typeof publishCacheEvent === 'function') {
      await publishCacheEvent(c, `product_batch_${status}`, existingProductIds);
    }

    return {
      existingProductIds,
      count: existingProductIds.length,
      changedVariants: sawChangesMeta ? actualVariantChanges : undefined,
    };
  }

  /**
   * 归档单个商品下全部变体并同步刷新 `products.updated_at`
   */
  async archiveProductVariantsAtomically(productId) {
    const timestamp = this.now();
    const archiveVariantsStmt = this.db
      .prepare("UPDATE product_variants SET status = 'archived', updated_at = ? WHERE product_id = ?")
      .bind(timestamp, productId);
    const touchProductStmt = this.db
      .prepare('UPDATE products SET updated_at = ? WHERE id = ?')
      .bind(timestamp, productId);

    if (typeof this.db.batch === 'function') {
      const results = await this.db.batch([archiveVariantsStmt, touchProductStmt]);
      return {
        changes: Number(results?.[0]?.meta?.changes || 0),
        timestamp,
      };
    }

    const result = await archiveVariantsStmt.run();
    if (touchProductStmt && typeof touchProductStmt.run === 'function') {
      await touchProductStmt.run();
    }
    return {
      changes: Number(result?.meta?.changes || 0),
      timestamp,
    };
  }
}
