/**
 * 订单付款/退款路由 (Order Payments Routes)
 * ==========================================
 *
 * 处理订单的付款记录 CRUD、退款和应收账款查询。
 * ORD-05 & ORD-07：
 * - 金额校验统一接入 `moneyAmountSchema`（含 MAX_MONEY_AMOUNT 上限与 2 位小数精度）；
 * - 资金类命令（收款/退款）全部经 `runIdempotentCommand({ prepareAtomicBatch })` 单 batch 原子提交：
 *   收款/退款写入 + `changes() = 1` + 时间轴 + `command_idempotency` 终结 + `changes() = 1`
 *   同批原子落盘，彻底根除 stale 接管双扣款/双退款风险。
 *
 * @module routes/manage/orders/payments
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import {
  PaymentRepository,
  isPaymentReferenceConflictError,
} from '../../../../../repositories/PaymentRepository.js';
import { OrderRepository } from '../../../../../repositories/OrderRepository.js';
import { buildPreviousWriteAssertionStatement } from '../../../../../lib/db/assertions.js';
import { isPreviousWriteAssertionError } from '../../../../../lib/db/errors.js';
import { NotFoundError, BadRequestError, ConflictError } from '../../../errors.js';
import { requireEntity } from '../../../_shared/route-helpers.js';
import { moneyAmountSchema } from '../../../schemas/_primitives.js';
import { runIdempotentCommand, buildRequestFingerprint } from '../../_shared/command-idempotency.js';
import { scheduleAuditEvent } from '../../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../../_shared/audit-route-contract.js';
import { MSG } from '../../../../../_shared/utils.js';
import { roundMoney, subtractMoney } from '../../../../../../shared/utils/money.js';
import { assertOrderInRequestScope } from './authz-helpers.js';

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/:id/payments',
    domain: 'orders',
    action: 'order.payment.create',
    severity: 'high',
    targetType: 'order',
  },
  {
    method: 'POST',
    path: '/:id/refunds',
    domain: 'orders',
    action: 'order.payment.refund',
    severity: 'high',
    targetType: 'order',
  },
  {
    method: 'DELETE',
    path: '/:id/payments/:paymentId',
    domain: 'orders',
    action: 'order.payment.delete',
    severity: 'high',
    targetType: 'order',
  },
]);

const app = new Hono();

const PAYMENT_METHODS = ['cash', 'bank', 'wechat', 'alipay', 'other'];
const ARCHIVED_ORDER_MUTATION_MESSAGE = '订单已归档，请先恢复后再修改';

function assertOrderIsActiveForMutation(order) {
  if (order?.archivedAt || order?.archived_at) {
    throw new BadRequestError(ARCHIVED_ORDER_MUTATION_MESSAGE);
  }
}

const moneyAmount = moneyAmountSchema({ allowZero: false });

const CreatePaymentSchema = z.object({
  amount: moneyAmount,
  method: z.enum(PAYMENT_METHODS).default('cash'),
  referenceNo: z.string().max(100).optional().nullable(),
  notes: z.string().max(500).optional().nullable(),
});

const CreateRefundSchema = z.object({
  amount: moneyAmount,
  method: z.enum(PAYMENT_METHODS).default('cash'),
  referenceNo: z.string().max(100).optional().nullable(),
  notes: z.string().max(500).optional().nullable(),
});

async function isIdempotencyReservationLost(db, commandId, { checkStillValid = null } = {}) {
  if (!commandId || typeof db?.prepare !== 'function') return false;
  const row = await db
    .prepare('SELECT status FROM command_idempotency WHERE command_id = ? LIMIT 1')
    .bind(commandId)
    .first()
    .catch(() => undefined);
  if (row && row.status !== 'in_flight') {
    return true;
  }
  if (row === null && typeof checkStillValid === 'function') {
    try {
      return Boolean(await checkStillValid());
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * GET /:id/payments - 获取订单的付款记录列表
 */
app.get('/:id/payments', async (c) => {
  const { env } = c;
  const orderId = c.req.param('id');

  const orderRepo = new OrderRepository(env.DB);
  const order = await requireEntity(
    orderRepo.findActiveById(orderId),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );
  assertOrderInRequestScope(c, order);

  const paymentRepo = new PaymentRepository(env.DB);
  const payments = await paymentRepo.findByOrder(orderId);
  const summary = await paymentRepo.getPaymentSummary(orderId);

  const orderAmount = roundMoney(await paymentRepo.getOrderAmount(orderId));
  const outstanding = Math.max(0, subtractMoney(orderAmount, summary.netPaid));

  return c.json({
    success: true,
    data: {
      payments,
      summary: {
        orderAmount,
        totalPaid: roundMoney(summary.netPaid),
        paid: roundMoney(summary.paid),
        refunded: roundMoney(summary.refunded),
        outstanding,
      },
    },
  });
});

