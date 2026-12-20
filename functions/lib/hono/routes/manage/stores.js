import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { StoreRepository } from '../../../../repositories/StoreRepository.js';
import { StoreInventoryService } from '../../../../services/StoreInventoryService.js';
import { NotFoundError } from '../../errors.js';
import { parsePagination } from '../../_shared/route-helpers.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../../../../api/utils/like.js';
import {
  assertStoreInScope,
  resolveDataScope,
} from '../../_shared/data-scope.js';
import { requirePermission } from '../../middleware/auth.js';
import { scheduleCacheScopeInvalidation } from '../../middleware/cache.js';
import { bumpCacheGeneration, CACHE_SCOPES } from '../../_shared/cache-generation.js';
import {
  buildRequestFingerprint,
  getCommandScopeKey,
  runIdempotentCommand,
} from '../_shared/command-idempotency.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import {
  CreateStoreSchema,
  UpdateStoreSchema,
  AdjustStoreInventorySchema,
  UpdateCrossStoreVisibilitySchema,
} from '../../schemas/store.js';

const app = new Hono();

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'stores',
    action: 'store.create',
    severity: 'high',
    targetType: 'store',
  },
  {
    method: 'PUT',
    path: '/inventory/policy',
    domain: 'stores',
    action: 'store.inventory_policy.update',
    severity: 'high',
    targetType: 'setting',
  },
  {
    method: 'POST',
    path: '/:id/inventory',
    domain: 'stores',
    action: 'store.inventory.adjust',
    severity: 'high',
    targetType: 'store_inventory',
  },
  {
    method: 'PUT',
    path: '/:id',
    domain: 'stores',
    action: 'store.update',
    severity: 'high',
    targetType: 'store',
  },
  {
    method: 'PATCH',
    path: '/:id',
    domain: 'stores',
    action: 'store.update',
    severity: 'high',
    targetType: 'store',
  },
  {
    method: 'DELETE',
    path: '/:id',
    domain: 'stores',
    action: 'store.delete',
    severity: 'critical',
    targetType: 'store',
  },
]);

app.use('*', requirePermission('stores:read'));

function getScope(c) {
  return c.get('dataScope') || resolveDataScope(c.get('user'));
}

async function invalidateSalesProductsCache(c) {
  try {
    await bumpCacheGeneration(c.env, [CACHE_SCOPES.SALES_PRODUCTS, CACHE_SCOPES.MANAGE_STORES]);
  } catch {
    // 缓存代际失效不阻断写主链路
  }
  try {
    const origin = new URL(c.req.url).origin;
    scheduleCacheScopeInvalidation(c, [`${origin}/api/sales/products`]);
  } catch {
    // 非标准 URL 场景忽略
  }
}

/**
 * GET /inventory/policy - 查询全局跨店库存可见性动态策略
 */
app.get('/inventory/policy', async (c) => {
  const service = new StoreInventoryService(c.env.DB);
  const visibilityMode = await service.getGlobalVisibilityMode();
  return c.json({
    success: true,
    data: { visibilityMode },
  });
});

/**
 * PUT /inventory/policy - 动态切换全局跨店库存可见性（off / availability_only / exact_quantity）
 */
app.put(
  '/inventory/policy',
  requirePermission('stores:manage'),
  zValidator('json', UpdateCrossStoreVisibilitySchema),
  async (c) => {
    const { visibilityMode } = c.req.valid('json');
    const service = new StoreInventoryService(c.env.DB);
    const updated = await service.setGlobalVisibilityMode(visibilityMode);
    await invalidateSalesProductsCache(c);

    scheduleAuditEvent(c, {
      domain: 'stores',
      action: 'store.inventory_policy.update',
      result: 'success',
      severity: 'high',
      targetType: 'setting',
      targetId: 'inventory.cross_store_visibility_mode',
      summary: `Updated cross-store inventory visibility mode to ${updated}`,
      metadata: { visibilityMode: updated },
    });

    return c.json({
      success: true,
      data: { visibilityMode: updated },
    });
  }
);

/**
 * GET /transfer-peers - 获取所有启用且开启独立库存的门店精简清单（供店长跨店调拨选择对手门店）
 */
app.get('/transfer-peers', async (c) => {
  const { results = [] } = await c.env.DB.prepare(
    `SELECT id, code, name, region, has_local_inventory
     FROM stores
     WHERE is_active = 1 AND has_local_inventory = 1
     ORDER BY sort_order ASC, name ASC
     LIMIT 100`
  ).all();

  return c.json({
    success: true,
    data: results.map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      region: row.region || null,
      hasLocalInventory: Boolean(row.has_local_inventory),
    })),
  });
});

