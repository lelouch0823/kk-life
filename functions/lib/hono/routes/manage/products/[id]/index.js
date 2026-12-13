import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { ProductRepository } from '../../../../../../repositories/ProductRepository.js';
import { ProductVariantRepository } from '../../../../../../repositories/ProductVariantRepository.js';
import { ProductDimensionRepository } from '../../../../../../repositories/ProductDimensionRepository.js';
import { VariantAuditRepository } from '../../../../../../repositories/VariantAuditRepository.js';
import { PriceRuleRepository } from '../../../../../../repositories/PriceRuleRepository.js';
import { VariantUpstreamCodeRepository } from '../../../../../../repositories/VariantUpstreamCodeRepository.js';
import { chunkArray } from '../../../../../../lib/db/batch.js';
import { scheduleAuditEvent } from '../../../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../../../_shared/audit-route-contract.js';
import { NotFoundError, BadRequestError, ConflictError } from '../../../../errors.js';
import { requirePermission } from '../../../../middleware/auth.js';
import { buildNoneDataScope, resolveDataScope } from '../../../../_shared/data-scope.js';
import { ProductCatalogService } from '../../../../../../services/ProductCatalogService.js';
import {
  ProductStatusService,
  createSafeExecutionCtxAdapter,
} from '../../../../../../services/product-catalog/ProductStatusService.js';
import { loadVariantReplenishmentMap } from '../../../_shared/variant-replenishment.js';
import {
  buildRequestFingerprint,
  publishProductCacheEvent,
  reserveProductCommand,
  runIdempotentCommand,
} from '../idempotency-helpers.js';
import {
  cleanupReservedCommand,
  resolveReservationOwnership,
} from '../../../../../../services/order-procurement-shared.js';
import { UpdateProductSchema, UpdateProductStatusSchema } from '../../../../schemas/product.js';
import dimensionsApp from './dimensions.js';
import variantImagesApp from './variant-images.js';
import priceRulesApp from './price-rules.js';

const app = new Hono();
const PRODUCT_ARCHIVE_COMMAND_TYPE = 'product_archive';
const PRODUCT_UPDATE_COMMAND_TYPE = 'product_update';
const PRODUCT_REPLACE_COMMAND_TYPE = 'product_replace';
const VARIANT_IMAGES_CHUNK_SIZE = 90;

async function loadVariantImagesMap(db, variantIds = []) {
  const normalizedIds = [...new Set((variantIds || []).filter(Boolean))];
  const map = new Map();
  if (normalizedIds.length === 0) return map;

  for (const idChunk of chunkArray(normalizedIds, VARIANT_IMAGES_CHUNK_SIZE)) {
    const placeholders = idChunk.map(() => '?').join(',');
    const { results } = await db
      .prepare(
        `SELECT vi.*
         FROM variant_images vi
         JOIN files f ON f.id = vi.image_id AND COALESCE(f.is_deleted, 0) = 0
         WHERE vi.variant_id IN (${placeholders})
         ORDER BY vi.is_primary DESC, vi.sort_order ASC, vi.created_at ASC`
      )
      .bind(...idChunk)
      .all();
    for (const row of results || []) {
      const variantId = row?.variant_id;
      if (!variantId) continue;
      if (!map.has(variantId)) map.set(variantId, []);
      map.get(variantId).push(row);
    }
  }

  return map;
}

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'PATCH',
    path: '/:id',
    domain: 'products',
    action: 'product.update',
    severity: 'high',
    targetType: 'product',
  },
  {
    method: 'PATCH',
    path: '/:id/status',
    domain: 'products',
    action: 'product.status.update',
    severity: 'high',
    targetType: 'product',
  },
  {
    method: 'PUT',
    path: '/:id',
    domain: 'products',
    action: 'product.replace',
    severity: 'high',
    targetType: 'product',
  },
  {
    method: 'DELETE',
    path: '/:id',
    domain: 'products',
    action: 'product.archive',
    severity: 'critical',
    targetType: 'product',
  },
]);

const PRODUCT_COST_SENSITIVE_FIELDS = new Set([
  'cost_price',
  'costPrice',
  'min_cost_price',
  'minCostPrice',
  'unit_cost',
  'unitCost',
  'purchase_price',
  'purchasePrice',
  'suggested_purchase_price',
  'suggestedPurchasePrice',
]);

