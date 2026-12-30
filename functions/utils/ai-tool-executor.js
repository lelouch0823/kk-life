/**
 * AI 工具执行器（Fail-Closed 统一网关）
 * - 强制要求认证主体与 OPA + DataScope 鉴权（彻底废除 opt-in enforcePermissions）
 * - 全部 21 个工具执行前经严格 Zod 参数校验
 * - getOrderDetail 强制过滤归档订单（archived_at IS NULL）
 * - 缺少 canViewCost 权限时自动脱敏返回数据中的成本字段
 */
import { z } from 'zod';
import { DateUtils } from '../api/utils/date.js';
import { buildVariantDisplayName } from '../lib/utils/variant-meta.js';
import { evaluateActionPermission } from '../lib/authz/index.js';
import { resolveActionScope } from '../lib/hono/_shared/data-scope.js';
import { aiLogger } from '../ai/logger.js';

export const GLOBAL_ONLY_AI_TOOLS = new Set([
  'getCustomerStats',
  'getSpaceStats',
  'getSalespersonStats',
  'getFileStats',
]);

const COST_SENSITIVE_FIELDS = new Set([
  'cost_price',
  'costPrice',
  'avg_unit_cost',
  'avgUnitCost',
  'avg_freight',
  'avgFreight',
  'avg_tariff',
  'avgTariff',
  'unit_cost',
  'unitCost',
  'estimated_shipping_cost',
  'estimated_tariff_cost',
  'actual_shipping_cost',
  'actual_tariff_cost',
]);

export const AI_TOOL_PERMISSIONS = Object.freeze({
  getOrderStats: 'stats:read',
  getCustomerStats: 'stats:read',
  getSpaceStats: 'stats:read',
  getSalespersonStats: 'stats:read',
  getFileStats: 'stats:read',
  getRecentPendingOrders: 'orders:read',
  searchOrders: 'orders:read',
  getOrderDetail: 'orders:read',
  getCustomerOrders: 'orders:manage',
  searchCustomers: 'orders:manage',
  getCustomerDetail: 'orders:manage',
  searchProducts: 'products:read',
  searchVariants: 'products:read',
  getProductDetail: 'products:read',
  getVariantDetail: 'products:read',
  getGoodsOverviewSummary: 'products:manage',
  getGoodsOverviewList: 'products:manage',
  searchPurchaseOrders: 'products:manage',
  getPurchaseOrderDetail: 'products:manage',
  getPurchaseStats: 'products:manage',
  getPurchaseSuggestions: 'products:manage',
});

const EmptyArgsSchema = z.object({}).passthrough();
const LimitSchema = z.preprocess(
  (v) => (v === '' || v === null || v === undefined ? undefined : v),
  z.coerce
    .number()
    .int()
    .min(1)
    .max(1000)
    .transform((n) => Math.min(20, n))
    .optional()
);
const OptionalShortString = z.string().trim().max(200).optional();
const RequiredIdSchema = z.string().trim().min(1).max(120);

