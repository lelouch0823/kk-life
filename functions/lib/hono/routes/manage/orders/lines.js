import { Hono } from 'hono';
import { OrderLineCommandSchema } from '../../../schemas/order.js';
import { BadRequestError, NotFoundError } from '../../../errors.js';
import { OrderLineFulfillmentService } from '../../../../../services/OrderLineFulfillmentService/index.js';
import { DomainOutboxRepository } from '../../../../../repositories/DomainOutboxRepository.js';
import { getDomainEventDefinition } from '../../../../../services/DomainEventCatalog.js';
import { OrderRepository } from '../../../../../repositories/OrderRepository.js';
import { parsePositiveLineCommandQuantity } from '../../../../../services/order-line-shared.js';
import { OrderTimelineRepository } from '../../../../../repositories/OrderTimelineRepository.js';
import { generateId, now } from '../../../../../api/utils/id.js';
import { declareAuditRoutes } from '../../../_shared/audit-route-contract.js';
import { scheduleAuditEvent } from '../../../_shared/audit-helpers.js';
import { scheduleOutboxProcessing } from '../../_shared/outbox-helpers.js';
import { runIdempotentCommand, buildRequestFingerprint } from '../../_shared/command-idempotency.js';
import { MSG } from '../../../../../_shared/utils.js';
import { assertOrderInRequestScope } from './authz-helpers.js';

const app = new Hono();
const ARCHIVED_ORDER_MUTATION_MESSAGE = '订单已归档，请先恢复后再修改';

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/:id/lines/:lineId/reserve',
    domain: 'orders',
    action: 'order.line.reserve',
    severity: 'high',
    targetType: 'order',
  },
  {
    method: 'POST',
    path: '/:id/lines/:lineId/release',
    domain: 'orders',
    action: 'order.line.release',
    severity: 'high',
    targetType: 'order',
  },
  {
    method: 'POST',
    path: '/:id/lines/:lineId/ship',
    domain: 'orders',
    action: 'order.line.ship',
    severity: 'high',
    targetType: 'order',
  },
  {
    method: 'POST',
    path: '/:id/lines/:lineId/unship',
    domain: 'orders',
    action: 'order.line.unship',
    severity: 'high',
    targetType: 'order',
  },
  {
    method: 'POST',
    path: '/:id/lines/:lineId/return',
    domain: 'orders',
    action: 'order.line.return',
    severity: 'high',
    targetType: 'order',
  },
  {
    method: 'POST',
    path: '/:id/lines/:lineId/returns/:returnId/cancel',
    domain: 'orders',
    action: 'order.line.return.cancel',
    severity: 'high',
    targetType: 'order',
  },
]);

function assertOrderIsActiveForMutation(order) {
  if (order?.archivedAt || order?.archived_at) {
    throw new BadRequestError(ARCHIVED_ORDER_MUTATION_MESSAGE);
  }
}

const ORDER_STATUS_BLOCKED_COMMANDS = new Set(['reserve', 'ship', 'unship', 'return']);

function buildTimelineComment({ action, lineId, quantity, reason = '', note = '' }) {
  if (action === 'ship') return `订单行 ${lineId} 出货 ${quantity} 件`;
  if (action === 'unship') return `订单行 ${lineId} 撤销出货 ${quantity} 件`;
  if (action === 'return') {
    const parts = [`订单行 ${lineId} 退回 ${quantity} 件`];
    if (reason) parts.push(`原因：${reason}`);
    if (note) parts.push(`备注：${note}`);
    return parts.join('，');
  }
  return '';
}

function buildFollowupOutboxStatements(db, { action, orderId, lineId, quantity, body, actorName, order, commandId }) {
  if (action !== 'return') return [];

  const timestamp = now();
  const effectiveCommandId = commandId || generateId();
  const payload = {
    order_id: orderId,
    order_no: order?.orderNo || order?.order_no || '',
    order_line_id: lineId,
    salesperson_id: order?.salespersonId || order?.salesperson_id || null,
    quantity,
    reason: String(body?.reason || '').trim(),
    note: String(body?.note || '').trim(),
    actor_name: actorName || 'Admin',
  };

  const outboxRepo = new DomainOutboxRepository(db);
  const events = [
    {
      id: generateId(),
      command_id: effectiveCommandId,
      sequence_in_command: 1,
      event_type: 'order_return_created',
      event_version: 1,
      aggregate_type: 'order',
      aggregate_id: orderId,
      correlation_id: effectiveCommandId,
      causation_id: effectiveCommandId,
      idempotency_key: `${effectiveCommandId}:${lineId}:order_return_created`,
      payload_json: JSON.stringify(payload),
      occurred_at: timestamp,
    },
    {
      id: generateId(),
      command_id: effectiveCommandId,
      sequence_in_command: 2,
      event_type: 'order_return_restocked',
      event_version: 1,
      aggregate_type: 'order',
      aggregate_id: orderId,
      correlation_id: effectiveCommandId,
      causation_id: effectiveCommandId,
      idempotency_key: `${effectiveCommandId}:${lineId}:order_return_restocked`,
      payload_json: JSON.stringify(payload),
      occurred_at: timestamp,
    },
  ];
  return outboxRepo.buildInsertStatements(
    events,
    (event) => getDomainEventDefinition(event.event_type).consumers
  );
}