function resolveProductDataScope(c) {
  const existing = typeof c?.get === 'function' ? c.get('dataScope') : null;
  if (existing) return existing;
  const user = typeof c?.get === 'function' ? c.get('user') : null;
  if (
    user &&
    (user.role || user.type || Array.isArray(user.assignments) || Array.isArray(user.permissions))
  ) {
    return resolveDataScope(user);
  }
  return buildNoneDataScope();
}

function stripProductCostFields(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripProductCostFields(item, depth + 1));
  }
  const output = {};
  for (const [key, entry] of Object.entries(value)) {
    if (PRODUCT_COST_SENSITIVE_FIELDS.has(key)) continue;
    output[key] = stripProductCostFields(entry, depth + 1);
  }
  return output;
}

function maskProductPayloadForScope(c, payload) {
  const canViewCost = Boolean(resolveProductDataScope(c)?.canViewCost);
  return canViewCost ? payload : stripProductCostFields(payload);
}

const ensureProductExists = async (productRepo, productId) => {
  const product = await productRepo.findById(productId);
  if (!product) {
    throw new NotFoundError('Product not found');
  }
  return product;
};

function buildProductArchiveRequestFingerprint(productId) {
  return buildRequestFingerprint({
    productId: String(productId || '').trim(),
  });
}

function buildProductMutationRequestFingerprint(scope = {}) {
  return buildRequestFingerprint(scope);
}

async function publishProductArchivedCacheEvent(c, productId, { commandId, correlationId } = {}) {
  await publishProductCacheEvent(c, 'product_archived', [productId], { commandId, correlationId });
}

async function refreshProductProjectionStrict(c, productId) {
  const { ProductProjectionRefreshService } =
    await import('../../../../../../services/ProductProjectionRefreshService.js');
  const refreshService = new ProductProjectionRefreshService(c.env.DB);
  await refreshService.refreshByProductId(
    productId,
    createSafeExecutionCtxAdapter(c, 'products/:id'),
    { strict: true }
  );
}

function buildProductArchiveStoredResponse({
  productId,
  response,
  variantAuditEvents = [],
  variantAuditPersisted = false,
}) {
  return {
    productId,
    response,
    variantAuditEvents,
    variantAuditPersisted: Boolean(variantAuditPersisted),
  };
}

function normalizeProductArchiveStoredResponse(storedResponse, productId) {
  if (!storedResponse) return null;
  if (storedResponse?.response) {
    return {
      productId: storedResponse.productId || productId,
      response: storedResponse.response,
      variantAuditEvents: Array.isArray(storedResponse.variantAuditEvents)
        ? storedResponse.variantAuditEvents
        : [],
      variantAuditPersisted: Boolean(storedResponse.variantAuditPersisted),
    };
  }

  return {
    productId,
    response: storedResponse,
    variantAuditEvents: [],
    variantAuditPersisted: true,
  };
}

function getProductArchivePublicResponse(storedResponse) {
  return storedResponse?.response || storedResponse;
}

async function reserveProductArchiveCommand(c, { requestFingerprint }) {
  return reserveProductCommand(c, {
    commandType: PRODUCT_ARCHIVE_COMMAND_TYPE,
    requestFingerprint,
    mismatchMessage: '同一个幂等键不能提交不同的商品归档请求',
    inFlightMessage: '当前幂等键对应的商品归档命令仍在处理中',
  });
}

/**
 * GET /:id - 获取商品详情
 */
