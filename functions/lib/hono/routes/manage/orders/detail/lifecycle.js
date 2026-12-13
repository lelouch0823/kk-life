import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import {
  AddOrderCommentSchema,
  DeliveryConfirmationSchema,
} from '../../../../schemas/order.js';
import { OrderRepository } from '../../../../../../repositories/OrderRepository.js';
import { DomainOutboxRepository } from '../../../../../../repositories/DomainOutboxRepository.js';
import { generateId, MSG } from '../../../../../../_shared/utils.js';
import { NotFoundError, BadRequestError, ConflictError } from '../../../../errors.js';
import { assertAdminFull, assertOrderInRequestScope } from '../authz-helpers.js';
import { requireEntity } from '../../../../_shared/route-helpers.js';
import { OrderDeliveryService } from '../../../../../../services/OrderDeliveryService.js';
import { DomainOutboxPublisher } from '../../../../../../services/DomainOutboxPublisher.js';
import { getDomainEventDefinition } from '../../../../../../services/DomainEventCatalog.js';
import { DemandService } from '../../../../../../services/DemandService.js';
import {
  normalizeOrderStatus,
  ORDER_RESERVATION_ACTIVE_STATUSES,
} from '../../../../../../../shared/utils/order-state-machine.js';
import { buildOrderDemandSyncTransitionsByLines } from '../../../../../../api/utils/order-demand-sync.js';
import { buildPreviousWriteAssertionStatement } from '../../../../../../lib/db/assertions.js';
import { executeAtomicBatch } from '../../../../../../lib/db/batch.js';
import { isPreviousWriteAssertionError } from '../../../../../../lib/db/errors.js';
import { scheduleAuditEvent } from '../../../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../../../_shared/audit-route-contract.js';
import {
  getAdminActor,
  assertOrderIsActiveForMutation,
  scheduleOutboxProcessing,
} from './helpers.js';

const app = new Hono();

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/:id/delivery-confirmation',
    domain: 'orders',
    action: 'order.delivery.confirm',
    severity: 'high',
    targetType: 'order',
  },
  {
    method: 'POST',
    path: '/:id/comment',
    domain: 'orders',
    action: 'order.comment.create',
    severity: 'normal',
    targetType: 'order',
  },
  {
    method: 'POST',
    path: '/:id/archive',
    domain: 'orders',
    action: 'order.archive',
    severity: 'normal',
    targetType: 'order',
  },
  {
    method: 'POST',
    path: '/:id/restore',
    domain: 'orders',
    action: 'order.restore',
    severity: 'normal',
    targetType: 'order',
  },
  {
    method: 'DELETE',
    path: '/:id',
    domain: 'orders',
    action: 'order.delete',
    severity: 'critical',
    targetType: 'order',
  },
]);

