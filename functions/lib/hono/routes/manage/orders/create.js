import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { CreateAdminOrderSchema, BatchCreateOrderSchema } from '../../../schemas/order.js';
import { chunkArray } from '../../../../../lib/db/batch.js';
import {
  canTransitionOrderStatus,
  normalizeOrderStatus,
} from '../../../../../../shared/utils/order-state-machine.js';
import { MSG, ORDER_STATUSES } from '../../../../../_shared/utils.js';
import { BadRequestError } from '../../../errors.js';
import {
  assertForceStatusTransitionAllowed,
  assertOrderInRequestScope,
  assertSalespersonInRequestScope,
} from './authz-helpers.js';
import { isInsufficientStockError, isInvalidStatusTransitionError } from './error-helpers.js';
import { scheduleCacheInvalidation } from '../../../_shared/route-helpers.js';
import { getManageOrderCacheUrls } from '../../_shared/cache-urls.js';
import { scheduleAuditEvent } from '../../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../../_shared/audit-route-contract.js';
import { scheduleOutboxProcessing } from '../../_shared/outbox-helpers.js';
import {
  buildRequestFingerprint,
  runIdempotentCommand,
} from '../../_shared/command-idempotency.js';
import { OrderCommandService } from '../../../../../services/OrderCommandService.js';
import { OrderStateTransitionService } from '../../../../../services/OrderStateTransitionService.js';
import { normalizeInventoryWriteError } from '../../../../../services/_shared/inventory-write-statements.js';

const app = new Hono();

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'orders',
    action: 'order.create',
    severity: 'high',
    targetType: 'order',
    runtimeAssertionLevel: 'runtime',
    highRisk: true,
  },
  {
    method: 'POST',
    path: '/batch',
    domain: 'orders',
    action: 'order.batch_update',
    severity: 'high',
    targetType: 'order',
    highRisk: true,
  },
]);

const ACTION_STATUS_MAP = {
  confirm: 'confirmed',
  reject: 'rejected',
  void: 'void',
};

function normalizeBatchAction(action, value) {
  let normalizedAction = action;
  let normalizedStatus = value;
  if (action in ACTION_STATUS_MAP) {
    normalizedAction = 'status';
    normalizedStatus = ACTION_STATUS_MAP[action];
  }
  return {
    normalizedAction,
    normalizedStatus: normalizeOrderStatus(normalizedStatus) || normalizedStatus,
  };
}

function assertValidBatchStatusAction(normalizedAction, normalizedStatus) {
  if (normalizedAction !== 'status' || !ORDER_STATUSES.includes(normalizedStatus)) {
    throw new BadRequestError(MSG.ORDER.INVALID_STATUS);
  }
}

/**
 * POST / - 管理端创建订单（ORD-07：全量收敛至 runIdempotentCommand 单 batch 原子提交）
 */
app.post('/', zValidator('json', CreateAdminOrderSchema), async (c) => {
  const body = c.req.valid('json');
  const user = c.get('user');
  const scopedStoreId = await assertSalespersonInRequestScope(c, body.salespersonId);
  const commandService = new OrderCommandService(c.env.DB);

  // 先完成输入/绑定/价格校验再进入幂等预留，避免纯 400 参数错误污染幂等键
  const validated = await commandService.validateManagedOrderCreateInput(body);
  let preparedBatch = null;

  return runIdempotentCommand(c, {
    commandType: 'order_create',
    requestFingerprint: buildRequestFingerprint(body),
    mismatchMessage: '同一个幂等键不能提交不同的订单创建请求',
    inFlightMessage: '当前幂等键对应的订单创建命令仍在处理中',
    successStatus: 201,
    requireIdempotencyKey: true,
    deleteReservationOnFailure: true,
    prepareAtomicBatch: async ({ reservation }) => {
      const commandId = reservation.record?.command_id || null;
      preparedBatch = await commandService.prepareManagedOrderCreateBatch(body, user, {
        validated,
        storeId: scopedStoreId || body.storeId || null,
        commandId,
        correlationId: commandId,
        extraStatementSlots: 2,
      });
      return {
        statements: preparedBatch.statements,
        responseBody: preparedBatch.responseBody,
      };
    },
    mapDomainError: (error) => {
      throw normalizeInventoryWriteError(error, '库存预留越限，订单创建已回滚');
    },
    onSuccess: async (responseBody) => {
      const created = responseBody?.data || {};
      const orderId = preparedBatch?.orderId || created.id || null;
      const orderNo = preparedBatch?.orderNo || created.orderNo || null;
      const fileIds = preparedBatch?.fileIds || (Array.isArray(body.fileIds) ? body.fileIds : []);

      scheduleAuditEvent(c, {
        domain: 'orders',
        action: 'order.create',
        result: 'success',
        severity: 'high',
        targetType: 'order',
        targetId: orderId,
        target_label: orderNo || orderId,
        summary: `Created order ${orderNo || orderId || ''}`.trim(),
      });

      if (preparedBatch?.affectedVariantIds?.length) {
        await commandService.demandService.refreshProjectionsByVariantIds(
          preparedBatch.affectedVariantIds
        );
      }

      try {
        scheduleCacheInvalidation(c, getManageOrderCacheUrls(c));
      } catch (cacheError) {
        console.warn('Order cache invalidation skipped (managed create):', cacheError?.message || cacheError);
      }

      const normalizedFileIds = Array.isArray(fileIds) ? fileIds.filter(Boolean) : [];
      if (normalizedFileIds.length > 0) {
        try {
          await commandService.creationService.archiveFiles(c.env, normalizedFileIds, orderNo);
        } catch (archiveError) {
          console.error('Order file archiving error (managed create):', archiveError);
        }
      }
      scheduleOutboxProcessing(c, `order-create:${orderId || 'unknown'}`);
    },
  });
});