app.get('/:id', requirePermission('products:read'), async (c) => {
  const { env } = c;
  const id = c.req.param('id');
  const repo = new ProductRepository(env.DB);
  const product = await ensureProductExists(repo, id);

  const variantRepo = new ProductVariantRepository(env.DB);
  const dimensionRepo = new ProductDimensionRepository(env.DB);
  const priceRuleRepo = new PriceRuleRepository(env.DB);
  const upstreamCodeRepo = new VariantUpstreamCodeRepository(env.DB);
  const variants = await variantRepo.findByProductId(id);
  const variantIds = variants.map((variant) => variant.id);
  const [replenishmentMap, variantImagesMap, dimensions, dimensionMap, priceRulesMap, upstreamCodesMap] =
    await Promise.all([
      loadVariantReplenishmentMap(env.DB, variantIds),
      loadVariantImagesMap(env.DB, variantIds),
      dimensionRepo.listByProduct(id),
      dimensionRepo.getDimensionMap(id),
      priceRuleRepo.findByProductId(id),
      upstreamCodeRepo.listByVariantIds(variantIds, { includeArchived: true }),
    ]);
  product.variants = variants.map((variant) => {
    const images = variantImagesMap.get(variant.id) || [];
    const primary = images.find((img) => Number(img.is_primary) === 1) || images[0] || null;
    const replenishment = replenishmentMap.get(variant.id) || {
      replenishment_quantity: 0,
      replenishment_po_count: 0,
    };
    const priceRules = priceRulesMap.get(variant.id) || [];
    const upstreamCodes = upstreamCodesMap.get(variant.id) || [];
    return {
      ...variant,
      images,
      primaryImage: primary?.image_id || variant.image_id || null,
      replenishment_quantity: replenishment.replenishment_quantity,
      replenishment_po_count: replenishment.replenishment_po_count,
      price_rules: priceRules,
      upstream_codes: upstreamCodes,
    };
  });
  product.dimensions = dimensions;
  product.dimension_map = dimensionMap;

  return c.json({ success: true, data: maskProductPayloadForScope(c, product) });
});

/**
 * PATCH /:id/status - 更新商品状态（生命周期管理）
 */
app.patch(
  '/:id/status',
  requirePermission('products:manage'),
  zValidator('json', UpdateProductStatusSchema),
  async (c) => {
  const { env } = c;
  const id = c.req.param('id');
  const body = c.req.valid('json');
  const { status } = body;

  const repo = new ProductRepository(env.DB);
  const product = await ensureProductExists(repo, id);

  const previousStatus = product.status;
  if (previousStatus === status) {
    return c.json({ success: true, message: 'Status unchanged', data: { id, status } });
  }

  const result = await repo.updateStatus(id, status);
  if (!result.success) {
    throw new BadRequestError(result.error || 'Status update failed');
  }
  await refreshProductProjectionStrict(c, id);
  await publishProductCacheEvent(c, 'product_updated', [id]);

  scheduleAuditEvent(c, {
    domain: 'products',
    action: 'product.status.update',
    result: 'success',
    severity: 'high',
    targetType: 'product',
    targetId: id,
    target_label: product.name || id,
    summary: `Product status changed: ${previousStatus} -> ${status}`,
    metadata: { previousStatus, newStatus: status, productName: product.name },
  });

  return c.json({ success: true, message: 'Status updated', data: { id, status, previousStatus } });
});

/**
 * PATCH /:id - 更新商品 (Partial Update)
 */
app.patch(
  '/:id',
  requirePermission('products:manage'),
  zValidator('json', UpdateProductSchema),
  async (c) => {
  const id = c.req.param('id');
  const body = c.req.valid('json');
  const service = new ProductCatalogService(c.env.DB);
  const requestFingerprint = buildProductMutationRequestFingerprint({
    productId: id,
    body,
    fullReplace: false,
  });

  return runIdempotentCommand(c, {
    commandType: PRODUCT_UPDATE_COMMAND_TYPE,
    requestFingerprint,
    mismatchMessage: '同一个幂等键不能提交不同的商品更新请求',
    inFlightMessage: '当前幂等键对应的商品更新命令仍在处理中',
    execute: async ({ reservation }) => {
      const result = await service.patchProduct(c, id, body, {
        skipCacheInvalidation: true,
        cacheEventCommandId: reservation.record?.command_id,
        cacheEventCorrelationId: reservation.record?.command_id,
      });
      return {
        success: true,
        message: 'Product updated',
        changes: result.changes,
        variantSync: result.variantSync,
        dimensionsUpdated: result.dimensionsUpdated,
      };
    },
    publish: async ({ responseBody, reservation }) => {
      if (
        Number(responseBody?.changes || 0) > 0 ||
        responseBody?.variantSync ||
        responseBody?.dimensionsUpdated
      ) {
        await publishProductCacheEvent(c, 'product_updated', [id], {
          commandId: reservation.record?.command_id,
          correlationId: reservation.record?.command_id,
        });
      }
    },
    onSuccess: async (responseBody) => {
      scheduleAuditEvent(c, {
        domain: 'products',
        action: 'product.update',
        result: 'success',
        severity: 'high',
        targetType: 'product',
        targetId: id,
        target_label: id,
        summary: `Updated product ${id}`,
        metadata: {
          changeCount: Number.isFinite(Number(responseBody?.changes))
            ? Number(responseBody.changes)
            : undefined,
        },
      });
    },
  });
});