async function handleLineCommand(c, action, prepareFn) {
  const orderId = c.req.param('id');
  const lineId = c.req.param('lineId');
  const user = c.get('user');
  let rawBody;
  try {
    rawBody = await c.req.json();
  } catch {
    throw new BadRequestError('Invalid JSON body');
  }

  const parsed = OrderLineCommandSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new BadRequestError(parsed.error.issues.map((i) => i.message).join('; '));
  }
  const body = parsed.data;
  const quantity = parsePositiveLineCommandQuantity(body);
  const payload = { ...body, quantity };

  if (!['reserve', 'release', 'ship', 'unship', 'return'].includes(action)) {
    throw new Error(`Unsupported order line action: ${action}`);
  }

  const service = new OrderLineFulfillmentService(c.env.DB);
  const timelineRepo = new OrderTimelineRepository(c.env.DB);
  const orderRepo = new OrderRepository(c.env.DB);
  const order = await orderRepo.findById(orderId);
  if (!order) throw new NotFoundError(MSG.ORDER.NOT_FOUND);
  assertOrderInRequestScope(c, order);
  assertOrderIsActiveForMutation(order);
  if (ORDER_STATUS_BLOCKED_COMMANDS.has(action) && ['void', 'rejected'].includes(order.status)) {
    throw new BadRequestError(
      `订单状态为 ${order.status}，不允许执行 ${action} 操作；请先恢复订单状态`
    );
  }

  const actorName = user?.name || 'Admin';
  let preparedBatch = null;

  // ORD-07：行级履约命令全量接入 prepareAtomicBatch，将业务写 + 时间轴 + 退货事件 + 幂等终结合并至单一 D1 batch
  return runIdempotentCommand(c, {
    commandType: `order_line_${action}`,
    requestFingerprint: buildRequestFingerprint({ orderId, lineId, payload }),
    mismatchMessage: '同一个幂等键不能提交不同的行级操作请求',
    inFlightMessage: '当前幂等键对应的行级操作仍在处理中',
    requireIdempotencyKey: true,
    deleteReservationOnFailure: true,
    prepareAtomicBatch: async ({ reservation }) => {
      const commandId = reservation.record?.command_id || null;
      const timelineComment = buildTimelineComment({
        action,
        lineId,
        quantity,
        reason: body?.reason,
        note: body?.note,
      });
      const followupOutboxStatements = buildFollowupOutboxStatements(c.env.DB, {
        action,
        orderId,
        lineId,
        quantity,
        body,
        actorName,
        order,
        commandId,
      });
      const timelineStmt = timelineComment
        ? timelineRepo.createInsertStatement(orderId, {
            actionType: 'comment',
            actorType: 'admin',
            actorId: user?.id || null,
            actorName,
            comment: timelineComment,
          })
        : null;

      preparedBatch = await prepareFn(service, orderId, lineId, payload, {
        actorId: user?.id || null,
        actorName,
        extraStatementSlots:
          (timelineStmt ? 1 : 0) + followupOutboxStatements.length + 2,
      });

      const statements = [
        ...preparedBatch.statements,
        ...(timelineStmt ? [timelineStmt] : []),
        ...followupOutboxStatements,
      ];

      // 保持前端契约兼容边界：保留顶层 success: true 以及全部既有顶层字段（order_id/order_line_id/action/quantity/order_line/inventory）
      return {
        statements,
        responseBody: {
          success: true,
          ...preparedBatch.result,
        },
      };
    },
    mapDomainError: (error) => {
      throw service.mapBatchError(
        error,
        preparedBatch?.conflictMessage || 'order line was modified concurrently'
      );
    },
    onSuccess: async () => {
      if (preparedBatch?.refreshProjections && preparedBatch?.variantId) {
        await service.refreshInventoryProjections(preparedBatch.variantId);
      }
      scheduleAuditEvent(c, {
        domain: 'orders',
        action:
          action === 'reserve'
            ? 'order.line.reserve'
            : action === 'release'
              ? 'order.line.release'
              : action === 'ship'
                ? 'order.line.ship'
                : action === 'unship'
                  ? 'order.line.unship'
                  : 'order.line.return',
        result: 'success',
        severity: 'high',
        targetType: 'order',
        targetId: orderId,
        summary: `${actorName} executed ${action} on order line ${lineId}`,
        metadata: {
          orderLineId: lineId,
          quantity,
          action,
          ...(body?.reason ? { reason: body.reason } : {}),
        },
      });
      scheduleOutboxProcessing(c, `order-line-${action}:${orderId}:${lineId}`);
    },
  });
}

