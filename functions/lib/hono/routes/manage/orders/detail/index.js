import { Hono } from 'hono';
import { OrderRepository } from '../../../../../../repositories/OrderRepository.js';
import { PaymentRepository } from '../../../../../../repositories/PaymentRepository.js';
import { MSG } from '../../../../../../_shared/utils.js';
import { NotFoundError } from '../../../../errors.js';
import { requireEntity } from '../../../../_shared/route-helpers.js';
import { ProfitService } from '../../../../../../services/ProfitService.js';
import { publishSingleDomainEventAndPoll } from '../../../../_shared/domain-outbox.js';
import { assertOrderInRequestScope, getRequestDataScope } from '../authz-helpers.js';
import { checkPermission } from '../../../../middleware/auth.js';
import {
  listOrderReturnHistory,
  listOrderShipmentHistory,
} from '../../../../../../repositories/order/history-queries.js';
import { loadVariantAvailableStockMap } from '../../../../../../repositories/order/queries.js';
import { roundMoney, subtractMoney } from '../../../../../../../shared/utils/money.js';
import logisticsRoutes from './logistics.js';
import mutationsRoutes from './mutations.js';
import lifecycleRoutes from './lifecycle.js';
import precheckRoutes from './precheck.js';

const app = new Hono();

// 挂载子路由（预检复核静态尾段优先挂载，避免参数路由遮蔽）
app.route('/', precheckRoutes);
app.route('/', logisticsRoutes);
app.route('/', mutationsRoutes);
app.route('/', lifecycleRoutes);

/**
 * GET /:id - 获取订单详情
 */
app.get('/:id', async (c) => {
  const { env } = c;
  const id = c.req.param('id');
  const repo = new OrderRepository(env.DB);
  const order = await requireEntity(
    repo.findActiveById(id),
    () => new NotFoundError(MSG.ORDER.NOT_FOUND)
  );
  assertOrderInRequestScope(c, order);

  const scope = getRequestDataScope(c);

  // SOTA: 获取关联的文件和时间轴
  const { OrderTimelineRepository } =
    await import('../../../../../../repositories/OrderTimelineRepository.js');
  const timelineRepo = new OrderTimelineRepository(env.DB);
  const paymentRepo = new PaymentRepository(env.DB);

  const profitService = new ProfitService(env.DB);
  const lineVariantIds = Array.isArray(order.lines)
    ? [...new Set(order.lines.map((line) => line?.variantId).filter(Boolean))]
    : [];

  const paymentSummaryPromise =
    typeof paymentRepo.getPaymentSummary === 'function'
      ? paymentRepo.getPaymentSummary(id)
      : paymentRepo.getTotalPaid(id).then((totalPaid) => ({
          paid: Math.max(0, roundMoney(totalPaid)),
          refunded: 0,
          netPaid: roundMoney(totalPaid),
        }));

  const [
    files,
    timeline,
    shipments,
    returns,
    payments,
    rawPaymentSummary,
    orderAmount,
    profit,
    variantAvailableStockMap,
  ] = await Promise.all([
    repo.getFiles(id),
    timelineRepo.getTimeline(id),
    listOrderShipmentHistory(env.DB, id),
    listOrderReturnHistory(env.DB, id),
    paymentRepo.findByOrder(id),
    paymentSummaryPromise,
    paymentRepo.getOrderAmount(id),
    // 后端级成本字段脱敏：无成本查看权限（如 store_manager / viewer）绝不下发毛利与采购成本
    scope.canViewCost ? profitService.calculateOrderProfit(id) : Promise.resolve(null),
    loadVariantAvailableStockMap(env.DB, lineVariantIds),
  ]);

  // 计算完整 5 字段付款汇总（与 GET /:id/payments 口径保持一致）
  const normalizedOrderAmount = roundMoney(orderAmount);
  const totalPaid = roundMoney(rawPaymentSummary?.netPaid ?? 0);
  const paid = roundMoney(rawPaymentSummary?.paid ?? 0);
  const refunded = roundMoney(rawPaymentSummary?.refunded ?? 0);
  const paymentSummary = {
    orderAmount: normalizedOrderAmount,
    totalPaid,
    paid,
    refunded,
    outstanding: Math.max(0, subtractMoney(normalizedOrderAmount, totalPaid)),
  };

  // 为每条订单行注入当前实时可用库存（绑定变体精确区分 0 与 null，未绑定手工行返回 null）
  const linesWithStock = Array.isArray(order.lines)
    ? order.lines.map((line) => {
        const availableStock =
          line?.variantId && variantAvailableStockMap.has(line.variantId)
            ? variantAvailableStockMap.get(line.variantId)
            : null;
        return {
          ...line,
          availableStock,
          currentAvailableStock: availableStock,
        };
      })
    : order.lines;

  // ORD-09：仅在真实 GET 且操作者具备 orders:manage 权限时才标为管理员已读并发布 Outbox 事件，
  // 严禁 HEAD 探测或仅具 orders:read 的只读用户（如买手/观察者）消掉管理员未读提醒。
  const currentUser = c.get('user');
  if (
    order.unreadByAdmin &&
    String(c.req.method || 'GET').toUpperCase() === 'GET' &&
    (await checkPermission(c, currentUser, 'orders:manage'))
  ) {
    await repo.markAsRead(id, 'admin');
    await publishSingleDomainEventAndPoll(
      c,
      {
        event_type: 'order_read_by_admin',
        aggregate_type: 'order',
        aggregate_id: id,
        payload: {
          order_id: id,
          salesperson_id: order.salespersonId || null,
        },
      },
      `order-read-admin:${id}`
    );
  }

  return c.json({
    success: true,
    data: {
      ...order,
      ...(Array.isArray(linesWithStock) ? { lines: linesWithStock } : {}),
      files,
      timeline,
      shipments,
      returns,
      payments,
      paymentSummary,
      profit,
    },
  });
});

export default app;