app.post(
  '/:id/delivery-confirmation',
  zValidator('json', DeliveryConfirmationSchema),
  async (c) => {
    const { env } = c;
    const user = c.get('user');
    const actor = getAdminActor(user);
    const id = c.req.param('id');
    const { note = '' } = c.req.valid('json');

    const repo = new OrderRepository(env.DB);
    const beforeOrder = await requireEntity(
      repo.findById(id),
      () => new NotFoundError(MSG.ORDER.NOT_FOUND)
    );
    assertOrderInRequestScope(c, beforeOrder);
    assertOrderIsActiveForMutation(beforeOrder);

    const service = new OrderDeliveryService(env.DB);
    const result = await service.confirmDelivery(
      id,
      { note },
      {
        actorId: actor.id,
        actorName: actor.name,
      }
    );

    await repo.timelineRepo.addTimelineEntry(id, {
      actionType: 'field_updated',
      actorType: 'admin',
      actorId: actor.id,
      actorName: actor.name,
      fieldName: 'delivery_status',
      oldValue: beforeOrder.deliveryStatus || 'in_transit',
      newValue: 'delivered',
      reason: String(note || '').trim(),
    });

    scheduleAuditEvent(c, {
      domain: 'orders',
      action: 'order.delivery.confirm',
      result: 'success',
      severity: 'high',
      targetType: 'order',
      targetId: id,
      target_label: beforeOrder.orderNo,
      summary: `${actor.name} confirmed delivery for order ${beforeOrder.orderNo}`,
      changes_json: {
        before: { deliveryStatus: beforeOrder.deliveryStatus || 'in_transit' },
        after: { deliveryStatus: 'delivered' },
      },
      metadata: {
        note: String(note || '').trim(),
        deliveredAt: result.deliveredAt,
      },
    });

    const publisher = new DomainOutboxPublisher(env.DB);
    await publisher.publish([
      {
        event_type: 'order_delivery_confirmed',
        aggregate_type: 'order',
        aggregate_id: id,
        payload: {
          order_id: id,
          order_no: beforeOrder.orderNo,
          salesperson_id: beforeOrder.salespersonId || null,
          actor_name: actor.name,
          delivery_status: 'delivered',
          delivered_at: result.deliveredAt,
        },
      },
    ]);
    scheduleOutboxProcessing(c, `order-delivery-confirm:${id}`);

    const updatedOrder = await repo.findById(id);
    return c.json({
      success: true,
      message: 'Delivery confirmed',
      data: updatedOrder,
    });
  }
);

/**
 * POST /:id/comment - 添加订单备注/留言
 */
app.post('/:id/comment', zValidator('json', AddOrderCommentSchema), async (c) => {
  const { env } = c;
  const user = c.get('user');
  const actor = getAdminActor(user);
  const id = c.req.param('id');
  // SOTA: Payload key mismatch fix (frontend sends 'comment', backend expected 'content')
  const { comment } = c.req.valid('json');

  if (!comment) {
    throw new BadRequestError(MSG.COMMON.INVALID_PARAMS);
  }

  const repo = new OrderRepository(env.DB);
  const order = await requireEntity(
    repo.findById(id),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );
  assertOrderInRequestScope(c, order);
  assertOrderIsActiveForMutation(order);

  // ORD-10：单批原子执行归档守卫 + unread_by_sales + 时间轴 + Outbox，消除并发归档 TOCTOU
  const timestamp = Date.now();
  const commandId = generateId();
  const correlationId = c.get('traceId') || commandId;
  const timelineStmt = repo.timelineRepo.createInsertStatement(id, {
    actionType: 'comment',
    actorType: 'admin',
    actorId: actor.id,
    actorName: actor.name,
    comment,
  });
  const outboxRepo = new DomainOutboxRepository(env.DB);
  const outboxStatements = outboxRepo.buildInsertStatements(
    [
      {
        id: generateId(),
        command_id: commandId,
        sequence_in_command: 1,
        event_type: 'order_comment_created_by_admin',
        event_version: 1,
        aggregate_type: 'order',
        aggregate_id: id,
        correlation_id: correlationId,
        causation_id: commandId,
        idempotency_key: `${commandId}:${id}:order_comment_created_by_admin:1`,
        payload_json: JSON.stringify({
          order_id: id,
          order_no: order?.orderNo || id,
          salesperson_id: order?.salespersonId || null,
          actor_name: actor.name,
          comment,
        }),
        occurred_at: timestamp,
      },
    ],
    (event) => getDomainEventDefinition(event.event_type).consumers
  );

  try {
    await executeAtomicBatch(env.DB, [
      env.DB.prepare(
        'UPDATE orders SET unread_by_sales = 1, updated_at = ? WHERE id = ? AND archived_at IS NULL'
      ).bind(timestamp, id),
      buildPreviousWriteAssertionStatement(env.DB),
      ...(timelineStmt ? [timelineStmt] : []),
      ...outboxStatements,
    ]);
  } catch (error) {
    if (isPreviousWriteAssertionError(error)) {
      throw new ConflictError('订单已归档或已被删除，无法添加备注');
    }
    throw error;
  }

  scheduleOutboxProcessing(c, `order-comment:${id}`);
  scheduleAuditEvent(c, {
    domain: 'orders',
    action: 'order.comment.create',
    result: 'success',
    severity: 'normal',
    targetType: 'order',
    targetId: id,
    target_label: order?.orderNo || id,
    summary: `${actor.name} added a comment to order ${order?.orderNo || id}`,
    metadata: { comment },
  });
  return c.json({ success: true, message: MSG.ORDER.COMMENT_ADDED });
});

