import { OrderCreationService } from '../../../../../services/OrderCreationService.js';
import { DomainOutboxPublisher } from '../../../../../services/DomainOutboxPublisher.js';
import { runOutboxPoller } from '../../../../../api/cron/outbox.js';
import { scheduleCacheInvalidation } from '../../../_shared/route-helpers.js';
import { getManageOrderCacheUrls } from '../../_shared/cache-urls.js';
import { isDuplicateOutboxIdempotencyError } from '../products/idempotency-helpers.js';

export async function publishOrderCreatedByAdmin(
  c,
  { orderId, orderNo, salespersonId, actorName, commandId, correlationId } = {}
) {
  const { env } = c;
  const publisher = new DomainOutboxPublisher(env.DB);
  try {
    await publisher.publish(
      [
        {
          event_type: 'order_created_by_admin',
          aggregate_type: 'order',
          aggregate_id: orderId,
          payload: {
            order_id: orderId,
            order_no: orderNo,
            salesperson_id: salespersonId,
            actor_name: actorName,
          },
        },
      ],
      {
        commandId,
        correlationId,
      }
    );
  } catch (error) {
    if (!isDuplicateOutboxIdempotencyError(error)) {
      throw error;
    }
  }

  const pollerPromise = Promise.resolve()
    .then(() =>
      runOutboxPoller({
        env,
        requestUrl: c.req.url,
        workerId: `order-create:${orderId}`,
      })
    )
    .catch((err) => {
      console.error('[OrderCreate] Background outbox poller failed:', err?.message || err);
    });
  try {
    c.executionCtx?.waitUntil(pollerPromise);
  } catch {
    // 非 Workers 环境无 executionCtx 时忽略，pollerPromise 已自带 catch 兜底
  }
}

export async function completeManagedOrderCreateSideEffects(c, result = {}) {
  const { env } = c;

  // 异步失效订单列表缓存（路由层关注点）
  try {
    scheduleCacheInvalidation(c, getManageOrderCacheUrls(c));
  } catch (error) {
    console.warn('Order cache invalidation skipped (managed create):', error?.message || error);
  }

  // 归档文件到订单目录：复用 OrderCreationService.archiveFiles 的暂存区校验，
  // 仅搬移仍在上传暂存区（root/NULL）的文件，防止误搬已有归属目录的复用文件
  const fileIds = Array.isArray(result.fileIds) ? result.fileIds.filter(Boolean) : [];
  if (fileIds.length > 0) {
    try {
      const service = new OrderCreationService(env.DB);
      await service.archiveFiles(env, fileIds, result.orderNo);
    } catch (error) {
      console.error('Order file archiving error (managed create):', error);
    }
  }
}

export async function createManagedOrder(c, body, user = c.get('user'), options = {}) {
  const { env } = c;
  const {
    skipOrderCreatedEvent = false,
    orderCreatedEventCommandId,
    orderCreatedEventCorrelationId,
  } = options;

  const service = new OrderCreationService(env.DB);
  const result = await service.createManagedOrder(body, user);

  await completeManagedOrderCreateSideEffects(c, result);

  // 发布领域事件（路由层关注点）
  if (!skipOrderCreatedEvent) {
    await publishOrderCreatedByAdmin(c, {
      orderId: result.id,
      orderNo: result.orderNo,
      salespersonId: result.salespersonId,
      actorName: user?.name || 'Admin',
      commandId: orderCreatedEventCommandId,
      correlationId: orderCreatedEventCorrelationId,
    });
  }

  return {
    id: result.id,
    orderNo: result.orderNo,
    salespersonId: result.salespersonId,
    fileIds: Array.isArray(result.fileIds) ? result.fileIds.filter(Boolean) : [],
    ...(Array.isArray(result.demandSyncedVariants)
      ? { demandSyncedVariants: result.demandSyncedVariants }
      : {}),
    ...(Array.isArray(result.demandSyncedKeys)
      ? { demandSyncedKeys: result.demandSyncedKeys }
      : {}),
    ...(result.orderStatus !== undefined ? { orderStatus: result.orderStatus } : {}),
  };
}
