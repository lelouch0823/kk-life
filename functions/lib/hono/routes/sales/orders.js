import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import {
  CreateOrderSchema,
  AddCommentSchema,
  UpdateSalesOrderSchema,
} from '../../schemas/sales.js';
import { PreorderPrecheckRequestSchema } from '../../schemas/preorder-triage.js';
import { MSG } from '../../../../_shared/utils.js';
import { normalizeOrderStatusFilterToken } from '../../../../api/utils/constants.js';
import { OrderRepository } from '../../../../repositories/OrderRepository.js';
import { PreorderRuleCheckService } from '../../../../services/PreorderRuleCheckService.js';
import { parsePagination, requireEntity } from '../../_shared/route-helpers.js';
import { NotFoundError, ForbiddenError } from '../../errors.js';
import { withCache } from '../../middleware/cache.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { scheduleOutboxProcessing } from '../_shared/outbox-helpers.js';
import { publishSingleDomainEventAndPoll } from '../../_shared/domain-outbox.js';
import {
  listOrderReturnHistory,
  listOrderShipmentHistory,
} from '../../../../repositories/order/history-queries.js';
import { OrderTimelineRepository } from '../../../../repositories/OrderTimelineRepository.js';
import { runIdempotentCommand, buildRequestFingerprint } from '../_shared/command-idempotency.js';
import {
  SalesOrderApplicationService,
  enrichSalesOrderDetail,
  enrichSalesOrderListItems,
} from '../../../../services/SalesOrderApplicationService.js';
import { buildSalesAuditActor } from './_shared/audit-actor.js';

const app = new Hono();

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'sales-orders',
    action: 'sales.order.create',
    severity: 'high',
    targetType: 'order',
  },
  {
    method: 'PATCH',
    path: '/:id/read',
    domain: 'sales-orders',
    action: 'sales.order.read',
    severity: 'normal',
    targetType: 'order',
  },
  {
    method: 'POST',
    path: '/:id/read',
    domain: 'sales-orders',
    action: 'sales.order.read',
    severity: 'normal',
    targetType: 'order',
  },
  {
    method: 'PATCH',
    path: '/:id',
    domain: 'sales-orders',
    action: 'sales.order.update',
    severity: 'high',
    targetType: 'order',
  },
  {
    method: 'PUT',
    path: '/:id',
    domain: 'sales-orders',
    action: 'sales.order.update',
    severity: 'high',
    targetType: 'order',
  },
  {
    method: 'DELETE',
    path: '/:id',
    domain: 'sales-orders',
    action: 'sales.order.void',
    severity: 'high',
    targetType: 'order',
  },
  {
    method: 'POST',
    path: '/:id/comment',
    domain: 'sales-orders',
    action: 'sales.order.comment.create',
    severity: 'normal',
    targetType: 'order',
  },
]);

/**
 * GET / - 获取订单列表
 */
app.get('/', withCache(20), async (c) => {
  const salesperson = c.get('salesperson');
  const { env } = c;
  const { page, limit } = parsePagination(c);
  const status = c.req.query('status');
  const search = c.req.query('search') || '';

  const orderRepo = new OrderRepository(env.DB);
  const result = await orderRepo.listBySalesperson(salesperson.id, {
    status: normalizeOrderStatusFilterToken(status),
    search: search.trim(),
    page,
    limit,
  });

  const enrichedItems = await enrichSalesOrderListItems(env.DB, result.items);

  return c.json({
    success: true,
    data: enrichedItems,
    pagination: {
      page: result.page,
      limit: result.limit,
      total: result.total,
      totalPages: result.totalPages,
    },
  });
});

/**
 * POST /precheck - 销售提报阶段一确定性规则实时预检（非变更性只读预览，软预警不阻断）
 * 严格销售安全边界：绝不返回成本价、采购底价或供应商字段。
 */
