/**
 * 采购单路由 - 收货、收货冲销、缺口关闭
 * =======================================
 *
 * 所有业务写与事务性 Outbox 均由对应领域服务在单批原子事务内完成；
 * 路由层仅做参数校验、幂等键透传、审计调度与异步 Outbox Poller 唤醒。
 *
 * @module routes/manage/purchase-orders/receipts
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { PurchaseOrderRepository } from '../../../../../repositories/PurchaseOrderRepository.js';
import { OrderProcurementDomainService } from '../../../../../services/OrderProcurementDomainService.js';
import { OrderProcurementReceiptReversalService } from '../../../../../services/OrderProcurementReceiptReversalService.js';
import { PurchaseOrderShortageClosureService } from '../../../../../services/PurchaseOrderShortageClosureService.js';
import { NotFoundError } from '../../../errors.js';
import { requireEntity } from '../../../_shared/route-helpers.js';
import { scheduleAuditEvent } from '../../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../../_shared/audit-route-contract.js';
import {
  PurchaseOrderReceiptSchema,
  PurchaseOrderReceiptReversalSchema,
  ShortageClosureSchema,
} from '../../../schemas/purchase-order.js';
import { getIdempotencyKey, scheduleOutboxPoller } from './helpers.js';

const app = new Hono();

async function requirePurchaseOrderExists(db, poId) {
  const repo = new PurchaseOrderRepository(db);
  if (typeof repo.existsById === 'function') {
    const exists = await repo.existsById(poId);
    if (!exists) {
      throw new NotFoundError('采购单不存在');
    }
    return { id: poId };
  }
  return requireEntity(repo.findById(poId), () => new NotFoundError('采购单不存在'));
}

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/:id/receipts',
    domain: 'purchase-orders',
    action: 'purchase_order.receipt.create',
    severity: 'high',
    targetType: 'purchase_order',
  },
  {
    method: 'POST',
    path: '/:id/receipts/:receiptId/reversal',
    domain: 'purchase-orders',
    action: 'purchase_order.receipt.reverse',
    severity: 'critical',
    targetType: 'purchase_order',
  },
  {
    method: 'POST',
    path: '/:id/shortage-closures',
    domain: 'purchase-orders',
    action: 'purchase_order.shortage.close',
    severity: 'high',
    targetType: 'purchase_order',
  },
]);

/**
 * POST /:id/receipts — 采购收货 (partial receipts)
 */
app.post('/:id/receipts', zValidator('json', PurchaseOrderReceiptSchema), async (c) => {
  const poId = c.req.param('id');
  const body = c.req.valid('json');
  const idempotencyKey = getIdempotencyKey(c);

  await requirePurchaseOrderExists(c.env.DB, poId);

  const domain = new OrderProcurementDomainService(c.env.DB);
  const result = await domain.recordPurchaseOrderReceipts(poId, body, {
    idempotencyKey,
  });
  if (!result?.replayed) {
    scheduleAuditEvent(c, {
      domain: 'purchase-orders',
      action: 'purchase_order.receipt.create',
      result: 'success',
      severity: 'high',
      targetType: 'purchase_order',
      targetId: poId,
      target_label: poId,
      summary: `Recorded purchase receipts for purchase order ${poId}`,
      metadata: {
        receiptCount: Array.isArray(result?.receipts) ? result.receipts.length : body.items.length,
        items: body.items,
      },
    });
  }
  scheduleOutboxPoller(c, `request:${poId}:${idempotencyKey}`, 'purchase-order:receipt');

  return c.json({ success: true, data: result }, 201);
});

/**
 * POST /:id/receipts/:receiptId/reversal — 收货冲销
 */
app.post(
  '/:id/receipts/:receiptId/reversal',
  zValidator('json', PurchaseOrderReceiptReversalSchema),
  async (c) => {
    const poId = c.req.param('id');
    const receiptId = c.req.param('receiptId');
    const body = c.req.valid('json');
    const idempotencyKey = getIdempotencyKey(c);

    await requirePurchaseOrderExists(c.env.DB, poId);

    const reversalService = new OrderProcurementReceiptReversalService(c.env.DB);
    const result = await reversalService.reverseReceipt(poId, receiptId, body, {
      idempotencyKey,
    });
    if (!result?.replayed) {
      scheduleAuditEvent(c, {
        domain: 'purchase-orders',
        action: 'purchase_order.receipt.reverse',
        result: 'success',
        severity: 'critical',
        targetType: 'purchase_order',
        targetId: poId,
        target_label: poId,
        summary: `Reversed receipt ${receiptId} for purchase order ${poId}`,
        metadata: {
          receiptId,
          reversalId: result?.reversal_id || null,
          reversalQty: result?.reversal_qty || null,
        },
      });
    }
    scheduleOutboxPoller(
      c,
      `reversal:${poId}:${receiptId}:${idempotencyKey}`,
      'purchase-order:reversal'
    );

    return c.json({ success: true, data: result }, 201);
  }
);

/**
 * POST /:id/shortage-closures — 缺口关闭（Outbox 已由 PurchaseOrderShortageClosureService 同批原子落库）
 */
app.post('/:id/shortage-closures', zValidator('json', ShortageClosureSchema), async (c) => {
  const poId = c.req.param('id');
  const body = c.req.valid('json');
  const idempotencyKey = getIdempotencyKey(c);

  await requirePurchaseOrderExists(c.env.DB, poId);

  const shortageClosureService = new PurchaseOrderShortageClosureService(c.env.DB);
  const result = await shortageClosureService.closeShortages(poId, body, {
    idempotencyKey,
  });

  if (!result?.replayed) {
    scheduleAuditEvent(c, {
      domain: 'purchase-orders',
      action: 'purchase_order.shortage.close',
      result: 'success',
      severity: 'high',
      targetType: 'purchase_order',
      targetId: poId,
      target_label: poId,
      summary: `Closed purchase order shortages for ${poId}`,
      metadata: {
        closedCount: result?.closed_count || 0,
        items: result?.items || [],
      },
    });
  }
  scheduleOutboxPoller(
    c,
    `purchase_order_shortage_closed:${poId}:${idempotencyKey}`,
    'purchase-order:shortage-closure'
  );

  return c.json({ success: true, data: result }, 201);
});

export default app;
