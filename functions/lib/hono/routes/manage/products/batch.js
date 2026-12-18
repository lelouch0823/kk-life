import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import {
  ProductCatalogService,
  buildVariantMatchKey,
  mergeIncomingWithExisting,
} from '../../../../../services/ProductCatalogService.js';
import {
  ProductStatusService,
  findExistingProductIds,
} from '../../../../../services/product-catalog/ProductStatusService.js';
import { CategoryRepository } from '../../../../../repositories/CategoryRepository.js';
import { ProductProjectionRefreshService } from '../../../../../services/ProductProjectionRefreshService.js';
import { chunkArray } from '../../../../../lib/db/batch.js';
import { NotFoundError } from '../../../errors.js';
import { scheduleCategoryCacheInvalidation } from '../../../../../services/_shared/cache-invalidation.js';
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

  const statusService = new ProductStatusService(env.DB);
  const { count } = await statusService.batchUpdateVariantStatus(c, {
    variantIds,
    status,
    publishCacheEvent: publishProductCacheEvent,
  });

  const actionLabel = status === 'active' ? '上架' : '下架';
  scheduleAuditEvent(c, {
    domain: 'products',
    action: 'product.batch_status',
    result: 'success',
    severity: 'high',
    targetType: 'product',
    summary: `Batch ${actionLabel} ${count} variants`,
    metadata: { count, requestedCount: variantIds.length, status },
  });

  return c.json({
    success: true,
    message: `成功${actionLabel} ${count} 个商品规格`,
    data: { count },
  });
});

/**
 * POST /batch/product-status - 按商品维度批量上架/下架
 * 请求体: { productIds: string[], status: 'active' | 'archived' }
 */
app.post('/product-status', zValidator('json', BatchProductStatusSchema), async (c) => {
  const { env } = c;
  const { productIds, status } = c.req.valid('json');

  const statusService = new ProductStatusService(env.DB);
  const { existingProductIds, count } = await statusService.batchUpdateProductStatus(c, {
    productIds,
    status,
    publishCacheEvent: publishProductCacheEvent,
  });

  const actionLabel = status === 'active' ? '上架' : '下架';
  scheduleAuditEvent(c, {
    domain: 'products',
    action: 'product.batch_status',
    result: 'success',
    severity: 'high',
    targetType: 'product',
    summary: `Batch ${actionLabel} ${count} products`,
    metadata: {
      count,
      requestedCount: productIds.length,
      status,
      productIds: existingProductIds,
    },
  });

  return c.json({
    success: true,
    message: `成功${actionLabel} ${count} 个商品`,
    data: { count },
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

  let executionCtx = null;
  try {
    executionCtx = c.executionCtx;
  } catch {
    executionCtx = null;
  }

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
        await new ProductProjectionRefreshService(env.DB).refreshByProductIds(
          committedProductIds,
          executionCtx
        );
        await publishProductCacheEvent(c, 'product_updated', committedProductIds);
        await scheduleCategoryCacheInvalidation(c);
      } catch (cacheError) {
        console.error('[products/batch] partial batch category cache invalidation failed:', cacheError);
      }
    }
    throw error;
  }

  await new ProductProjectionRefreshService(env.DB).refreshByProductIds(
    existingProductIds,
    executionCtx
  );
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