app.post('/precheck', zValidator('json', PreorderPrecheckRequestSchema), async (c) => {
  const salesperson = c.get('salesperson');
  const dataScope = c.get('dataScope') || null;
  const data = c.req.valid('json');

  const hasAuthoritativeStoreScope = Array.isArray(salesperson.salesStoreIds);
  const allowedStoreIds = hasAuthoritativeStoreScope
    ? [...new Set(salesperson.salesStoreIds.map((id) => String(id || '').trim()).filter(Boolean))]
    : salesperson.storeId
      ? [String(salesperson.storeId).trim()]
      : [];
  const isUnifiedAccount = Boolean(salesperson.isUnifiedUser || salesperson.isUnified);
  const isGlobalSalesWriter = Boolean(
    salesperson.isGlobalSales || dataScope?.isGlobalWrite
  );
  const requestedStoreId = data.storeId ? String(data.storeId).trim() : '';

  // ORD-08：统一认证销售被撤销全部门店授权时（salesStoreIds=[]）绝不回退历史 storeId
  if (isUnifiedAccount && !isGlobalSalesWriter && allowedStoreIds.length === 0) {
    throw new ForbiddenError('当前销售账号未绑定可用门店，无权查询预审信息');
  }

  const fallbackStoreId =
    hasAuthoritativeStoreScope && !isGlobalSalesWriter
      ? salesperson.storeId && allowedStoreIds.includes(salesperson.storeId)
        ? salesperson.storeId
        : allowedStoreIds[0] || null
      : salesperson.storeId || allowedStoreIds[0] || null;
  const effectiveStoreId = requestedStoreId || fallbackStoreId;

  if (
    effectiveStoreId &&
    !isGlobalSalesWriter &&
    !allowedStoreIds.includes(effectiveStoreId)
  ) {
    throw new ForbiddenError('无权代表未授权门店查询预审信息');
  }

  const viewerStoreIds = hasAuthoritativeStoreScope
    ? allowedStoreIds
    : salesperson.storeId
      ? [String(salesperson.storeId).trim()]
      : [];

  const inputLines =
    Array.isArray(data.lines)
      ? data.lines.map((line, idx) => ({
          key: line.key || line.lineId || `line-${idx + 1}`,
          lineId: line.lineId || null,
          productId: line.productId || null,
          variantId: line.variantId || null,
          quantity: line.quantity || 1,
          deadline: line.deadline || data.deadline || '',
        }))
      : [
          {
            key: 'single',
            lineId: null,
            productId: data.productId || null,
            variantId: data.variantId || null,
            quantity: data.quantity || 1,
            deadline: data.deadline || '',
          },
        ];

  const service = new PreorderRuleCheckService(c.env.DB);
  const result = await service.evaluateLines({
    lines: inputLines,
    storeId: effectiveStoreId,
    deadline: data.deadline || '',
    scope: dataScope,
    viewerStoreIds,
  });

  return c.json({ success: true, data: result });
});

/**
 * POST / - 创建订单（前置校验 + 事务内原子幂等提交）
 */
app.post('/', zValidator('json', CreateOrderSchema), async (c) => {
  const salesperson = c.get('salesperson');
  const data = c.req.valid('json');
  const { env } = c;
  const appService = new SalesOrderApplicationService(env.DB);

  // 前置完成门店权限、商品/非卖品与附件范围校验，避免非法入参污染 Idempotency-Key
  const preparedInput = await appService.validateAndPrepareCreate(salesperson, data, {
    dataScope: c.get('dataScope') || null,
  });

  let createdAffectedVariantIds = [];
  return runIdempotentCommand(c, {
    commandType: 'sales_order_create',
    scopeKey: `sales_order_create:${salesperson.id}`,
    requestFingerprint: buildRequestFingerprint({ salespersonId: salesperson.id, data }),
    mismatchMessage: '同一个幂等键不能提交不同的销售订单请求',
    inFlightMessage: '当前幂等键对应的销售订单请求仍在处理中',
    successStatus: 201,
    requireIdempotencyKey: true,
    deleteReservationOnFailure: true,
    prepareAtomicBatch: async () => {
      const prepared = await appService.prepareCreateBatch({
        salesperson,
        data,
        prepared: preparedInput,
        correlationId: c.get('traceId') || null,
        extraStatementSlots: 2,
      });
      createdAffectedVariantIds = prepared.affectedVariantIds;
      return {
        statements: prepared.statements,
        responseBody: prepared.responseBody,
      };
    },
    onSuccess: async (responseBody) => {
      const { id: persistedOrderId, orderNo: persistedOrderNo } = responseBody.data;
      if (preparedInput.fileIds.length > 0) {
        await appService.creationService.archiveFiles(env, preparedInput.fileIds, persistedOrderNo);
      }
      if (createdAffectedVariantIds.length > 0) {
        try {
          await appService.demandService.refreshProjectionsByVariantIds(createdAffectedVariantIds);
        } catch (projErr) {
          console.error(
            '[sales/orders] refreshProjectionsByVariantIds failed after create commit:',
            projErr?.message || projErr
          );
        }
      }
      scheduleOutboxProcessing(c, `sales-order-create:${persistedOrderId}`);
      scheduleAuditEvent(c, {
        domain: 'sales-orders',
        action: 'sales.order.create',
        result: 'success',
        severity: 'high',
        targetType: 'order',
        targetId: persistedOrderId,
        target_label: persistedOrderNo,
        summary: `${salesperson.name} created order ${persistedOrderNo}`,
        metadata: {
          salespersonId: salesperson.id,
          productId: data.productId || null,
          variantId: preparedInput.effectiveVariantId,
          lineCount: preparedInput.lineCount,
          totalQuantity: preparedInput.totalQuantity,
        },
        ...buildSalesAuditActor(c, salesperson),
      });
    },
  });
});