/**
 * POST /batch - 批量状态流转接口（ORD-02 / ORD-07：单 batch 原子状态机 + 幂等）
 */
app.post('/batch', zValidator('json', BatchCreateOrderSchema), async (c) => {
  const { env } = c;
  const user = c.get('user');
  const body = c.req.valid('json');
  const { ids, action, value, reason, force } = body;
  const actor = { id: user?.id || 'admin', name: user?.name || 'Admin' };
  const normalizedIds = [...new Set((Array.isArray(ids) ? ids : []).filter(Boolean))];

  if (normalizedIds.length === 0) {
    throw new BadRequestError(MSG.COMMON.INVALID_PARAMS);
  }

  const { normalizedAction, normalizedStatus } = normalizeBatchAction(action, value);
  assertValidBatchStatusAction(normalizedAction, normalizedStatus);

  const forceStatusTransition = Boolean(force);
  const actionLabel = MSG.ORDER.ACTIONS?.[normalizedStatus] || normalizedStatus;
  const updateReason = reason || `${MSG.ORDER.ACTIONS.BATCH_PREFIX}${actionLabel}`;

  // 1. 预读并完成多门店作用域、归档与状态机越权校验（在幂等预留前快速失败）
  const orders = [];
  for (const idChunk of chunkArray(normalizedIds, 90)) {
    const { results = [] } = await env.DB.prepare(
      `SELECT id, order_no, salesperson_id, store_id, status, archived_at FROM orders WHERE id IN (${idChunk.map(() => '?').join(',')})`
    )
      .bind(...idChunk)
      .all();
    orders.push(...results);
  }
  for (const order of orders) {
    assertOrderInRequestScope(c, order);
  }
  const archivedOrder = orders.find((order) => order.archived_at);
  if (archivedOrder) {
    throw new BadRequestError('订单已归档，请先恢复后再修改');
  }
  const outOfFlowOrder = orders.find((o) => !canTransitionOrderStatus(o.status, normalizedStatus));
  if (outOfFlowOrder) {
    if (!forceStatusTransition) {
      throw new BadRequestError(
        `Invalid status transition in batch: ${outOfFlowOrder.status} -> ${normalizedStatus}`
      );
    }
    await assertForceStatusTransitionAllowed(c, user, reason);
  }

  const transitionService = new OrderStateTransitionService(env.DB);
  let preparedBatch = null;

  return runIdempotentCommand(c, {
    commandType: 'order_batch_status',
    requestFingerprint: buildRequestFingerprint({
      ids: normalizedIds,
      action: normalizedAction,
      status: normalizedStatus,
      reason: updateReason,
      force: forceStatusTransition,
    }),
    mismatchMessage: '同一个幂等键不能提交不同的批量更新请求',
    inFlightMessage: '当前幂等键对应的批量更新仍在处理中',
    requireIdempotencyKey: true,
    deleteReservationOnFailure: true,
    prepareAtomicBatch: async ({ reservation }) => {
      const commandId = reservation.record?.command_id || null;
      try {
        preparedBatch = await transitionService.prepareBatchTransition({
          orders,
          ids: normalizedIds,
          targetStatus: normalizedStatus,
          actor,
          reason: updateReason,
          forceStatusTransition,
          commandId,
          correlationId: commandId,
          extraStatementSlots: 2,
        });
      } catch (error) {
        if (isInsufficientStockError(error)) {
          throw new BadRequestError('Insufficient stock: cannot mark order as delivered');
        }
        if (isInvalidStatusTransitionError(error)) {
          throw new BadRequestError(`Invalid status transition in batch to ${normalizedStatus}`);
        }
        throw error;
      }

      return {
        statements: preparedBatch.statements,
        responseBody: {
          success: true,
          message: MSG.ORDER.BATCH_RESULT.replace('{valid}', String(normalizedIds.length)),
          data: {
            transitionedCount: preparedBatch.transitionedCount,
            skippedCount: preparedBatch.skippedCount,
          },
        },
      };
    },
    mapDomainError: (error) => {
      if (isInsufficientStockError(error)) {
        throw new BadRequestError('Insufficient stock: cannot mark order as delivered');
      }
      if (isInvalidStatusTransitionError(error)) {
        throw new BadRequestError(`Invalid status transition in batch to ${normalizedStatus}`);
      }
      throw transitionService.mapTransitionBatchError(
        error,
        '订单状态已变化、已归档或发货进度已变更，请刷新后重试'
      );
    },
    onSuccess: async () => {
      if (preparedBatch?.affectedVariantIds?.length) {
        await transitionService.demandService.refreshProjectionsByVariantIds(
          preparedBatch.affectedVariantIds
        );
      }
      if (preparedBatch?.transitionedCount > 0) {
        scheduleOutboxProcessing(c, `order-batch:${normalizedIds.join(',')}:${normalizedStatus}`);
      }
      scheduleAuditEvent(c, {
        domain: 'orders',
        action: 'order.batch_update',
        result: 'success',
        severity: 'high',
        targetType: 'order',
        summary: `Batch updated ${normalizedIds.length} orders`,
        metadata: {
          count: normalizedIds.length,
          transitionedCount: preparedBatch?.transitionedCount ?? 0,
          action: normalizedAction,
          status: normalizedStatus,
          force: forceStatusTransition,
        },
      });
    },
  });
});

export default app;
