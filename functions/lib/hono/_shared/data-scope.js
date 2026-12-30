/**
 * Scoped RBAC 能力推导与行级数据作用域（ScopeContext）真源
 *
 * 统一解析用户在全局/多门店下的能力边界、按动作聚合作用域（resolveActionScope）、
 * 默认落地页、管辖门店与成本可见性，消除前端与后端各处零散的角色硬编码判断。
 */
import { ForbiddenError } from '../errors.js';
import { getPolicyMetadata } from '../../authz/index.js';
import { STORE_SCOPED_ROLES } from '../../authz/role-scope.js';

export const ROLE_PRIORITY = [
  'admin',
  'manager',
  'buyer',
  'store_manager',
  'auditor',
  'viewer',
  'user',
  'sales',
];

export const VALID_ROLES = new Set(ROLE_PRIORITY);

/**
 * 管理端 AI 助手基础准入权限集合：持有其中任一 OPA 权限即可进入 /chat 与 /stream，
 * 具体可用工具仍由 ai-tool-executor 按各工具自身权限逐一裁剪。
 */
export const AI_BASE_PERMISSIONS = Object.freeze([
  'stats:read',
  'products:read',
  'orders:read',
  'stores:read',
  'audit:read',
  'files:read',
]);
export { STORE_SCOPED_ROLES };

const ADMIN_PORTAL_ROLES = new Set([
  'admin',
  'manager',
  'buyer',
  'store_manager',
  'auditor',
  'viewer',
  'user',
]);

const GLOBAL_DATA_ROLES = new Set(['admin', 'manager', 'buyer', 'auditor', 'viewer']);
const COST_VISIBLE_ROLES = new Set(['admin', 'manager', 'buyer']);

function buildRolePermissionMap() {
  const metadata = getPolicyMetadata();
  const map = new Map();
  const roles = metadata?.roles || {};
  for (const [role, def] of Object.entries(roles)) {
    map.set(role, new Set(Array.isArray(def?.permissions) ? def.permissions : []));
  }
  return map;
}

const ROLE_PERMISSION_MAP = buildRolePermissionMap();

function roleGrantsAction(role, action) {
  if (!role || !action) return false;
  if (role === 'admin') return true;
  const perms = ROLE_PERMISSION_MAP.get(role);
  if (!perms) return false;
  return perms.has('admin:full') || perms.has(action);
}

/**
 * 归一化用户授权数组（严禁对 store_scoped_roles 或显式已加载的空 assignments 合成 global 作用域）
 * @param {Object|null} user
 * @returns {Array<{ role: string, scope_type: 'global'|'store', scope_id: string }>}
 */
export function normalizeUserAssignments(user) {
  if (!user || typeof user !== 'object') return [];

  // 只要显式加载了 assignments（哪怕为空数组），绝不回退旧单字段 role（彻底阻断撤权反提权）
  if (Array.isArray(user.assignments)) {
    return user.assignments
      .filter((a) => a && typeof a.role === 'string' && VALID_ROLES.has(a.role))
      .map((a) => {
        const rawScopeType = a.scope_type ?? a.scopeType;
        const rawScopeId = a.scope_id ?? a.scopeId;
        const normalizedScopeType = rawScopeType === 'store' ? 'store' : 'global';
        return {
          role: a.role,
          scope_type: normalizedScopeType,
          scope_id: normalizedScopeType === 'store' ? String(rawScopeId || '').trim() : '*',
        };
      })
      .filter((a) => {
        if (STORE_SCOPED_ROLES.has(a.role)) {
          return a.scope_type === 'store' && Boolean(a.scope_id) && a.scope_id !== '*';
        }
        return a.scope_type === 'global' || (Boolean(a.scope_id) && a.scope_id !== '*');
      });
  }

  const fallbackRole =
    user.role || (user.type === 'admin' ? 'admin' : user.type === 'salesperson' ? 'sales' : null);
  if (!fallbackRole || !VALID_ROLES.has(fallbackRole)) return [];

  // 门店受限角色严禁回退合成 global 作用域
  if (STORE_SCOPED_ROLES.has(fallbackRole)) {
    const storeId = String(user.storeId || user.store_id || '').trim();
    if (fallbackRole === 'sales' && storeId && storeId !== '*') {
      return [{ role: 'sales', scope_type: 'store', scope_id: storeId }];
    }
    return [];
  }

  return [{ role: fallbackRole, scope_type: 'global', scope_id: '*' }];
}

/**
 * 解析显式主体级作用域（主要用于带 scope_type/scope_id 的 API Key）
 */
