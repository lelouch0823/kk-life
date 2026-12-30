/**
 * 统计域 AI 只读工具定义
 * @module ai/tools/stats
 */
import { DateUtils } from '../../api/utils/date.js';
import { EmptyArgsSchema, getRepo, unavailable } from './_shared.js';

const NO_PARAMS = { type: 'object', properties: {} };

export const statsTools = [
  {
    name: 'getOrderStats',
    domain: 'stats',
    permission: 'stats:read',
    globalOnly: false,
    description:
      '获取订单总体统计数据，包括今日、本周、本月订单数和待处理订单数（按账号订单数据权限隔离门店）。',
    parameters: NO_PARAMS,
    argSchema: EmptyArgsSchema,
    async execute(_args, ctx) {
      const repo = getRepo(ctx, 'orderStatsRepo');
      if (!repo) return unavailable('Order stats repository is unavailable');
      const todayStart = DateUtils.getChinaDayStart();
      const weekStart = todayStart - 6 * 24 * 60 * 60 * 1000;
      const monthStart = todayStart - 29 * 24 * 60 * 60 * 1000;
      return ctx.scopedStoreIds
        ? repo.getAdminStats(todayStart, weekStart, monthStart, { storeIds: ctx.scopedStoreIds })
        : repo.getAdminStats(todayStart, weekStart, monthStart);
    },
  },
  {
    name: 'getCustomerStats',
    domain: 'stats',
    permission: 'stats:read',
    globalOnly: true,
    description: '获取客户统计数据，包括客户总数和最近一周新增客户数（仅总部管理人员）。',
    parameters: NO_PARAMS,
    argSchema: EmptyArgsSchema,
    async execute(_args, ctx) {
      const repo = getRepo(ctx, 'systemStatsRepo');
      if (!repo) return unavailable('System stats repository is unavailable');
      return repo.getCustomerStats();
    },
  },
  {
    name: 'getSpaceStats',
    domain: 'stats',
    permission: 'stats:read',
    globalOnly: true,
    description:
      '获取共享空间统计数据，包括空间总数、总访问量、总下载量和关联文件数（仅总部管理人员）。',
    parameters: NO_PARAMS,
    argSchema: EmptyArgsSchema,
    async execute(_args, ctx) {
      const repo = getRepo(ctx, 'systemStatsRepo');
      if (!repo) return unavailable('System stats repository is unavailable');
      return repo.getSpaceStats();
    },
  },
  {
    name: 'getSalespersonStats',
    domain: 'stats',
    permission: 'stats:read',
    globalOnly: true,
    description:
      '获取销售人员统计和业绩排行。返回数据包括：销售总人数、活跃人数、以及 Top 5 销售人员的详细信息（姓名 name、门店 store、订单数 orderCount，仅总部管理人员）。',
    parameters: NO_PARAMS,
    argSchema: EmptyArgsSchema,
    async execute(_args, ctx) {
      const repo = getRepo(ctx, 'systemStatsRepo');
      if (!repo) return unavailable('System stats repository is unavailable');
      return repo.getSalespersonStats();
    },
  },
  {
    name: 'getFileStats',
    domain: 'stats',
    permission: 'stats:read',
    globalOnly: true,
    description:
      '获取文件存储统计数据，包括文件总数、总存储大小和各类型文件分布（仅总部管理人员）。',
    parameters: NO_PARAMS,
    argSchema: EmptyArgsSchema,
    async execute(_args, ctx) {
      const repo = getRepo(ctx, 'systemStatsRepo');
      if (!repo) return unavailable('System stats repository is unavailable');
      return repo.getFileStats();
    },
  },
];
