/**
 * 统计与经营分析子域权限投影引擎（Single Source of Truth）
 * ========================================================
 *
 * 供管理端仪表盘（`routes/manage/dashboard.js`）与 AI 经营分析报告（`services/AIReportService.js`）
 * 共享，强制所有统计子数据块同时满足：
 * 1. OPA 动作权限允许；
 * 2. 动作级作用域 `resolveActionScope(user, action)` 命中合法范围（全网聚合块强制 `mode === 'global'`）。
 *
 * 彻底杜绝组合角色（如 `buyer(global) + store_manager(storeA)`）或直授 `stats:read` 账号
 * 借统计/报告接口越权聚合全网订单、客户、销售员业绩或文件/空间资产。
 *
 * @module lib/hono/_shared/stats-domain-projection
 */

import { evaluateActionPermission } from '../../authz/index.js';
import { resolveActionScope } from './data-scope.js';

/**
 * 解析当前主体在各统计子域的 OPA 动作权限及动作级作用域。
 *
 * @param {Object|null} user
 * @param {Object} [options={}]
 * @param {Function} [options.evaluatePermission]
 * @param {string} [options.path]
 * @param {string} [options.method]
 */
export async function resolveStatsSubdomainAccess(
  user,
  { evaluatePermission = evaluateActionPermission, path, method } = {}
) {
  if (!user || typeof user !== 'object') {
    const emptyScope = resolveActionScope(null, 'stats:read');
    return {
      canReadStats: false,
      statsScope: emptyScope,
      canViewCost: false,
      canReadOrders: false,
      canManageOrders: false,
      canManageProducts: false,
      canReadFiles: false,
      canReadSpaces: false,
      canReadUsers: false,
      scopes: {
        stats: emptyScope,
        ordersRead: emptyScope,
        ordersManage: emptyScope,
        productsManage: emptyScope,
        filesRead: emptyScope,
        spacesRead: emptyScope,
        usersRead: emptyScope,
      },
    };
  }

  const evalPerm = (permission) =>
    Promise.resolve(
      evaluatePermission({
        user,
        permission,
        ...(path !== undefined ? { path } : {}),
        ...(method !== undefined ? { method } : {}),
      })
    ).then(Boolean);

  const [
    rawCanReadStats,
    rawCanReadOrders,
    rawCanManageOrders,
    rawCanManageProducts,
    rawCanReadFiles,
    rawCanReadSpaces,
    rawCanReadUsers,
  ] = await Promise.all([
    evalPerm('stats:read'),
    evalPerm('orders:read'),
    evalPerm('orders:manage'),
    evalPerm('products:manage'),
    evalPerm('files:read'),
    evalPerm('spaces:read'),
    evalPerm('users:read'),
  ]);

  const statsScope = resolveActionScope(user, 'stats:read');
  const ordersReadScope = resolveActionScope(user, 'orders:read');
  const ordersManageScope = resolveActionScope(user, 'orders:manage');
  const productsManageScope = resolveActionScope(user, 'products:manage');
  const filesReadScope = resolveActionScope(user, 'files:read');
  const spacesReadScope = resolveActionScope(user, 'spaces:read');
  const usersReadScope = resolveActionScope(user, 'users:read');

  const canReadStats = rawCanReadStats && statsScope.mode !== 'none';
  const canManageOrders = rawCanManageOrders && ordersManageScope.mode !== 'none';
  const canReadOrders = (rawCanReadOrders && ordersReadScope.mode !== 'none') || canManageOrders;
  const canManageProducts = rawCanManageProducts && productsManageScope.mode !== 'none';
  const canReadFiles = rawCanReadFiles && filesReadScope.mode !== 'none';
  const canReadSpaces = rawCanReadSpaces && spacesReadScope.mode !== 'none';
  const canReadUsers = rawCanReadUsers && usersReadScope.mode !== 'none';

  return {
    canReadStats,
    statsScope,
    canViewCost: Boolean(statsScope.canViewCost),
    canReadOrders,
    canManageOrders,
    canManageProducts,
    canReadFiles,
    canReadSpaces,
    canReadUsers,
    scopes: {
      stats: statsScope,
      ordersRead: ordersReadScope,
      ordersManage: ordersManageScope,
      productsManage: productsManageScope,
      filesRead: filesReadScope,
      spacesRead: spacesReadScope,
      usersRead: usersReadScope,
    },
  };
}