/**
 * PUT /:id - 更新商品 (Full Update)
 */
app.put(
  '/:id',
  requirePermission('products:manage'),
  zValidator('json', UpdateProductSchema),
  async (c) => {
  const id = c.req.param('id');
  const body = c.req.valid('json');
  const service = new ProductCatalogService(c.env.DB);
  const requestFingerprint = buildProductMutationRequestFingerprint({
    productId: id,
    body,
    fullReplace: true,
  });

  return runIdempotentCommand(c, {
    commandType: PRODUCT_REPLACE_COMMAND_TYPE,
    requestFingerprint,
    mismatchMessage: '同一个幂等键不能提交不同的商品替换请求',
    inFlightMessage: '当前幂等键对应的商品替换命令仍在处理中',
    execute: async ({ reservation }) => {
      const result = await service.putProduct(c, id, body, {
        skipCacheInvalidation: true,
        cacheEventCommandId: reservation.record?.command_id,
        cacheEventCorrelationId: reservation.record?.command_id,
      });
      return {
        success: true,
        message: 'Product updated',
        changes: result.changes,
        variantSync: result.variantSync,
        dimensionsUpdated: result.dimensionsUpdated,
      };
    },
    publish: async ({ responseBody, reservation }) => {
      if (
        Number(responseBody?.changes || 0) > 0 ||
        responseBody?.variantSync ||
        responseBody?.dimensionsUpdated
      ) {
        await publishProductCacheEvent(c, 'product_replaced', [id], {
          commandId: reservation.record?.command_id,
          correlationId: reservation.record?.command_id,
        });
      }
    },
    onSuccess: async (responseBody) => {
      scheduleAuditEvent(c, {
        domain: 'products',
        action: 'product.replace',
        result: 'success',
        severity: 'high',
        targetType: 'product',
        targetId: id,
        target_label: id,
        summary: `Replaced product ${id}`,
        metadata: {
          changeCount: Number.isFinite(Number(responseBody?.changes))
            ? Number(responseBody.changes)
            : undefined,
        },
      });
    },
  });
});

/**
 * DELETE /:id - 删除商品 (Soft delete)
 */