/**
 * POST /:id/payments - 添加付款记录（单 batch 事务幂等命令）
 */
app.post('/:id/payments', zValidator('json', CreatePaymentSchema), async (c) => {
  const { env } = c;
  const user = c.get('user');
  const orderId = c.req.param('id');
  const body = c.req.valid('json');

  const orderRepo = new OrderRepository(env.DB);
  const order = await requireEntity(
    orderRepo.findById(orderId),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );
  assertOrderInRequestScope(c, order);
  assertOrderIsActiveForMutation(order);

  if (['void', 'rejected'].includes(order.status)) {
    throw new BadRequestError('已作废或已驳回的订单不能添加付款记录');
  }

  const paymentRepo = new PaymentRepository(env.DB);
  const actorName = user?.name || 'Admin';
  let reservedCommandId = null;

  return runIdempotentCommand(c, {
    commandType: 'payment_create',
    requestFingerprint: buildRequestFingerprint({ orderId, ...body }),
    mismatchMessage: '同一个幂等键不能提交不同的收款请求',
    inFlightMessage: '当前幂等键对应的收款请求仍在处理中',
    requireIdempotencyKey: true,
    deleteReservationOnFailure: true,
    prepareAtomicBatch: async ({ reservation }) => {
      reservedCommandId = reservation.record?.command_id || null;
      const { statement: paymentStmt, payment } = paymentRepo.buildCreateIfWithinRemainingStatement({
        orderId,
        amount: body.amount,
        method: body.method,
        referenceNo: body.referenceNo ?? null,
        notes: body.notes ?? null,
        createdBy: user?.id || 'admin',
      });
      const timelineStmt =
        typeof orderRepo.timelineRepo?.createInsertStatement === 'function'
          ? orderRepo.timelineRepo.createInsertStatement(orderId, {
              actionType: 'comment',
              actorType: 'admin',
              actorId: user?.id || null,
              actorName,
              comment: `收款 ${payment.amount} 元（${payment.method}${payment.referenceNo ? `，参考号 ${payment.referenceNo}` : ''}）`,
            })
          : null;

      return {
        statements: [
          paymentStmt,
          buildPreviousWriteAssertionStatement(env.DB),
          ...(timelineStmt ? [timelineStmt] : []),
        ],
        responseBody: { success: true, data: payment },
      };
    },
    mapDomainError: async (error) => {
      if (isPaymentReferenceConflictError(error)) {
        throw new ConflictError('参考号已存在于该订单的其他收款/退款记录，请更换参考号');
      }
      if (isPreviousWriteAssertionError(error)) {
        const lost = await isIdempotencyReservationLost(env.DB, reservedCommandId, {
          checkStillValid: async () => {
            const [latestOrder, latestAmount, latestPaid] = await Promise.all([
              orderRepo.findActiveById(orderId),
              paymentRepo.getOrderAmount(orderId),
              paymentRepo.getTotalPaid(orderId),
            ]);
            if (!latestOrder || ['void', 'rejected'].includes(latestOrder.status)) return false;
            return roundMoney(latestPaid + body.amount) <= roundMoney(latestAmount);
          },
        });
        if (lost) {
          throw new ConflictError('当前幂等键对应的收款请求状态已变更，请重试');
        }
        throw new BadRequestError('付款金额超过订单剩余未付金额或订单已不可修改，请刷新后重试');
      }
      throw error;
    },
    onSuccess: async ({ data: payment } = {}) => {
      if (!payment) return;
      scheduleAuditEvent(c, {
        domain: 'orders',
        action: 'order.payment.create',
        result: 'success',
        severity: 'high',
        targetType: 'order',
        targetId: orderId,
        target_label: order.orderNo,
        summary: `${actorName} 收款 ${payment.amount} 元（订单 ${order.orderNo}）`,
        changes_json: {
          after: { amount: payment.amount, method: payment.method, referenceNo: payment.referenceNo },
        },
        metadata: { paymentId: payment.id },
      });
    },
  });
});

/**
 * POST /:id/refunds - 添加退款记录（负额入账，单 batch 事务幂等命令）
 */
