/**
 * 工作空间域 AI 只读工具（通知 / 跨域搜索 / 审计 / 文件 / 空间 / 相册）
 * @module ai/tools/workspace
 */
import { z } from 'zod';
import { evaluateActionPermission } from '../../lib/authz/index.js';
import { resolveActionScope } from '../../lib/hono/_shared/data-scope.js';
import {
  LimitSchema,
  PageSchema,
  OptionalShortString,
  FlexibleBoolSchema,
  getRepo,
  normalizeBooleanFlag,
  parseLimit,
  parsePage,
  sanitizeAuditMetadata,
  unavailable,
  withPagingMeta,
} from './_shared.js';

async function isDomainAllowed(user, permission) {
  if (!user || !permission) return false;
  const ok = await evaluateActionPermission({ user, permission });
  if (!ok) return false;
  const scope = resolveActionScope(user, permission);
  return Boolean(scope && scope.mode !== 'none');
}

function scopeStoreIdsOrNull(user, permission) {
  const scope = resolveActionScope(user, permission);
  if (!scope || scope.mode === 'none') return null;
  return scope.mode === 'stores' ? scope.storeIds || [] : null;
}

export const workspaceTools = [
  {
    name: 'listNotifications',
    domain: 'workspace',
    permission: 'notifications:read',
    globalOnly: false,
    description:
      '获取管理端通知列表（支持 unreadOnly 仅看未读筛选），同时返回当前作用域内未读通知总数 unreadCount。',
    parameters: {
      type: 'object',
      properties: {
        unreadOnly: { type: 'boolean', description: '是否仅返回未读通知，默认 false' },
        limit: { type: 'number', description: '最多返回的通知条数，默认 10，最大 20' },
      },
    },
    argSchema: z.object({ unreadOnly: FlexibleBoolSchema, limit: LimitSchema }).passthrough(),
    async execute(args, ctx) {
      const notifyRepo = getRepo(ctx, 'notificationRepo');
      if (!notifyRepo?.listForAdmin) return unavailable('Notification repository is unavailable');
      const unreadOnly = normalizeBooleanFlag(args.unreadOnly);
      const limit = parseLimit(args.limit, 10, 20);
      const storeIds = ctx.scopedStoreIds;
      const res = await notifyRepo.listForAdmin({
        unreadOnly,
        limit,
        ...(storeIds ? { storeIds } : {}),
      });
      const list = Array.isArray(res?.list) ? res.list : [];
      let unreadCount = typeof res?.unreadCount === 'number' ? res.unreadCount : undefined;
      if (unreadCount === undefined && typeof notifyRepo.countUnreadForAdmin === 'function') {
        unreadCount = await notifyRepo.countUnreadForAdmin(storeIds ? { storeIds } : {});
      }
      return {
        items: list,
        returned: list.length,
        unreadCount: Number(unreadCount || 0),
        unreadOnly,
        limit,
        scope: { storeIds: storeIds || null },
      };
    },
  },
  {
    name: 'globalSearch',
    domain: 'workspace',
    permission: null,
    anyOfPermissions: ['files:read', 'products:read', 'orders:read', 'orders:manage'],
    globalOnly: false,
    description:
      '跨业务域全局搜索（文件、商品、订单、客户），自动按当前账号拥有的各域权限裁剪结果域，并按动作级门店作用域隔离订单与客户结果。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键字（不能为空）' },
        scope: {
          type: 'string',
          description: '搜索范围：all（默认全部有权限域）、files、products、orders、customers',
        },
        limit: { type: 'number', description: '每个业务域最多返回条数，默认 5，最大 20' },
      },
      required: ['query'],
    },
    argSchema: z
      .object({
        query: z.string().trim().min(1).max(200),
        scope: z.enum(['all', 'files', 'products', 'orders', 'customers']).optional(),
        limit: LimitSchema,
      })
      .passthrough(),
    async execute(args, ctx) {
      const searchRepo = getRepo(ctx, 'searchRepo');
      if (!searchRepo) return unavailable('Search repository is unavailable');
      const query = args.query.trim();
      const targetScope = args.scope || 'all';
      const limit = parseLimit(args.limit, 5, 20);

      const [canFiles, canProducts, canOrders, canCustomers] = await Promise.all([
        isDomainAllowed(ctx.user, 'files:read'),
        isDomainAllowed(ctx.user, 'products:read'),
        isDomainAllowed(ctx.user, 'orders:read'),
        isDomainAllowed(ctx.user, 'orders:manage'),
      ]);

      const want = (domain) => targetScope === 'all' || targetScope === domain;
      const includeFiles = Boolean(canFiles && want('files') && searchRepo.searchFiles);
      const includeProducts = Boolean(canProducts && want('products') && searchRepo.searchProducts);
      const includeOrders = Boolean(canOrders && want('orders') && searchRepo.searchOrders);
      const includeCustomers = Boolean(
        canCustomers && want('customers') && searchRepo.searchCustomers
      );

      const orderStoreIds = includeOrders ? scopeStoreIdsOrNull(ctx.user, 'orders:read') : null;
      const customerStoreIds = includeCustomers
        ? scopeStoreIdsOrNull(ctx.user, 'orders:manage')
        : null;

      const [files, products, orders, customers] = await Promise.all([
        includeFiles ? searchRepo.searchFiles(query, { limit }) : Promise.resolve([]),
        includeProducts ? searchRepo.searchProducts(query, { limit }) : Promise.resolve([]),
        includeOrders
          ? searchRepo.searchOrders(query, { limit, storeIds: orderStoreIds })
          : Promise.resolve([]),
        includeCustomers
          ? searchRepo.searchCustomers(query, { limit, storeIds: customerStoreIds })
          : Promise.resolve([]),
      ]);

      const result = {
        query,
        scope: targetScope,
        limit,
        searchedDomains: {
          files: includeFiles,
          products: includeProducts,
          orders: includeOrders,
          customers: includeCustomers,
        },
      };
      if (includeFiles) result.files = files;
      if (includeProducts) result.products = products;
      if (includeOrders) result.orders = orders;
      if (includeCustomers) result.customers = customers;
      return result;
    },
  },
  {
    name: 'searchAuditLogs',
    domain: 'audit',
    permission: 'audit:read',
    globalOnly: true,
    allowedRoles: ['admin', 'auditor'],
    description:
      '查询系统操作审计日志（仅 admin / auditor 可用），支持按 domain、action、actorId、result、时间窗（毫秒时间戳）与分页查询，metadata 自动脱敏截断。',
    parameters: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: '业务域，如 orders, products, ai-action, stores' },
        action: { type: 'string', description: '具体动作名，如 order.create' },
        actorId: { type: 'string', description: '操作人ID' },
        result: { type: 'string', description: '结果筛选（success, failed, denied）' },
        start: { type: 'number', description: '起始时间戳（毫秒）' },
        end: { type: 'number', description: '结束时间戳（毫秒）' },
        page: { type: 'number', description: '页码，默认 1，最大 50' },
        limit: { type: 'number', description: '每页返回条数，默认 10，最大 20' },
      },
    },
    argSchema: z
      .object({
        domain: OptionalShortString,
        action: OptionalShortString,
        actorId: OptionalShortString,
        result: z.enum(['', 'success', 'failed', 'denied']).optional(),
        start: z.number().finite().nonnegative().optional(),
        end: z.number().finite().nonnegative().optional(),
        page: PageSchema,
        limit: LimitSchema,
      })
      .passthrough(),
    async execute(args, ctx) {
      const auditRepo = getRepo(ctx, 'auditLogRepo');
      if (!auditRepo?.list) return unavailable('Audit log repository is unavailable');
      const limit = parseLimit(args.limit, 10, 20);
      const page = parsePage(args.page);
      const res = await auditRepo.list(
        {
          domain: args.domain || undefined,
          action: args.action || undefined,
          actorId: args.actorId || undefined,
          result: args.result || undefined,
          start: args.start,
          end: args.end,
        },
        { page, pageSize: limit }
      );
      const items = (res?.results || []).slice(0, limit).map((row) => ({
        id: row.id,
        domain: row.domain,
        action: row.action,
        result: row.result || 'success',
        severity: row.severity || 'normal',
        actorId: row.actor_id || row.user_id || null,
        actorName: row.actor_name || null,
        targetType: row.target_type || null,
        targetId: row.target_id || null,
        targetLabel: row.target_label || null,
        summary: row.summary || null,
        createdAt: row.created_at,
        metadata: sanitizeAuditMetadata(row.metadata_json ?? row.payload ?? row.metadata ?? null),
      }));
      return withPagingMeta({
        items,
        total: res?.total || 0,
        limit,
        page,
        scope: {
          domain: args.domain || null,
          action: args.action || null,
          result: args.result || null,
        },
      });
    },
  },
  {
    name: 'searchFiles',
    domain: 'workspace',
    permission: 'files:read',
    globalOnly: false,
    description:
      '搜索文件库中的活跃文件（自动过滤 is_deleted = 0，支持名称关键字、目录与分页筛选）。',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: '文件名关键字' },
        folderId: { type: 'string', description: '限定目录ID' },
        page: { type: 'number', description: '页码，默认 1，最大 50' },
        limit: { type: 'number', description: '每页返回数量，默认 10，最大 20' },
      },
    },
    argSchema: z
      .object({
        search: OptionalShortString,
        folderId: OptionalShortString,
        page: PageSchema,
        limit: LimitSchema,
      })
      .passthrough(),
    async execute(args, ctx) {
      const fileRepo = getRepo(ctx, 'fileRepo');
      if (!fileRepo?.searchForAI) return unavailable('File repository is unavailable');
      const limit = parseLimit(args.limit, 10, 20);
      const page = parsePage(args.page);
      const res = await fileRepo.searchForAI({
        search: args.search || '',
        folderId: args.folderId || '',
        page,
        limit,
      });
      return withPagingMeta({
        items: res?.items || [],
        total: res?.total || 0,
        limit,
        page,
        scope: { search: args.search || '', folderId: args.folderId || '' },
      });
    },
  },
  {
    name: 'searchSpaces',
    domain: 'workspace',
    permission: 'spaces:read',
    globalOnly: false,
    description:
      '搜索共享空间列表（按名称/描述关键字与分页）。绝不返回空间密码明文，仅返回 hasPassword 布尔标识。',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: '空间名称或描述关键字' },
        page: { type: 'number', description: '页码，默认 1，最大 50' },
        limit: { type: 'number', description: '每页返回数量，默认 10，最大 20' },
      },
    },
    argSchema: z
      .object({
        search: OptionalShortString,
        page: PageSchema,
        limit: LimitSchema,
      })
      .passthrough(),
    async execute(args, ctx) {
      const spaceRepo = getRepo(ctx, 'spaceRepo');
      if (!spaceRepo?.searchForAI) return unavailable('Space repository is unavailable');
      const limit = parseLimit(args.limit, 10, 20);
      const page = parsePage(args.page);
      const res = await spaceRepo.searchForAI({
        search: args.search || '',
        page,
        limit,
      });
      return withPagingMeta({
        items: res?.items || [],
        total: res?.total || 0,
        limit,
        page,
        scope: { search: args.search || '' },
      });
    },
  },
  {
    name: 'listAlbums',
    domain: 'workspace',
    permission: 'files:read',
    globalOnly: false,
    description:
      '获取图集（相册）列表，支持名称/描述关键字搜索与分页，返回图集文件数量统计（不含已删除文件）。',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: '图集名称或描述关键字' },
        page: { type: 'number', description: '页码，默认 1，最大 50' },
        limit: { type: 'number', description: '每页返回数量，默认 10，最大 20' },
      },
    },
    argSchema: z
      .object({
        search: OptionalShortString,
        page: PageSchema,
        limit: LimitSchema,
      })
      .passthrough(),
    async execute(args, ctx) {
      const albumRepo = getRepo(ctx, 'albumRepo');
      if (!albumRepo?.searchForAI) return unavailable('Album repository is unavailable');
      const limit = parseLimit(args.limit, 10, 20);
      const page = parsePage(args.page);
      const res = await albumRepo.searchForAI({
        search: args.search || '',
        page,
        limit,
      });
      return withPagingMeta({
        items: res?.items || [],
        total: res?.total || 0,
        limit,
        page,
        scope: { search: args.search || '' },
      });
    },
  },
];
