import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { LogisticsUpdateSchema } from '../../../../schemas/order.js';
import { OrderRepository } from '../../../../../../repositories/OrderRepository.js';
import { buildPreviousWriteAssertionStatement } from '../../../../../../lib/db/assertions.js';
import { executeAtomicBatch } from '../../../../../../lib/db/batch.js';
import { createOrderPayloadUpsertStatement } from '../../../../../../repositories/order/payloads.js';
import { isPreviousWriteAssertionError } from '../../../../../../lib/db/errors.js';
import { MSG } from '../../../../../../_shared/utils.js';
import { BadRequestError, NotFoundError, ConflictError } from '../../../../errors.js';
import { requireEntity } from '../../../../_shared/route-helpers.js';
import { LogisticsService } from '../../../../../../services/LogisticsService.js';
import { scheduleAuditEvent } from '../../../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../../../_shared/audit-route-contract.js';
import { assertOrderInRequestScope } from '../authz-helpers.js';
import { getAdminActor, assertOrderIsActiveForMutation } from './helpers.js';

const app = new Hono();

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'PATCH',
    path: '/:id/logistics',
    domain: 'orders',
    action: 'order.logistics.update',
    severity: 'normal',
    targetType: 'order',
  },
]);

/**
 * GET /:id/logistics - 获取订单物流轨迹
 */
app.get('/:id/logistics', async (c) => {
  const { env } = c;
  const id = c.req.param('id');
  const repo = new OrderRepository(env.DB);
  const order = await requireEntity(
    repo.findActiveById(id),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );
  assertOrderInRequestScope(c, order);

  // 从订单数据中提取物流信息
  const currentData = typeof order.currentData === 'object' ? order.currentData : {};
  const trackingNo = order.trackingNo || currentData.trackingNo || '';
  const carrier = order.carrier || currentData.carrier || 'express';

  const logisticsService = new LogisticsService(env.DB, { carrier });
  const tracking = await logisticsService.queryTracking(trackingNo, carrier);

  return c.json({
    success: true,
    data: {
      trackingNo,
      carrier,
      tracking,
      carriers: logisticsService.getSupportedCarriers(),
    },
  });
});

/**
 * PATCH /:id/logistics - 更新订单物流信息（运单号、快递公司）
 */
app.patch('/:id/logistics', zValidator('json', LogisticsUpdateSchema), async (c) => {
  const { env } = c;
  const user = c.get('user');
  const actor = getAdminActor(user);
  const id = c.req.param('id');
  const { trackingNo, carrier } = c.req.valid('json');

  const orderRepo = new OrderRepository(env.DB);
  const order = await requireEntity(
    orderRepo.findById(id),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );
  assertOrderInRequestScope(c, order);
  assertOrderIsActiveForMutation(order);

  // 更新订单的物流信息（存储在 currentData 中）
  // R9（F9）：读-改-写整份 current_data 是经典 lost update 窗口（另一管理员
  // 并发保存备注会被本次整体覆盖）。对读取时点的 updated_at 做 CAS：并发
  // 修改使 updated_at 变化 → 0 行命中 → 409 提示刷新后重试
  const currentData = typeof order.currentData === 'object' ? { ...order.currentData } : {};
  const previousTrackingNo = order.trackingNo || currentData.trackingNo || '';
  const previousCarrier = order.carrier || currentData.carrier || '';
  currentData.trackingNo = trackingNo;
  currentData.carrier = carrier;

  const timestamp = Date.now();
  const serializedCurrentData = JSON.stringify(currentData);
  const expectedUpdatedAt = Number(order.updatedAt) || Number(order.updated_at) || 0;
  const timelineStmt =
    typeof orderRepo.timelineRepo?.createInsertStatement === 'function'
      ? orderRepo.timelineRepo.createInsertStatement(id, {
          actionType: 'field_updated',
          actorType: 'admin',
          actorId: actor.id,
          actorName: actor.name,
          fieldName: 'logistics',
          oldValue: JSON.stringify({ trackingNo: previousTrackingNo, carrier: previousCarrier }),
          newValue: JSON.stringify({ trackingNo, carrier }),
          reason: '更新物流信息',
        })
      : null;
  const statements = [
    env.DB.prepare(
      'UPDATE orders SET current_data = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL AND updated_at = ?'
    ).bind(serializedCurrentData, timestamp, id, expectedUpdatedAt),
    buildPreviousWriteAssertionStatement(env.DB),
    createOrderPayloadUpsertStatement(env.DB, {
      orderId: id,
      originalData: order.originalData || currentData,
      currentData: serializedCurrentData,
      createdAt: Number(order.createdAt) || Number(order.created_at) || timestamp,
      updatedAt: timestamp,
    }),
    ...(timelineStmt ? [timelineStmt] : []),
  ];

  try {
    const batchResults = await executeAtomicBatch(env.DB, statements);
    const updateChanges = batchResults?.[0]?.meta?.changes;
    if (updateChanges !== undefined && Number(updateChanges) !== 1) {
      throw new Error('malformed json');
    }
  } catch (error) {
    if (isPreviousWriteAssertionError(error)) {
      const fresh = await env.DB.prepare('SELECT archived_at FROM orders WHERE id = ?')
        .bind(id)
        .first();
      if (fresh?.archived_at) {
        throw new BadRequestError('订单已归档，请先恢复后再修改');
      }
      throw new ConflictError('订单已被并发修改，请刷新后重试');
    }
    throw error;
  }

  scheduleAuditEvent(c, {
    domain: 'orders',
    action: 'order.logistics.update',
    result: 'success',
    severity: 'normal',
    targetType: 'order',
    targetId: id,
    target_label: order.orderNo,
    summary: `${actor.name} updated logistics for order ${order.orderNo}`,
    metadata: { trackingNo, carrier },
  });

  return c.json({ success: true, message: '物流信息已更新' });
});

export default app;
