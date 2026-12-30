/**
 * 订单与应收域 AI 只读工具定义
 * @module ai/tools/orders
 */
import { z } from 'zod';
import { resolveEffectiveStoreFilter } from '../../lib/hono/_shared/data-scope.js';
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
