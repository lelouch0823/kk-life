/**
 * 采购单管理 API (Purchase Orders)
 * ==================================
 *
 * 支持采购单的创建、查询、状态变更、明细管理和成本分摊。
 * 采购单写命令统一经服务层整单锁与事务性 Outbox 执行，建单经 runIdempotentCommand 幂等收敛。
 *
 * @module routes/manage/purchase-orders
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { PurchaseOrderRepository } from '../../../../../repositories/PurchaseOrderRepository.js';
import { PurchaseOrderService } from '../../../../../services/PurchaseOrderService.js';
import { NotFoundError, ConflictError } from '../../../errors.js';
import { withCache } from '../../../middleware/cache.js';
import { requirePermission } from '../../../middleware/auth.js';
import { requireEntity } from '../../../_shared/route-helpers.js';
import { scheduleAuditEvent } from '../../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../../_shared/audit-route-contract.js';
import { runIdempotentCommand } from '../../_shared/command-idempotency.js';
import {
  CreatePurchaseOrderSchema,
  UpdatePurchaseOrderSchema,
  UpdatePurchaseOrderStatusSchema,
  CreateFromOrdersSchema,
} from '../../../schemas/purchase-order.js';
import {
  PURCHASE_ORDER_CREATE_COMMAND_TYPE,
  PURCHASE_ORDER_CREATE_FROM_ORDERS_COMMAND_TYPE,
  publishPurchaseOrderCacheEvent,
  requireCompletedPurchaseOrder,
  buildCreatedPurchaseOrderShell,
  buildPurchaseOrderCreateRequestFingerprint,
  buildPurchaseOrderCreateFromOrdersRequestFingerprint,
  getCreateCommandScopeKey,
  scheduleOutboxPoller,
} from './helpers.js';
import itemsRoutes from './items.js';
import receiptsRoutes from './receipts.js';

const app = new Hono();

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'purchase-orders',
    action: 'purchase_order.create',
    severity: 'high',
    targetType: 'purchase_order',
  },
  {
    method: 'POST',
    path: '/from-orders',
    domain: 'purchase-orders',
    action: 'purchase_order.create_from_orders',
    severity: 'high',
    targetType: 'purchase_order',
  },
  {
    method: 'PUT',
    path: '/:id',
    domain: 'purchase-orders',
    action: 'purchase_order.update',
    severity: 'high',
    targetType: 'purchase_order',
  },
  {
    method: 'PATCH',
    path: '/:id/status',
    domain: 'purchase-orders',
    action: 'purchase_order.status.change',
    severity: 'high',
    targetType: 'purchase_order',
  },
  {
    method: 'POST',
    path: '/:id/allocate',
    domain: 'purchase-orders',
    action: 'purchase_order.allocate',
    severity: 'high',
    targetType: 'purchase_order',
  },
]);

app.use('*', requirePermission('products:manage'));

// Mount sub-routes
app.route('/', receiptsRoutes);
app.route('/', itemsRoutes);

// ─── 列表 & 统计 ───────────────────────────────────────

/**
 * GET / — 采购单列表
 * Query: status, search, page, limit
 */
app.get('/', withCache(20), async (c) => {
  const url = new URL(c.req.url);
  const filters = {
    status: url.searchParams.get('status') || '',
    search: url.searchParams.get('search') || '',
    page: url.searchParams.get('page') || 1,
    limit: url.searchParams.get('limit') || 20,
  };

  const repo = new PurchaseOrderRepository(c.env.DB);
  const result = await repo.list(filters);

  const totalPages = Math.ceil((result.total || 0) / (result.limit || 20));
  return c.json({
    success: true,
    data: result.items,
    pagination: {
      page: result.page,
      limit: result.limit,
      total: result.total,
      totalPages,
    },
  });
});

/**
 * GET /stats — 采购统计概览
 */
app.get('/stats', withCache(30), async (c) => {
  const repo = new PurchaseOrderRepository(c.env.DB);
  const stats = await repo.getStats();
  return c.json({
    success: true,
    data: {
      ...stats,
      cancelled_count: Number(stats?.cancelled_count || 0),
    },
  });
});

/**
 * GET /suggestions — 智能采购建议
 */
app.get('/suggestions', withCache(20), async (c) => {
  const service = new PurchaseOrderService(c.env.DB);
  const suggestions = await service.getSuggestions();
  return c.json({ success: true, data: suggestions });
});

// ─── 详情 ──────────────────────────────────────────────

/**
 * GET /:id — 采购单详情 (含明细)
 */
