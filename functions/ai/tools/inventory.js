/**
 * 订货总览、采购、库存看板与盘点域 AI 只读工具定义
 * @module ai/tools/inventory
 */
import { z } from 'zod';
import {
  LimitSchema,
  PageSchema,
  OptionalShortString,
  RequiredIdSchema,
  FlexibleBoolSchema,
  EmptyArgsSchema,
  getRepo,
  normalizeBooleanFlag,
  parseLimit,
  parsePage,
  unavailable,
  withPagingMeta,
} from './_shared.js';

export const inventoryTools = [
  {
    name: 'getGoodsOverviewSummary',
    domain: 'purchase',
    permission: 'products:manage',
    globalOnly: false,
    description:
      '获取订货总览的统计摘要，包括总商品数、总需求件数、缺货商品数，以及按状态分组的详情。',
    parameters: { type: 'object', properties: {} },
    argSchema: EmptyArgsSchema,
    async execute(_args, ctx) {
      const repo = getRepo(ctx, 'goodsOverviewRepo');
      if (!repo?.getSummary) return unavailable('Goods overview is unavailable');
      return repo.getSummary();
    },
  },
  {
    name: 'getGoodsOverviewList',
    domain: 'purchase',
    permission: 'products:manage',
    globalOnly: false,
    description:
      '获取订货总览（商品管道分析）的商品列表，支持按类别、品牌筛选、仅筛选缺货商品与分页。',
    parameters: {
      type: 'object',
      properties: {
        category: { type: 'string', description: '过滤商品分类' },
        brand: { type: 'string', description: '过滤品牌' },
        shortageOnly: { type: 'boolean', description: '是否仅获取存在缺货的商品' },
        sort: { type: 'string', description: '排序字段 (shortage, demand, name)，默认 shortage' },
        limit: { type: 'number', description: '每页返回的记录数，默认 10，最大 20' },
        page: { type: 'number', description: '页码，默认 1，最大 50' },
      },
    },
    argSchema: z
      .object({
        category: OptionalShortString,
        brand: OptionalShortString,
        shortageOnly: FlexibleBoolSchema,
        sort: z.enum(['shortage', 'demand', 'name']).optional(),
        limit: LimitSchema,
        page: PageSchema,
      })
      .passthrough(),
    async execute(args, ctx) {
      const repo = getRepo(ctx, 'goodsOverviewRepo');
      if (!repo?.getList) return unavailable('Goods overview is unavailable');
      const filters = {
        category: args.category || '',
        brand: args.brand || '',
        shortageOnly: normalizeBooleanFlag(args.shortageOnly),
        sort: args.sort || 'shortage',
      };
      const limit = parseLimit(args.limit, 10, 20);
      const page = parsePage(args.page);
      const res = await repo.getList({ ...filters, limit, page });
      if (Array.isArray(res)) {
        const start = (page - 1) * limit;
        return withPagingMeta({
          items: res.slice(start, start + limit),
          total: res.length,
          limit,
          page,
          scope: filters,
        });
      }
      return withPagingMeta({
        items: res?.items || [],
        total: res?.total || 0,
        limit,
        page,
        scope: filters,
      });
    },
  },
  {
    name: 'searchPurchaseOrders',
    domain: 'purchase',
    permission: 'products:manage',
    globalOnly: false,
    description: '搜索采购单列表（支持按状态、采购单号、备注关键字搜索与分页）。',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: '搜索关键字（采购单号或备注）' },
        status: {
          type: 'string',
          description: '采购单状态（draft, ordered, shipping, arrived, completed, cancelled）',
        },
        limit: { type: 'number', description: '每页返回的记录数，默认 10，最大 20' },
        page: { type: 'number', description: '页码，默认 1，最大 50' },
      },
    },
    argSchema: z
      .object({
        search: OptionalShortString,
        status: z
          .enum(['', 'draft', 'ordered', 'shipping', 'arrived', 'completed', 'cancelled'])
          .optional(),
        limit: LimitSchema,
        page: PageSchema,
      })
      .passthrough(),
    async execute(args, ctx) {
      const purchaseOrderRepo = getRepo(ctx, 'purchaseOrderRepo');
      if (!purchaseOrderRepo?.list) return unavailable('Purchase order search is unavailable');
      const limit = parseLimit(args.limit, 10, 20);
      const page = parsePage(args.page);
      const res = await purchaseOrderRepo.list({
        search: args.search || '',
        status: args.status || '',
        page,
        limit,
      });
      return withPagingMeta({
        items: res?.items || [],
        total: res?.total || 0,
        limit,
        page,
        scope: {
          search: args.search || '',
          status: args.status || null,
        },
      });
    },
  },
  {
    name: 'getPurchaseOrderDetail',
    domain: 'purchase',
    permission: 'products:manage',
    globalOnly: false,
    description: '根据采购单ID获取采购单详情（含明细项目、单价、数量和关联商品信息）。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '采购单ID (UUID)' } },
      required: ['id'],
    },
    argSchema: z.object({ id: RequiredIdSchema }).passthrough(),
    async execute(args, ctx) {
      const purchaseOrderRepo = getRepo(ctx, 'purchaseOrderRepo');
      if (!purchaseOrderRepo?.findById) return unavailable('Purchase order detail is unavailable');
      const po = await purchaseOrderRepo.findById(args.id);
      return po || unavailable('Purchase order not found');
    },
  },
  {
    name: 'getPurchaseStats',
    domain: 'purchase',
    permission: 'products:manage',
    globalOnly: false,
    description: '获取采购单状态统计概览（草稿、已下单、运输中、到货、完成等）。',
    parameters: { type: 'object', properties: {} },
    argSchema: EmptyArgsSchema,
    async execute(_args, ctx) {
      const purchaseOrderRepo = getRepo(ctx, 'purchaseOrderRepo');
      if (!purchaseOrderRepo?.getStats) return unavailable('Purchase stats is unavailable');
      return purchaseOrderRepo.getStats();
    },
  },
  {
    name: 'getPurchaseSuggestions',
    domain: 'purchase',
    permission: 'products:manage',
    globalOnly: false,
    description: '获取系统智能生成的采购建议清单（基于缺货与销售需求计算的补货建议）。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '最多返回的采购建议条数，默认 20，最大 20' },
        page: { type: 'number', description: '页码，默认 1，最大 50' },
      },
    },
    argSchema: z.object({ limit: LimitSchema, page: PageSchema }).passthrough(),
    async execute(args, ctx) {
      const purchaseOrderService = getRepo(ctx, 'purchaseOrderService');
      if (!purchaseOrderService?.getSuggestions) {
        return unavailable('Purchase suggestions is unavailable');
      }
      const rawItems = await purchaseOrderService.getSuggestions();
      const allItems = Array.isArray(rawItems) ? rawItems : [];
      const limit = parseLimit(args.limit, 20, 20);
      const page = parsePage(args.page);
      const start = (page - 1) * limit;
      return withPagingMeta({
        items: allItems.slice(start, start + limit),
        total: allItems.length,
        limit,
        page,
        scope: {},
      });
    },
  },
  {
    name: 'getInventoryDashboard',
    domain: 'inventory',
    permission: 'products:manage',
    globalOnly: true,
    description:
      '获取库存预警看板汇总：SKU 总数、低库存与零库存数量、各子列表（低库存、零库存、最近库存变动、近30天出库排行）。无成本权限时自动剔除库存货值。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '各子列表返回条数，默认 10，最大 20' },
      },
    },
    argSchema: z.object({ limit: LimitSchema }).passthrough(),
    async execute(args, ctx) {
      const repo = getRepo(ctx, 'inventoryDashboardRepo');
      if (!repo) return unavailable('Inventory dashboard is unavailable');
      const limit = parseLimit(args.limit, 10, 20);
      const [summary, lowStockItems, zeroStockItems, recentMovements, topMovingItems] =
        await Promise.all([
          repo.getSummary(),
          repo.getLowStockItems(limit),
          repo.getZeroStockItems(limit),
          repo.getRecentMovements(limit),
          repo.getTopMovingItems(30, limit),
        ]);
      return {
        summary,
        lowStockItems: (lowStockItems || []).slice(0, limit),
        zeroStockItems: (zeroStockItems || []).slice(0, limit),
        recentMovements: (recentMovements || []).slice(0, limit),
        topMovingItems: (topMovingItems || []).slice(0, limit),
        limit,
      };
    },
  },
  {
    name: 'searchStocktakes',
    domain: 'inventory',
    permission: 'products:manage',
    globalOnly: true,
    description:
      '查询库存盘点单列表，支持按状态（draft/counting/adjusted/cancelled）筛选与分页，返回盘点进度与差异计数。',
    parameters: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          description: '盘点状态筛选（draft, counting, adjusted, cancelled），留空查询全部',
        },
        page: { type: 'number', description: '页码，默认 1，最大 50' },
        limit: { type: 'number', description: '每页返回数量，默认 10，最大 20' },
      },
    },
    argSchema: z
      .object({
        status: z.enum(['', 'draft', 'counting', 'adjusted', 'cancelled']).optional(),
        page: PageSchema,
        limit: LimitSchema,
      })
      .passthrough(),
    async execute(args, ctx) {
      const service = getRepo(ctx, 'stocktakeService');
      if (!service?.list) return unavailable('Stocktake service is unavailable');
      const limit = parseLimit(args.limit, 10, 20);
      const page = parsePage(args.page);
      const res = await service.list({
        ...(args.status ? { status: args.status } : {}),
        page,
        limit,
      });
      return withPagingMeta({
        items: res?.items || [],
        total: res?.total || 0,
        limit,
        page,
        scope: { status: args.status || null },
      });
    },
  },
  {
    name: 'getStocktakeDetail',
    domain: 'inventory',
    permission: 'products:manage',
    globalOnly: true,
    description:
      '根据盘点单ID获取盘点单详情与明细（支持明细分页，明细单页最多 20 条，附带总条目数 totalItems 与 hasMore）。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '盘点单ID (UUID)' },
        page: { type: 'number', description: '明细页码，默认 1' },
        limit: { type: 'number', description: '每页明细条数，默认 20，最大 20' },
      },
      required: ['id'],
    },
    argSchema: z
      .object({ id: RequiredIdSchema, page: PageSchema, limit: LimitSchema })
      .passthrough(),
    async execute(args, ctx) {
      const service = getRepo(ctx, 'stocktakeService');
      const getter =
        typeof service?.getDetail === 'function'
          ? service.getDetail.bind(service)
          : typeof service?.findById === 'function'
            ? service.findById.bind(service)
            : null;
      if (!getter) return unavailable('Stocktake detail is unavailable');
      const detail = await getter(args.id);
      if (!detail) return unavailable('盘点单不存在');
      const allItems = Array.isArray(detail.items) ? detail.items : [];
      const limit = parseLimit(args.limit, 20, 20);
      const page = parsePage(args.page);
      const start = (page - 1) * limit;
      const pagedItems = allItems.slice(start, start + limit);
      const { items: _omit, ...head } = detail;
      return {
        ...head,
        items: pagedItems,
        totalItems: allItems.length,
        returned: pagedItems.length,
        page,
        limit,
        hasMore: page * limit < allItems.length,
      };
    },
  },
];