/**
 * POST /:id/archive - 归档订单（软删除）
 */
app.post('/:id/archive', async (c) => {
  const { env } = c;
  const user = c.get('user');
  const id = c.req.param('id');
  const orderRepo = new OrderRepository(env.DB);
  const order = await orderRepo.findById(id);
  if (!order) throw new NotFoundError(MSG.ORDER.NOT_FOUND);
  assertOrderInRequestScope(c, order);

  // B-H2：存在活跃预留时拒绝归档——归档后行级 release 命令被
  // order_lines 的活跃订单守卫拒绝，预留将永久无法回收
  const progress = await orderRepo.getLineProgressTotals(id);
  if (progress.reserved_qty > 0) {
    throw new BadRequestError(
      `订单存在 ${progress.reserved_qty} 件预留库存，请先释放预留后再归档`
    );
  }

  // 订单级需求预留同样阻止归档：归档后状态机入口被 assertOrderIsActiveForMutation
  // 拒绝，DemandService 的终态释放不可达，hold 永久泄漏（审查 B8）
  if (ORDER_RESERVATION_ACTIVE_STATUSES.has(order.status)) {
    throw new BadRequestError(
      `订单处于 ${order.status} 状态，仍持有库存需求预留，无法归档；` +
        '请先将订单流转至终态（作废/完成）释放预留后再归档'
    );
  }

  await orderRepo.archive(id, user?.id || null);

  scheduleAuditEvent(c, {
    domain: 'orders',
    action: 'order.archive',
    result: 'success',
    severity: 'normal',
    targetType: 'order',
    targetId: id,
    target_label: order.orderNo,
    summary: `${user?.name || 'Admin'} archived order ${order.orderNo}`,
  });

  return c.json({ success: true, message: '订单已归档' });
});

/**
 * POST /:id/restore - 恢复已归档订单
 */
app.post('/:id/restore', async (c) => {
  const { env } = c;
  const user = c.get('user');
  const id = c.req.param('id');
  const orderRepo = new OrderRepository(env.DB);
  const order = await orderRepo.findById(id);
  if (!order) throw new NotFoundError(MSG.ORDER.NOT_FOUND);
  assertOrderInRequestScope(c, order);

  await orderRepo.restore(id);

  // ORD-10：若恢复的是历史归档且处于预留活跃态的订单，补回对应未发货行需求预留
  const restoredStatus = normalizeOrderStatus(order.status) || order.status;
  if (order.archivedAt && ORDER_RESERVATION_ACTIVE_STATUSES.has(restoredStatus)) {
    const demandService = new DemandService(env.DB);
    const transitions = buildOrderDemandSyncTransitionsByLines({
      orderId: id,
      previousStatus: null,
      nextStatus: restoredStatus,
      previousLines: [],
      nextLines: Array.isArray(order.lines) ? order.lines : [],
      previousFallback: {},
      nextFallback: {
        productId: order.productId || null,
        variantId: order.variantId || null,
        quantity: order.quantity || 0,
      },
    });
    if (transitions.length > 0) {
      const { statements: demandStmts, affectedVariantIds } =
        demandService.buildSyncStatements(transitions);
      if (demandStmts.length > 0) {
        await executeAtomicBatch(env.DB, demandStmts);
        await demandService.refreshProjectionsByVariantIds(affectedVariantIds);
      }
    }
  }

  scheduleAuditEvent(c, {
    domain: 'orders',
    action: 'order.restore',
    result: 'success',
    severity: 'normal',
    targetType: 'order',
    targetId: id,
    target_label: order.orderNo,
    summary: `${user?.name || 'Admin'} restored order ${order.orderNo}`,
  });

  return c.json({ success: true, message: '订单已恢复' });
});

