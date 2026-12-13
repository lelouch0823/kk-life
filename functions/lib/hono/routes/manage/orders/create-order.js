import { OrderCreationService } from '../../../../../services/OrderCreationService.js';
import { DomainOutboxPublisher } from '../../../../../services/DomainOutboxPublisher.js';
import { runOutboxPoller } from '../../../../../api/cron/outbox.js';
import { safeWaitUntil } from '../../../../../lib/async/wait-until.js';
import { isUniqueConstraintError } from '../../../../../lib/db/errors.js';
import { scheduleCacheInvalidation } from '../../../_shared/route-helpers.js';
import { getManageOrderCacheUrls } from '../../_shared/cache-urls.js';

function isDuplicateOutboxError(error) {
  if (!isUniqueConstraintError(error)) return false;
  const message = String(error?.message || error).toLowerCase();
  return message.includes('domain_outbox') || message.includes('idempotency_key');
}

export async function publishOrderCreatedByAdmin(
  c,
  { orderId, orderNo, salespersonId, actorName, commandId, correlationId, variantIds = [] } = {}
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
            ...(Array.isArray(variantIds) && variantIds.length > 0
              ? { variant_ids: variantIds }
              : {}),
          },
        },
      ],
      {
        commandId,
        correlationId,
      }
    );
  } catch (error) {
    if (!isDuplicateOutboxError(error)) {
      throw error;
    }
  }

  safeWaitUntil(
    c,
    () =>
      runOutboxPoller({
        env,
        requestUrl: c.req.url,
        workerId: `order-create:${orderId}`,
      }).catch((err) => {
        console.error('[OrderCreate] Background outbox poller failed:', err?.message || err);
      }),
    `order-create:${orderId}`
  );
}

export async function completeManagedOrderCreateSideEffects(c, result = {}) {
  const { env } = c;

  try {
    scheduleCacheInvalidation(c, getManageOrderCacheUrls(c));
  } catch (error) {
    console.warn('Order cache invalidation skipped (managed create):', error?.message || error);
  }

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