app.get('/:id', withCache(20), async (c) => {
  const repo = new PurchaseOrderRepository(c.env.DB);
  const po = await requireEntity(
    repo.findById(c.req.param('id')),
    () => new NotFoundError('采购单不存在')
  );

  return c.json({ success: true, data: po });
});

// ─── 创建 ──────────────────────────────────────────────

/**
 * POST / — 创建采购单 (草稿)
 */
app.post('/', zValidator('json', CreatePurchaseOrderSchema), async (c) => {
  const body = c.req.valid('json');
  const repo = new PurchaseOrderRepository(c.env.DB);
  const service = new PurchaseOrderService(c.env.DB);
  const itemCount = Array.isArray(body.items) ? body.items.length : 0;

  return runIdempotentCommand(c, {
    commandType: PURCHASE_ORDER_CREATE_COMMAND_TYPE,
    scopeKey: getCreateCommandScopeKey(c, PURCHASE_ORDER_CREATE_COMMAND_TYPE),
    requestFingerprint: buildPurchaseOrderCreateRequestFingerprint(body),
    mismatchMessage: '同一个幂等键不能提交不同的建单请求',
    inFlightMessage: '当前幂等键对应的建单命令仍在处理中',
    successStatus: 201,
    requireIdempotencyKey: true,
    deleteReservationOnFailure: true,
    execute: async () => {
      const poData = {
        remark: body.remark,
        currency: body.currency,
        allocation_method: body.allocation_method,
        estimated_shipping_cost: body.estimated_shipping_cost,
        estimated_tariff_cost: body.estimated_tariff_cost,
      };

      let fullPo;
      if (body.items && body.items.length > 0) {
        fullPo = await service.createManual(poData, body.items);
      } else {
        const createdPo = await repo.create(poData);
        fullPo =
          (await repo.findById(createdPo.id)) ||
          buildCreatedPurchaseOrderShell(createdPo, body.items);
      }

      return { success: true, data: fullPo };
    },
    beforeFinalize: async (responseBody, { reservation, isResume }) => {
      const po = responseBody?.data || responseBody;
      const poId = po?.id;
      if (isResume) {
        const persistedPo = poId ? await repo.findById(poId) : null;
        if (!persistedPo) {
          throw new ConflictError('历史建单草稿已不存在，请使用新的幂等键重新创建');
        }
        if (responseBody?.data && typeof responseBody.data === 'object') {
          Object.assign(responseBody.data, persistedPo);
        }
      }
      if (poId) {
        await publishPurchaseOrderCacheEvent(c, {
          eventType: 'purchase_order_created',
          poId,
          payload: { item_count: itemCount },
          commandId: reservation.record?.command_id,
          correlationId: reservation.record?.command_id,
        });
      }
    },
    onSuccess: (responseBody) => {
      const po = responseBody?.data || responseBody;
      if (!po?.id) return;
      scheduleAuditEvent(c, {
        domain: 'purchase-orders',
        action: 'purchase_order.create',
        result: 'success',
        severity: 'high',
        targetType: 'purchase_order',
        targetId: po.id,
        target_label: po.id,
        summary: `Created purchase order ${po.id}`,
        metadata: { itemCount },
      });
    },
  });
});

/**
 * POST /from-orders — 从预订单快速创建采购单
 */
app.post('/from-orders', zValidator('json', CreateFromOrdersSchema), async (c) => {
  const body = c.req.valid('json');
  const orderIds = [...new Set((body.order_ids || []).filter(Boolean))];
  const repo = new PurchaseOrderRepository(c.env.DB);
  const service = new PurchaseOrderService(c.env.DB);

  return runIdempotentCommand(c, {
    commandType: PURCHASE_ORDER_CREATE_FROM_ORDERS_COMMAND_TYPE,
    scopeKey: getCreateCommandScopeKey(c, PURCHASE_ORDER_CREATE_FROM_ORDERS_COMMAND_TYPE),
    requestFingerprint: buildPurchaseOrderCreateFromOrdersRequestFingerprint(orderIds, body),
    mismatchMessage: '同一个幂等键不能提交不同的建单请求',
    inFlightMessage: '当前幂等键对应的建单命令仍在处理中',
    successStatus: 201,
    requireIdempotencyKey: true,
    deleteReservationOnFailure: true,
    execute: async () => {
      const po = await service.createFromOrders(orderIds, {
        remark: body.remark,
        allocation_method: body.allocation_method,
        estimated_shipping_cost: body.estimated_shipping_cost,
        estimated_tariff_cost: body.estimated_tariff_cost,
      });
      return { success: true, data: po };
    },
    beforeFinalize: async (responseBody, { reservation, isResume }) => {
      const po = responseBody?.data || responseBody;
      const poId = po?.id;
      if (isResume) {
        const persistedPo = poId ? await repo.findById(poId) : null;
        if (!persistedPo) {
          throw new ConflictError('历史建单草稿已不存在，请使用新的幂等键重新创建');
        }
        if (responseBody?.data && typeof responseBody.data === 'object') {
          Object.assign(responseBody.data, persistedPo);
        }
      }
      if (poId) {
        await publishPurchaseOrderCacheEvent(c, {
          eventType: 'purchase_order_created_from_orders',
          poId,
          payload: { order_ids: orderIds },
          commandId: reservation.record?.command_id,
          correlationId: reservation.record?.command_id,
        });
      }
    },
    onSuccess: (responseBody) => {
      const po = responseBody?.data || responseBody;
      if (!po?.id) return;
      scheduleAuditEvent(c, {
        domain: 'purchase-orders',
        action: 'purchase_order.create_from_orders',
        result: 'success',
        severity: 'high',
        targetType: 'purchase_order',
        targetId: po.id,
        target_label: po.id,
        summary: `Created purchase order ${po.id} from orders`,
        metadata: { orderIds },
      });
    },
  });
});