export const TOOL_ARG_SCHEMAS = Object.freeze({
  getOrderStats: EmptyArgsSchema,
  getCustomerStats: EmptyArgsSchema,
  getSpaceStats: EmptyArgsSchema,
  getSalespersonStats: EmptyArgsSchema,
  getFileStats: EmptyArgsSchema,
  getGoodsOverviewSummary: EmptyArgsSchema,
  getPurchaseStats: EmptyArgsSchema,
  getPurchaseSuggestions: EmptyArgsSchema,
  getRecentPendingOrders: z.object({ limit: LimitSchema }).passthrough(),
  searchOrders: z
    .object({
      search: OptionalShortString,
      status: z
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
        .optional(),
      limit: LimitSchema,
    })
    .passthrough(),
  searchProducts: z
    .object({
      search: OptionalShortString,
      category: OptionalShortString,
      brand: OptionalShortString,
      status: z.string().trim().max(40).optional(),
      limit: LimitSchema,
    })
    .passthrough(),
  searchVariants: z
    .object({
      search: OptionalShortString,
      brand: OptionalShortString,
      category: OptionalShortString,
      status: z.string().trim().max(40).optional(),
      productId: z.string().trim().max(120).optional(),
      limit: LimitSchema,
    })
    .passthrough(),
  searchCustomers: z
    .object({
      search: OptionalShortString,
      limit: LimitSchema,
    })
    .passthrough(),
  getOrderDetail: z.object({ id: RequiredIdSchema }).passthrough(),
  getProductDetail: z.object({ id: RequiredIdSchema }).passthrough(),
  getVariantDetail: z.object({ id: RequiredIdSchema }).passthrough(),
  getCustomerDetail: z.object({ id: RequiredIdSchema }).passthrough(),
  getCustomerOrders: z
    .object({
      customerId: RequiredIdSchema,
      limit: LimitSchema,
    })
    .passthrough(),
  getGoodsOverviewList: z
    .object({
      category: OptionalShortString,
      brand: OptionalShortString,
      shortageOnly: z.union([z.boolean(), z.number(), z.string()]).optional(),
      sort: z.enum(['shortage', 'demand', 'name']).optional(),
      limit: LimitSchema,
    })
    .passthrough(),
  searchPurchaseOrders: z
    .object({
      search: OptionalShortString,
      status: z
        .enum(['', 'draft', 'ordered', 'shipping', 'arrived', 'completed', 'cancelled'])
        .optional(),
      limit: LimitSchema,
    })
    .passthrough(),
  getPurchaseOrderDetail: z.object({ id: RequiredIdSchema }).passthrough(),
});

function parseLimit(input, defaultLimit = 10, maxLimit = 20) {
  const n = Number.parseInt(String(input ?? ''), 10);
  if (!Number.isFinite(n)) return defaultLimit;
  return Math.min(maxLimit, Math.max(1, n));
}

function normalizeTotal(candidate, fallback = 0) {
  const n = Number(candidate);
  if (Number.isFinite(n) && n >= 0) return n;
  return Number(fallback) || 0;
}

function normalizeEntityStatus(value, fallback = 'active') {
  const normalized = String(value || '')
    .trim()
    .toLowerCase();
  return normalized || fallback;
}

function normalizeBooleanFlag(value) {
  if (value === true || value === false) return value;
  if (typeof value === 'number') return value === 1;
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

function withPagingMeta({ items, total, limit, page = 1, scope = {} }) {
  const safeItems = Array.isArray(items) ? items : [];
  const safeTotal = normalizeTotal(total, safeItems.length);
  return {
    items: safeItems,
    total: safeTotal,
    returned: safeItems.length,
    page,
    limit,
    hasMore: page * limit < safeTotal,
    scope,
  };
}

function stripCostFieldsRecursive(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripCostFieldsRecursive(item, depth + 1));
  }
  const output = {};
  for (const [key, entry] of Object.entries(value)) {
    if (COST_SENSITIVE_FIELDS.has(key)) continue;
    output[key] = stripCostFieldsRecursive(entry, depth + 1);
  }
  return output;
}

function validateToolArguments(name, rawArgs) {
  const schema = TOOL_ARG_SCHEMAS[name];
  if (!schema) {
    return { valid: false, message: `未知工具: ${name}` };
  }
  const normalizedInput =
    rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const parsed = schema.safeParse(normalizedInput);
  if (!parsed.success) {
    return {
      valid: false,
      message: '工具参数格式无效',
      issues: parsed.error?.issues?.map((i) => `${i.path.join('.')}: ${i.message}`) || [],
    };
  }
  return { valid: true, data: parsed.data };
}

export function getAIToolRequiredPermission(name) {
  return AI_TOOL_PERMISSIONS[name] || null;
}