app.post('/:id/lines/:lineId/reserve', async (c) =>
  handleLineCommand(c, 'reserve', (service, orderId, lineId, payload, options) =>
    service.prepareReserveLine(orderId, lineId, payload, options)
  )
);

app.post('/:id/lines/:lineId/release', async (c) =>
  handleLineCommand(c, 'release', (service, orderId, lineId, payload, options) =>
    service.prepareReleaseLine(orderId, lineId, payload, options)
  )
);

app.post('/:id/lines/:lineId/ship', async (c) =>
  handleLineCommand(c, 'ship', (service, orderId, lineId, payload, options) =>
    service.prepareShipLine(orderId, lineId, payload, options)
  )
);

app.post('/:id/lines/:lineId/unship', async (c) =>
  handleLineCommand(c, 'unship', (service, orderId, lineId, payload, options) =>
    service.prepareUnshipLine(orderId, lineId, payload, options)
  )
);

app.post('/:id/lines/:lineId/return', async (c) =>
  handleLineCommand(c, 'return', (service, orderId, lineId, payload, options) =>
    service.prepareReturnLine(orderId, lineId, payload, options)
  )
);

/**
 * POST /:id/lines/:lineId/returns/:returnId/cancel - 冲正退货（单 batch 事务幂等命令）
 */
app.post('/:id/lines/:lineId/returns/:returnId/cancel', async (c) => {
  const orderId = c.req.param('id');
  const lineId = c.req.param('lineId');
  const returnId = c.req.param('returnId');
  const user = c.get('user');

  const service = new OrderLineFulfillmentService(c.env.DB);
  const orderRepo = new OrderRepository(c.env.DB);
  const order = await orderRepo.findById(orderId);
  if (!order) throw new NotFoundError(MSG.ORDER.NOT_FOUND);
  assertOrderInRequestScope(c, order);
  assertOrderIsActiveForMutation(order);

  const actorName = user?.name || 'Admin';
  let preparedBatch = null;

  return runIdempotentCommand(c, {
    commandType: 'order_line_return_cancel',
    requestFingerprint: buildRequestFingerprint({ orderId, lineId, returnId }),
    mismatchMessage: '同一个幂等键不能提交不同的退货冲正请求',
    inFlightMessage: '当前幂等键对应的退货冲正仍在处理中',
    requireIdempotencyKey: true,
    deleteReservationOnFailure: true,
    prepareAtomicBatch: async () => {
      preparedBatch = await service.prepareCancelReturn(orderId, lineId, returnId, {
        actorId: user?.id || null,
        actorName,
      });
      return {
        statements: preparedBatch.statements,
        responseBody: { success: true, data: preparedBatch.result },
      };
    },
    mapDomainError: (error) => {
      throw service.mapBatchError(
        error,
        preparedBatch?.conflictMessage || 'order was modified concurrently'
      );
    },
    onSuccess: async () => {
      if (preparedBatch?.refreshProjections && preparedBatch?.variantId) {
        await service.refreshInventoryProjections(preparedBatch.variantId);
      }
      scheduleAuditEvent(c, {
        domain: 'orders',
        action: 'order.line.return.cancel',
        result: 'success',
        severity: 'high',
        targetType: 'order',
        targetId: orderId,
        summary: `${actorName} cancelled return ${returnId} on order line ${lineId}`,
        metadata: { orderLineId: lineId, orderReturnId: returnId },
      });
      scheduleOutboxProcessing(c, `order-line-return-cancel:${orderId}:${lineId}`);
    },
  });
});

export default app;
