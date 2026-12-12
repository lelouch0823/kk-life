/**
 * Scoped RBAC 能力推导与行级数据作用域（ScopeContext）真源
 *
 * 统一解析用户在全局/多门店下的能力边界、默认落地页、管辖门店与成本可见性，
 * 消除前端与后端各处零散的角色硬编码判断。
 */
import { ForbiddenError } from '../errors.js';

export const ROLE_PRIORITY = [
  'admin',
  'manager',
  'store_manager',
  'auditor',
  'viewer',
  'user',
  'sales',
];

export const VALID_ROLES = new Set(ROLE_PRIORITY);

const ADMIN_PORTAL_ROLES = new Set([
  'admin',
  'manager',
  'store_manager',
  'auditor',
  'viewer',
  'user',
]);

const GLOBAL_DATA_ROLES = new Set(['admin', 'manager', 'auditor', 'viewer']);
const COST_VISIBLE_ROLES = new Set(['admin', 'manager']);

/**
 * 归一化用户授权数组（兼容仅有旧 role 字段的上下文）
 * @param {Object|null} user
 * @returns {Array<{ role: string, scope_type: 'global'|'store', scope_id: string }>}
 */
export function normalizeUserAssignments(user) {
  if (!user || typeof user !== 'object') return [];
  if (Array.isArray(user.assignments) && user.assignments.length > 0) {
    return user.assignments
      .filter((a) => a && typeof a.role === 'string' && VALID_ROLES.has(a.role))
      .map((a) => ({
        role: a.role,
        scope_type: a.scope_type === 'store' ? 'store' : 'global',
        scope_id: a.scope_type === 'store' ? String(a.scope_id || '') : '*',
      }))
      .filter((a) => a.scope_type === 'global' || (a.scope_id && a.scope_id !== '*'));
  }

  const fallbackRole =
    user.role || (user.type === 'admin' ? 'admin' : user.type === 'salesperson' ? 'sales' : null);
  if (!fallbackRole || !VALID_ROLES.has(fallbackRole)) return [];
  return [{ role: fallbackRole, scope_type: 'global', scope_id: '*' }];
}

/**
 * 计算最高优先级展示角色（同步写回 users.role 兼容只读旧查询）
 */
export function derivePrimaryRole(assignments = []) {
  const roleSet = new Set((assignments || []).map((a) => a?.role).filter(Boolean));
  for (const role of ROLE_PRIORITY) {
    if (roleSet.has(role)) return role;
  }
  return 'user';
}

/**
 * 推导用户全站能力、默认落地页与管辖/销售门店集合
 * @param {Object|null} user
 * @returns {Object}
 */
export function deriveUserCapabilities(user) {
  const assignments = normalizeUserAssignments(user);
  const directPermissions = Array.isArray(user?.permissions) ? user.permissions : [];
  const roles = [...new Set(assignments.map((a) => a.role))];

  const isGlobalAdmin = assignments.some((a) => a.role === 'admin' && a.scope_type === 'global');
  const isGlobalManager = assignments.some(
    (a) => a.role === 'manager' && a.scope_type === 'global'
  );
  const isStoreManager = assignments.some((a) => a.role === 'store_manager');
  const hasSalesRole = assignments.some((a) => a.role === 'sales');
  const hasGlobalReadScope = assignments.some(
    (a) => GLOBAL_DATA_ROLES.has(a.role) && a.scope_type === 'global'
  );

  const canAccessAdmin =
    isGlobalAdmin ||
    roles.some((r) => ADMIN_PORTAL_ROLES.has(r)) ||
    directPermissions.includes('portal:admin') ||
    directPermissions.includes('admin:full');

  const canAccessSales =
    isGlobalAdmin || hasSalesRole || directPermissions.includes('portal:sales');

  const canViewCost =
    isGlobalAdmin ||
    assignments.some((a) => COST_VISIBLE_ROLES.has(a.role) && a.scope_type === 'global') ||
    directPermissions.includes('products:manage');

  const isGlobalWrite = isGlobalAdmin || isGlobalManager;
  const managedStoreIds = isGlobalWrite
    ? null // null 代表全局管理（全部门店可写）
    : [
        ...new Set(
          assignments
            .filter((a) => a.role === 'store_manager' && a.scope_type === 'store')
            .map((a) => a.scope_id)
        ),
      ];

  const salesStoreIds = [
    ...new Set(
      assignments
        .filter((a) => a.role === 'sales' && a.scope_type === 'store')
        .map((a) => a.scope_id)
    ),
  ];

  const defaultHome = canAccessAdmin
    ? '/admin/dashboard'
    : canAccessSales
      ? '/sales'
      : '/admin/forbidden';

  return {
    roles,
    primaryRole: derivePrimaryRole(assignments),
    assignments,
    canAccessAdmin,
    canAccessSales,
    hasSalesRole,
    isGlobalAdmin,
    isGlobalManager,
    isGlobalWrite,
    hasGlobalReadScope,
    isStoreManager,
    canViewCost,
    managedStoreIds,
    salesStoreIds,
    defaultHome,
  };
}

