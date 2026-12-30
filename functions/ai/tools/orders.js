/**
 * 订单与应收域 AI 只读工具定义
 * @module ai/tools/orders
 */
import { z } from 'zod';
import { resolveEffectiveStoreFilter } from '../../lib/hono/_shared/data-scope.js';
import { PaymentRepository } from '../../repositories/PaymentRepository.js';
import { LogisticsService } from '../../services/LogisticsService.js';
import { roundMoney, subtractMoney } from '../../../shared/utils/money.js';
import {
  LimitSchema,
  PageSchema,
  OptionalShortString,
  RequiredIdSchema,
  getRepo,
  parseLimit,
  parsePage,
  unavailable,
  withPagingMeta,
} from './_shared.js';

const ORDER_STATUS_ENUM = z
  .enum([
    'pending',
    'confirmed',
    'rejected',
    'production',
    'shipping',
    'arrived',
    'fulfilled',
    'delivered',
    'void',
  ])
  .optional();

export const ordersTools = [
  {
    name: 'getRecentPendingOrders',
    domain: 'orders',
    permission: 'orders:read',
    globalOnly: false,
    description: '获取最近的待处理订单列表（按门店作用域隔离）。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '获取数量，默认为 5，最大 20' },
        page: { type: 'number', description: '页码，默认为 1，最大 50' },
      },
    },
    argSchema: z.object({ limit: LimitSchema, page: PageSchema }).passthrough(),
    async execute(args, ctx) {
      const limit = parseLimit(args.limit, 5, 20);
      const page = parsePage(args.page);
      const orderRepo = getRepo(ctx, 'orderRepo');
      const orderStatsRepo = getRepo(ctx, 'orderStatsRepo');

      if (ctx.scopedStoreIds || page > 1) {
        if (!orderRepo?.listForAdmin) return unavailable('Order list is unavailable');
        const res = await orderRepo.listForAdmin({
          status: 'pending',
          ...(ctx.scopedStoreIds ? { storeIds: ctx.scopedStoreIds } : {}),
          limit,
          page,
        });
        return withPagingMeta({
          items: res?.items || [],
          total: res?.total || 0,
          limit,
          page,
          scope: {
            status: 'pending',
            ...(ctx.scopedStoreIds ? { storeIds: ctx.scopedStoreIds } : {}),
          },
        });
      }

      if (!orderStatsRepo?.getRecentPending) return unavailable('Order stats is unavailable');
      const [items, totalPending] = await Promise.all([
        orderStatsRepo.getRecentPending(limit),
        orderStatsRepo.countByStatus('pending'),
      ]);
      return withPagingMeta({
        items,
        total: totalPending,
        limit,
        page: 1,
        scope: { status: 'pending' },
      });
    },
  },
  {
    name: 'searchOrders',
    domain: 'orders',
    permission: 'orders:read',
    globalOnly: false,
    description:
      '搜索订单列表（支持按状态、关键字搜索与分页）。可以获取特定状态的订单，或者根据关键字查找；门店受限账号仅返回授权门店订单。',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: '搜索关键字（如订单号、客户信息等）' },
        status: {
          type: 'string',
          description: '订单状态 (如 pending, production, shipping, arrived, void 等)',
        },
        limit: { type: 'number', description: '每页返回的记录数，默认 10，最大 20' },
        page: { type: 'number', description: '页码，默认 1，最大 50' },
      },
    },
    argSchema: z
      .object({
        search: OptionalShortString,
        status: ORDER_STATUS_ENUM,
        limit: LimitSchema,
        page: PageSchema,
      })
      .passthrough(),
    async execute(args, ctx) {
      const orderRepo = getRepo(ctx, 'orderRepo');
      if (!orderRepo?.listForAdmin) return unavailable('Order search is unavailable');
      const limit = parseLimit(args.limit, 10, 20);
      const page = parsePage(args.page);
      const res = await orderRepo.listForAdmin({
        search: args.search,
        status: args.status,
        ...(ctx.scopedStoreIds ? { storeIds: ctx.scopedStoreIds } : {}),
        limit,
        page,
      });
      return withPagingMeta({
        items: res?.items || [],
        total: res?.total || 0,
        limit,
        page,
        scope: {
          status: args.status || null,
          search: args.search || '',
          ...(ctx.scopedStoreIds ? { storeIds: ctx.scopedStoreIds } : {}),
        },
      });
    },
  },
  {
    name: 'getOrderDetail',
    domain: 'orders',
    permission: 'orders:read',
    globalOnly: false,
    description:
      '根据订单ID获取指定订单详情（不含已归档订单），包括当前状态、明细数据以及近期的操作时间轴日志(Timeline)。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '订单ID (UUID)' } },
      required: ['id'],
    },
    argSchema: z.object({ id: RequiredIdSchema }).passthrough(),
    async execute(args, ctx) {
      const orderRepo = getRepo(ctx, 'orderRepo');
      const orderTimelineRepo = getRepo(ctx, 'orderTimelineRepo');
      if (!orderRepo) return unavailable('Order detail is unavailable');
      const dt =
        typeof orderRepo.findActiveById === 'function'
          ? await orderRepo.findActiveById(args.id)
          : await orderRepo.findById(args.id);
      if (!dt || dt.archived_at || dt.archivedAt) {
        return unavailable('Order not found');
      }
      if (ctx.scopedStoreIds) {
        const orderStoreId = dt.storeId || dt.store_id || null;
        if (!orderStoreId || !ctx.scopedStoreIds.includes(orderStoreId)) {
          return unavailable('无权查看其他门店的订单详情');
        }
      }
      const timeline = orderTimelineRepo?.getTimeline
        ? await orderTimelineRepo.getTimeline(args.id)
        : [];
      return { detail: dt, timeline: (timeline || []).slice(0, 10) };
    },
  },
  {
    name: 'getOrderPayments',
    domain: 'orders',
    permission: 'orders:manage',
    globalOnly: false,
    description:
      '查询指定活跃订单的收付款汇总与近期收退款流水（应收总额、已收、已退、净收、待收余额及最多 20 条流水）。需先通过 searchOrders / getOrderDetail 获取订单 ID；严格按门店作用域隔离，已归档订单不可查。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '订单ID (UUID)' } },
      required: ['id'],
    },
    argSchema: z.object({ id: RequiredIdSchema }).passthrough(),
    async execute(args, ctx) {
      const orderRepo = getRepo(ctx, 'orderRepo');
      if (!orderRepo) return unavailable('Order repository is unavailable');
      const order = await orderRepo.findActiveById(args.id);
      if (!order || order.archived_at || order.archivedAt) {
        return unavailable('Order not found');
      }
      if (ctx.scopedStoreIds) {
        const orderStoreId = order.storeId || order.store_id || null;
        if (!orderStoreId || !ctx.scopedStoreIds.includes(orderStoreId)) {
          return unavailable('无权查看其他门店的订单收付款记录');
        }
      }

      const paymentRepo =
        getRepo(ctx, 'paymentRepo') ||
        (ctx.db || ctx.env?.DB ? new PaymentRepository(ctx.db || ctx.env.DB) : null);
      if (!paymentRepo) return unavailable('Payment repository is unavailable');

      const [payments, summary, rawOrderAmount] = await Promise.all([
        paymentRepo.findByOrder(order.id, { limit: 20 }),
        paymentRepo.getPaymentSummary(order.id),
        paymentRepo.getOrderAmount(order.id),
      ]);
      const orderAmount = roundMoney(rawOrderAmount);
      const netPaid = roundMoney(summary?.netPaid);
      const outstanding = Math.max(0, subtractMoney(orderAmount, netPaid));

      return {
        orderId: order.id,
        orderNo: order.orderNo || order.order_no || null,
        currency: order.currency || order.currentData?.currency || 'CNY',
        summary: {
          orderAmount,
          totalPaid: netPaid,
          paid: roundMoney(summary?.paid),
          refunded: roundMoney(summary?.refunded),
          outstanding,
        },
        payments: (Array.isArray(payments) ? payments : []).slice(0, 20).map((p) => ({
          id: p.id,
          type: p.amount < 0 || p.type === 'refund' ? 'refund' : p.type || 'payment',
          amount: roundMoney(p.amount),
          method: p.method || null,
          referenceNo: p.referenceNo || null,
          notes: p.notes ? String(p.notes).slice(0, 200) : null,
          receivedAt: p.receivedAt || null,
        })),
        count: Math.min(Array.isArray(payments) ? payments.length : 0, 20),
      };
    },
  },
  {
    name: 'getOrderLogistics',
    domain: 'orders',
    permission: 'orders:read',
    globalOnly: false,
    description:
      '查询指定活跃订单的承运商、运单号、物流状态与最多 20 条轨迹节点（isMock=true 表示物流服务返回的是演示轨迹，回答用户时须如实说明）。需先获取订单 ID；严格按门店作用域隔离，已归档订单不可查。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '订单ID (UUID)' } },
      required: ['id'],
    },
    argSchema: z.object({ id: RequiredIdSchema }).passthrough(),
    async execute(args, ctx) {
      const orderRepo = getRepo(ctx, 'orderRepo');
      if (!orderRepo) return unavailable('Order repository is unavailable');
      const order = await orderRepo.findActiveById(args.id);
      if (!order || order.archived_at || order.archivedAt) {
        return unavailable('Order not found');
      }
      if (ctx.scopedStoreIds) {
        const orderStoreId = order.storeId || order.store_id || null;
        if (!orderStoreId || !ctx.scopedStoreIds.includes(orderStoreId)) {
          return unavailable('无权查看其他门店的订单物流');
        }
      }

      const currentData =
        order.currentData && typeof order.currentData === 'object' ? order.currentData : {};
      const trackingNo = String(order.trackingNo || currentData.trackingNo || '').trim();
      const carrier = String(order.carrier || currentData.carrier || 'express').trim() || 'express';
      if (!trackingNo) {
        return {
          orderId: order.id,
          orderNo: order.orderNo || order.order_no || null,
          trackingNo: '',
          carrier,
          hasTracking: false,
          status: 'not_shipped',
          events: [],
          message: '该订单尚未填写物流运单号。',
        };
      }

      const logisticsService =
        getRepo(ctx, 'logisticsService') ||
        new LogisticsService(ctx.db || ctx.env?.DB || null, { carrier });
      const tracking = await logisticsService.queryTracking(trackingNo, carrier);
      const rawEvents = Array.isArray(tracking?.events) ? tracking.events : [];
      return {
        orderId: order.id,
        orderNo: order.orderNo || order.order_no || null,
        trackingNo,
        carrier: tracking?.carrier || carrier,
        hasTracking: true,
        status: tracking?.status || 'unknown',
        isMock: tracking?.isMock === true,
        events: rawEvents.slice(0, 20).map((ev) => ({
          status: ev?.status || null,
          statusText: ev?.statusText || null,
          description: ev?.description ? String(ev.description).slice(0, 200) : null,
          location: ev?.location || null,
          timestamp: ev?.timestamp || ev?.time || null,
        })),
      };
    },
  },
  {
    name: 'getReceivablesSummary',
    domain: 'receivables',
    permission: 'orders:manage',
    globalOnly: false,
    description:
      '获取应收账款汇总（未收总额、逾期账龄分布等）与欠款最多的客户 Top 列表。门店角色仅返回其授权门店范围内的应收账款。',
    parameters: {
      type: 'object',
      properties: {
        storeId: { type: 'string', description: '可选门店ID筛选；门店受限账号只能指定授权门店' },
        limit: { type: 'number', description: '欠款客户 Top 数量，默认 10，最大 20' },
      },
    },
    argSchema: z.object({ storeId: OptionalShortString, limit: LimitSchema }).passthrough(),
    async execute(args, ctx) {
      const paymentRepo = getRepo(ctx, 'paymentRepo');
      if (!paymentRepo?.getReceivablesSummary || !paymentRepo?.getTopDebtors) {
        return unavailable('Receivables repository is unavailable');
      }
      const limit = parseLimit(args.limit, 10, 20);
      const effectiveStoreIds = resolveEffectiveStoreFilter(ctx.dataScope, args.storeId || null);
      const scopeOptions = effectiveStoreIds !== null ? { storeIds: effectiveStoreIds } : {};
      const [summary, topDebtors] = await Promise.all([
        paymentRepo.getReceivablesSummary(scopeOptions),
        paymentRepo.getTopDebtors(limit, scopeOptions),
      ]);
      return {
        summary,
        topDebtors: (Array.isArray(topDebtors) ? topDebtors : []).slice(0, limit),
        scope: { storeIds: effectiveStoreIds || 'global' },
      };
    },
  },
];
