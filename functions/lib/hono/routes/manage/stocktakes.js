/**
 * 库存盘点 API (Stocktakes)
 * ==========================
 *
 * 支持盘点单的创建、查询、明细更新、库存调整和取消（INV-06）。
 * 所有领域编排委托至 `StocktakeService`，`POST /:id/adjust` 强制接入
 * `runIdempotentCommand({ requireIdempotencyKey: true })` 并确保全表面缓存失效。
 *
 * @module routes/manage/stocktakes
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { StocktakeService } from '../../../../services/StocktakeService.js';
import { runOutboxPoller } from '../../../../api/cron/outbox.js';
import { safeWaitUntil } from '../../../../lib/async/wait-until.js';
import { NotFoundError, BadRequestError } from '../../errors.js';
import { requirePermission } from '../../middleware/auth.js';
import { parsePagination, requireEntity } from '../../_shared/route-helpers.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { bumpCacheGeneration, CACHE_SCOPES } from '../../_shared/cache-generation.js';
import {
  buildRequestFingerprint,
  getCommandScopeKey,
  runIdempotentCommand,
} from '../_shared/command-idempotency.js';
import {
  CreateStocktakeSchema,
  UpdateStocktakeSchema,
  UpdateItemsSchema,
} from '../../schemas/stocktake.js';

const STOCKTAKE_AFFECTED_CACHE_SCOPES = [
  CACHE_SCOPES.MANAGE_STOCKTAKES,
  CACHE_SCOPES.MANAGE_INVENTORY_DASHBOARD,
  CACHE_SCOPES.MANAGE_GOODS_OVERVIEW,
  CACHE_SCOPES.MANAGE_PURCHASE_ORDERS,
  CACHE_SCOPES.MANAGE_PRODUCTS,
  CACHE_SCOPES.SALES_PRODUCTS,
];

function scheduleStocktakeOutboxPoller(c, stocktakeId, label = 'stocktake:outbox') {
  safeWaitUntil(
    c,
    () =>
      runOutboxPoller({
        env: c.env,
        requestUrl: c.req.url,
        workerId: `stocktake_adjusted:${stocktakeId}`,
      }),
    label
  );
}

async function invalidateStocktakeSurfaces(c, stocktakeId) {
  await bumpCacheGeneration(c.env, STOCKTAKE_AFFECTED_CACHE_SCOPES);
  scheduleStocktakeOutboxPoller(c, stocktakeId, 'stocktake:adjust:outbox');
}

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'inventory',
    action: 'stocktake.create',
    severity: 'normal',
    targetType: 'stocktake',
  },
  {
    method: 'PATCH',
    path: '/:id',
    domain: 'inventory',
    action: 'stocktake.update',
    severity: 'normal',
    targetType: 'stocktake',
  },
  {
    method: 'POST',
    path: '/:id/items',
    domain: 'inventory',
    action: 'stocktake.items.update',
    severity: 'normal',
    targetType: 'stocktake',
  },
  {
    method: 'POST',
    path: '/:id/adjust',
    domain: 'inventory',
    action: 'stocktake.adjust',
    severity: 'high',
    targetType: 'stocktake',
    highRisk: true,
  },
  {
    method: 'POST',
    path: '/:id/cancel',
    domain: 'inventory',
    action: 'stocktake.cancel',
    severity: 'normal',
    targetType: 'stocktake',
  },
]);

const app = new Hono();
app.use('*', requirePermission('products:manage'));

// ─── 盘点单列表 ───────────────────────────────────────────

/**
 * GET / - 盘点单列表
 */
app.get('/', async (c) => {
  const { env } = c;
  const status = c.req.query('status');
  const { page, limit } = parsePagination(c, { page: 1, limit: 20 });

  const service = new StocktakeService(env.DB);
  const result = await service.list({ status, page, limit });
  // 全量概览统计：前端概览卡片基于该聚合，而非当前页数据
  const summary = await service.summary();

  return c.json({
    success: true,
    data: result.items,
    summary,
    pagination: { page, limit, total: result.total, totalPages: Math.ceil(result.total / limit) },
  });
});

// ─── 创建盘点单 ───────────────────────────────────────────

/**
 * POST / - 创建盘点单（自动从当前库存填充明细，支持范围筛选与多块锁隔离）
 */
app.post('/', zValidator('json', CreateStocktakeSchema), async (c) => {
  const { env } = c;
  const body = c.req.valid('json');

  const service = new StocktakeService(env.DB);
  const stocktake = await service.create({
    notes: body.notes,
    category: body.category,
    productIds: body.productIds,
    variantIds: body.variantIds,
    createdBy: c.get('user')?.id || c.get('user')?.sub || null,
  });

  await bumpCacheGeneration(env, [CACHE_SCOPES.MANAGE_STOCKTAKES]);

  scheduleAuditEvent(c, {
    domain: 'inventory',
    action: 'stocktake.create',
    result: 'success',
    severity: 'normal',
    targetType: 'stocktake',
    targetId: stocktake.id,
    target_label: stocktake.id,
    summary: `Created stocktake ${stocktake.id} (${stocktake.itemCount} items)`,
    after: {
      itemCount: stocktake.itemCount,
      category: body.category || null,
    },
  });

  return c.json({ success: true, data: stocktake }, 201);
});

// ─── 盘点单详情 ───────────────────────────────────────────

/**
 * GET /:id - 盘点单详情（含明细）
 */
app.get('/:id', async (c) => {
  const { env } = c;
  const id = c.req.param('id');

  const service = new StocktakeService(env.DB);
  const stocktake = await requireEntity(
    service.findById(id),
    () => new NotFoundError('盘点单不存在')
  );

  return c.json({ success: true, data: stocktake });
});