/**
 * 解析当前请求的行级数据作用域（ScopeContext）
 * - 严格区分全局写权限（admin/manager）与全局只读权限（viewer/auditor）：
 *   若用户兼任 store_manager(A店) + viewer(global)，默认写作用域仍严格锁定在 A 店，防止跨店写提权！
 * - mode === 'global'：全局访问（storeIds === null）
 * - mode === 'stores'：仅限 storeIds 内门店（如门店店长/多店督导）
 * - mode === 'none'：无管理端数据作用域（fail-closed）
 */
export function resolveDataScope(user, { access = 'write' } = {}) {
  const cap = deriveUserCapabilities(user);
  if (cap.isGlobalWrite) {
    return {
      mode: 'global',
      storeIds: null,
      canViewCost: cap.canViewCost,
      isGlobalAdmin: cap.isGlobalAdmin,
      isGlobalManager: cap.isGlobalManager,
      isGlobalWrite: true,
      hasGlobalReadScope: true,
      isStoreManager: cap.isStoreManager,
      salesStoreIds: cap.salesStoreIds,
    };
  }
  if (cap.managedStoreIds.length > 0 && !(access === 'read' && cap.hasGlobalReadScope)) {
    return {
      mode: 'stores',
      storeIds: cap.managedStoreIds,
      canViewCost: cap.canViewCost,
      isGlobalAdmin: false,
      isGlobalManager: false,
      isGlobalWrite: false,
      hasGlobalReadScope: cap.hasGlobalReadScope,
      isStoreManager: true,
      salesStoreIds: cap.salesStoreIds,
    };
  }
  if (cap.hasGlobalReadScope) {
    return {
      mode: 'global',
      storeIds: null,
      canViewCost: cap.canViewCost,
      isGlobalAdmin: false,
      isGlobalManager: false,
      isGlobalWrite: false,
      hasGlobalReadScope: true,
      isStoreManager: cap.isStoreManager,
      salesStoreIds: cap.salesStoreIds,
    };
  }
  return {
    mode: 'none',
    storeIds: [],
    canViewCost: false,
    isGlobalAdmin: false,
    isGlobalManager: false,
    isGlobalWrite: false,
    hasGlobalReadScope: false,
    isStoreManager: false,
    salesStoreIds: cap.salesStoreIds,
  };
}

/**
 * 断言目标门店在当前作用域内（越界直接抛出 403 ForbiddenError）
 */
export function assertStoreInScope(scope, storeId, message = '无权访问该门店的数据') {
  if (!scope || scope.mode === 'none') {
    throw new ForbiddenError(message);
  }
  if (scope.mode === 'global') return true;
  if (!storeId || !Array.isArray(scope.storeIds) || !scope.storeIds.includes(storeId)) {
    throw new ForbiddenError(message);
  }
  return true;
}

/**
 * 结合用户请求传入的 storeId 筛选参数与权限范围，得出有效查询门店集合：
 * - 返回 null 表示不限制门店（全局模式且未指定筛选）
 * - 返回 string[] 表示强制限定为这些 storeId
 * - 若门店级用户请求了其无权访问的 storeId，直接抛 403
 */
export function resolveEffectiveStoreFilter(scope, requestedStoreId = null) {
  const normalized = requestedStoreId ? String(requestedStoreId).trim() : '';
  if (!scope || scope.mode === 'none') {
    throw new ForbiddenError('无权访问门店数据');
  }
  if (scope.mode === 'global') {
    return normalized ? [normalized] : null;
  }
  if (normalized) {
    assertStoreInScope(scope, normalized, '无权筛选未授权门店的数据');
    return [normalized];
  }
  return [...(scope.storeIds || [])];
}