// ─── 更新 ──────────────────────────────────────────────

/**
 * PUT /:id — 更新采购单基本信息（下沉至 PurchaseOrderService 整单锁原子更新与差额重分摊）
 */
app.put('/:id', zValidator('json', UpdatePurchaseOrderSchema), async (c) => {
  const poId = c.req.param('id');
  const body = c.req.valid('json');
  const service = new PurchaseOrderService(c.env.DB);
  const result = await service.updatePurchaseOrder(poId, body);
  const po = result?.po || result;
  const reallocatedCosts = Boolean(result?.reallocatedCosts);

  scheduleOutboxPoller(c, `purchase_order_updated:${poId}`, 'purchase-order:update');

  scheduleAuditEvent(c, {
    domain: 'purchase-orders',
    action: 'purchase_order.update',
    result: 'success',
    severity: 'high',
    targetType: 'purchase_order',
    targetId: poId,
    target_label: poId,
    summary: `Updated purchase order ${poId}`,
    metadata: {
      ...body,
      reallocated_costs: reallocatedCosts,
    },
  });
  return c.json({ success: true, data: po });
});

/**
 * PATCH /:id/status — 变更采购单状态（Outbox 已由 PurchaseOrderService.updateStatus 同批原子落库）
 */
app.patch('/:id/status', zValidator('json', UpdatePurchaseOrderStatusSchema), async (c) => {
  const poId = c.req.param('id');
  const body = c.req.valid('json');

  const service = new PurchaseOrderService(c.env.DB);
  const result = await service.updateStatus(poId, body.status);

  scheduleOutboxPoller(c, `purchase_order_status_changed:${poId}`, 'purchase-order:status');

  scheduleAuditEvent(c, {
    domain: 'purchase-orders',
    action: 'purchase_order.status.change',
    result: 'success',
    severity: 'high',
    targetType: 'purchase_order',
    targetId: poId,
    target_label: poId,
    summary: `Changed purchase order ${poId} status to ${body.status}`,
    metadata: { status: body.status },
  });

  return c.json({
    success: true,
    data: {
      ...result,
      message:
        result.cascadedOrders > 0
          ? `状态已更新，同步更新了 ${result.cascadedOrders} 个预订单采购状态`
          : '状态已更新',
    },
  });
});

// ─── 成本分摊 ──────────────────────────────────────────

/**
 * POST /:id/allocate — 手动触发成本分摊
 */
app.post('/:id/allocate', async (c) => {
  const poId = c.req.param('id');
  const repo = new PurchaseOrderRepository(c.env.DB);
  const po = await requireCompletedPurchaseOrder(repo, poId, '执行成本分摊');
  const service = new PurchaseOrderService(c.env.DB);
  await service.allocateCosts(poId);
  const updatedPo = (await repo.findById(poId)) || po;

  await publishPurchaseOrderCacheEvent(c, {
    eventType: 'purchase_order_cost_allocated',
    poId,
  });

  scheduleAuditEvent(c, {
    domain: 'purchase-orders',
    action: 'purchase_order.allocate',
    result: 'success',
    severity: 'high',
    targetType: 'purchase_order',
    targetId: poId,
    target_label: poId,
    summary: `Allocated costs for purchase order ${poId}`,
  });

  return c.json({ success: true, data: updatedPo });
});

export default app;
