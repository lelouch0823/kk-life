import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import {
  ProductCatalogService,
  buildVariantMatchKey,
  mergeIncomingWithExisting,
} from '../../../../../services/ProductCatalogService.js';
import { ProductProjectionRefreshService } from '../../../../../services/ProductProjectionRefreshService.js';
import { CategoryRepository } from '../../../../../repositories/CategoryRepository.js';
import { chunkArray } from '../../../../../lib/db/batch.js';
import { NotFoundError } from '../../../errors.js';
import { scheduleCategoryCacheInvalidation } from './cache-helpers.js';
import { scheduleAuditEvent } from '../../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../../_shared/audit-route-contract.js';
import {
  buildRequestFingerprint,
  publishProductCacheEvent,
  runIdempotentCommand,
} from './idempotency-helpers.js';
import {
  BatchImportProductSchema,
  BatchProductCategorySchema,
  BatchProductStatusSchema,
  BatchVariantStatusSchema,
} from '../../../schemas/product.js';

const app = new Hono();
const PRODUCT_BATCH_IMPORT_COMMAND_TYPE = 'product_batch_import';
const SAFE_D1_IN_CHUNK_SIZE = 90;

function getSafeExecutionCtx(c) {
  let executionCtx = null;
  try {
    executionCtx = c?.executionCtx || null;
  } catch {
    executionCtx = null;
  }
  if (!executionCtx || typeof executionCtx.waitUntil !== 'function') {
    return null;
  }
  return {
    waitUntil(promise) {
      const guarded = Promise.resolve(promise).catch((err) => {
        console.error('[products/batch] background waitUntil task failed:', err);
      });
      try {
        executionCtx.waitUntil(guarded);
      } catch {
        // Ignore missing/closed executionCtx in non-Worker runtimes
      }
    },
  };
}
export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'products',
    action: 'product.batch_import',
    severity: 'high',
    targetType: 'product',
  },
  {
    method: 'POST',
    path: '/status',
    domain: 'products',
    action: 'product.batch_status',
    severity: 'high',
    targetType: 'product',
  },
  {
    method: 'POST',
    path: '/product-status',
    domain: 'products',
    action: 'product.batch_status',
    severity: 'high',
    targetType: 'product',
  },
  {
    method: 'POST',
    path: '/category',
    domain: 'products',
    action: 'product.batch_category',
    severity: 'normal',
    targetType: 'product',
  },
]);

function buildBatchImportRequestFingerprint(body = {}) {
  return buildRequestFingerprint(body);
}

