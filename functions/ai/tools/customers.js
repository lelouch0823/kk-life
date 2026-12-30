/**
 * 客户域 AI 只读工具定义（统一门店归属守卫）
 * @module ai/tools/customers
 */
import { z } from 'zod';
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

/**
 * 客户归属守卫：与 getCustomerDetail 原有逻辑保持一致——
 * 全局作用域可见全部客户；门店作用域仅可见本人创建或本店有订单的客户。
 */
async function assertCustomerVisible(customerId, ctx) {
  const customerRepo = getRepo(ctx, 'customerRepo');
  if (!customerRepo?.findById) {
    return { ok: false, result: unavailable('Customer detail is unavailable') };
  }
  const customer = await customerRepo.findById(customerId);
  if (!customer) {
    return { ok: false, result: unavailable('Customer not found') };
  }
  if (ctx.scopedStoreIds) {
    const createdMatch = (ctx.actorCreators || []).includes(
      String(customer.created_by || '').trim()
    );
    if (!createdMatch) {
      const orderRepo = getRepo(ctx, 'orderRepo');
      if (!orderRepo?.listForAdmin) {
        return { ok: false, result: unavailable('无权查看该客户的关联信息') };
      }
      const scopedOrders = await orderRepo.listForAdmin({
        customerId,
        storeIds: ctx.scopedStoreIds,
        limit: 1,
        page: 1,
      });
      if (!Array.isArray(scopedOrders?.items) || scopedOrders.items.length === 0) {
        return { ok: false, result: unavailable('无权查看其他门店的客户详情') };
      }
    }
  }
  return { ok: true, customer };
}

function buildActorIdentifiers(ctx) {
  return [
    ...new Set([ctx.user?.id, ctx.user?.name].map((v) => String(v || '').trim()).filter(Boolean)),
  ];
}