export async function canUseAITool(name, user) {
  if (!user || typeof user !== 'object') return false;
  const permission = getAIToolRequiredPermission(name);
  if (!permission) return false;
  const allowed = await evaluateActionPermission({ user, permission });
  if (!allowed) return false;

  // 严格按工具对应 OPA 动作解析动作级数据作用域（Fail-Closed，杜绝组合角色跨动作作用域污染）
  const scope = resolveActionScope(user, permission);
  if (scope.mode === 'none') return false;
  if (scope.mode === 'stores' && GLOBAL_ONLY_AI_TOOLS.has(name)) return false;
  return true;
}

export async function filterAIToolsForUser(tools = [], user = null) {
  const entries = await Promise.all(
    (Array.isArray(tools) ? tools : []).map(async (tool) => {
      const name = tool?.function?.name;
      if (!name) return null;
      return (await canUseAITool(name, user)) ? tool : null;
    })
  );
  return entries.filter(Boolean);
}

/**
 * 执行 AI 工具调用（强制 Fail-Closed 鉴权 + Zod 参数校验 + 归档/成本边界保护）
 * @param {string} name - 工具名称
 * @param {Object} args - 工具参数
 * @param {Object} repos - 仓库实例集合（必须携带 authzContext 或 authzUser）
 * @returns {Promise<any>} 工具执行结果
 */
