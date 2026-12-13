/**
 * 采购单路由 - 明细 CRUD
 * =======================
 *
 * POST items, PATCH item, DELETE item（统一纳入 purchase_order 全局锁层级）
 *
 * @module routes/manage/purchase-orders/items
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { PurchaseOrderRepository } from '../../../../../repositories/PurchaseOrderRepository.js';
import { CommandIdempotencyRepository } from '../../../../../repositories/CommandIdempotencyRepository.js';
import { withPurchaseOrderLock } from '../../../../../services/order-procurement-resource-locks.js';
import {
  validatePurchaseOrderItemQuantityUpdate,
  validatePurchaseOrderPreOrderBinding,
  validatePurchaseOrderUnitCost,
  validatePurchaseOrderVariantItems,
} from '../../../../../services/purchase-order-item-validation.js';
import { BadRequestError, ConflictError, NotFoundError } from '../../../errors.js';
import {
  AddPurchaseOrderItemsSchema,
  UpdatePurchaseOrderItemSchema,
} from '../../../schemas/purchase-order.js';
import { scheduleAuditEvent } from '../../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../../_shared/audit-route-contract.js';
import { publishPurchaseOrderCacheEvent, requireDraftPurchaseOrder } from './helpers.js';

const app = new Hono();

async function assertItemMutationBlockedReason(repo, poId, actionLabel) {
  const po = await repo.findById(poId).catch(() => null);
  if (po && po.status !== 'draft') {
    throw new ConflictError(
      `采购单状态已变化（当前 ${po.status}），仅草稿状态允许${actionLabel}明细`
    );
  }
  throw new NotFoundError('明细不存在');
}

async function runUnderPurchaseOrderLock(db, poId, { preOrderIds = [] } = {}, fn) {
  const commandIdempotencyRepo = new CommandIdempotencyRepository(db);
  if (typeof commandIdempotencyRepo?.buildInsertStatement !== 'function') {
    return fn();
  }
  return withPurchaseOrderLock({
    commandIdempotencyRepo,
    poId,
    preOrderIds,
    fn,
  });
}

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/:id/items',
    domain: 'purchase-orders',
    action: 'purchase_order.item.create',
    severity: 'high',
    targetType: 'purchase_order',
  },
  {
    method: 'PATCH',
    path: '/:id/items/:itemId',
    domain: 'purchase-orders',
    action: 'purchase_order.item.update',
    severity: 'high',
    targetType: 'purchase_order',
  },
  {
    method: 'DELETE',
    path: '/:id/items/:itemId',
    domain: 'purchase-orders',
    action: 'purchase_order.item.delete',
    severity: 'high',
    targetType: 'purchase_order',
  },
]);

/**
 * POST /:id/items — 添加明细
 */
app.post('/:id/items', zValidator('json', AddPurchaseOrderItemsSchema), async (c) => {
  const poId = c.req.param('id');
  const body = c.req.valid('json');
  const repo = new PurchaseOrderRepository(c.env.DB);

  if (!body.items || body.items.length === 0) {
    throw new BadRequestError('请提供至少一条明细项');
  }
  await validatePurchaseOrderVariantItems(c.env.DB, body.items);

  const preOrderIds = [
    ...new Set(body.items.map((item) => item?.pre_order_id).filter(Boolean)),
  ];

  // Read-Under-Lock：先按全局锁层级加 purchase_order -> 字典序 pre_order 锁，再读 PO 草稿状态与绑定关系
  const ids = await runUnderPurchaseOrderLock(c.env.DB, poId, { preOrderIds }, async () => {
    await requireDraftPurchaseOrder(repo, poId, '添加明细');
    await validatePurchaseOrderPreOrderBinding(c.env.DB, body.items, { currentPoId: poId, repo });
    return repo.addItems(poId, body.items);
  });

  await publishPurchaseOrderCacheEvent(c, {
    eventType: 'purchase_order_item_created',
    poId,
    payload: {
      item_count: ids.length,
    },
  });
  scheduleAuditEvent(c, {
    domain: 'purchase-orders',
    action: 'purchase_order.item.create',
    result: 'success',
    severity: 'high',
    targetType: 'purchase_order',
    targetId: poId,
    target_label: poId,
    summary: `Added ${ids.length} items to purchase order ${poId}`,
    metadata: { count: ids.length },
  });

  return c.json({ success: true, data: { created: ids.length } }, 201);
});

/**
 * PATCH /:id/items/:itemId — 更新单条明细（数量/单价）
 */
app.patch('/:id/items/:itemId', zValidator('json', UpdatePurchaseOrderItemSchema), async (c) => {
  const poId = c.req.param('id');
  const itemId = c.req.param('itemId');
  const body = c.req.valid('json');
  const repo = new PurchaseOrderRepository(c.env.DB);

  if (body.variant_id !== undefined) {
    throw new BadRequestError('现有采购明细不允许修改规格，请删除后重新添加');
  }
  validatePurchaseOrderUnitCost(body.unit_cost);

  await runUnderPurchaseOrderLock(c.env.DB, poId, {}, async () => {
    await requireDraftPurchaseOrder(repo, poId, '修改明细');

    const existingItem = await repo.findItemById(poId, itemId);
    if (!existingItem) {
      throw new BadRequestError('明细不存在');
    }

    await validatePurchaseOrderItemQuantityUpdate(c.env.DB, existingItem, body.quantity);

    const updated = await repo.updateItem(poId, itemId, body);
    if (!updated) {
      await assertItemMutationBlockedReason(repo, poId, '修改');
    }
  });

  await publishPurchaseOrderCacheEvent(c, {
    eventType: 'purchase_order_item_updated',
    poId,
    payload: {
      item_id: itemId,
      fields: Object.keys(body || {}),
    },
  });
  scheduleAuditEvent(c, {
    domain: 'purchase-orders',
    action: 'purchase_order.item.update',
    result: 'success',
    severity: 'high',
    targetType: 'purchase_order',
    targetId: poId,
    target_label: poId,
    summary: `Updated purchase order item ${itemId}`,
    metadata: body,
  });

  return c.json({ success: true });
});

/**
 * DELETE /:id/items/:itemId — 删除明细
 */
app.delete('/:id/items/:itemId', async (c) => {
  const poId = c.req.param('id');
  const itemId = c.req.param('itemId');
  const repo = new PurchaseOrderRepository(c.env.DB);

  await runUnderPurchaseOrderLock(c.env.DB, poId, {}, async () => {
    await requireDraftPurchaseOrder(repo, poId, '删除明细');

    const removed = await repo.removeItem(poId, itemId);
    if (!removed) {
      await assertItemMutationBlockedReason(repo, poId, '删除');
    }
  });

  await publishPurchaseOrderCacheEvent(c, {
    eventType: 'purchase_order_item_deleted',
    poId,
    payload: {
      item_id: itemId,
    },
  });
  scheduleAuditEvent(c, {
    domain: 'purchase-orders',
    action: 'purchase_order.item.delete',
    result: 'success',
    severity: 'high',
    targetType: 'purchase_order',
    targetId: poId,
    target_label: poId,
    summary: `Deleted purchase order item ${itemId}`,
  });

  return c.json({ success: true });
});

export default app;