async function findExistingProductIds(db, productIds = []) {
  const existing = [];
  const seen = new Set();
  const uniqueIds = [...new Set((productIds || []).map((id) => String(id || '').trim()).filter(Boolean))];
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

async function findProductIdsByVariantIds(db, variantIds = []) {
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

async function publishBatchImportCacheEvent(c, result, { commandId, correlationId } = {}) {
  if (!result?.success) return;
  await publishProductCacheEvent(
    c,
    'product_batch_imported',
    Array.isArray(result?.productIds) ? result.productIds : [],
    {
      commandId,
      correlationId,
    }
  );
}

/**
 * POST /api/manage/products/batch
 * 批量导入商品
 */
app.post('/', zValidator('json', BatchImportProductSchema), async (c) => {
  const service = new ProductCatalogService(c.env.DB);
  const body = c.req.valid('json');
  const requestFingerprint = buildBatchImportRequestFingerprint(body);
  return runIdempotentCommand(c, {
    commandType: PRODUCT_BATCH_IMPORT_COMMAND_TYPE,
    requestFingerprint,
    mismatchMessage: '同一个幂等键不能提交不同的批量导入请求',
    inFlightMessage: '当前幂等键对应的批量导入命令仍在处理中',
    execute: async () =>
      service.batchImport(c, body, {
        skipCacheInvalidation: true,
      }),
    publish: async ({ responseBody, reservation }) => {
      await publishBatchImportCacheEvent(c, responseBody, {
        commandId: reservation.record?.command_id,
        correlationId: reservation.record?.command_id,
      });
    },
    onSuccess: async (result) => {
      const summary = result?.summary || {};
      scheduleAuditEvent(c, {
        domain: 'products',
        action: 'product.batch_import',
        result: result?.success ? 'success' : 'failure',
        severity: 'high',
        targetType: 'product',
        summary: 'Batch imported products',
        metadata: {
          imported: result?.count ?? 0,
          created: summary.createdProducts ?? 0,
          updated: summary.updatedProducts ?? 0,
          failed: summary.failedProducts ?? 0,
          conflicts: summary.conflicts ?? 0,
        },
      });
    },
  });
});

/**
 * POST /batch/status - 批量变更商品规格状态 (上架/下架)
 * 请求体: { variantIds: string[], status: 'active' | 'archived' }
 */
app.post('/status', zValidator('json', BatchVariantStatusSchema), async (c) => {
  const { env } = c;
  const { variantIds, status } = c.req.valid('json');

  const now = Date.now();

  // 按 <= 100 语句分块更新变体状态，追踪已提交块：后块失败时补刷前块投影防止投影陈旧
  const committedVariantIds = [];
  try {
    for (const idChunk of chunkArray(variantIds, 100)) {
      const chunkStatements = idChunk.map((variantId) =>
        env.DB
          .prepare('UPDATE product_variants SET status = ?, updated_at = ? WHERE id = ?')
          .bind(status, now, variantId)
      );
      await env.DB.batch(chunkStatements);
      committedVariantIds.push(...idChunk);
    }
  } catch (error) {
    if (committedVariantIds.length > 0) {
      try {
        await new ProductProjectionRefreshService(env.DB).refreshByVariantIds(
          committedVariantIds,
          getSafeExecutionCtx(c),
          { strict: false }
        );
        const committedProductIds = await findProductIdsByVariantIds(env.DB, committedVariantIds);
        if (committedProductIds.length > 0) {
          await publishProductCacheEvent(c, `product_batch_${status}`, committedProductIds);
        }
      } catch (refreshError) {
        console.error(
          '[products/batch] partial batch status projection refresh failed:',
          refreshError
        );
      }
    }
    throw error;
  }

  const productIds = await findProductIdsByVariantIds(env.DB, variantIds);
  await new ProductProjectionRefreshService(env.DB).refreshByVariantIds(
    variantIds,
    getSafeExecutionCtx(c),
    { strict: true }
  );

  // 发布缓存事件
  await publishProductCacheEvent(c, `product_batch_${status}`, productIds);

  const actionLabel = status === 'active' ? '上架' : '下架';
  scheduleAuditEvent(c, {
    domain: 'products',
    action: 'product.batch_status',
    result: 'success',
    severity: 'high',
    targetType: 'product',
    summary: `Batch ${actionLabel} ${variantIds.length} variants`,
    metadata: { count: variantIds.length, status },
  });

  return c.json({
    success: true,
    message: `成功${actionLabel} ${variantIds.length} 个商品规格`,
    data: { count: variantIds.length },
  });
});

/**
 * POST /batch/product-status - 按商品维度批量上架/下架
 * 请求体: { productIds: string[], status: 'active' | 'archived' }
 */
app.post('/product-status', zValidator('json', BatchProductStatusSchema), async (c) => {
  const { env } = c;
  const { productIds, status } = c.req.valid('json');
  const existingProductIds = await findExistingProductIds(env.DB, productIds);

  if (existingProductIds.length === 0) {
    throw new NotFoundError('未找到可操作的商品');
  }

  const now = Date.now();
  const committedProductIds = [];

  // 每个商品执行 2 条语句（更新变体状态 + touch 商品时间戳），每块最多 50 个商品确保 <= 100 语句
  try {
    for (const idChunk of chunkArray(existingProductIds, 50)) {
      const chunkStatements = [];
      for (const productId of idChunk) {
        chunkStatements.push(
          env.DB
            .prepare('UPDATE product_variants SET status = ?, updated_at = ? WHERE product_id = ?')
            .bind(status, now, productId),
          env.DB.prepare('UPDATE products SET updated_at = ? WHERE id = ?').bind(now, productId)
        );
      }
      await env.DB.batch(chunkStatements);
      committedProductIds.push(...idChunk);
    }
  } catch (error) {
    if (committedProductIds.length > 0) {
      try {
        await new ProductProjectionRefreshService(env.DB).refreshByProductIds(
          committedProductIds,
          getSafeExecutionCtx(c),
          { strict: false }
        );
        await publishProductCacheEvent(c, `product_batch_${status}`, committedProductIds);
      } catch (refreshError) {
        console.error(
          '[products/batch] partial batch product status projection refresh failed:',
          refreshError
        );
      }
    }
    throw error;
  }

  // 先刷新投影再发布缓存失效事件
  await new ProductProjectionRefreshService(env.DB).refreshByProductIds(
    existingProductIds,
    getSafeExecutionCtx(c),
    { strict: true }
  );
  await publishProductCacheEvent(c, `product_batch_${status}`, existingProductIds);

  const actionLabel = status === 'active' ? '上架' : '下架';
  scheduleAuditEvent(c, {
    domain: 'products',
    action: 'product.batch_status',
    result: 'success',
    severity: 'high',
    targetType: 'product',
    summary: `Batch ${actionLabel} ${existingProductIds.length} products`,
    metadata: {
      count: existingProductIds.length,
      requestedCount: productIds.length,
      status,
      productIds: existingProductIds,
    },
  });

  return c.json({
    success: true,
    message: `成功${actionLabel} ${existingProductIds.length} 个商品`,
    data: { count: existingProductIds.length },
  });
});

/**
 * POST /batch/category - 批量修改或清空商品分类
 * 请求体: { productIds: string[], categoryId: string | null }
 */
app.post('/category', zValidator('json', BatchProductCategorySchema), async (c) => {
  const { env } = c;
  const { productIds, categoryId } = c.req.valid('json');

  let targetCategory = null;
  if (categoryId !== null) {
    const categoryRepo = new CategoryRepository(env.DB);
    targetCategory = await categoryRepo.findById(categoryId);
    if (!targetCategory) {
      throw new NotFoundError('目标分类不存在');
    }
  }

  const existingProductIds = await findExistingProductIds(env.DB, productIds);
  if (existingProductIds.length === 0) {
    throw new NotFoundError('未找到可操作的商品');
  }

  const now = Date.now();
  const targetCategoryName = targetCategory ? targetCategory.name : null;
  const committedProductIds = [];

  // 每个商品执行 2~3 条语句，每块最多 30 个商品确保 <= 90 语句（严格 <= 100）
  try {
    for (const idChunk of chunkArray(existingProductIds, 30)) {
      const chunkStatements = [];
      for (const productId of idChunk) {
        chunkStatements.push(
          env.DB
            .prepare('UPDATE products SET category = ?, updated_at = ? WHERE id = ?')
            .bind(targetCategoryName, now, productId),
          env.DB.prepare('DELETE FROM product_categories WHERE product_id = ?').bind(productId)
        );
        if (targetCategory) {
          chunkStatements.push(
            env.DB
              .prepare(
                'INSERT OR IGNORE INTO product_categories (product_id, category_id) VALUES (?, ?)'
              )
              .bind(productId, targetCategory.id)
          );
        }
      }
      await env.DB.batch(chunkStatements);
      committedProductIds.push(...idChunk);
    }
  } catch (error) {
    if (committedProductIds.length > 0) {
      try {
        await publishProductCacheEvent(c, 'product_updated', committedProductIds);
        await scheduleCategoryCacheInvalidation(c);
      } catch (cacheError) {
        console.error('[products/batch] partial batch category cache invalidation failed:', cacheError);
      }
    }
    throw error;
  }

  await publishProductCacheEvent(c, 'product_updated', existingProductIds);
  await scheduleCategoryCacheInvalidation(c);

  scheduleAuditEvent(c, {
    domain: 'products',
    action: 'product.batch_category',
    result: 'success',
    severity: 'normal',
    targetType: 'product',
    summary: targetCategory
      ? `Batch assigned ${existingProductIds.length} products to category ${targetCategory.name}`
      : `Batch cleared category for ${existingProductIds.length} products`,
    metadata: {
      count: existingProductIds.length,
      requestedCount: productIds.length,
      categoryId: targetCategory?.id || null,
      categoryName: targetCategoryName,
      productIds: existingProductIds,
    },
  });

  return c.json({
    success: true,
    message: targetCategory
      ? `已将 ${existingProductIds.length} 个商品移动至「${targetCategory.name}」`
      : `已清除 ${existingProductIds.length} 个商品的分类`,
    data: {
      count: existingProductIds.length,
      categoryId: targetCategory?.id || null,
      categoryName: targetCategoryName,
    },
  });
});

export { buildVariantMatchKey, mergeIncomingWithExisting };
export default app;