export async function executeAITool(name, args, repos) {
  const authzContext = repos?.authzContext || null;
  const authzUser = authzContext?.user || repos?.authzUser || null;

  if (!authzUser) {
    return { error: true, message: 'AI tool permission denied' };
  }

  const allowedTools = authzContext?.allowedToolNames;
  if (allowedTools) {
    const isWhitelisted =
      allowedTools instanceof Set
        ? allowedTools.has(name)
        : Array.isArray(allowedTools) && allowedTools.includes(name);
    if (!isWhitelisted) {
      return { error: true, message: 'AI tool permission denied' };
    }
  }

  const permission = getAIToolRequiredPermission(name);
  if (!permission) {
    return { error: true, message: 'AI tool permission denied' };
  }

  const allowed = await canUseAITool(name, authzUser);
  if (!allowed) {
    return { error: true, message: 'AI tool permission denied' };
  }

  // 动作级作用域单一真源：每个工具按自身所需 permission 实时解析 resolveActionScope，
  // 严禁复用请求级粗粒度 dataScope 防止组合角色发生跨门店/跨动作提权
  const dataScope = resolveActionScope(authzUser, permission);
  if (!dataScope || dataScope.mode === 'none') {
    return { error: true, message: 'AI tool scope denied' };
  }
  if (dataScope.mode === 'stores' && GLOBAL_ONLY_AI_TOOLS.has(name)) {
    return { error: true, message: 'AI tool scope denied' };
  }

  const scopedStoreIds = dataScope.mode === 'stores' ? dataScope.storeIds || [] : null;
  // 调用方仅允许收紧成本字段可见性（取交集），严禁放宽 resolveActionScope 判定的权限上限
  const callerScope = authzContext?.dataScope || repos?.dataScope || null;
  const callerCanViewCost =
    callerScope && typeof callerScope.canViewCost === 'boolean' ? callerScope.canViewCost : true;
  const canViewCost = Boolean(dataScope.canViewCost) && callerCanViewCost;
  const actorCreators =
    scopedStoreIds && authzUser?.id ? [String(authzUser.id).trim()].filter(Boolean) : [];

  const argValidation = validateToolArguments(name, args);
  if (!argValidation.valid) {
    aiLogger.warn('[AI Tool]', {
      event: 'invalid_tool_arguments',
      name,
      issues: argValidation.issues || [],
    });
    return { error: true, message: argValidation.message };
  }
  const safeArgs = argValidation.data;

  const {
    orderStatsRepo,
    systemStatsRepo,
    orderRepo,
    orderTimelineRepo,
    productRepo,
    variantRepo,
    customerRepo,
    goodsOverviewRepo,
    purchaseOrderRepo,
    purchaseOrderService,
  } = repos || {};

  const finalize = (payload) => (canViewCost ? payload : stripCostFieldsRecursive(payload));

  try {
    switch (name) {
      // --- 订单统计 ---
      case 'getOrderStats': {
        const todayStart = DateUtils.getChinaDayStart();
        const weekStart = todayStart - 6 * 24 * 60 * 60 * 1000;
        const monthStart = todayStart - 29 * 24 * 60 * 60 * 1000;
        return finalize(
          scopedStoreIds
            ? await orderStatsRepo.getAdminStats(todayStart, weekStart, monthStart, {
                storeIds: scopedStoreIds,
              })
            : await orderStatsRepo.getAdminStats(todayStart, weekStart, monthStart)
        );
      }
      case 'getRecentPendingOrders': {
        const limit = parseLimit(safeArgs.limit, 5, 20);
        if (scopedStoreIds) {
          const res = await orderRepo.listForAdmin({
            status: 'pending',
            storeIds: scopedStoreIds,
            limit,
            page: 1,
          });
          return finalize(
            withPagingMeta({
              items: res.items || [],
              total: res.total || 0,
              limit,
              page: 1,
              scope: { status: 'pending', storeIds: scopedStoreIds },
            })
          );
        }
        const [items, totalPending] = await Promise.all([
          orderStatsRepo.getRecentPending(limit),
          orderStatsRepo.countByStatus('pending'),
        ]);
        return finalize(
          withPagingMeta({
            items,
            total: totalPending,
            limit,
            page: 1,
            scope: { status: 'pending' },
          })
        );
      }

      // --- 客户统计 ---
      case 'getCustomerStats':
        if (scopedStoreIds) {
          return { error: true, message: '仅总部管理人员可查询全站客户统计' };
        }
        return finalize(await systemStatsRepo.getCustomerStats());

      // --- 共享空间 ---
      case 'getSpaceStats':
        if (scopedStoreIds) {
          return { error: true, message: '仅总部管理人员可查询全站空间统计' };
        }
        return finalize(await systemStatsRepo.getSpaceStats());

      // --- 销售人员 ---
      case 'getSalespersonStats':
        if (scopedStoreIds) {
          return { error: true, message: '仅总部管理人员可查询全员销售统计' };
        }
        return finalize(await systemStatsRepo.getSalespersonStats());

      // --- 文件存储 ---
      case 'getFileStats':
        if (scopedStoreIds) {
          return { error: true, message: '仅总部管理人员可查询全站存储统计' };
        }
        return finalize(await systemStatsRepo.getFileStats());

      // --- 具体业务数据搜索 ---
      case 'searchOrders': {
        const limit = parseLimit(safeArgs.limit, 10, 20);
        const res = await orderRepo.listForAdmin({
          search: safeArgs.search,
          status: safeArgs.status,
          ...(scopedStoreIds ? { storeIds: scopedStoreIds } : {}),
          limit,
          page: 1,
        });
        return finalize(
          withPagingMeta({
            items: res.items,
            total: res.total,
            limit,
            page: 1,
            scope: {
              status: safeArgs.status || null,
              search: safeArgs.search || '',
              ...(scopedStoreIds ? { storeIds: scopedStoreIds } : {}),
            },
          })
        );
      }
      case 'searchProducts': {
        const limit = parseLimit(safeArgs.limit, 10, 20);
        const normalizedStatus = normalizeEntityStatus(safeArgs.status);
        const res = await productRepo.search({
          search: safeArgs.search,
          category: safeArgs.category,
          brand: safeArgs.brand,
          status: normalizedStatus,
          limit,
          page: 1,
        });
        return finalize(
          withPagingMeta({
            items: res.items,
            total: res.total,
            limit,
            page: 1,
            scope: {
              status: normalizedStatus,
              search: safeArgs.search || '',
              category: safeArgs.category || '',
              brand: safeArgs.brand || '',
            },
          })
        );
      }
      case 'searchVariants': {
        if (!variantRepo?.searchForAI) {
          return { error: true, message: 'Variant search is unavailable' };
        }
        const limit = parseLimit(safeArgs.limit, 10, 20);
        const res = await variantRepo.searchForAI({
          search: safeArgs.search,
          brand: safeArgs.brand,
          category: safeArgs.category,
          status: safeArgs.status,
          productId: safeArgs.productId,
          limit,
        });
        return finalize(
          withPagingMeta({
            items: res.items,
            total: res.total,
            limit,
            page: 1,
            scope: {
              status: safeArgs.status || 'active',
              search: safeArgs.search || '',
              productId: safeArgs.productId || null,
              category: safeArgs.category || '',
              brand: safeArgs.brand || '',
            },
          })
        );
      }
      case 'searchCustomers': {
        const limit = parseLimit(safeArgs.limit, 10, 20);
        const res = await customerRepo.list({
          search: safeArgs.search,
          ...(scopedStoreIds
            ? { storeIds: scopedStoreIds, createdByIdentifiers: actorCreators }
            : {}),
          limit,
          page: 1,
        });
        return finalize(
          withPagingMeta({
            items: res.results || [],
            total: res.total,
            limit,
            page: 1,
            scope: {
              search: safeArgs.search || '',
              ...(scopedStoreIds ? { storeIds: scopedStoreIds } : {}),
            },
          })
        );
      }

      // --- 具体实体详情查询 ---
      case 'getOrderDetail': {
        const dt =
          typeof orderRepo?.findActiveById === 'function'
            ? await orderRepo.findActiveById(safeArgs.id)
            : await orderRepo.findById(safeArgs.id);
        if (!dt || dt.archived_at || dt.archivedAt) {
          return { error: true, message: 'Order not found' };
        }
        if (scopedStoreIds) {
          const orderStoreId = dt.storeId || dt.store_id || null;
          if (!orderStoreId || !scopedStoreIds.includes(orderStoreId)) {
            return { error: true, message: '无权查看其他门店的订单详情' };
          }
        }
        const timeline = await orderTimelineRepo.getTimeline(safeArgs.id);
        return finalize({ detail: dt, timeline: (timeline || []).slice(0, 10) });
      }
      case 'getProductDetail': {
        const dt = await productRepo.findById(safeArgs.id);
        if (!dt) return { error: true, message: 'Product not found' };
        const variants = variantRepo?.findByProductId
          ? await variantRepo.findByProductId(safeArgs.id)
          : [];
        return finalize({
          ...dt,
          variants: (variants || [])
            .filter((variant) => normalizeEntityStatus(variant?.status) === 'active')
            .map((variant) => ({
              ...variant,
              variantLabel: buildVariantDisplayName(variant.options_values || {}),
            })),
        });
      }
      case 'getVariantDetail': {
        if (!variantRepo?.findById) {
          return { error: true, message: 'Variant detail is unavailable' };
        }
        const variant = await variantRepo.findById(safeArgs.id);
        if (!variant) return { error: true, message: 'Variant not found' };

        const product =
          productRepo?.findById && variant.product_id
            ? await productRepo.findById(variant.product_id)
            : null;

        return finalize({
          ...variant,
          variantLabel: buildVariantDisplayName(variant.options_values || {}),
          product: product
            ? {
                id: product.id,
                name: product.name,
                brand: product.brand || '',
                spu: product.spu || '',
              }
            : null,
        });
      }
      case 'getCustomerDetail': {
        const dt = await customerRepo.findById(safeArgs.id);
        if (!dt) return { error: true, message: 'Customer not found' };
        if (scopedStoreIds) {
          const createdMatch = actorCreators.includes(String(dt.created_by || '').trim());
          if (!createdMatch) {
            const scopedOrders = await orderRepo.listForAdmin({
              customerId: safeArgs.id,
              storeIds: scopedStoreIds,
              limit: 1,
              page: 1,
            });
            if (!Array.isArray(scopedOrders?.items) || scopedOrders.items.length === 0) {
              return { error: true, message: '无权查看其他门店的客户详情' };
            }
          }
        }
        return finalize(dt);
      }
      case 'getCustomerOrders': {
        const limit = parseLimit(safeArgs.limit, 10, 20);
        const res = await orderRepo.listForAdmin({
          customerId: safeArgs.customerId,
          ...(scopedStoreIds ? { storeIds: scopedStoreIds } : {}),
          limit,
          page: 1,
        });
        return finalize(
          withPagingMeta({
            items: res.items || [],
            total: res.total,
            limit,
            page: 1,
            scope: {
              customerId: safeArgs.customerId,
              ...(scopedStoreIds ? { storeIds: scopedStoreIds } : {}),
            },
          })
        );
      }

      // --- 订货总览 (Goods Overview) ---
      case 'getGoodsOverviewSummary': {
        return finalize(await goodsOverviewRepo.getSummary());
      }
      case 'getGoodsOverviewList': {
        const filters = {
          category: safeArgs.category || '',
          brand: safeArgs.brand || '',
          shortageOnly: normalizeBooleanFlag(safeArgs.shortageOnly),
          sort: safeArgs.sort || 'shortage',
        };
        const allItems = await goodsOverviewRepo.getList(filters);
        const limit = parseLimit(safeArgs.limit, 10, 20);
        return finalize(
          withPagingMeta({
            items: allItems.slice(0, limit),
            total: allItems.length,
            limit,
            page: 1,
            scope: filters,
          })
        );
      }
      case 'searchPurchaseOrders': {
        if (!purchaseOrderRepo?.list) {
          return { error: true, message: 'Purchase order search is unavailable' };
        }
        const limit = parseLimit(safeArgs.limit, 10, 20);
        const res = await purchaseOrderRepo.list({
          search: safeArgs.search || '',
          status: safeArgs.status || '',
          page: 1,
          limit,
        });
        return finalize(
          withPagingMeta({
            items: res.items || [],
            total: res.total,
            limit,
            page: 1,
            scope: {
              search: safeArgs.search || '',
              status: safeArgs.status || null,
            },
          })
        );
      }
      case 'getPurchaseOrderDetail': {
        if (!purchaseOrderRepo?.findById) {
          return { error: true, message: 'Purchase order detail is unavailable' };
        }
        const po = await purchaseOrderRepo.findById(safeArgs.id);
        return po ? finalize(po) : { error: true, message: 'Purchase order not found' };
      }
      case 'getPurchaseStats': {
        if (!purchaseOrderRepo?.getStats) {
          return { error: true, message: 'Purchase stats is unavailable' };
        }
        return finalize(await purchaseOrderRepo.getStats());
      }
      case 'getPurchaseSuggestions': {
        if (!purchaseOrderService?.getSuggestions) {
          return { error: true, message: 'Purchase suggestions is unavailable' };
        }
        const items = await purchaseOrderService.getSuggestions();
        return finalize(
          withPagingMeta({
            items,
            total: Array.isArray(items) ? items.length : 0,
            limit: Array.isArray(items) ? items.length : 0,
            page: 1,
            scope: {},
          })
        );
      }

      default:
        aiLogger.warn('[AI Tool]', { event: 'unknown_tool', name });
        return { error: true, message: `未知工具: ${name}` };
    }
  } catch (err) {
    aiLogger.error('[AI Tool]', {
      event: 'tool_execution_error',
      name,
      message: err?.message || String(err),
    });
    return { error: true, message: '工具执行失败，请稍后重试' };
  }
}
