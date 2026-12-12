import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { StoreInventoryService } from '../../../../services/StoreInventoryService.js';
import { parsePagination } from '../../_shared/route-helpers.js';
import { resolveDataScope } from '../../_shared/data-scope.js';
import { requirePermission } from '../../middleware/auth.js';
import { scheduleCacheScopeInvalidation } from '../../middleware/cache.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import {
  CreateStoreTransferSchema,
  CancelStoreTransferSchema,
} from '../../schemas/store.js';

const app = new Hono();

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'store-transfers',
    action: 'store_transfer.create',
    severity: 'high',
    targetType: 'store_transfer',
  },
  {
    method: 'POST',
    path: '/:id/approve',
    domain: 'store-transfers',
    action: 'store_transfer.approve',
    severity: 'high',
    targetType: 'store_transfer',
  },
  {
    method: 'POST',
    path: '/:id/dispatch',
    domain: 'store-transfers',
    action: 'store_transfer.dispatch',
    severity: 'high',
    targetType: 'store_transfer',
  },
  {
    method: 'POST',
    path: '/:id/receive',
    domain: 'store-transfers',
    action: 'store_transfer.receive',
    severity: 'high',
    targetType: 'store_transfer',
  },
  {
    method: 'POST',
    path: '/:id/cancel',
    domain: 'store-transfers',
    action: 'store_transfer.cancel',
    severity: 'high',
    targetType: 'store_transfer',
  },
]);

app.use('*', requirePermission('stores:read'));

function getScope(c) {
  return c.get('dataScope') || resolveDataScope(c.get('user'));
}

/**
 * GET / - 获取门店调拨单列表（按数据作用域过滤）
 */
app.get('/', async (c) => {
  const scope = getScope(c);
  const { page, limit } = parsePagination(c, { limit: 50 });
  const storeId = c.req.query('storeId') || '';
  const status = c.req.query('status') || '';

  const service = new StoreInventoryService(c.env.DB);
  const { results, total, pages } = await service.listTransfers({
    storeId,
    status,
    page,
    limit,
    scope,
  });

  return c.json({
    success: true,
    data: results,
    pagination: { page, limit, total, totalPages: pages },
  });
});

/**
 * POST / - 发起门店调拨单
 */
app.post('/', requirePermission('orders:manage'), zValidator('json', CreateStoreTransferSchema), async (c) => {
  const body = c.req.valid('json');
  const actor = c.get('user');
  const scope = getScope(c);

  const service = new StoreInventoryService(c.env.DB);
  const transfer = await service.createTransfer(body, { actor, scope });

  scheduleAuditEvent(c, {
    domain: 'store-transfers',
    action: 'store_transfer.create',
    result: 'success',
    severity: 'high',
    targetType: 'store_transfer',
    targetId: transfer.id,
    target_label: transfer.transferNo,
    summary: `Created store transfer ${transfer.transferNo} (${transfer.fromStoreName} -> ${transfer.toStoreName}, qty ${transfer.quantity})`,
  });

  return c.json({ success: true, data: transfer }, 201);
});

async function runTransferTransition(c, action, cancelReason = null) {
  const id = c.req.param('id');
  const actor = c.get('user');
  const scope = getScope(c);
  const service = new StoreInventoryService(c.env.DB);
  return service.transitionTransfer(id, action, { actor, scope, cancelReason });
}

app.post('/:id/approve', requirePermission('orders:manage'), async (c) => {
  const transfer = await runTransferTransition(c, 'approve');
  scheduleAuditEvent(c, {
    domain: 'store-transfers',
    action: 'store_transfer.approve',
    result: 'success',
    severity: 'high',
    targetType: 'store_transfer',
    targetId: transfer.id,
    target_label: transfer.transferNo,
    summary: `Approved store transfer ${transfer.transferNo}`,
  });
  return c.json({ success: true, data: transfer });
});

app.post('/:id/dispatch', requirePermission('orders:manage'), async (c) => {
  const transfer = await runTransferTransition(c, 'dispatch');
  try {
    scheduleCacheScopeInvalidation(c, [`${new URL(c.req.url).origin}/api/sales/products`]);
  } catch {
    // 忽略非标准 URL
  }
  scheduleAuditEvent(c, {
    domain: 'store-transfers',
    action: 'store_transfer.dispatch',
    result: 'success',
    severity: 'high',
    targetType: 'store_transfer',
    targetId: transfer.id,
    target_label: transfer.transferNo,
    summary: `Dispatched store transfer ${transfer.transferNo}`,
  });
  return c.json({ success: true, data: transfer });
});

app.post('/:id/receive', requirePermission('orders:manage'), async (c) => {
  const transfer = await runTransferTransition(c, 'receive');
  try {
    scheduleCacheScopeInvalidation(c, [`${new URL(c.req.url).origin}/api/sales/products`]);
  } catch {
    // 忽略非标准 URL
  }
  scheduleAuditEvent(c, {
    domain: 'store-transfers',
    action: 'store_transfer.receive',
    result: 'success',
    severity: 'high',
    targetType: 'store_transfer',
    targetId: transfer.id,
    target_label: transfer.transferNo,
    summary: `Received store transfer ${transfer.transferNo}`,
  });
  return c.json({ success: true, data: transfer });
});

app.post('/:id/cancel', requirePermission('orders:manage'), async (c) => {
  let cancelReason = null;
  try {
    const parsed = CancelStoreTransferSchema.safeParse(await c.req.json());
    if (parsed.success && parsed.data?.reason) {
      cancelReason = parsed.data.reason;
    }
  } catch {
    // 无 body 时忽略
  }
  const transfer = await runTransferTransition(c, 'cancel', cancelReason);
  try {
    scheduleCacheScopeInvalidation(c, [`${new URL(c.req.url).origin}/api/sales/products`]);
  } catch {
    // 忽略非标准 URL
  }
  scheduleAuditEvent(c, {
    domain: 'store-transfers',
    action: 'store_transfer.cancel',
    result: 'success',
    severity: 'high',
    targetType: 'store_transfer',
    targetId: transfer.id,
    target_label: transfer.transferNo,
    summary: `Cancelled store transfer ${transfer.transferNo}`,
  });
  return c.json({ success: true, data: transfer });
});

export default app;
