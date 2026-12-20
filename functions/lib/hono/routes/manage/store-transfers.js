import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { StoreInventoryService } from '../../../../services/StoreInventoryService.js';
import { parsePagination } from '../../_shared/route-helpers.js';
import { resolveDataScope } from '../../_shared/data-scope.js';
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

async function invalidateTransferCaches(c) {
  try {
    await bumpCacheGeneration(c.env, [
      CACHE_SCOPES.SALES_PRODUCTS,
      CACHE_SCOPES.MANAGE_STORES,
      CACHE_SCOPES.MANAGE_STOCK_TRANSFERS,
    ]);
  } catch {
    // 缓存失效不阻断写主链路
  }
  try {
    scheduleCacheScopeInvalidation(c, [`${new URL(c.req.url).origin}/api/sales/products`]);
  } catch {
    // 忽略非标准 URL
  }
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
 * POST / - 发起门店调拨单（幂等防重单）
 */
app.post(
  '/',
  requirePermission('orders:manage'),
  zValidator('json', CreateStoreTransferSchema),
  async (c) => {
    const body = c.req.valid('json');
    const actor = c.get('user');
    const scope = getScope(c);

    let mapBatchError = null;
    return runIdempotentCommand(c, {
      commandType: 'store_transfer_create',
      scopeKey: getCommandScopeKey(c, 'store_transfer_create'),
      requestFingerprint: buildRequestFingerprint({
        fromStoreId: body.fromStoreId,
        toStoreId: body.toStoreId,
        variantId: body.variantId,
        quantity: body.quantity,
        note: body.note ?? null,
      }),
      mismatchMessage: '同一个幂等键不能创建不同的门店调拨单',
      inFlightMessage: '门店调拨单创建请求正在处理中，请稍后重试',
      successStatus: 201,
      requireIdempotencyKey: true,
      deleteReservationOnFailure: true,
      prepareAtomicBatch: async () => {
        const service = new StoreInventoryService(c.env.DB);
        const prepared = await service.prepareCreateTransferBatch(body, { actor, scope });
        mapBatchError = prepared.mapError;
        return {
          statements: prepared.statements,
          responseBody: { success: true, data: prepared.transfer },
        };
      },
      mapDomainError: (error) => {
        throw typeof mapBatchError === 'function' ? mapBatchError(error) : error;
      },
      onSuccess: async (responseBody) => {
        const transfer = responseBody?.data || {};
        await invalidateTransferCaches(c);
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
      },
    });
  }
);

function handleIdempotentTransferTransition(
  c,
  { action, cancelReason = null, invalidateCache = false, onAudit }
) {
  const id = c.req.param('id');
  const actor = c.get('user');
  const scope = getScope(c);
  const commandType = `store_transfer_${action}`;

  let mapBatchError = null;
  return runIdempotentCommand(c, {
    commandType,
    scopeKey: `${getCommandScopeKey(c, commandType)}:${id}`,
    requestFingerprint: buildRequestFingerprint({
      transferId: id,
      action,
      ...(cancelReason !== null ? { cancelReason } : {}),
    }),
    mismatchMessage: '同一个幂等键不能提交不同的门店调拨状态变更请求',
    inFlightMessage: '门店调拨状态变更正在处理中，请稍后重试',
    requireIdempotencyKey: true,
    deleteReservationOnFailure: true,
    prepareAtomicBatch: async () => {
      const service = new StoreInventoryService(c.env.DB);
      const prepared = await service.prepareTransitionTransferBatch(id, action, {
        actor,
        scope,
        cancelReason,
      });
      mapBatchError = prepared.mapError;
      return {
        statements: prepared.statements,
        responseBody: { success: true, data: prepared.transfer },
      };
    },
    mapDomainError: (error) => {
      throw typeof mapBatchError === 'function' ? mapBatchError(error) : error;
    },
    onSuccess: async (responseBody) => {
      const transfer = responseBody?.data || {};
      if (invalidateCache) {
        await invalidateTransferCaches(c);
      }
      if (typeof onAudit === 'function') {
        onAudit(transfer);
      }
    },
  });
}

app.post('/:id/approve', requirePermission('orders:manage'), async (c) =>
  handleIdempotentTransferTransition(c, {
    action: 'approve',
    invalidateCache: false,
    onAudit: (transfer) => {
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
    },
  })
);

app.post('/:id/dispatch', requirePermission('orders:manage'), async (c) =>
  handleIdempotentTransferTransition(c, {
    action: 'dispatch',
    invalidateCache: true,
    onAudit: (transfer) => {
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
    },
  })
);

app.post('/:id/receive', requirePermission('orders:manage'), async (c) =>
  handleIdempotentTransferTransition(c, {
    action: 'receive',
    invalidateCache: true,
    onAudit: (transfer) => {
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
    },
  })
);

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
  return handleIdempotentTransferTransition(c, {
    action: 'cancel',
    cancelReason,
    invalidateCache: true,
    onAudit: (transfer) => {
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
    },
  });
});

export default app;