// ─── 更新盘点单 ───────────────────────────────────────────

/**
 * PATCH /:id - 更新盘点单（备注）
 */
app.patch('/:id', zValidator('json', UpdateStocktakeSchema), async (c) => {
  const { env } = c;
  const id = c.req.param('id');
  const body = c.req.valid('json');

  const service = new StocktakeService(env.DB);
  await requireEntity(service.findById(id), () => new NotFoundError('盘点单不存在'));

  const updated = await service.update(id, { notes: body.notes });
  if (!updated) throw new BadRequestError('更新失败');

  await bumpCacheGeneration(env, [CACHE_SCOPES.MANAGE_STOCKTAKES]);

  scheduleAuditEvent(c, {
    domain: 'inventory',
    action: 'stocktake.update',
    result: 'success',
    severity: 'normal',
    targetType: 'stocktake',
    targetId: id,
    target_label: id,
    summary: `Updated stocktake ${id}`,
  });

  return c.json({ success: true });
});

// ─── 更新盘点明细 ─────────────────────────────────────────

/**
 * POST /:id/items - 更新实际盘点数量（自动记录 counted_at 水位）
 */
app.post('/:id/items', zValidator('json', UpdateItemsSchema), async (c) => {
  const { env } = c;
  const id = c.req.param('id');
  const body = c.req.valid('json');

  const service = new StocktakeService(env.DB);
  await requireEntity(service.findById(id), () => new NotFoundError('盘点单不存在'));

  const count = await service.updateItems(id, body.items);
  await bumpCacheGeneration(env, [CACHE_SCOPES.MANAGE_STOCKTAKES]);

  scheduleAuditEvent(c, {
    domain: 'inventory',
    action: 'stocktake.items.update',
    result: 'success',
    severity: 'normal',
    targetType: 'stocktake',
    targetId: id,
    target_label: id,
    summary: `Updated ${count} items on stocktake ${id}`,
    after: { updatedCount: count },
  });

  return c.json({ success: true, data: { updatedCount: count } });
});

// ─── 执行库存调整 ─────────────────────────────────────────

/**
 * POST /:id/adjust - 根据盘点差异调整库存（幂等保护 + 事务性 Outbox + 全表面缓存失效）
 */
app.post('/:id/adjust', async (c) => {
  const { env } = c;
  const id = c.req.param('id');
  const adjustedBy = c.get('user')?.id || c.get('user')?.sub || null;

  return runIdempotentCommand(c, {
    commandType: 'stocktake_adjust',
    scopeKey: `${getCommandScopeKey(c, 'stocktake_adjust')}:${id}`,
    requestFingerprint: buildRequestFingerprint({ stocktakeId: id }),
    mismatchMessage: '同一个幂等键不能提交不同的盘点调整请求',
    inFlightMessage: '盘点调整正在执行中，请稍后重试',
    requireIdempotencyKey: true,
    // 允许部分提交遇并发基线漂移（ConflictError）后释放预留，方便客户端直接续跑剩余项；
    // 一旦全部提交进入 committed 终态，同键重试自动精准回放。
    deleteReservationOnFailure: true,
    execute: async ({ reservation }) => {
      const service = new StocktakeService(env.DB);
      await requireEntity(service.findById(id), () => new NotFoundError('盘点单不存在'));

      try {
        const result = await service.adjustInventory(id, {
          adjustedBy,
          commandId: reservation?.record?.command_id || null,
          correlationId: c.get('traceId') || reservation?.record?.command_id || null,
        });
        return { success: true, data: result };
      } catch (error) {
        if (Array.isArray(error?.appliedVariantIds) && error.appliedVariantIds.length > 0) {
          try {
            await invalidateStocktakeSurfaces(c, id);
          } catch (cacheError) {
            console.error(
              '[stocktakes/adjust] Failed to invalidate cache after partial commit:',
              cacheError
            );
          }
        }
        throw error;
      }
    },
    onSuccess: async (responseBody) => {
      const result = responseBody?.data || {};
      try {
        await invalidateStocktakeSurfaces(c, id);
      } catch (cacheError) {
        console.error('[stocktakes/adjust] Failed to invalidate stocktake caches:', cacheError);
      }

      scheduleAuditEvent(c, {
        domain: 'inventory',
        action: 'stocktake.adjust',
        result: 'success',
        severity: 'high',
        targetType: 'stocktake',
        targetId: id,
        target_label: id,
        summary: `Adjusted inventory for stocktake ${id} (${result.adjustedCount ?? 0} items, delta ${result.totalDelta ?? 0})`,
        after: result,
      });
    },
  });
});

// ─── 取消盘点单 ───────────────────────────────────────────

/**
 * POST /:id/cancel - 取消盘点单
 */
app.post('/:id/cancel', async (c) => {
  const { env } = c;
  const id = c.req.param('id');

  const service = new StocktakeService(env.DB);
  await requireEntity(service.findById(id), () => new NotFoundError('盘点单不存在'));

  await service.cancel(id);
  await bumpCacheGeneration(env, [CACHE_SCOPES.MANAGE_STOCKTAKES]);

  scheduleAuditEvent(c, {
    domain: 'inventory',
    action: 'stocktake.cancel',
    result: 'success',
    severity: 'normal',
    targetType: 'stocktake',
    targetId: id,
    target_label: id,
    summary: `Cancelled stocktake ${id}`,
  });

  return c.json({ success: true });
});

export default app;