app.post('/:id/refunds', zValidator('json', CreateRefundSchema), async (c) => {
  const { env } = c;
  const user = c.get('user');
  const orderId = c.req.param('id');
  const body = c.req.valid('json');

  const orderRepo = new OrderRepository(env.DB);
  const order = await requireEntity(
    orderRepo.findById(orderId),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );
  assertOrderInRequestScope(c, order);
  assertOrderIsActiveForMutation(order);

  const paymentRepo = new PaymentRepository(env.DB);
  const actorName = user?.name || 'Admin';
  let reservedCommandId = null;

  return runIdempotentCommand(c, {
    commandType: 'payment_refund',
    requestFingerprint: buildRequestFingerprint({ orderId, ...body }),
    mismatchMessage: '同一个幂等键不能提交不同的退款请求',
    inFlightMessage: '当前幂等键对应的退款请求仍在处理中',
    requireIdempotencyKey: true,
    deleteReservationOnFailure: true,
    prepareAtomicBatch: async ({ reservation }) => {
      reservedCommandId = reservation.record?.command_id || null;
      const { statement: refundStmt, refund } = paymentRepo.buildCreateRefundIfWithinPaidStatement({
        orderId,
        amount: body.amount,
        method: body.method,
        referenceNo: body.referenceNo ?? null,
        notes: body.notes ?? null,
        createdBy: user?.id || 'admin',
      });
      const timelineStmt =
        typeof orderRepo.timelineRepo?.createInsertStatement === 'function'
          ? orderRepo.timelineRepo.createInsertStatement(orderId, {
              actionType: 'comment',
              actorType: 'admin',
              actorId: user?.id || null,
              actorName,
              comment: `退款 ${body.amount} 元（${refund.method}${refund.referenceNo ? `，参考号 ${refund.referenceNo}` : ''}）`,
            })
          : null;

      return {
        statements: [
          refundStmt,
          buildPreviousWriteAssertionStatement(env.DB),
          ...(timelineStmt ? [timelineStmt] : []),
        ],
        responseBody: { success: true, data: refund },
      };
    },
    mapDomainError: async (error) => {
      if (isPaymentReferenceConflictError(error)) {
        throw new ConflictError('参考号已存在于该订单的其他收款/退款记录，请更换参考号');
      }
      if (isPreviousWriteAssertionError(error)) {
        const lost = await isIdempotencyReservationLost(env.DB, reservedCommandId, {
          checkStillValid: async () => {
            const [latestOrder, latestPaid] = await Promise.all([
              orderRepo.findActiveById(orderId),
              paymentRepo.getTotalPaid(orderId),
            ]);
            if (!latestOrder) return false;
            return roundMoney(body.amount) <= roundMoney(latestPaid);
          },
        });
        if (lost) {
          throw new ConflictError('当前幂等键对应的退款请求状态已变更，请重试');
        }
        throw new BadRequestError('退款金额超过订单可退净额，请刷新后重试');
      }
      throw error;
    },
    onSuccess: async ({ data: refund } = {}) => {
      if (!refund) return;
      scheduleAuditEvent(c, {
        domain: 'orders',
        action: 'order.payment.refund',
        result: 'success',
        severity: 'high',
        targetType: 'order',
        targetId: orderId,
        target_label: order.orderNo,
        summary: `${actorName} 退款 ${body.amount} 元（订单 ${order.orderNo}）`,
        changes_json: {
          after: { amount: body.amount, method: refund.method, referenceNo: refund.referenceNo },
        },
        metadata: { paymentId: refund.id },
      });
    },
  });
});

/**
 * DELETE /:id/payments/:paymentId - 删除付款记录（冲正手段）
 */
app.delete('/:id/payments/:paymentId', async (c) => {
  const { env } = c;
  const user = c.get('user');
  const orderId = c.req.param('id');
  const paymentId = c.req.param('paymentId');

  const orderRepo = new OrderRepository(env.DB);
  const order = await requireEntity(
    orderRepo.findById(orderId),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );
  assertOrderInRequestScope(c, order);
  assertOrderIsActiveForMutation(order);

  const paymentRepo = new PaymentRepository(env.DB);
  const deleted = await paymentRepo.delete(paymentId, orderId);

  if (!deleted) {
    throw new NotFoundError('付款记录不存在');
  }

  scheduleAuditEvent(c, {
    domain: 'orders',
    action: 'order.payment.delete',
    result: 'success',
    severity: 'high',
    targetType: 'order',
    targetId: orderId,
    target_label: order.orderNo,
    summary: `${user?.name || 'Admin'} 删除付款记录 ${paymentId}（订单 ${order.orderNo}）`,
    metadata: { paymentId },
  });

  return c.json({
    success: true,
    message: '付款记录已删除',
  });
});

export default app;