/**
 * GET /:id - 获取订单详情（ORD-09：仅在未读时才写 markAsRead + 发 Outbox 事件，消除 GET 写放大）
 */
app.get('/:id', async (c) => {
  const salesperson = c.get('salesperson');
  const orderId = c.req.param('id');
  const { env } = c;

  const orderRepo = new OrderRepository(env.DB);
  const order = await requireEntity(
    orderRepo.findByIdAndSalesperson(orderId, salesperson.id),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );

  const tplRepo = new OrderTimelineRepository(env.DB);

  const [files, timeline, shipments, returns, enrichedOrder] = await Promise.all([
    orderRepo.getFiles(orderId),
    tplRepo.getTimeline(orderId),
    listOrderShipmentHistory(env.DB, orderId),
    listOrderReturnHistory(env.DB, orderId),
    enrichSalesOrderDetail(env.DB, order),
  ]);

  if (order.unreadBySales) {
    await orderRepo.markAsRead(orderId, 'sales');
    await publishSingleDomainEventAndPoll(
      c,
      {
        event_type: 'order_read_by_sales',
        aggregate_type: 'order',
        aggregate_id: orderId,
        payload: {
          order_id: orderId,
          salesperson_id: salesperson.id,
        },
      },
      `order-read-sales:${orderId}`
    );
  }

  return c.json({
    success: true,
    data: {
      ...enrichedOrder,
      files,
      timeline,
      shipments,
      returns,
    },
  });
});

/**
 * PATCH / POST /:id/read - 标记订单已读（POST 别名兼容微信小程序 wx.request 不支持 PATCH）
 */
const markSalesOrderReadHandler = async (c) => {
  const salesperson = c.get('salesperson');
  const orderId = c.req.param('id');
  const { env } = c;

  const orderRepo = new OrderRepository(env.DB);
  await requireEntity(
    orderRepo.findByIdAndSalesperson(orderId, salesperson.id),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );
  await orderRepo.markAsRead(orderId, 'sales');
  await publishSingleDomainEventAndPoll(
    c,
    {
      event_type: 'order_read_by_sales',
      aggregate_type: 'order',
      aggregate_id: orderId,
      payload: {
        order_id: orderId,
        salesperson_id: salesperson.id,
      },
    },
    `order-read-sales:${orderId}`
  );
  scheduleAuditEvent(c, {
    domain: 'sales-orders',
    action: 'sales.order.read',
    result: 'success',
    severity: 'normal',
    targetType: 'order',
    targetId: orderId,
    target_label: orderId,
    summary: `${salesperson.name} marked order ${orderId} as read`,
    ...buildSalesAuditActor(c, salesperson),
  });

  return c.json({ success: true, message: MSG.ORDER.ALREADY_READ });
};

app.patch('/:id/read', markSalesOrderReadHandler);
app.post('/:id/read', markSalesOrderReadHandler);