function resolvePrincipalExplicitScope(user) {
  const scopeType = user?.scopeType || user?.scope_type || 'global';
  const scopeId = String(user?.scopeId || user?.scope_id || '*').trim();
  if (scopeType === 'store') {
    return {
      scopeType: 'store',
      scopeId: scopeId && scopeId !== '*' ? scopeId : null,
    };
  }
  return { scopeType: 'global', scopeId: '*' };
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
  const principalScope = resolvePrincipalExplicitScope(user);

  const canUseGlobalDirectPerms =
    principalScope.scopeType === 'global' &&
    (user?.type === 'api_key' ||
      assignments.some((a) => a.scope_type === 'global') ||
      (!Array.isArray(user?.assignments) &&
        !user?.role &&
        user?.type !== 'salesperson' &&
        assignments.length === 0));
  const canUseDirectPerms =
    canUseGlobalDirectPerms ||
    (principalScope.scopeType === 'store' && Boolean(principalScope.scopeId));

  const isGlobalAdmin =
    assignments.some((a) => a.role === 'admin' && a.scope_type === 'global') ||
    (directPermissions.includes('admin:full') && canUseGlobalDirectPerms);
  const isOwner = Boolean(user?.isOwner || user?.is_owner) && isGlobalAdmin;
  const isGlobalManager = assignments.some(
    (a) => a.role === 'manager' && a.scope_type === 'global'
  );
  const isBuyer = assignments.some((a) => a.role === 'buyer' && a.scope_type === 'global');
  const isStoreManager = assignments.some(
    (a) => a.role === 'store_manager' && a.scope_type === 'store'
  );
  const hasSalesRole = assignments.some((a) => a.role === 'sales' && a.scope_type === 'store');
  const hasGlobalReadScope =
    assignments.some((a) => GLOBAL_DATA_ROLES.has(a.role) && a.scope_type === 'global') ||
    (assignments.some((a) => a.scope_type === 'global') && directPermissions.length > 0) ||
    (user?.type === 'api_key' &&
      principalScope.scopeType === 'global' &&
      directPermissions.length > 0);

  const canAccessAdmin =
    isGlobalAdmin ||
    roles.some((r) => ADMIN_PORTAL_ROLES.has(r)) ||
    (canUseDirectPerms &&
      (directPermissions.includes('portal:admin') || directPermissions.includes('admin:full')));

  const canAccessSales =
    isGlobalAdmin ||
    hasSalesRole ||
    (canUseDirectPerms && directPermissions.includes('portal:sales'));

  const canViewCost =
    isGlobalAdmin ||
    assignments.some((a) => COST_VISIBLE_ROLES.has(a.role) && a.scope_type === 'global') ||
    (directPermissions.includes('products:manage') && canUseGlobalDirectPerms);

  const apiKeyGlobalWrite =
    user?.type === 'api_key' &&
    principalScope.scopeType === 'global' &&
    directPermissions.some(
      (p) => p === 'admin:full' || p === 'orders:manage' || p === 'products:manage'
    );

  const isGlobalWrite = isGlobalAdmin || isGlobalManager || apiKeyGlobalWrite;

  const storeSet = new Set(
    assignments
      .filter((a) => a.role === 'store_manager' && a.scope_type === 'store')
      .map((a) => a.scope_id)
  );
  if (
    user?.type === 'api_key' &&
    principalScope.scopeType === 'store' &&
    principalScope.scopeId &&
    directPermissions.length > 0
  ) {
    storeSet.add(principalScope.scopeId);
  }

  const managedStoreIds = isGlobalWrite ? null : [...storeSet];

  const salesStoreIds = [
    ...new Set(
      assignments
        .filter((a) => a.role === 'sales' && a.scope_type === 'store')
        .map((a) => a.scope_id)
    ),
  ];

  const hasStatsRead =
    isGlobalAdmin ||
    assignments.some((a) => roleGrantsAction(a.role, 'stats:read')) ||
    (canUseDirectPerms && directPermissions.includes('stats:read'));
  const hasProductsManage =
    isGlobalAdmin ||
    assignments.some((a) => roleGrantsAction(a.role, 'products:manage')) ||
    (canUseDirectPerms && directPermissions.includes('products:manage'));
  const hasAuditRead =
    isGlobalAdmin ||
    assignments.some((a) => roleGrantsAction(a.role, 'audit:read')) ||
    (canUseDirectPerms && directPermissions.includes('audit:read'));
  const hasFilesRead =
    isGlobalAdmin ||
    assignments.some((a) => roleGrantsAction(a.role, 'files:read')) ||
    (canUseDirectPerms && directPermissions.includes('files:read'));

  let defaultHome = '/admin/forbidden';
  if (canAccessAdmin) {
    if (hasStatsRead) {
      defaultHome = '/admin/dashboard';
    } else if (hasProductsManage) {
      defaultHome = '/admin/goods-overview';
    } else if (hasAuditRead) {
      defaultHome = '/admin/audit-logs';
    } else if (hasFilesRead) {
      defaultHome = '/admin/files';
    } else {
      defaultHome = '/admin/dashboard';
    }
  } else if (canAccessSales) {
    defaultHome = '/sales';
  }

  return {
    roles,
    primaryRole: derivePrimaryRole(assignments),
    assignments,
    canAccessAdmin,
    canAccessSales,
    hasSalesRole,
    isOwner,
    isGlobalAdmin,
    isGlobalManager,
    isBuyer,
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
 * 构造无权默认作用域（Fail-Closed）
 */
export function buildNoneDataScope(salesStoreIds = []) {
  return {
    mode: 'none',
    storeIds: [],
    canViewCost: false,
    isOwner: false,
    isGlobalAdmin: false,
    isGlobalManager: false,
    isBuyer: false,
    isGlobalWrite: false,
    hasGlobalReadScope: false,
    isStoreManager: false,
    salesStoreIds: Array.isArray(salesStoreIds) ? salesStoreIds : [],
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
      isOwner: cap.isOwner,
      isGlobalAdmin: cap.isGlobalAdmin,
      isGlobalManager: cap.isGlobalManager,
      isBuyer: cap.isBuyer,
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
      isOwner: false,
      isGlobalAdmin: false,
      isGlobalManager: false,
      isBuyer: cap.isBuyer,
      isGlobalWrite: false,
      hasGlobalReadScope: cap.hasGlobalReadScope,
      isStoreManager: cap.isStoreManager,
      salesStoreIds: cap.salesStoreIds,
    };
  }
  if (cap.hasGlobalReadScope) {
    return {
      mode: 'global',
      storeIds: null,
      canViewCost: cap.canViewCost,
      isOwner: false,
      isGlobalAdmin: false,
      isGlobalManager: false,
      isBuyer: cap.isBuyer,
      isGlobalWrite: false,
      hasGlobalReadScope: true,
      isStoreManager: cap.isStoreManager,
      salesStoreIds: cap.salesStoreIds,
    };
  }
  return buildNoneDataScope(cap.salesStoreIds);
}

/**
 * 动作级作用域解析（Action-Scoped Capabilities）：
 * 严格仅聚合真正拥有 `action` 权限的 assignment（及直授权限）的作用域，
 * 彻底杜绝组合角色（如 manager(global) + store_manager(A) 执行 users:write，
 * 或 viewer(global) + store_manager(A) 执行 orders:manage）发生横向/纵向作用域污染。
 *
 * @param {Object|null} user
 * @param {string} action - OPA 策略动作名（如 'users:write' / 'orders:manage' / 'stats:read'）
 * @returns {Object} ScopeContext
 */
export function resolveActionScope(user, action) {
  if (!user || typeof user !== 'object' || !action) {
    return buildNoneDataScope();
  }

  const cap = deriveUserCapabilities(user);
  const directPermissions = Array.isArray(user.permissions) ? user.permissions : [];
  const principalScope = resolvePrincipalExplicitScope(user);

  const matchingAssignments = cap.assignments.filter((a) => roleGrantsAction(a.role, action));
  const hasDirectGrant =
    directPermissions.includes('admin:full') ||
    directPermissions.includes(action) ||
    (action === 'orders:read' && directPermissions.includes('orders:manage'));
  const canUseGlobalDirectGrant =
    principalScope.scopeType === 'global' &&
    (user.type === 'api_key' ||
      cap.assignments.some((a) => a.scope_type === 'global') ||
      (!Array.isArray(user.assignments) &&
        !user.role &&
        user.type !== 'salesperson' &&
        cap.assignments.length === 0));

  const hasGlobalGrant =
    matchingAssignments.some((a) => a.scope_type === 'global') ||
    (hasDirectGrant && canUseGlobalDirectGrant);

  if (hasGlobalGrant) {
    const hasGlobalAdminForAction =
      cap.isGlobalAdmin ||
      matchingAssignments.some((a) => a.role === 'admin' && a.scope_type === 'global');
    const hasGlobalManagerForAction = matchingAssignments.some(
      (a) => a.role === 'manager' && a.scope_type === 'global'
    );
    return {
      mode: 'global',
      storeIds: null,
      canViewCost: cap.canViewCost,
      isOwner: Boolean(cap.isOwner && hasGlobalAdminForAction),
      isGlobalAdmin: hasGlobalAdminForAction,
      isGlobalManager: hasGlobalManagerForAction,
      isBuyer: cap.isBuyer,
      isGlobalWrite: cap.isGlobalWrite,
      hasGlobalReadScope: true,
      isStoreManager: cap.isStoreManager,
      salesStoreIds: cap.salesStoreIds,
    };
  }

  const storeIds = new Set(
    matchingAssignments
      .filter((a) => a.scope_type === 'store' && a.scope_id && a.scope_id !== '*')
      .map((a) => a.scope_id)
  );
  if (hasDirectGrant && principalScope.scopeType === 'store' && principalScope.scopeId) {
    storeIds.add(principalScope.scopeId);
  }

  if (storeIds.size > 0) {
    return {
      mode: 'stores',
      storeIds: [...storeIds],
      canViewCost: cap.canViewCost,
      isOwner: false,
      isGlobalAdmin: false,
      isGlobalManager: false,
      isBuyer: cap.isBuyer,
      isGlobalWrite: false,
      hasGlobalReadScope: cap.hasGlobalReadScope,
      isStoreManager: matchingAssignments.some((a) => a.role === 'store_manager'),
      salesStoreIds: cap.salesStoreIds,
    };
  }

  return buildNoneDataScope(cap.salesStoreIds);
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