/**
 * GET /variants/search - 脱敏商品规格检索（零成本字段，供店长门店现货盘点与调拨建单使用）
 */
app.get('/variants/search', requirePermission('orders:manage'), async (c) => {
  const keyword = String(c.req.query('search') || '').trim();
  const limit = Math.min(50, Math.max(1, parseInt(c.req.query('limit') || '20', 10) || 20));
  if (!keyword) {
    return c.json({ success: true, data: [] });
  }
  const pattern = buildContainsPattern(keyword);
  const { results = [] } = await c.env.DB.prepare(
    `SELECT pv.id AS variant_id, pv.sku, pv.product_id, p.name AS product_name
     FROM product_variants pv
     JOIN products p ON p.id = pv.product_id
     WHERE pv.status != 'archived'
       AND (pv.sku LIKE ? ${LIKE_ESCAPE_CLAUSE}
            OR p.name LIKE ? ${LIKE_ESCAPE_CLAUSE})
     ORDER BY pv.sku ASC, p.name ASC
     LIMIT ?`
  )
    .bind(pattern, pattern, limit)
    .all();

  return c.json({
    success: true,
    data: results.map((row) => ({
      variantId: row.variant_id,
      productId: row.product_id,
      productName: row.product_name || '',
      sku: row.sku || row.variant_id,
      label: `${row.product_name || ''}${row.sku ? ` · ${row.sku}` : ''}`,
    })),
  });
});

/**
 * GET /inventory/visibility - 按当前登录用户作用域查询指定规格的可见门店现货
 */
app.get('/inventory/visibility', async (c) => {
  const scope = getScope(c);
  const rawIds = String(c.req.query('variantIds') || '');
  const variantIds = rawIds
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 80);
  const activeStoreId = c.req.query('storeId') || null;

  const service = new StoreInventoryService(c.env.DB);
  const [globalMode, variants] = await Promise.all([
    service.getGlobalVisibilityMode(),
    service.resolveVisibleStoreInventory(variantIds, {
      scope,
      activeStoreId,
      strictActiveStore: true,
    }),
  ]);

  return c.json({
    success: true,
    data: {
      globalMode,
      variants,
    },
  });
});

/**
 * GET / - 获取门店列表（按当前用户作用域过滤）
 */
app.get('/', async (c) => {
  const scope = getScope(c);
  const { page, limit } = parsePagination(c, { limit: 50 });
  const search = c.req.query('search') || '';
  const includeInactive = c.req.query('includeInactive') === '1' || c.req.query('includeInactive') === 'true';
  const statusParam = c.req.query('isActive');

  let isActive;
  if (statusParam === '1' || statusParam === 'true') {
    isActive = true;
  } else if (statusParam === '0' || statusParam === 'false') {
    isActive = false;
  } else if (!includeInactive) {
    isActive = true;
  }

  const storeIds = scope.mode === 'global' ? null : scope.storeIds;
  const repo = new StoreRepository(c.env.DB);
  const { results, total, pages } = await repo.list({
    page,
    limit,
    search,
    isActive,
    storeIds,
  });

  return c.json({
    success: true,
    data: results,
    pagination: {
      page,
      limit,
      total,
      totalPages: pages,
    },
  });
});

/**
 * GET /:id/inventory - 查看指定门店本地现货库存
 */
app.get('/:id/inventory', async (c) => {
  const id = c.req.param('id');
  const scope = getScope(c);
  const { page, limit } = parsePagination(c, { limit: 50 });
  const search = c.req.query('search') || '';
  const onlyInStock = c.req.query('onlyInStock') === '1' || c.req.query('onlyInStock') === 'true';

  const service = new StoreInventoryService(c.env.DB);
  const { store, results, total, pages } = await service.listStoreInventory(id, {
    page,
    limit,
    search,
    onlyInStock,
    scope,
  });

  return c.json({
    success: true,
    data: results,
    store,
    pagination: {
      page,
      limit,
      total,
      totalPages: pages,
    },
  });
});

/**
 * POST /:id/inventory - 调整指定门店本地现货库存（总部或本店店长可用，原子台账 + 幂等防重扣）
 */