/**
 * PATCH / PUT /:id - 修改订单（单批原子更新 + 多行保护 + void/rejected 重开原子合并；PUT 别名兼容小程序）
 */
const updateSalesOrderHandler = async (c) => {
  const salesperson = c.get('salesperson');
  const orderId = c.req.param('id');
  const body = c.req.valid('json');
  const { env } = c;

  const orderRepo = new OrderRepository(env.DB);
  const order = await requireEntity(
    orderRepo.findByIdAndSalesperson(orderId, salesperson.id),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );

  const appService = new SalesOrderApplicationService(env.DB);
  const result = await appService.updateSalesOrder({
    order,
    salesperson,
    body,
    correlationId: c.get('traceId') || null,
  });

  if (result.hasMutations) {
    scheduleOutboxProcessing(c, `sales-order-update:${orderId}`);
  }
  scheduleAuditEvent(c, {
    domain: 'sales-orders',
    action: 'sales.order.update',
    result: 'success',
    severity: 'high',
    targetType: 'order',
    targetId: orderId,
    target_label: order.orderNo,
    summary: `${salesperson.name} updated order ${order.orderNo}`,
    metadata: {
      reason: result.reason,
      productId: result.productId,
      variantId: result.variantId,
    },
    ...buildSalesAuditActor(c, salesperson),
  });

  return c.json({ success: true, message: MSG.ORDER.UPDATE_SUCCESS });
};

app.patch('/:id', zValidator('json', UpdateSalesOrderSchema), updateSalesOrderHandler);
app.put('/:id', zValidator('json', UpdateSalesOrderSchema), updateSalesOrderHandler);

/**
 * DELETE /:id - 作废订单（单批原子状态机）
 */
app.delete('/:id', async (c) => {
  const salesperson = c.get('salesperson');
  const orderId = c.req.param('id');
  const { env } = c;

  const orderRepo = new OrderRepository(env.DB);
  const order = await requireEntity(
    orderRepo.findByIdAndSalesperson(orderId, salesperson.id),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );

  const appService = new SalesOrderApplicationService(env.DB);
  await appService.voidSalesOrder({
    order,
    salesperson,
    correlationId: c.get('traceId') || null,
  });

  scheduleOutboxProcessing(c, `sales-order-status:${orderId}:void`);
  scheduleAuditEvent(c, {
    domain: 'sales-orders',
    action: 'sales.order.void',
    result: 'success',
    severity: 'high',
    targetType: 'order',
    targetId: orderId,
    target_label: order.orderNo,
    summary: `${salesperson.name} voided order ${order.orderNo}`,
    changes_json: { before: { status: order.status }, after: { status: 'void' } },
    ...buildSalesAuditActor(c, salesperson),
  });

  return c.json({ success: true, message: MSG.ORDER.VOID_SUCCESS });
});

/**
 * POST /:id/comment - 添加留言（单批原子归档守卫 + 时间轴 + Outbox）
 */
app.post('/:id/comment', zValidator('json', AddCommentSchema), async (c) => {
  const salesperson = c.get('salesperson');
  const orderId = c.req.param('id');
  const { comment } = c.req.valid('json');
  const { env } = c;

  const orderRepo = new OrderRepository(env.DB);
  const order = await requireEntity(
    orderRepo.findByIdAndSalesperson(orderId, salesperson.id),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );

  const appService = new SalesOrderApplicationService(env.DB);
  const result = await appService.addSalesOrderComment({
    order,
    salesperson,
    comment,
    correlationId: c.get('traceId') || null,
  });

  scheduleOutboxProcessing(c, `sales-order-comment:${orderId}`);
  scheduleAuditEvent(c, {
    domain: 'sales-orders',
    action: 'sales.order.comment.create',
    result: 'success',
    severity: 'normal',
    targetType: 'order',
    targetId: orderId,
    target_label: order.orderNo,
    summary: `${salesperson.name} commented on order ${order.orderNo}`,
    metadata: { comment: result.comment },
    ...buildSalesAuditActor(c, salesperson),
  });
  return c.json({ success: true, message: MSG.ORDER.COMMENT_ADDED });
});

export default app;
