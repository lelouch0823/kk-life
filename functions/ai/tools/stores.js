/**
 * 门店、门店现货库存与调拨域 AI 只读工具定义
 * @module ai/tools/stores
 */
import { z } from 'zod';
import { assertStoreInScope } from '../../lib/hono/_shared/data-scope.js';
import {
  LimitSchema,
  PageSchema,
  OptionalShortString,
  FlexibleBoolSchema,
  getRepo,
  normalizeBooleanFlag,
  parseLimit,
  parsePage,
  unavailable,
  withPagingMeta,
} from './_shared.js';

export const storesTools = [
  {
    name: 'listStores',
    domain: 'stores',
    permission: 'stores:read',
    globalOnly: false,
    description:
      '获取门店列表（支持按名称/编码/区域搜索、启用状态筛选与分页）。门店角色仅返回其授权可见门店。',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: '门店名称、编码或区域关键字' },
        isActive: {
          type: 'boolean',
          description: '是否启用中筛选（默认全部，传 true 仅启用门店）',
        },
        page: { type: 'number', description: '页码，默认 1，最大 50' },
        limit: { type: 'number', description: '每页返回数量，默认 10，最大 20' },
      },
    },
    argSchema: z
      .object({
        search: OptionalShortString,
        isActive: FlexibleBoolSchema,
        page: PageSchema,
        limit: LimitSchema,
      })
      .passthrough(),
    async execute(args, ctx) {
      const storeRepo = getRepo(ctx, 'storeRepo');
      if (!storeRepo?.list) return unavailable('Store repository is unavailable');
      const limit = parseLimit(args.limit, 10, 20);
      const page = parsePage(args.page);
      const isActive =
        args.isActive === undefined || args.isActive === null
          ? undefined
          : normalizeBooleanFlag(args.isActive);
      const storeIds = ctx.dataScope?.mode === 'stores' ? ctx.dataScope.storeIds || [] : null;
      const res = await storeRepo.list({
        page,
        limit,
        search: args.search || '',
        isActive,
        storeIds,
      });
      return withPagingMeta({
        items: res?.results || [],
        total: res?.total || 0,
        limit,
        page,
        scope: { ...(storeIds ? { storeIds } : {}) },
      });
    },
  },
  {
    name: 'getStoreInventory',
    domain: 'stores',
    permission: 'stores:read',
    globalOnly: false,
    description:
      '查询门店现货库存。传 storeId 查询该门店现货列表（需在本店授权范围内）；传 variantIds（最多80个变体ID）按全局跨店库存可见性策略（off/availability_only/exact_quantity）查询各门店可见库存。',
    parameters: {
      type: 'object',
      properties: {
        storeId: {
          type: 'string',
          description: '门店ID（查询该门店现货列表或作为跨店查询锚点门店）',
        },
        variantIds: {
          type: 'array',
          items: { type: 'string' },
          description:
            '可选变体ID数组；传入后按跨店可见性策略返回可见门店现货（遵守 off/availability_only/exact_quantity）',
        },
        search: { type: 'string', description: '商品名称或SKU关键字（仅门店现货列表模式生效）' },
        onlyInStock: { type: 'boolean', description: '是否仅看有货规格（仅门店现货列表模式生效）' },
        page: { type: 'number', description: '页码，默认 1，最大 50' },
        limit: { type: 'number', description: '每页返回数量，默认 10，最大 20' },
      },
    },
    argSchema: z
      .object({
        storeId: z.string().trim().max(120).optional(),
        variantIds: z.array(z.string().trim().min(1).max(120)).max(80).optional(),
        search: OptionalShortString,
        onlyInStock: FlexibleBoolSchema,
        page: PageSchema,
        limit: LimitSchema,
      })
      .passthrough(),
    async execute(args, ctx) {
      const service = getRepo(ctx, 'storeInventoryService');
      if (!service) return unavailable('Store inventory service is unavailable');
      const scope = ctx.dataScope;
      const variantIds = Array.isArray(args.variantIds)
        ? [...new Set(args.variantIds.filter(Boolean))].slice(0, 80)
        : [];
      const requestedStoreId = String(args.storeId || '').trim();

      if (requestedStoreId) {
        assertStoreInScope(scope, requestedStoreId, '无权查询未授权门店的库存');
      }

      if (variantIds.length > 0) {
        if (typeof service.resolveVisibleStoreInventory !== 'function') {
          return unavailable('Cross-store inventory visibility is unavailable');
        }
        const activeStoreId =
          requestedStoreId ||
          (scope?.mode === 'stores' && Array.isArray(scope.storeIds) ? scope.storeIds[0] : null) ||
          null;
        const globalMode =
          typeof service.getGlobalVisibilityMode === 'function'
            ? await service.getGlobalVisibilityMode()
            : null;
        const visibility = await service.resolveVisibleStoreInventory(variantIds, {
          scope,
          viewerStoreIds: scope?.mode === 'stores' ? scope.storeIds || [] : [],
          activeStoreId,
          strictActiveStore: true,
        });
        return {
          mode: 'variant_visibility',
          globalMode,
          visibility,
        };
      }

      const fallbackStoreId =
        !requestedStoreId && scope?.mode === 'stores' && (scope.storeIds || []).length === 1
          ? scope.storeIds[0]
          : '';
      const effectiveStoreId = requestedStoreId || fallbackStoreId;
      if (!effectiveStoreId) {
        return unavailable('请提供 storeId 查询门店现货库存，或提供 variantIds 查询跨店可见库存');
      }
      if (typeof service.listStoreInventory !== 'function') {
        return unavailable('Store inventory list is unavailable');
      }
      const limit = parseLimit(args.limit, 10, 20);
      const page = parsePage(args.page);
      const res = await service.listStoreInventory(effectiveStoreId, {
        page,
        limit,
        search: args.search || '',
        onlyInStock: normalizeBooleanFlag(args.onlyInStock),
        scope,
      });
      return {
        mode: 'store_inventory',
        store: res?.store || null,
        items: res?.results || [],
        total: Number(res?.total || 0),
        returned: (res?.results || []).length,
        page,
        limit,
        hasMore: page * limit < Number(res?.total || 0),
      };
    },
  },
  {
    name: 'listStoreTransfers',
    domain: 'stores',
    permission: 'stores:read',
    globalOnly: false,
    description:
      '查询门店调拨单列表（支持按门店、状态筛选与分页）。门店角色仅返回调出或调入属于本店授权范围的调拨单，越界 storeId 直接报错。',
    parameters: {
      type: 'object',
      properties: {
        storeId: { type: 'string', description: '按门店ID筛选（调出或调入为该门店）' },
        status: {
          type: 'string',
          description: '调拨单状态筛选（如 draft, pending, dispatched, completed, cancelled）',
        },
        page: { type: 'number', description: '页码，默认 1，最大 50' },
        limit: { type: 'number', description: '每页返回数量，默认 10，最大 20' },
      },
    },
    argSchema: z
      .object({
        storeId: OptionalShortString,
        status: OptionalShortString,
        page: PageSchema,
        limit: LimitSchema,
      })
      .passthrough(),
    async execute(args, ctx) {
      const service = getRepo(ctx, 'storeInventoryService');
      if (!service?.listTransfers) return unavailable('Store transfers service is unavailable');
      const scope = ctx.dataScope;
      const storeId = String(args.storeId || '').trim();
      if (storeId && scope?.mode === 'stores') {
        assertStoreInScope(scope, storeId, '无权筛选未授权门店的调拨单');
      }
      const limit = parseLimit(args.limit, 10, 20);
      const page = parsePage(args.page);
      const res = await service.listTransfers({
        storeId,
        status: args.status || '',
        page,
        limit,
        scope,
      });
      return withPagingMeta({
        items: res?.results || [],
        total: res?.total || 0,
        limit,
        page,
        scope: {
          storeId: storeId || null,
          status: args.status || null,
          ...(scope?.mode === 'stores' ? { storeIds: scope.storeIds || [] } : {}),
        },
      });
    },
  },
];