app.delete('/:id', requirePermission('products:manage'), async (c) => {
  const { env } = c;
  const id = c.req.param('id');
  const requestFingerprint = buildProductArchiveRequestFingerprint(id);
  const { replay, resume, failedReplay, reservation, commandIdempotencyRepo } =
    await reserveProductArchiveCommand(c, { requestFingerprint });

  if (replay) {
    return c.json(getProductArchivePublicResponse(replay));
  }

  if (failedReplay) {
    return c.json(
      {
        success: false,
        error: failedReplay.message || '命令执行失败',
      },
      Number(failedReplay.statusCode) || 500
    );
  }

  const repo = new ProductRepository(env.DB);
  const auditRepo = new VariantAuditRepository(env.DB);
  const variantRepo = new ProductVariantRepository(env.DB);
  const ownsReservation = resolveReservationOwnership(reservation);
  const resumedState = resume ? normalizeProductArchiveStoredResponse(resume, id) : null;
  let archiveState = null;
  let committed = false;

  const assertFinalized = (finalizeResult) => {
    if (
      finalizeResult?.meta &&
      finalizeResult.meta.changes !== undefined &&
      Number(finalizeResult.meta.changes) !== 1
    ) {
      throw new ConflictError('当前幂等键对应的商品归档命令状态已变更，请重试');
    }
  };

  try {
    await ensureProductExists(repo, id);

    if (resumedState) {
      if (
        !resumedState?.variantAuditPersisted &&
        Array.isArray(resumedState?.variantAuditEvents) &&
        resumedState.variantAuditEvents.length > 0
      ) {
        await auditRepo.createBatch(resumedState.variantAuditEvents);
        resumedState.variantAuditPersisted = true;
      }
      await refreshProductProjectionStrict(c, resumedState?.productId || id);
      await publishProductArchivedCacheEvent(c, resumedState?.productId || id, {
        commandId: reservation.record?.command_id,
        correlationId: reservation.record?.command_id,
      });
      const finalizeResult = await commandIdempotencyRepo
        .buildFinalizeStatement(reservation.record?.command_id, resumedState)
        .run();
      assertFinalized(finalizeResult);
      committed = true;

      scheduleAuditEvent(c, {
        domain: 'products',
        action: 'product.archive',
        result: 'success',
        severity: 'critical',
        targetType: 'product',
        targetId: id,
        target_label: id,
        summary: `Archived product ${id}`,
        metadata: {
          variantCount: Array.isArray(resumedState?.variantAuditEvents)
            ? resumedState.variantAuditEvents.length
            : 0,
        },
      });
      return c.json(getProductArchivePublicResponse(resumedState));
    }

    const beforeVariants = await variantRepo.findByProductId(id);
    const statusService = new ProductStatusService(env.DB);
    const { changes: changedRows } = await statusService.archiveProductVariantsAtomically(id);
    const hadVariants = Array.isArray(beforeVariants) && beforeVariants.length > 0;
    const success = changedRows > 0 || !hadVariants;

    if (!success) {
      throw new BadRequestError('Delete failed');
    }

    const events = (beforeVariants || []).map((variant) => ({
      variant_id: variant.id,
      product_id: id,
      action: 'variant_archived',
      changes: { before: { status: variant.status || 'active' }, after: { status: 'archived' } },
    }));
    archiveState = buildProductArchiveStoredResponse({
      productId: id,
      response: { success: true, message: 'Product variants archived' },
      variantAuditEvents: events,
      variantAuditPersisted: false,
    });

    if (events.length > 0) {
      await auditRepo.createBatch(events);
      archiveState.variantAuditPersisted = true;
    }

    // 刷新商品投影表，确保归档状态立即生效
    await refreshProductProjectionStrict(c, id);

    await publishProductArchivedCacheEvent(c, id, {
      commandId: reservation.record?.command_id,
      correlationId: reservation.record?.command_id,
    });
    const finalizeResult = await commandIdempotencyRepo
      .buildFinalizeStatement(reservation.record?.command_id, archiveState)
      .run();
    assertFinalized(finalizeResult);
    committed = true;

    scheduleAuditEvent(c, {
      domain: 'products',
      action: 'product.archive',
      result: 'success',
      severity: 'critical',
      targetType: 'product',
      targetId: id,
      target_label: id,
      summary: `Archived product ${id}`,
      metadata: { variantCount: events.length },
    });
    return c.json(archiveState.response);
  } catch (error) {
    if (committed) {
      console.error('Product archive post-commit side effect failed:', error);
      return c.json(
        getProductArchivePublicResponse(archiveState || resumedState) || {
          success: true,
          message: 'Product variants archived',
        }
      );
    }

    const stateToPersistFailed = archiveState || resumedState;
    if (stateToPersistFailed) {
      try {
        await commandIdempotencyRepo
          .buildFinalizeStatement(reservation.record?.command_id, stateToPersistFailed, 'failed')
          .run();
      } catch (finalizeError) {
        console.error('Product archive idempotency finalize failed:', finalizeError);
      }
    } else {
      await cleanupReservedCommand({
        commandIdempotencyRepo,
        db: c.env.DB,
        ownsReservation,
        commandId: reservation.record?.command_id,
      });
    }
    throw error;
  }
});

// 子路由（dimensions / variant-images / price-rules）统一 Fail-Closed 强制 products:manage
app.use('/:id/*', requirePermission('products:manage'));
app.route('/', dimensionsApp);
app.route('/', variantImagesApp);
app.route('/', priceRulesApp);

export default app;