/**
 * 推导全网经营报告（无门店过滤的全站聚合）允许访问的子域集合。
 * 每个子域均强制要求对应 OPA 动作权限允许 **且** `resolveActionScope(user, action).mode === 'global'`。
 */
export function resolveGlobalReportSubdomains(access) {
  const scopes = access?.scopes || {};
  const hasGlobalOrdersRead =
    Boolean(access?.canReadOrders) &&
    (scopes.ordersRead?.mode === 'global' || scopes.ordersManage?.mode === 'global');
  const hasGlobalOrdersManage =
    Boolean(access?.canManageOrders) && scopes.ordersManage?.mode === 'global';
  const hasGlobalSpacesRead =
    Boolean(access?.canReadSpaces) && scopes.spacesRead?.mode === 'global';
  const hasGlobalFilesRead = Boolean(access?.canReadFiles) && scopes.filesRead?.mode === 'global';
  const hasGlobalUsersRead = Boolean(access?.canReadUsers) && scopes.usersRead?.mode === 'global';

  const hasGlobalProductsManage =
    Boolean(access?.canManageProducts) && scopes.productsManage?.mode === 'global';

  return {
    includeOrderStats: hasGlobalOrdersRead,
    includePendingOrders: hasGlobalOrdersManage,
    includeCustomerStats: hasGlobalOrdersManage,
    includeSpaceStats: hasGlobalSpacesRead,
    includeSalespersonStats: hasGlobalUsersRead,
    includeFileStats: hasGlobalFilesRead,
    includeInventoryStats: hasGlobalProductsManage,
    includeGoodsOverview: hasGlobalProductsManage,
    includePurchaseStats: hasGlobalProductsManage,
    includeReceivablesStats: hasGlobalOrdersManage,
  };
}

/**
 * 按动作级子域权限与成本可见性裁剪全局仪表盘概览载荷（供 `routes/manage/dashboard.js` 调用）。
 */
export function projectDashboardOverviewPayload(
  payload,
  { canViewCost = false, access = null } = {}
) {
  if (!payload || typeof payload !== 'object') return payload;
  const clone = { ...payload };
  if (!clone.data || typeof clone.data !== 'object') {
    return clone;
  }

  const safeData = { ...clone.data };
  const scopes = access?.scopes || {};

  const canGlobalProductsManage =
    Boolean(access?.canManageProducts) && scopes.productsManage?.mode === 'global';
  const canGlobalOrdersManage =
    Boolean(access?.canManageOrders) && scopes.ordersManage?.mode === 'global';
  const canGlobalFilesRead = Boolean(access?.canReadFiles) && scopes.filesRead?.mode === 'global';
  const canGlobalSpacesRead =
    Boolean(access?.canReadSpaces) && scopes.spacesRead?.mode === 'global';

  if (!canViewCost) {
    delete safeData.profit;
    if (safeData.inventory && typeof safeData.inventory === 'object') {
      const nextInventory = { ...safeData.inventory };
      if (nextInventory.summary && typeof nextInventory.summary === 'object') {
        const { totalInventoryValue: _omitValue, ...safeSummary } = nextInventory.summary;
        nextInventory.summary = safeSummary;
      }
      safeData.inventory = nextInventory;
    }
  }

  if (!canGlobalProductsManage) {
    delete safeData.inventory;
    delete safeData.procurement;
  }

  if (!canGlobalOrdersManage) {
    delete safeData.receivables;
  }

  if (!canGlobalFilesRead) {
    delete safeData.recentFiles;
  }

  if (!canGlobalSpacesRead && !canGlobalFilesRead) {
    delete safeData.recentShares;
    delete safeData.activeSharesCount;
  }

  clone.data = safeData;
  return clone;
}