/**
 * DELETE /:id - 彻底删除订单 (Cascading Delete)
 */
app.delete('/:id', async (c) => {
  const { env } = c;
  const user = c.get('user');
  await assertAdminFull(c, user);

  const id = c.req.param('id');
  const orderRepo = new OrderRepository(env.DB);
  const order = await orderRepo.findById(id);
  if (!order) {
    throw new NotFoundError(MSG.ORDER.NOT_FOUND);
  }

  // B-M1：彻底删除不可逆且不做库存补偿——已发货/已预留的履约事实必须
  // 先经 void 流转清理（void 会释放预留、拒绝已发货订单），此处兜底拒绝
  const progress = await orderRepo.getLineProgressTotals(id);
  if (progress.shipped_qty > 0 || progress.reserved_qty > 0) {
    throw new BadRequestError(
      `订单存在履约进度（已发货 ${progress.shipped_qty} 件 / 预留 ${progress.reserved_qty} 件），` +
        '无法彻底删除；请先作废订单并释放预留'
    );
  }

  // 订单级需求预留（inventory_balances.reserved）不体现在行级进度上：
  // 预留活跃的订单被硬删除后 hold 永久泄漏、可用库存长期被低估
  //（审查 B8）。与 B-M1 同理：先经 void 释放预留再删除
  if (ORDER_RESERVATION_ACTIVE_STATUSES.has(order.status)) {
    throw new BadRequestError(
      `订单处于 ${order.status} 状态，仍持有库存需求预留，无法彻底删除；` +
        '请先将订单作废（void）释放预留后再删除'
    );
  }

  // R7（F7）：存在收款/退款流水的订单不可硬删除——payments 对 orders 是
  // ON DELETE CASCADE，硬删除会物理抹掉资金往来记录（收款、退款、时间轴），
  // 只剩一条审计事件，对账断层且不可恢复。资金订单请保留 void 状态或先
  // 导出线下归档
  const paymentCountRow = await env.DB.prepare(
    'SELECT COUNT(*) AS count FROM payments WHERE order_id = ?'
  )
    .bind(id)
    .first();
  const paymentCount = Number(paymentCountRow?.count) || 0;
  if (paymentCount > 0) {
    throw new ConflictError(
      `订单存在 ${paymentCount} 条收款/退款记录，无法彻底删除（资金流水不可逆丢失）；` +
        '请将订单作废保留流水，如需清理请先导出归档并线下确认'
    );
  }

  await orderRepo.deleteOrderCascading(id);
  const publisher = new DomainOutboxPublisher(env.DB);
  await publisher.publish([
    {
      event_type: 'order_deleted_by_admin',
      aggregate_type: 'order',
      aggregate_id: id,
      payload: {
        order_id: id,
        order_no: order?.orderNo || id,
        salesperson_id: order?.salespersonId || null,
        actor_name: user?.name || 'Admin',
        // 行已级联删除，变体清单只能在删除前采集（P-M4：消费端据此做增量刷新）
        variant_ids: (order?.lines || [])
          .map((line) => line?.variantId || line?.variant_id || null)
          .filter(Boolean),
      },
    },
  ]);
  scheduleOutboxProcessing(c, `order-delete:${id}`);
  scheduleAuditEvent(c, {
    domain: 'orders',
    action: 'order.delete',
    result: 'success',
    severity: 'critical',
    targetType: 'order',
    targetId: id,
    target_label: order?.orderNo || id,
    summary: `${user?.name || 'Admin'} deleted order ${order?.orderNo || id}`,
    metadata: { salespersonId: order?.salespersonId || null },
  });

  return c.json({ success: true, message: MSG.ORDER.DELETE_SUCCESS });
});

export default app;