export const customersTools = [
  {
    name: 'searchCustomers',
    domain: 'customers',
    permission: 'orders:manage',
    globalOnly: false,
    description:
      '搜索客户列表（支持按姓名、手机号、公司名称搜索与分页；按门店/创建人作用域隔离）。',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: '搜索关键字（姓名、手机号、公司名称）' },
        limit: { type: 'number', description: '每页返回的记录数，默认 10，最大 20' },
        page: { type: 'number', description: '页码，默认 1，最大 50' },
      },
    },
    argSchema: z
      .object({ search: OptionalShortString, limit: LimitSchema, page: PageSchema })
      .passthrough(),
    async execute(args, ctx) {
      const customerRepo = getRepo(ctx, 'customerRepo');
      if (!customerRepo?.list) return unavailable('Customer search is unavailable');
      const limit = parseLimit(args.limit, 10, 20);
      const page = parsePage(args.page);
      const res = await customerRepo.list({
        search: args.search,
        ...(ctx.scopedStoreIds
          ? { storeIds: ctx.scopedStoreIds, createdByIdentifiers: ctx.actorCreators || [] }
          : {}),
        limit,
        page,
      });
      return withPagingMeta({
        items: res?.results || res?.items || [],
        total: res?.total || 0,
        limit,
        page,
        scope: {
          search: args.search || '',
          ...(ctx.scopedStoreIds ? { storeIds: ctx.scopedStoreIds } : {}),
        },
      });
    },
  },
  {
    name: 'getCustomerDetail',
    domain: 'customers',
    permission: 'orders:manage',
    globalOnly: false,
    description: '根据客户ID获取指定客户详情数据。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '客户ID (UUID)' } },
      required: ['id'],
    },
    argSchema: z.object({ id: RequiredIdSchema }).passthrough(),
    async execute(args, ctx) {
      const guard = await assertCustomerVisible(args.id, ctx);
      return guard.ok ? guard.customer : guard.result;
    },
  },
  {
    name: 'getCustomerOrders',
    domain: 'customers',
    permission: 'orders:manage',
    globalOnly: false,
    description: '根据客户ID获取该客户名下的订单列表（支持分页与数量上限）。',
    parameters: {
      type: 'object',
      properties: {
        customerId: { type: 'string', description: '客户ID (UUID)' },
        limit: { type: 'number', description: '每页返回的记录数，默认为 10，最大 20' },
        page: { type: 'number', description: '页码，默认 1，最大 50' },
      },
      required: ['customerId'],
    },
    argSchema: z
      .object({ customerId: RequiredIdSchema, limit: LimitSchema, page: PageSchema })
      .passthrough(),
    async execute(args, ctx) {
      const orderRepo = getRepo(ctx, 'orderRepo');
      if (!orderRepo?.listForAdmin) return unavailable('Order list is unavailable');
      const limit = parseLimit(args.limit, 10, 20);
      const page = parsePage(args.page);
      const res = await orderRepo.listForAdmin({
        customerId: args.customerId,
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
          customerId: args.customerId,
          ...(ctx.scopedStoreIds ? { storeIds: ctx.scopedStoreIds } : {}),
        },
      });
    },
  },
  {
    name: 'getCustomerProfileStats',
    domain: 'customers',
    permission: 'orders:manage',
    globalOnly: false,
    description:
      '获取指定客户的深度经营画像：订单统计（首末单时间、单数）、最常订购商品 Top5、RFM 分层分段与标签列表（按门店作用域隔离统计）。',
    parameters: {
      type: 'object',
      properties: { customerId: { type: 'string', description: '客户ID (UUID)' } },
      required: ['customerId'],
    },
    argSchema: z.object({ customerId: RequiredIdSchema }).passthrough(),
    async execute(args, ctx) {
      const guard = await assertCustomerVisible(args.customerId, ctx);
      if (!guard.ok) return guard.result;
      const customerRepo = getRepo(ctx, 'customerRepo');
      if (
        !customerRepo?.getOrderStats ||
        !customerRepo?.getFavoriteProducts ||
        !customerRepo?.getRfmSegment ||
        !customerRepo?.getTags
      ) {
        return unavailable('Customer profile stats is unavailable');
      }
      const scopeOpt = { storeIds: ctx.scopedStoreIds };
      const [orderStats, favoriteProducts, rfm, tags] = await Promise.all([
        customerRepo.getOrderStats(args.customerId, scopeOpt),
        customerRepo.getFavoriteProducts(args.customerId, 5, scopeOpt),
        customerRepo.getRfmSegment(args.customerId, scopeOpt),
        customerRepo.getTags(args.customerId),
      ]);
      return {
        customerId: args.customerId,
        customerName: guard.customer.name || null,
        orderStats,
        favoriteProducts: (favoriteProducts || []).slice(0, 5),
        rfm,
        tags: Array.isArray(tags) ? tags.slice(0, 30) : [],
      };
    },
  },
  {
    name: 'getCustomerCommunications',
    domain: 'customers',
    permission: 'orders:manage',
    globalOnly: false,
    description:
      '获取指定客户的跟进沟通记录列表（支持分页，按门店与创建人隔离，复用系统客户归属守卫）。',
    parameters: {
      type: 'object',
      properties: {
        customerId: { type: 'string', description: '客户ID (UUID)' },
        page: { type: 'number', description: '页码，默认 1，最大 50' },
        limit: { type: 'number', description: '每页返回的记录数，默认 10，最大 20' },
      },
      required: ['customerId'],
    },
    argSchema: z
      .object({ customerId: RequiredIdSchema, page: PageSchema, limit: LimitSchema })
      .passthrough(),
    async execute(args, ctx) {
      const guard = await assertCustomerVisible(args.customerId, ctx);
      if (!guard.ok) return guard.result;
      const customerRepo = getRepo(ctx, 'customerRepo');
      if (!customerRepo?.getCommunications) {
        return unavailable('Customer communications is unavailable');
      }
      const limit = parseLimit(args.limit, 10, 20);
      const page = parsePage(args.page);
      const res = await customerRepo.getCommunications(args.customerId, {
        page,
        limit,
        ...(ctx.scopedStoreIds
          ? { storeIds: ctx.scopedStoreIds, actorIdentifiers: buildActorIdentifiers(ctx) }
          : {}),
      });
      return withPagingMeta({
        items: res?.results || [],
        total: res?.total || 0,
        limit,
        page,
        scope: {
          customerId: args.customerId,
          ...(ctx.scopedStoreIds ? { storeIds: ctx.scopedStoreIds } : {}),
        },
      });
    },
  },
];