app.post(
  '/:id/inventory',
  requirePermission('orders:manage'),
  zValidator('json', AdjustStoreInventorySchema),
  async (c) => {
    const id = c.req.param('id');
    const body = c.req.valid('json');
    const scope = getScope(c);
    const actor = c.get('user');

    let mapBatchError = null;
    return runIdempotentCommand(c, {
      commandType: 'store_inventory_adjust',
      scopeKey: `${getCommandScopeKey(c, 'store_inventory_adjust')}:${id}`,
      requestFingerprint: buildRequestFingerprint({
        storeId: id,
        variantId: body.variantId,
        mode: body.mode,
        quantity: body.quantity,
        note: body.note ?? null,
      }),
      mismatchMessage: '同一个幂等键不能提交不同的门店库存调整请求',
      inFlightMessage: '门店库存调整正在处理中，请稍后重试',
      requireIdempotencyKey: true,
      deleteReservationOnFailure: true,
      prepareAtomicBatch: async ({ reservation }) => {
        const service = new StoreInventoryService(c.env.DB);
        const prepared = await service.prepareAdjustStoreInventoryBatch(id, body.variantId, body, {
          scope,
          actor,
          referenceId: reservation?.record?.command_id || null,
        });
        mapBatchError = prepared.mapError;
        return {
          statements: prepared.statements,
          responseBody: { success: true, data: prepared.data },
        };
      },
      mapDomainError: (error) => {
        throw typeof mapBatchError === 'function' ? mapBatchError(error) : error;
      },
      onSuccess: async (responseBody) => {
        const updated = responseBody?.data || {};
        await invalidateSalesProductsCache(c);

        scheduleAuditEvent(c, {
          domain: 'stores',
          action: 'store.inventory.adjust',
          result: 'success',
          severity: 'high',
          targetType: 'store_inventory',
          targetId: `${id}:${body.variantId}`,
          summary: `Adjusted store ${id} inventory for variant ${body.variantId} (${body.mode}: ${body.quantity} -> ${updated.onHand})`,
          metadata: {
            storeId: id,
            variantId: body.variantId,
            mode: body.mode,
            quantity: body.quantity,
            onHand: updated.onHand,
            note: body.note || null,
          },
        });
      },
    });
  }
);

/**
 * GET /:id - 获取单个门店详情
 */
app.get('/:id', async (c) => {
  const id = c.req.param('id');
  const scope = getScope(c);
  assertStoreInScope(scope, id, '无权查看该门店信息');

  const repo = new StoreRepository(c.env.DB);
  const store = await repo.findById(id);
  if (!store) {
    throw new NotFoundError('门店不存在');
  }

  return c.json({
    success: true,
    data: store,
  });
});

/**
 * POST / - 创建门店
 */
app.post('/', requirePermission('stores:manage'), zValidator('json', CreateStoreSchema), async (c) => {
  const body = c.req.valid('json');
  const repo = new StoreRepository(c.env.DB);
  const store = await repo.create(body);

  scheduleAuditEvent(c, {
    domain: 'stores',
    action: 'store.create',
    result: 'success',
    severity: 'high',
    targetType: 'store',
    targetId: store.id,
    target_label: store.name,
    summary: `Created store ${store.name} (${store.code})`,
    metadata: {
      code: store.code,
      hasLocalInventory: store.hasLocalInventory,
    },
  });

  return c.json({ success: true, data: store }, 201);
});

const handleUpdateStore = async (c) => {
  const id = c.req.param('id');
  const body = c.req.valid('json');
  const repo = new StoreRepository(c.env.DB);
  const store = await repo.update(id, body);
  await invalidateSalesProductsCache(c);

  scheduleAuditEvent(c, {
    domain: 'stores',
    action: 'store.update',
    result: 'success',
    severity: 'high',
    targetType: 'store',
    targetId: store.id,
    target_label: store.name,
    summary: `Updated store ${store.name}`,
    metadata: {
      updatedFields: Object.keys(body),
    },
  });

  return c.json({ success: true, data: store });
};

/**
 * PUT /:id - 更新门店
 */
app.put('/:id', requirePermission('stores:manage'), zValidator('json', UpdateStoreSchema), handleUpdateStore);

/**
 * PATCH /:id - 局部更新门店
 */
app.patch('/:id', requirePermission('stores:manage'), zValidator('json', UpdateStoreSchema), handleUpdateStore);

/**
 * DELETE /:id - 删除无依赖门店（有关联订单或成员时由 StoreRepository 拒绝并返回 409）
 */
app.delete('/:id', requirePermission('stores:manage'), async (c) => {
  const id = c.req.param('id');
  const repo = new StoreRepository(c.env.DB);
  const existing = await repo.findById(id);
  if (!existing) {
    throw new NotFoundError('门店不存在');
  }

  await repo.delete(id);

  scheduleAuditEvent(c, {
    domain: 'stores',
    action: 'store.delete',
    result: 'success',
    severity: 'critical',
    targetType: 'store',
    targetId: id,
    target_label: existing.name,
    summary: `Deleted store ${existing.name}`,
  });

  return c.json({ success: true, message: '门店已删除' });
});

export default app;
