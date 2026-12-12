/**
 * AI 工具执行器
 * 统一管理 stream.js 和 chat.js 中的工具调用逻辑
 */
import { DateUtils } from '../api/utils/date.js';
import { buildVariantDisplayName } from '../lib/utils/variant-meta.js';
import { evaluateActionPermission } from '../lib/authz/index.js';
import { resolveDataScope } from '../lib/hono/_shared/data-scope.js';

const GLOBAL_ONLY_AI_TOOLS = new Set([
  'getCustomerStats',
  'getSpaceStats',
  'getSalespersonStats',
  'getFileStats',
]);

const AI_TOOL_PERMISSIONS = Object.freeze({
  getOrderStats: 'stats:read',
  getCustomerStats: 'stats:read',
  getSpaceStats: 'stats:read',
  getSalespersonStats: 'stats:read',
  getFileStats: 'stats:read',
  getRecentPendingOrders: 'orders:manage',
  searchOrders: 'orders:manage',
  getOrderDetail: 'orders:manage',
  getCustomerOrders: 'orders:manage',
  searchCustomers: 'orders:manage',
  getCustomerDetail: 'orders:manage',
  searchProducts: 'products:manage',
  searchVariants: 'products:manage',
  getProductDetail: 'products:manage',
  getVariantDetail: 'products:manage',
  getGoodsOverviewSummary: 'products:manage',
  getGoodsOverviewList: 'products:manage',
  searchPurchaseOrders: 'products:manage',
  getPurchaseOrderDetail: 'products:manage',
  getPurchaseStats: 'products:manage',
  getPurchaseSuggestions: 'products:manage',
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

export function getAIToolRequiredPermission(name) {
  return AI_TOOL_PERMISSIONS[name] || null;
}

export async function canUseAITool(name, user) {
  const permission = getAIToolRequiredPermission(name);
  if (!permission) return false;
  const allowed = await evaluateActionPermission({ user, permission });
  if (!allowed) return false;
  if (
    user &&
    (user.role || user.type || (Array.isArray(user.assignments) && user.assignments.length > 0))
  ) {
    const scope = resolveDataScope(user);
    if (scope.mode === 'none') return false;
    if (scope.mode === 'stores' && GLOBAL_ONLY_AI_TOOLS.has(name)) return false;
  }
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
 * 执行 AI 工具调用
 * @param {string} name - 工具名称
 * @param {Object} args - 工具参数
 * @param {Object} repos - 仓库实例集合 { orderStatsRepo, systemStatsRepo }
 * @returns {Promise<any>} 工具执行结果
 */
export async function executeAITool(name, args, repos) {
  if (repos?.enforcePermissions) {
    const allowed = await canUseAITool(name, repos.authzUser || null);
    if (!allowed) {
      return { error: true, message: 'AI tool permission denied' };
    }
  }

  const dataScope =
    repos?.dataScope ||
    (repos?.enforcePermissions && repos?.authzUser ? resolveDataScope(repos.authzUser) : null);
  if (dataScope?.mode === 'none') {
    return { error: true, message: 'AI tool scope denied' };
  }
  const scopedStoreIds = dataScope?.mode === 'stores' ? dataScope.storeIds || [] : null;
  const actorCreators =
    scopedStoreIds && repos?.authzUser?.id ? [String(repos.authzUser.id).trim()].filter(Boolean) : [];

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
  } = repos;

  try {
    switch (name) {
      // --- 订单统计 ---
      case 'getOrderStats': {
        const todayStart = DateUtils.getChinaDayStart();
        const weekStart = todayStart - 6 * 24 * 60 * 60 * 1000;
        const monthStart = todayStart - 29 * 24 * 60 * 60 * 1000;
        return scopedStoreIds
          ? await orderStatsRepo.getAdminStats(todayStart, weekStart, monthStart, {
              storeIds: scopedStoreIds,
            })
          : await orderStatsRepo.getAdminStats(todayStart, weekStart, monthStart);
      }
      case 'getRecentPendingOrders': {
        const limit = parseLimit(args.limit, 5, 20);
        if (scopedStoreIds) {
          const res = await orderRepo.listForAdmin({
            status: 'pending',
            storeIds: scopedStoreIds,
            limit,
            page: 1,
          });
          return withPagingMeta({
            items: res.items || [],
            total: res.total || 0,
            limit,
            page: 1,
            scope: { status: 'pending', storeIds: scopedStoreIds },
          });
        }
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
      }

      // --- 客户统计 ---
      case 'getCustomerStats':
        if (scopedStoreIds) {
          return { error: true, message: '仅总部管理人员可查询全站客户统计' };
        }
        return await systemStatsRepo.getCustomerStats();

      // --- 共享空间 ---
      case 'getSpaceStats':
        if (scopedStoreIds) {
          return { error: true, message: '仅总部管理人员可查询全站空间统计' };
        }
        return await systemStatsRepo.getSpaceStats();

      // --- 销售人员 ---
      case 'getSalespersonStats':
        if (scopedStoreIds) {
          return { error: true, message: '仅总部管理人员可查询全员销售统计' };
        }
        return await systemStatsRepo.getSalespersonStats();

      // --- 文件存储 ---
      case 'getFileStats':
        if (scopedStoreIds) {
          return { error: true, message: '仅总部管理人员可查询全站存储统计' };
        }
        return await systemStatsRepo.getFileStats();

      // --- 具体业务数据搜索 ---
      case 'searchOrders': {
        const limit = parseLimit(args.limit, 10, 20);
        const res = await orderRepo.listForAdmin({
          search: args.search,
          status: args.status,
          ...(scopedStoreIds ? { storeIds: scopedStoreIds } : {}),
          limit: limit,
          page: 1,
        });
        return withPagingMeta({
          items: res.items,
          total: res.total,
          limit,
          page: 1,
          scope: {
            status: args.status || null,
            search: args.search || '',
            ...(scopedStoreIds ? { storeIds: scopedStoreIds } : {}),
          },
        });
      }
      case 'searchProducts': {
        const limit = parseLimit(args.limit, 10, 20);
        const normalizedStatus = normalizeEntityStatus(args.status);
        const res = await productRepo.search({
          search: args.search,
          category: args.category,
          brand: args.brand,
          status: normalizedStatus,
          limit: limit,
          page: 1,
        });
        return withPagingMeta({
          items: res.items,
          total: res.total,
          limit,
          page: 1,
          scope: {
            status: normalizedStatus,
            search: args.search || '',
            category: args.category || '',
            brand: args.brand || '',
          },
        });
      }
      case 'searchVariants': {
        if (!variantRepo?.searchForAI) {
          return { error: true, message: 'Variant search is unavailable' };
        }
        const limit = parseLimit(args.limit, 10, 20);
        const res = await variantRepo.searchForAI({
          search: args.search,
          brand: args.brand,
          category: args.category,
          status: args.status,
          productId: args.productId,
          limit,
        });
        return withPagingMeta({
          items: res.items,
          total: res.total,
          limit,
          page: 1,
          scope: {
            status: args.status || 'active',
            search: args.search || '',
            productId: args.productId || null,
            category: args.category || '',
            brand: args.brand || '',
          },
        });
      }
      case 'searchCustomers': {
        const limit = parseLimit(args.limit, 10, 20);
        const res = await customerRepo.list({
          search: args.search,
          ...(scopedStoreIds
            ? { storeIds: scopedStoreIds, createdByIdentifiers: actorCreators }
            : {}),
          limit: limit,
          page: 1,
        });
        return withPagingMeta({
          items: res.results || [],
          total: res.total,
          limit,
          page: 1,
          scope: {
            search: args.search || '',
            ...(scopedStoreIds ? { storeIds: scopedStoreIds } : {}),
          },
        });
      }

      // --- 具体实体详情查询 ---
      case 'getOrderDetail': {
        if (!args.id) return { error: true, message: 'Missing order ID' };
        const dt = await orderRepo.findById(args.id);
        if (!dt) return { error: true, message: 'Order not found' };
        if (scopedStoreIds) {
          const orderStoreId = dt.storeId || dt.store_id || null;
          if (!orderStoreId || !scopedStoreIds.includes(orderStoreId)) {
            return { error: true, message: '无权查看其他门店的订单详情' };
          }
        }
        const timeline = await orderTimelineRepo.getTimeline(args.id);
        return { detail: dt, timeline: timeline.slice(0, 10) }; // 只返回最近10条日志防 token 超限
      }
      case 'getProductDetail': {
        if (!args.id) return { error: true, message: 'Missing product ID' };
        const dt = await productRepo.findById(args.id);
        if (!dt) return { error: true, message: 'Product not found' };
        const variants = variantRepo?.findByProductId
          ? await variantRepo.findByProductId(args.id)
          : [];
        return {
          ...dt,
          variants: (variants || [])
            .filter((variant) => normalizeEntityStatus(variant?.status) === 'active')
            .map((variant) => ({
              ...variant,
              variantLabel: buildVariantDisplayName(variant.options_values || {}),
            })),
        };
      }
      case 'getVariantDetail': {
        if (!args.id) return { error: true, message: 'Missing variant ID' };
        if (!variantRepo?.findById) {
          return { error: true, message: 'Variant detail is unavailable' };
        }
        const variant = await variantRepo.findById(args.id);
        if (!variant) return { error: true, message: 'Variant not found' };

        const product =
          productRepo?.findById && variant.product_id
            ? await productRepo.findById(variant.product_id)
            : null;

        return {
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
        };
      }
      case 'getCustomerDetail': {
        if (!args.id) return { error: true, message: 'Missing customer ID' };
        const dt = await customerRepo.findById(args.id);
        if (!dt) return { error: true, message: 'Customer not found' };
        if (scopedStoreIds) {
          const createdMatch = actorCreators.includes(String(dt.created_by || '').trim());
          if (!createdMatch) {
            const scopedOrders = await orderRepo.listForAdmin({
              customerId: args.id,
              storeIds: scopedStoreIds,
              limit: 1,
              page: 1,
            });
            if (!Array.isArray(scopedOrders?.items) || scopedOrders.items.length === 0) {
              return { error: true, message: '无权查看其他门店的客户详情' };
            }
          }
        }
        return dt;
      }
      case 'getCustomerOrders': {
        if (!args.customerId) return { error: true, message: 'Missing customer ID' };
        const limit = parseLimit(args.limit, 10, 20);
        const res = await orderRepo.listForAdmin({
          customerId: args.customerId,
          ...(scopedStoreIds ? { storeIds: scopedStoreIds } : {}),
          limit,
          page: 1,
        });
        return withPagingMeta({
          items: res.items || [],
          total: res.total,
          limit,
          page: 1,
          scope: {
            customerId: args.customerId,
            ...(scopedStoreIds ? { storeIds: scopedStoreIds } : {}),
          },
        });
      }

      // --- 订货总览 (Goods Overview) ---
      case 'getGoodsOverviewSummary': {
        return await goodsOverviewRepo.getSummary();
      }
      case 'getGoodsOverviewList': {
        const filters = {
          category: args.category || '',
          brand: args.brand || '',
          shortageOnly: normalizeBooleanFlag(args.shortageOnly),
          sort: args.sort || 'shortage',
        };
        const allItems = await goodsOverviewRepo.getList(filters);
        const limit = parseLimit(args.limit, 10, 20);
        return withPagingMeta({
          items: allItems.slice(0, limit),
          total: allItems.length,
          limit,
          page: 1,
          scope: filters,
        });
      }
      case 'searchPurchaseOrders': {
        if (!purchaseOrderRepo?.list) {
          return { error: true, message: 'Purchase order search is unavailable' };
        }
        const limit = parseLimit(args.limit, 10, 20);
        const res = await purchaseOrderRepo.list({
          search: args.search || '',
          status: args.status || '',
          page: 1,
          limit,
        });
        return withPagingMeta({
          items: res.items || [],
          total: res.total,
          limit,
          page: 1,
          scope: {
            search: args.search || '',
            status: args.status || null,
          },
        });
      }
      case 'getPurchaseOrderDetail': {
        if (!args.id) return { error: true, message: 'Missing purchase order ID' };
        if (!purchaseOrderRepo?.findById) {
          return { error: true, message: 'Purchase order detail is unavailable' };
        }
        const po = await purchaseOrderRepo.findById(args.id);
        return po || { error: true, message: 'Purchase order not found' };
      }
      case 'getPurchaseStats': {
        if (!purchaseOrderRepo?.getStats) {
          return { error: true, message: 'Purchase stats is unavailable' };
        }
        return await purchaseOrderRepo.getStats();
      }
      case 'getPurchaseSuggestions': {
        if (!purchaseOrderService?.getSuggestions) {
          return { error: true, message: 'Purchase suggestions is unavailable' };
        }
        const items = await purchaseOrderService.getSuggestions();
        return withPagingMeta({
          items,
          total: Array.isArray(items) ? items.length : 0,
          limit: Array.isArray(items) ? items.length : 0,
          page: 1,
          scope: {},
        });
      }

      default:
        console.warn(`[AI Tool] Unknown tool: ${name}`);
        return { error: true, message: `未知工具: ${name}` };
    }
  } catch (err) {
    console.error(`[AI Tool] Error executing ${name}:`, err.message);
    return { error: true, message: '工具执行失败，请稍后重试' };
  }
}
