import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { StoreRepository } from '../../../../repositories/StoreRepository.js';
import { NotFoundError } from '../../errors.js';
import { parsePagination } from '../../_shared/route-helpers.js';
import {
  assertStoreInScope,
  resolveDataScope,
} from '../../_shared/data-scope.js';
import { requirePermission } from '../../middleware/auth.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { CreateStoreSchema, UpdateStoreSchema } from '../../schemas/store.js';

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
    isActive = undefined;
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
