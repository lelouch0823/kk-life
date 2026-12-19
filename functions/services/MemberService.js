import { generateId, hashPassword, verifyPassword, now } from '../api/utils/id.js';
import { parseJsonArray } from '../api/utils/json.js';
import { parseRepoPagination } from '../api/utils/pagination.js';
import { buildSetClause, inClause } from '../api/utils/sql.js';
import { buildContainsPattern, LIKE_ESCAPE_CLAUSE } from '../api/utils/like.js';
import {
  isForeignKeyError,
  isPreviousWriteAssertionError,
  isUniqueConstraintError,
} from '../lib/db/errors.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../lib/hono/errors.js';
import {
  STORE_SCOPED_ROLES,
  VALID_ROLES,
  assertStoreInScope,
  derivePrimaryRole,
  deriveUserCapabilities,
  resolveActionScope,
  resolveEffectiveStoreFilter,
} from '../lib/hono/_shared/data-scope.js';
import { findUnknownPolicyActions } from '../lib/authz/index.js';
import {
  buildActiveGlobalAdminInvariantStatement,
  buildActiveGlobalOwnerInvariantStatement,
  buildActorIsActiveGlobalOwnerAssertionStatement,
  buildPreviousWriteAssertionStatement,
  buildTargetIsNotOwnerAssertionStatement,
} from '../lib/db/assertions.js';
import { resolveActorIsOwner } from '../lib/hono/_shared/owner-guard.js';
import { StoreRepository } from '../repositories/StoreRepository.js';
import { UserSessionRepository } from '../repositories/UserSessionRepository.js';
import { buildRevokeAllUserCredentialsStatements } from './CredentialRevocationService.js';

const DELEGATED_SALESPERSON_PASSWORD_SENTINEL = '__delegated_to_users__';

const OWNER_ONLY_DIRECT_PERMISSIONS = new Set(['admin:full', 'users:write']);

function canonicalizeAssignmentKey(item) {
  const role = String(item?.role || '').trim();
  const scopeType = (item?.scope_type ?? item?.scopeType) === 'store' ? 'store' : 'global';
  const scopeId = scopeType === 'store' ? String(item?.scope_id ?? item?.scopeId ?? '').trim() : '*';
  return `${role}:${scopeType}:${scopeId}`;
}

function areAssignmentsEqual(left = [], right = []) {
  const leftKeys = [...new Set((left || []).map(canonicalizeAssignmentKey))].sort();
  const rightKeys = [...new Set((right || []).map(canonicalizeAssignmentKey))].sort();
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key, idx) => key === rightKeys[idx]);
}

function arePermissionSetsEqual(left = [], right = []) {
  const leftKeys = [...new Set((left || []).map((p) => String(p || '').trim()).filter(Boolean))].sort();
  const rightKeys = [...new Set((right || []).map((p) => String(p || '').trim()).filter(Boolean))].sort();
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key, idx) => key === rightKeys[idx]);
}

function normalizeAssignmentsInput(rawAssignments = [], fallbackStoreId = null) {
  if (!Array.isArray(rawAssignments) || rawAssignments.length === 0) {
    throw new BadRequestError('至少需要为成员分配一个角色');
  }

  const deduped = new Map();
  for (const item of rawAssignments) {
    const role = String(item?.role || '').trim();
    if (!VALID_ROLES.has(role)) {
      throw new BadRequestError(`不支持的角色类型: ${role}`);
    }
    const rawScopeType = item?.scopeType ?? item?.scope_type;
    const rawScopeId = item?.scopeId ?? item?.scope_id;
    let scopeType = rawScopeType === 'store' ? 'store' : 'global';
    let scopeId = scopeType === 'store' ? String(rawScopeId || '').trim() : '*';

    if (role === 'store_manager') {
      scopeType = 'store';
      scopeId = scopeId && scopeId !== '*' ? scopeId : String(fallbackStoreId || '').trim();
      if (!scopeId) {
        throw new BadRequestError('门店店长角色必须绑定具体门店');
      }
    } else if (role === 'sales') {
      if (scopeType === 'store' || (rawScopeId && rawScopeId !== '*')) {
        scopeType = 'store';
        scopeId = String(rawScopeId || fallbackStoreId || '').trim();
        if (!scopeId) {
          throw new BadRequestError('门店作用域销售角色必须指定门店');
        }
      } else if (fallbackStoreId) {
        scopeType = 'store';
        scopeId = String(fallbackStoreId).trim();
      } else {
        scopeType = 'global';
        scopeId = '*';
      }
    } else {
      // admin / manager / viewer / auditor / user 均为全局作用域
      scopeType = 'global';
      scopeId = '*';
    }

    const key = `${role}:${scopeType}:${scopeId}`;
    deduped.set(key, { role, scope_type: scopeType, scope_id: scopeId });
  }

  return [...deduped.values()];
}

/**
 * 统一成员领域服务（users + user_role_assignments + salespersons 锚点 + user_sessions）
 */
export class MemberService {
  db;
  env;
  passwordPepper;
  legacyPasswordPepper;
  storeRepo;
  sessionRepo;
  now;

  constructor(db, deps = {}) {
    this.db = db;
    this.env = deps.env || null;
    this.passwordPepper = deps.passwordPepper || deps.jwtSecret || '';
    const legacy = deps.legacyPasswordPepper || deps.jwtSecret || '';
    this.legacyPasswordPepper = legacy && legacy !== this.passwordPepper ? legacy : '';
    this.storeRepo = deps.storeRepo || new StoreRepository(db, { now: deps.now });
    this.sessionRepo = deps.sessionRepo || new UserSessionRepository(db, { now: deps.now });
    this.now = deps.now || now;
  }

  async _loadAssignmentsByUserIds(userIds = []) {
    const uniqueIds = [...new Set((userIds || []).filter(Boolean))];
    const byUser = new Map();
    if (uniqueIds.length === 0) return byUser;

    for (let i = 0; i < uniqueIds.length; i += 90) {
      const chunk = uniqueIds.slice(i, i + 90);
      const { results = [] } = await this.db
        .prepare(
          `SELECT ura.id, ura.user_id, ura.role, ura.scope_type, ura.scope_id,
                  st.name AS store_name, st.code AS store_code
           FROM user_role_assignments ura
           LEFT JOIN stores st ON ura.scope_type = 'store' AND st.id = ura.scope_id
           WHERE ura.user_id IN ${inClause(chunk)}
           ORDER BY ura.created_at ASC, ura.id ASC`
        )
        .bind(...chunk)
        .all();

      for (const row of results) {
        if (!byUser.has(row.user_id)) byUser.set(row.user_id, []);
        byUser.get(row.user_id).push({
          id: row.id,
          role: row.role,
          scope_type: row.scope_type,
          scope_id: row.scope_id,
          scopeType: row.scope_type,
          scopeId: row.scope_id,
          storeName: row.store_name || null,
          storeCode: row.store_code || null,
        });
      }
    }
    return byUser;
  }

  async _loadOrderCountsByUserIds(userIds = [], storeIds = null) {
    const uniqueIds = [...new Set((userIds || []).filter(Boolean))];
    const uniqueIdSet = new Set(uniqueIds);
    const counts = new Map();
    if (uniqueIds.length === 0) return counts;
    if (Array.isArray(storeIds) && storeIds.length === 0) return counts;

    const scopedStoreIds = Array.isArray(storeIds)
      ? [...new Set(storeIds.map((id) => String(id || '').trim()).filter(Boolean))]
      : null;
    if (Array.isArray(scopedStoreIds) && scopedStoreIds.length === 0) return counts;
    const storeFilterClause = scopedStoreIds
      ? 'AND o.store_id IN (SELECT value FROM json_each(?))'
      : '';
    const storeJson = scopedStoreIds ? JSON.stringify(scopedStoreIds) : null;

    // 先经唯一索引 idx_salespersons_user_id_unique 反查 user_id -> salesperson_id，
    // 消除 orders LEFT JOIN salespersons 与跨表 OR 对全量未归档订单的扫描。
    const spIdToUserId = new Map();
    for (let i = 0; i < uniqueIds.length; i += 85) {
      const chunk = uniqueIds.slice(i, i + 85);
      const { results = [] } = await this.db
        .prepare(
          `SELECT id, user_id
           FROM salespersons
           WHERE user_id IN ${inClause(chunk)}`
        )
        .bind(...chunk)
        .all();
      for (const row of results) {
        if (row?.id && row?.user_id) {
          spIdToUserId.set(row.id, row.user_id);
        }
      }
    }

    const allSalespersonIds = [...new Set([...uniqueIds, ...spIdToUserId.keys()])];
    // 预留 storeJson 参数，每块 <= 85 低于 D1 100 绑定参数上限
    for (let i = 0; i < allSalespersonIds.length; i += 85) {
      const chunk = allSalespersonIds.slice(i, i + 85);
      const bindings = storeJson ? [...chunk, storeJson] : [...chunk];
      const { results = [] } = await this.db
        .prepare(
          `SELECT o.salesperson_id, COUNT(*) AS cnt
           FROM orders o
           WHERE o.archived_at IS NULL
             AND o.salesperson_id IN ${inClause(chunk)}
             ${storeFilterClause}
           GROUP BY o.salesperson_id`
        )
        .bind(...bindings)
        .all();
      for (const row of results) {
        if (!row?.salesperson_id) continue;
        const memberUserId = spIdToUserId.get(row.salesperson_id) || row.salesperson_id;
        if (!uniqueIdSet.has(memberUserId)) continue;
        counts.set(
          memberUserId,
          (counts.get(memberUserId) || 0) + Number(row.cnt || 0)
        );
      }
    }
    return counts;
  }

  async _countOtherActiveGlobalAdmins(excludeUserId) {
    const row = await this.db
      .prepare(
        `SELECT COUNT(DISTINCT u.id) AS cnt
         FROM users u
         JOIN user_role_assignments ura ON ura.user_id = u.id
         WHERE ura.role = 'admin'
           AND ura.scope_type = 'global'
           AND u.is_active = 1
           AND u.id != ?`
      )
      .bind(excludeUserId)
      .first();
    return Number(row?.cnt || 0);
  }

  async _validateReferencedStores(assignments = [], primaryStoreId = null) {
    const storeIds = new Set();
    if (primaryStoreId) storeIds.add(primaryStoreId);
    for (const a of assignments) {
      if (a.scope_type === 'store' && a.scope_id) {
        storeIds.add(a.scope_id);
      }
    }
    if (storeIds.size === 0) return new Map();

    const stores = await this.storeRepo.findByIds([...storeIds]);
    const storeMap = new Map(stores.map((s) => [s.id, s]));
    for (const id of storeIds) {
      if (!storeMap.has(id)) {
        throw new BadRequestError(`指定的门店不存在: ${id}`);
      }
    }
    return storeMap;
  }

  async _resolveActorIsOwner(actor) {
    return resolveActorIsOwner(this.env || this.db, actor);
  }

  _assertDelegatedAdminBoundary({
    actor,
    actorIsOwner = false,
    scope,
    isSelf = false,
    targetIsOwner = false,
    existingAssignments = null,
    existingPermissions = null,
    nextAssignments = null,
    permissionsInput = undefined,
    primaryStoreId = undefined,
  }) {
    const actorCap = deriveUserCapabilities(actor);
    // CORE-01：严格按 users:write 动作级作用域判定写边界，彻底杜绝
    // manager(global) + store_manager(store-A) 组合角色绕过委派边界实现垂直提权！
    const actionWriteScope = resolveActionScope(actor, 'users:write');

    const effectiveTargetAssignments = nextAssignments || existingAssignments || [];
    // 门店作用域角色（store_manager / sales）即便无主门店归一化为 global，也不得作为全局角色模板叠加直授权限
    const targetHasGlobalRole = effectiveTargetAssignments.some(
      (a) => a.scope_type === 'global' && !STORE_SCOPED_ROLES.has(a.role)
    );
    const existingPermsArr = Array.isArray(existingPermissions) ? existingPermissions : [];

    // 严格遵守“先授权（403）、后参数/业务校验（400）”顺序，杜绝向未授权调用者或门店店长暴露 CORE-12 已脱敏的直授权限存在性
    const assertValidPermissionsPayload = () => {
      if (permissionsInput !== undefined) {
        if (!Array.isArray(permissionsInput)) {
          throw new BadRequestError('直授权限必须为字符串数组');
        }
        const unknown = findUnknownPolicyActions(permissionsInput);
        if (unknown.length > 0) {
          throw new BadRequestError(`包含未注册的权限动作：${unknown.join(', ')}`);
        }
      }
      const effectivePermissions =
        permissionsInput !== undefined ? permissionsInput : existingPermsArr;
      if (
        !isSelf &&
        (nextAssignments !== null || permissionsInput !== undefined) &&
        effectivePermissions.length > 0 &&
        !targetHasGlobalRole
      ) {
        throw new BadRequestError(
          '自定义附加权限仅支持叠加在全局角色模板上；变更至纯门店角色前请先清空附加权限或保留全局角色模板'
        );
      }
    };

    // 直授细粒度权限仅允许全局超级管理员/主理人配置
    if (permissionsInput !== undefined && !actorCap.isGlobalAdmin) {
      throw new ForbiddenError('仅超级管理员可配置成员直授权限');
    }

    const targetHasAdmin = Boolean(
      existingAssignments?.some((a) => a.role === 'admin') ||
        existingPermsArr.includes('admin:full')
    );
    const nextHasAdmin = Boolean(nextAssignments?.some((a) => a.role === 'admin'));
    const grantsOwnerOnlyDirectPerm =
      Array.isArray(permissionsInput) &&
      permissionsInput.some(
        (perm) => OWNER_ONLY_DIRECT_PERMISSIONS.has(perm) && !existingPermsArr.includes(perm)
      );

    // 方案 1 铁律 O1：主理人账户受最高级别保护，任何非主理人（含普通 admin）均无权修改、查看设备或操作
    if (targetIsOwner && !isSelf) {
      throw new ForbiddenError('主理人账户受最高级别保护，无权修改或操作');
    }

    if (actorCap.isGlobalAdmin && actionWriteScope.mode === 'global') {
      // 方案 1 铁律 O2：普通 admin 不可操作其他 admin，不可授予 admin 角色或 admin:full / users:write 直授权限
      if (!actorIsOwner) {
        if (!isSelf && targetHasAdmin) {
          throw new ForbiddenError('仅主理人可管理其他超级管理员账户');
        }
        if ((!isSelf && nextHasAdmin) || (isSelf && nextHasAdmin && !targetHasAdmin)) {
          throw new ForbiddenError('仅主理人可授予超级管理员角色');
        }
        if (!isSelf && grantsOwnerOnlyDirectPerm) {
          throw new ForbiddenError('仅主理人可授予完全管理员或成员管理直授权限');
        }
      }
      assertValidPermissionsPayload();
      return;
    }

    // 非超管严禁授予或操作包含 admin 角色的成员
    if (targetHasAdmin) {
      throw new ForbiddenError('无权修改超级管理员账户');
    }
    if (nextHasAdmin) {
      throw new ForbiddenError('仅主理人可授予超级管理员角色');
    }

    // 直授了全局 users:write 权限的特殊主体（actionWriteScope 已严格按 users:write 动作收敛，
    // 未直授 users:write 的 manager+store_manager 组合在此处 mode 必为 'stores'）仅允许操作非 admin 成员
    if (actionWriteScope.mode === 'global') {
      assertValidPermissionsPayload();
      return;
    }

    // 门店店长（含兼任 manager/viewer/auditor 的复合角色）：取 actionWriteScope 与传入 scope 的交集门店
    let effectiveWriteStoreIds = [];
    if (actionWriteScope.mode === 'stores' && Array.isArray(actionWriteScope.storeIds)) {
      if (scope?.mode === 'stores' && Array.isArray(scope.storeIds)) {
        const scopeSet = new Set(scope.storeIds);
        effectiveWriteStoreIds = actionWriteScope.storeIds.filter((id) => scopeSet.has(id));
      } else if (scope?.mode === 'global' || !scope) {
        effectiveWriteStoreIds = [...actionWriteScope.storeIds];
      }
    }

    if (effectiveWriteStoreIds.length === 0) {
      throw new ForbiddenError('无权管理成员');
    }

    const effectiveWriteScope = {
      ...actionWriteScope,
      mode: 'stores',
      storeIds: effectiveWriteStoreIds,
    };

    if (primaryStoreId) {
      assertStoreInScope(
        effectiveWriteScope,
        primaryStoreId,
        '无权将成员主归属门店设置为非管辖门店'
      );
    }

    // 门店店长委派防提权铁律：仅允许管理归属自己管辖门店的纯 sales 成员
    const validatePureScopedSales = (assignments, errMsg) => {
      if (!assignments || assignments.length === 0) {
        throw new ForbiddenError(errMsg);
      }
      for (const a of assignments) {
        if (a.role !== 'sales' || a.scope_type !== 'store') {
          throw new ForbiddenError(errMsg);
        }
        assertStoreInScope(effectiveWriteScope, a.scope_id, '无权跨门店管理其他门店的成员');
      }
    };

    if (existingAssignments) {
      validatePureScopedSales(
        existingAssignments,
        '门店店长仅允许管理本店销售顾问，无权操作其他角色成员'
      );
    }
    if (nextAssignments) {
      validatePureScopedSales(
        nextAssignments,
        '门店店长仅允许为成员分配本店销售顾问角色'
      );
    }
    assertValidPermissionsPayload();
  }

  _buildSalespersonPasswordSentinelStatement(userId, timestamp) {
    return this.db
      .prepare(
        `UPDATE salespersons
         SET password_hash = ?,
             plain_password = NULL,
             updated_at = ?
         WHERE user_id = ? OR id = ?`
      )
      .bind(DELEGATED_SALESPERSON_PASSWORD_SENTINEL, timestamp, userId, userId);
  }

  _formatMemberDto(
    row,
    assignments = [],
    { orderCount = 0, activeSessionCount = 0, scope = null, actorId = null } = {}
  ) {
    const isStoreScopedView = scope?.mode === 'stores' && Array.isArray(scope.storeIds);
    const allowedStoreSet = isStoreScopedView ? new Set(scope.storeIds) : null;
    const isSelf = Boolean(actorId && actorId === row.id);

    // CORE-12：门店店长视角严格裁剪跨门店授权、直授权限及他人隐私审计字段（IP/设备）
    const visibleAssignments = isStoreScopedView
      ? assignments.filter((a) => a.scope_type === 'store' && allowedStoreSet.has(a.scope_id))
      : assignments;
    const visiblePermissions = isStoreScopedView && !isSelf ? [] : parseJsonArray(row.permissions, []);

    const cap = deriveUserCapabilities({
      id: row.id,
      role: row.role,
      permissions: visiblePermissions,
      assignments: visibleAssignments,
      isOwner: Boolean(row.is_owner),
    });

    return {
      id: row.id,
      username: row.username,
      name: row.name || row.username,
      email: row.email || null,
      phone: row.phone || null,
      primaryStoreId:
        isStoreScopedView && row.primary_store_id && !allowedStoreSet.has(row.primary_store_id)
          ? visibleAssignments[0]?.scope_id || null
          : row.primary_store_id || null,
      store:
        isStoreScopedView && row.primary_store_id && !allowedStoreSet.has(row.primary_store_id)
          ? visibleAssignments[0]?.storeName || null
          : row.store || null,
      role: cap.primaryRole,
      roles: cap.roles,
      assignments: visibleAssignments,
      permissions: visiblePermissions,
      isOwner: cap.isOwner,
      capabilities: {
        canAccessAdmin: cap.canAccessAdmin,
        canAccessSales: cap.canAccessSales,
        hasSalesRole: cap.hasSalesRole,
        isOwner: cap.isOwner,
        canViewCost: cap.canViewCost,
      },
      isActive: Boolean(row.is_active),
      mustChangePassword: Boolean(row.must_change_password),
      orderCount,
      activeSessionCount,
      lastLoginAt: row.last_login_at || null,
      lastLoginIp: isStoreScopedView && !isSelf ? null : row.last_login_ip || null,
      lastLoginDevice: isStoreScopedView && !isSelf ? null : row.last_login_device || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at || row.created_at,
    };
  }

  async listMembers({
    scope,
    actor = null,
    page = 1,
    limit = 50,
    search = '',
    role = '',
    storeId = '',
    isActive = undefined,
  } = {}) {
    const effectiveStoreIds = resolveEffectiveStoreFilter(scope, storeId);
    const { limit: safeLimit, offset } = parseRepoPagination(
      { page, limit },
      { defaultPage: 1, defaultLimit: 50, maxLimit: 100 }
    );

    const conditions = ['1=1'];
    const bindings = [];

    if (Array.isArray(effectiveStoreIds)) {
      if (effectiveStoreIds.length === 0) {
        return { results: [], total: 0, pages: 0 };
      }
      conditions.push(
        `EXISTS (
           SELECT 1 FROM user_role_assignments ura_scope
           WHERE ura_scope.user_id = u.id
             AND ura_scope.scope_type = 'store'
             AND ura_scope.scope_id IN (SELECT value FROM json_each(?))
         )`
      );
      bindings.push(JSON.stringify(effectiveStoreIds));
    }

    const normalizedRole = String(role || '').trim();
    if (normalizedRole) {
      if (normalizedRole === 'ops') {
        conditions.push(
          `EXISTS (
             SELECT 1 FROM user_role_assignments ura_r
             WHERE ura_r.user_id = u.id AND ura_r.role IN ('admin', 'manager', 'store_manager')
           )`
        );
      } else if (normalizedRole === 'audit') {
        conditions.push(
          `EXISTS (
             SELECT 1 FROM user_role_assignments ura_r
             WHERE ura_r.user_id = u.id AND ura_r.role IN ('auditor', 'viewer')
           )`
        );
      } else if (VALID_ROLES.has(normalizedRole)) {
        conditions.push(
          `EXISTS (
             SELECT 1 FROM user_role_assignments ura_r
             WHERE ura_r.user_id = u.id AND ura_r.role = ?
           )`
        );
        bindings.push(normalizedRole);
      }
    }

    if (isActive !== undefined && isActive !== null && isActive !== '') {
      const flag = isActive === true || isActive === 'true' || isActive === '1' || isActive === 1;
      conditions.push('u.is_active = ?');
      bindings.push(flag ? 1 : 0);
    }

    const trimmedSearch = String(search || '').trim();
    if (trimmedSearch) {
      conditions.push(
        `(u.username LIKE ? ${LIKE_ESCAPE_CLAUSE}
          OR COALESCE(u.name, '') LIKE ? ${LIKE_ESCAPE_CLAUSE}
          OR COALESCE(u.phone, '') LIKE ? ${LIKE_ESCAPE_CLAUSE}
          OR COALESCE(u.store, '') LIKE ? ${LIKE_ESCAPE_CLAUSE})`
      );
      const pattern = buildContainsPattern(trimmedSearch);
      bindings.push(pattern, pattern, pattern, pattern);
    }

    const whereClause = conditions.join(' AND ');

    const [countRow, listRows] = await Promise.all([
      this.db
        .prepare(`SELECT COUNT(*) AS total FROM users u WHERE ${whereClause}`)
        .bind(...bindings)
        .first(),
      this.db
        .prepare(
          `SELECT u.id, u.username, u.name, u.email, u.phone,
                  u.primary_store_id, u.store, u.role, u.permissions,
                  u.is_active, u.must_change_password, u.token_version,
                  u.is_owner AS is_owner,
                  u.last_login_at, u.last_login_ip, u.last_login_device,
                  u.created_at, u.updated_at
           FROM users u
           WHERE ${whereClause}
           ORDER BY u.is_owner DESC, u.is_active DESC, u.created_at DESC, u.id DESC
           LIMIT ? OFFSET ?`
        )
        .bind(...bindings, safeLimit, offset)
        .all(),
    ]);

    const rows = listRows?.results || [];
    const userIds = rows.map((r) => r.id);
    const orderCountStoreFilter = Array.isArray(effectiveStoreIds) ? effectiveStoreIds : null;
    const [assignmentsByUser, orderCounts, sessionCounts] = await Promise.all([
      this._loadAssignmentsByUserIds(userIds),
      this._loadOrderCountsByUserIds(userIds, orderCountStoreFilter),
      this.sessionRepo.countActiveByUserIds(userIds),
    ]);

    const total = Number(countRow?.total || 0);
    return {
      results: rows.map((row) =>
        this._formatMemberDto(row, assignmentsByUser.get(row.id) || [], {
          orderCount: orderCounts.get(row.id) || 0,
          activeSessionCount: sessionCounts.get(row.id) || 0,
          scope,
          actorId: actor?.id || null,
        })
      ),
      total,
      pages: Math.ceil(total / safeLimit),
    };
  }

  async getMemberById(id, { scope, actor = null }) {
    const row = await this.db
      .prepare(
        `SELECT id, username, name, email, phone,
                primary_store_id, store, role, permissions,
                is_active, must_change_password, token_version,
                COALESCE(is_owner, 0) AS is_owner,
                last_login_at, last_login_ip, last_login_device,
                created_at, updated_at
         FROM users WHERE id = ? LIMIT 1`
      )
      .bind(id)
      .first();

    if (!row) {
      throw new NotFoundError('成员不存在');
    }

    const orderCountStoreFilter = scope?.mode === 'stores' ? scope.storeIds : null;
    const [assignmentsByUser, orderCounts, sessionCounts] = await Promise.all([
      this._loadAssignmentsByUserIds([id]),
      this._loadOrderCountsByUserIds([id], orderCountStoreFilter),
      this.sessionRepo.countActiveByUserIds([id]),
    ]);
    const assignments = assignmentsByUser.get(id) || [];

    if (scope?.mode === 'stores') {
      const inScope = assignments.some(
        (a) => a.scope_type === 'store' && scope.storeIds.includes(a.scope_id)
      );
      if (!inScope) {
        throw new ForbiddenError('无权查看其他门店成员');
      }
    } else if (!scope || scope.mode === 'none') {
      throw new ForbiddenError('无权查看成员信息');
    }

    return this._formatMemberDto(row, assignments, {
      orderCount: orderCounts.get(id) || 0,
      activeSessionCount: sessionCounts.get(id) || 0,
      scope,
      actorId: actor?.id || null,
    });
  }

  async createMember(input, { actor, scope }) {
    const name = String(input.name || '').trim();
    const phone = input.phone ? String(input.phone).trim() : null;
    const username = String(input.username || phone || name).trim();
    if (!name) throw new BadRequestError('姓名不能为空');
    if (!username) throw new BadRequestError('登录账号不能为空');
    if (!input.password || String(input.password).length < 6) {
      throw new BadRequestError('登录密码至少需要 6 位');
    }

    const primaryStoreId = input.primaryStoreId ? String(input.primaryStoreId).trim() : null;
    const rawAssignments =
      Array.isArray(input.assignments) && input.assignments.length > 0
        ? input.assignments
        : Array.isArray(input.roles) && input.roles.length > 0
          ? input.roles.map((r) => ({
              role: r,
              scopeType: r === 'sales' || r === 'store_manager' ? 'store' : 'global',
              scopeId: r === 'sales' || r === 'store_manager' ? primaryStoreId : '*',
            }))
          : [{ role: 'sales', scopeType: primaryStoreId ? 'store' : 'global', scopeId: primaryStoreId || '*' }];

    const assignments = normalizeAssignmentsInput(rawAssignments, primaryStoreId);

    const firstStoreAssignment = assignments.find((a) => a.scope_type === 'store');
    const resolvedPrimaryStoreId = primaryStoreId || firstStoreAssignment?.scope_id || null;

    // 校验主理人层级防夺权、委派管理防提权、直授权限白名单与主门店范围
    const actorIsOwner = await this._resolveActorIsOwner(actor);
    this._assertDelegatedAdminBoundary({
      actor,
      actorIsOwner,
      scope,
      nextAssignments: assignments,
      permissionsInput: input.permissions,
      primaryStoreId: resolvedPrimaryStoreId,
    });

    const storeMap = await this._validateReferencedStores(assignments, resolvedPrimaryStoreId);
    const resolvedStoreName = resolvedPrimaryStoreId
      ? storeMap.get(resolvedPrimaryStoreId)?.name || null
      : input.store
        ? String(input.store).trim()
        : null;

    const id = generateId();
    const timestamp = this.now();
    const primaryRole = derivePrimaryRole(assignments);
    const permissionsJson = JSON.stringify(
      Array.isArray(input.permissions) ? input.permissions : []
    );
    const passwordHash = await hashPassword(String(input.password), this.passwordPepper);
    const isActive = input.isActive === false ? 0 : 1;
    const mustChangePassword = input.mustChangePassword ? 1 : 0;

    const statements = [
      this.db
        .prepare(
          `INSERT INTO users (
             id, username, password_hash, name, email, role, permissions,
             created_at, updated_at, token_version,
             phone, primary_store_id, store, is_active, must_change_password
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`
        )
        .bind(
          id,
          username,
          passwordHash,
          name,
          input.email ? String(input.email).trim() : null,
          primaryRole,
          permissionsJson,
          timestamp,
          timestamp,
          phone,
          resolvedPrimaryStoreId,
          resolvedStoreName,
          isActive,
          mustChangePassword
        ),
    ];

    for (const a of assignments) {
      statements.push(
        this.db
          .prepare(
            `INSERT INTO user_role_assignments (
               id, user_id, role, scope_type, scope_id, granted_by, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            `ura_${generateId().replace(/-/g, '').slice(0, 16)}`,
            id,
            a.role,
            a.scope_type,
            a.scope_id,
            actor?.id || null,
            timestamp
          )
      );
    }

    const hasSalesRole = assignments.some((a) => a.role === 'sales');
    if (hasSalesRole) {
      statements.push(
        this.db
          .prepare(
            `INSERT INTO salespersons (
               id, name, store, phone, access_token, password_hash, plain_password,
               is_active, token_version, user_id, store_id, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 1, ?, ?, ?, ?)`
          )
          .bind(
            id,
            name,
            resolvedStoreName,
            phone,
            id,
            DELEGATED_SALESPERSON_PASSWORD_SENTINEL,
            isActive,
            id,
            resolvedPrimaryStoreId,
            timestamp,
            timestamp
          )
      );
    }

    const requiresOwnerActorInvariant =
      assignments.some((a) => a.role === 'admin') ||
      (Array.isArray(input.permissions) &&
        input.permissions.some((perm) => OWNER_ONLY_DIRECT_PERMISSIONS.has(perm)));
    if (requiresOwnerActorInvariant && actor?.id) {
      statements.push(buildActorIsActiveGlobalOwnerAssertionStatement(this.db, actor.id));
    }

    try {
      await this.db.batch(statements);
    } catch (err) {
      if (isPreviousWriteAssertionError(err)) {
        throw new ConflictError('主理人状态已并发变更，请刷新后重试');
      }
      if (isUniqueConstraintError(err)) {
        throw new ConflictError('登录账号或手机号已被其他成员占用');
      }
      throw err;
    }

    return this.getMemberById(id, { scope });
  }

  async updateMember(id, input, { actor, scope }) {
    const existingRow = await this.db
      .prepare(
        `SELECT id, username, name, email, phone, primary_store_id, store,
                role, permissions, is_active, must_change_password, token_version,
                COALESCE(is_owner, 0) AS is_owner
         FROM users WHERE id = ? LIMIT 1`
      )
      .bind(id)
      .first();

    if (!existingRow) {
      throw new NotFoundError('成员不存在');
    }

    const existingAssignments = (await this._loadAssignmentsByUserIds([id])).get(id) || [];

    const hasAssignmentsUpdate =
      input.assignments !== undefined || input.roles !== undefined;
    const nextPrimaryStoreId =
      input.primaryStoreId !== undefined
        ? input.primaryStoreId
          ? String(input.primaryStoreId).trim()
          : null
        : existingRow.primary_store_id;

    let nextAssignments = existingAssignments.map((a) => ({
      role: a.role,
      scope_type: a.scope_type,
      scope_id: a.scope_id,
    }));

    if (hasAssignmentsUpdate) {
      const rawNext =
        input.assignments !== undefined
          ? input.assignments
          : (input.roles || []).map((r) => ({
              role: r,
              scopeType: r === 'sales' || r === 'store_manager' ? 'store' : 'global',
              scopeId: r === 'sales' || r === 'store_manager' ? nextPrimaryStoreId : '*',
            }));
      nextAssignments = normalizeAssignmentsInput(rawNext, nextPrimaryStoreId);
    }

    const firstStoreAssignment = nextAssignments.find((a) => a.scope_type === 'store');
    const nextStoreIds = new Set(
      nextAssignments.filter((a) => a.scope_type === 'store').map((a) => a.scope_id)
    );
    const existingPrimaryStillValid =
      Boolean(existingRow.primary_store_id) &&
      (!hasAssignmentsUpdate || nextStoreIds.has(existingRow.primary_store_id));
    const resolvedPrimaryStoreId =
      input.primaryStoreId !== undefined
        ? nextPrimaryStoreId
        : existingPrimaryStillValid
          ? existingRow.primary_store_id
          : firstStoreAssignment?.scope_id || null;

    const isSelf = Boolean(actor?.id && actor.id === id);
    const existingPermissions = parseJsonArray(existingRow.permissions, []);
    const actorIsOwner = await this._resolveActorIsOwner(actor);

    // 主理人层级防夺权、委派管理与防提权守卫（含直授权限与主门店范围）
    this._assertDelegatedAdminBoundary({
      actor,
      actorIsOwner,
      scope,
      isSelf,
      targetIsOwner: Boolean(existingRow.is_owner),
      existingAssignments,
      existingPermissions,
      nextAssignments: hasAssignmentsUpdate ? nextAssignments : null,
      permissionsInput: input.permissions,
      primaryStoreId: input.primaryStoreId !== undefined ? resolvedPrimaryStoreId : undefined,
    });

    const assignmentsChanged =
      hasAssignmentsUpdate && !areAssignmentsEqual(existingAssignments, nextAssignments);
    const permissionsChanged =
      input.permissions !== undefined &&
      (!Array.isArray(input.permissions) ||
        !arePermissionSetsEqual(existingPermissions, input.permissions));
    const nextIsActive =
      input.isActive !== undefined ? Boolean(input.isActive) : Boolean(existingRow.is_active);
    const isActiveChanged =
      input.isActive !== undefined && nextIsActive !== Boolean(existingRow.is_active);

    const wasActiveGlobalAdmin =
      Boolean(existingRow.is_active) &&
      existingAssignments.some((a) => a.role === 'admin' && a.scope_type === 'global');
    const willBeActiveGlobalAdmin =
      nextIsActive &&
      nextAssignments.some((a) => a.role === 'admin' && a.scope_type === 'global');

    // 1) Last Active Admin 防锁死守卫优先（前置快速拦截返回 409 + 批内 SQL 原子断言防并发 TOCTOU 归零）
    const requiresLastAdminInvariant = wasActiveGlobalAdmin && !willBeActiveGlobalAdmin;
    if (requiresLastAdminInvariant) {
      const otherAdmins = await this._countOtherActiveGlobalAdmins(id);
      if (otherAdmins < 1) {
        throw new ConflictError('系统至少需要保留一位启用中的超级管理员');
      }
    }

    // 2) 本人防自改权与防自停用守卫：即便存在其他超管，编辑自己也仅允许更新基础资料与密码，如需卸任须由其他超管操作
    if (isSelf) {
      if (assignmentsChanged) {
        throw new BadRequestError('不能修改当前登录账户的角色授权，如需变更请由其他超级管理员操作');
      }
      if (permissionsChanged) {
        throw new BadRequestError('不能修改当前登录账户的直授权限，如需变更请由其他超级管理员操作');
      }
      if (isActiveChanged) {
        throw new BadRequestError('不能停用当前正在登录的本人账户');
      }
    }

    const shouldSyncAssignments = hasAssignmentsUpdate && (!isSelf || assignmentsChanged);
    const shouldUpdatePermissions =
      input.permissions !== undefined && (!isSelf || permissionsChanged);
    const shouldUpdateIsActive = input.isActive !== undefined && (!isSelf || isActiveChanged);

    const storeMap = await this._validateReferencedStores(nextAssignments, resolvedPrimaryStoreId);

    const updateData = {};
    if (input.name !== undefined) updateData.name = String(input.name).trim();
    if (input.username !== undefined) updateData.username = String(input.username).trim();
    if (input.email !== undefined) {
      updateData.email = input.email ? String(input.email).trim() : null;
    }
    if (input.phone !== undefined) {
      updateData.phone = input.phone ? String(input.phone).trim() : null;
    }
    if (input.primaryStoreId !== undefined || shouldSyncAssignments) {
      updateData.primary_store_id = resolvedPrimaryStoreId;
      updateData.store = resolvedPrimaryStoreId
        ? storeMap.get(resolvedPrimaryStoreId)?.name || null
        : input.store !== undefined
          ? input.store
            ? String(input.store).trim()
            : null
          : existingRow.primary_store_id
            ? null
            : existingRow.store;
    } else if (input.store !== undefined) {
      updateData.store = input.store ? String(input.store).trim() : null;
    }

    if (shouldUpdateIsActive) {
      updateData.is_active = nextIsActive ? 1 : 0;
    }
    if (input.mustChangePassword !== undefined) {
      updateData.must_change_password = input.mustChangePassword ? 1 : 0;
    }
    if (shouldUpdatePermissions) {
      updateData.permissions = JSON.stringify(
        Array.isArray(input.permissions) ? input.permissions : []
      );
    }

    let passwordChanged = false;
    if (input.password) {
      if (String(input.password).length < 6) {
        throw new BadRequestError('登录密码至少需要 6 位');
      }
      updateData.password_hash = await hashPassword(String(input.password), this.passwordPepper);
      passwordChanged = true;
    }

    if (shouldSyncAssignments) {
      updateData.role = derivePrimaryRole(nextAssignments);
    }

    const timestamp = this.now();
    updateData.updated_at = timestamp;

    const shouldInvalidateSessions =
      passwordChanged ||
      !nextIsActive ||
      shouldSyncAssignments ||
      shouldUpdatePermissions;

    const { clause, values } = buildSetClause(updateData);
    const versionClause = shouldInvalidateSessions
      ? ', token_version = COALESCE(token_version, 1) + 1'
      : '';

    const statements = isSelf
      ? [
          this.db
            .prepare(`UPDATE users SET ${clause}${versionClause} WHERE id = ?`)
            .bind(...values, id),
        ]
      : [
          // 非自编辑统一原子校验目标非主理人（COALESCE(is_owner, 0) = 0），杜绝与 transferOwnership 并发停用/降权唯一主理人
          this.db
            .prepare(
              `UPDATE users SET ${clause}${versionClause} WHERE id = ? AND COALESCE(is_owner, 0) = 0`
            )
            .bind(...values, id),
          buildPreviousWriteAssertionStatement(this.db),
        ];

    if (shouldSyncAssignments) {
      statements.push(
        this.db.prepare('DELETE FROM user_role_assignments WHERE user_id = ?').bind(id)
      );
      for (const a of nextAssignments) {
        statements.push(
          this.db
            .prepare(
              `INSERT INTO user_role_assignments (
                 id, user_id, role, scope_type, scope_id, granted_by, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              `ura_${generateId().replace(/-/g, '').slice(0, 16)}`,
              id,
              a.role,
              a.scope_type,
              a.scope_id,
              actor?.id || null,
              timestamp
            )
        );
      }

      // 新增 sales 角色时确保存在外键锚点行（已存在则由 0119 触发器自动同步激活）
      if (nextAssignments.some((a) => a.role === 'sales')) {
        const displayName = updateData.name || existingRow.name || existingRow.username;
        const displayStore =
          updateData.store !== undefined ? updateData.store : existingRow.store;
        const displayPhone =
          updateData.phone !== undefined ? updateData.phone : existingRow.phone;
        statements.push(
          this.db
            .prepare(
              `INSERT OR IGNORE INTO salespersons (
                 id, name, store, phone, access_token, password_hash, plain_password,
                 is_active, token_version, user_id, store_id, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 1, ?, ?, ?, ?)`
            )
            .bind(
              id,
              displayName,
              displayStore,
              displayPhone,
              id,
              DELEGATED_SALESPERSON_PASSWORD_SENTINEL,
              nextIsActive ? 1 : 0,
              id,
              resolvedPrimaryStoreId,
              timestamp,
              timestamp
            )
        );
      }
    }

    if (shouldInvalidateSessions) {
      const reason = !nextIsActive
        ? 'admin_disabled'
        : passwordChanged
          ? 'admin_password_reset'
          : 'admin_role_changed';
      statements.push(
        ...buildRevokeAllUserCredentialsStatements(this.db, {
          userId: id,
          reason,
          nowMs: timestamp,
          skipUserTokenVersionBump: true,
        })
      );
      if (passwordChanged || !nextIsActive) {
        statements.push(this._buildSalespersonPasswordSentinelStatement(id, timestamp));
      }
    }

    const requiresOwnerActorInvariant =
      !isSelf &&
      Boolean(
        existingAssignments.some((a) => a.role === 'admin') ||
          existingPermissions.includes('admin:full') ||
          nextAssignments.some((a) => a.role === 'admin') ||
          (Array.isArray(input.permissions) &&
            input.permissions.some(
              (perm) => OWNER_ONLY_DIRECT_PERMISSIONS.has(perm) && !existingPermissions.includes(perm)
            ))
      );
    if (requiresOwnerActorInvariant && actor?.id) {
      statements.push(buildActorIsActiveGlobalOwnerAssertionStatement(this.db, actor.id));
    }

    if (requiresLastAdminInvariant) {
      statements.push(buildActiveGlobalAdminInvariantStatement(this.db));
    }

    try {
      await this.db.batch(statements);
    } catch (err) {
      if (isPreviousWriteAssertionError(err)) {
        const lastAdminBlocked =
          requiresLastAdminInvariant && (await this._countOtherActiveGlobalAdmins(id)) < 1;
        throw new ConflictError(
          lastAdminBlocked
            ? '系统至少需要保留一位启用中的超级管理员'
            : '成员或主理人状态已并发变更，请刷新后重试'
        );
      }
      if (isUniqueConstraintError(err)) {
        throw new ConflictError('登录账号或手机号已被其他成员占用');
      }
      throw err;
    }

    return this.getMemberById(id, { scope, actor });
  }

  async deleteMember(id, { actor, scope }) {
    if (actor?.id && actor.id === id) {
      throw new BadRequestError('不能删除当前正在登录的本人账户');
    }

    const existingRow = await this.db
      .prepare(
        'SELECT id, is_active, permissions, COALESCE(is_owner, 0) AS is_owner FROM users WHERE id = ? LIMIT 1'
      )
      .bind(id)
      .first();
    if (!existingRow) {
      throw new NotFoundError('成员不存在');
    }

    const existingAssignments = (await this._loadAssignmentsByUserIds([id])).get(id) || [];
    const actorIsOwner = await this._resolveActorIsOwner(actor);
    this._assertDelegatedAdminBoundary({
      actor,
      actorIsOwner,
      scope,
      isSelf: false,
      targetIsOwner: Boolean(existingRow.is_owner),
      existingAssignments,
      existingPermissions: parseJsonArray(existingRow.permissions, []),
    });

    const isActiveGlobalAdmin =
      Boolean(existingRow.is_active) &&
      existingAssignments.some((a) => a.role === 'admin' && a.scope_type === 'global');
    if (isActiveGlobalAdmin) {
      const otherAdmins = await this._countOtherActiveGlobalAdmins(id);
      if (otherAdmins < 1) {
        throw new ConflictError('系统至少需要保留一位启用中的超级管理员');
      }
    }

    const orderRow = await this.db
      .prepare(
        `SELECT 1 FROM orders
         WHERE salesperson_id = ?
            OR salesperson_id IN (SELECT id FROM salespersons WHERE user_id = ? OR id = ?)
         LIMIT 1`
      )
      .bind(id, id, id)
      .first();
    if (orderRow) {
      throw new BadRequestError('该成员有关联历史订单，无法删除，请改为禁用账户');
    }

    const targetHasAdmin =
      isActiveGlobalAdmin ||
      existingAssignments.some((a) => a.role === 'admin') ||
      parseJsonArray(existingRow.permissions, []).includes('admin:full');
    const timestamp = this.now();
    const deleteStatements = [
      // CORE-04：删除成员同 batch 原子吊销全部统一会话、销售会话、OAuth 令牌与授权码
      ...buildRevokeAllUserCredentialsStatements(this.db, {
        userId: id,
        reason: 'member_deleted',
        nowMs: timestamp,
        skipUserTokenVersionBump: true,
        skipSalespersonTokenVersionBump: true,
      }),
      this.db.prepare('DELETE FROM salespersons WHERE user_id = ? OR id = ?').bind(id, id),
      this.db.prepare('DELETE FROM users WHERE id = ? AND COALESCE(is_owner, 0) = 0').bind(id),
      buildPreviousWriteAssertionStatement(this.db),
    ];
    if (targetHasAdmin && actor?.id) {
      deleteStatements.push(buildActorIsActiveGlobalOwnerAssertionStatement(this.db, actor.id));
    }
    if (isActiveGlobalAdmin) {
      deleteStatements.push(buildActiveGlobalAdminInvariantStatement(this.db));
    }
    try {
      await this.db.batch(deleteStatements);
    } catch (err) {
      if (isPreviousWriteAssertionError(err)) {
        const lastAdminBlocked =
          isActiveGlobalAdmin && (await this._countOtherActiveGlobalAdmins(id)) < 1;
        throw new ConflictError(
          lastAdminBlocked
            ? '系统至少需要保留一位启用中的超级管理员'
            : '成员或主理人状态已并发变更，请刷新后重试'
        );
      }
      if (isForeignKeyError(err)) {
        throw new ConflictError('该成员存在关联业务记录，无法直接删除，请改为禁用账户');
      }
      throw err;
    }
    return true;
  }

  async forceLogoutMember(id, { actor, scope, reason = 'admin_force_logout' }) {
    const existingRow = await this.db
      .prepare('SELECT id, permissions, COALESCE(is_owner, 0) AS is_owner FROM users WHERE id = ? LIMIT 1')
      .bind(id)
      .first();
    if (!existingRow) {
      throw new NotFoundError('成员不存在');
    }

    const existingAssignments = (await this._loadAssignmentsByUserIds([id])).get(id) || [];
    const isSelf = Boolean(actor?.id && actor.id === id);
    const existingPermissions = parseJsonArray(existingRow.permissions, []);
    const actorIsOwner = await this._resolveActorIsOwner(actor);
    this._assertDelegatedAdminBoundary({
      actor,
      actorIsOwner,
      scope,
      isSelf,
      targetIsOwner: Boolean(existingRow.is_owner),
      existingAssignments,
      existingPermissions,
    });

    const targetHasAdmin =
      existingAssignments.some((a) => a.role === 'admin') ||
      existingPermissions.includes('admin:full');
    const timestamp = this.now();
    const batchStmts = [
      ...buildRevokeAllUserCredentialsStatements(this.db, {
        userId: id,
        reason,
        nowMs: timestamp,
      }),
      this._buildSalespersonPasswordSentinelStatement(id, timestamp),
    ];
    if (!isSelf) {
      batchStmts.push(buildTargetIsNotOwnerAssertionStatement(this.db, id));
      if (targetHasAdmin && actor?.id) {
        batchStmts.push(buildActorIsActiveGlobalOwnerAssertionStatement(this.db, actor.id));
      }
    }
    try {
      await this.db.batch(batchStmts);
    } catch (err) {
      if (isPreviousWriteAssertionError(err)) {
        throw new ConflictError('目标成员或主理人状态已并发变更，请刷新后重试');
      }
      throw err;
    }
    return true;
  }

  async listMemberSessions(id, { actor, scope }) {
    const existingRow = await this.db
      .prepare('SELECT id, permissions, COALESCE(is_owner, 0) AS is_owner FROM users WHERE id = ? LIMIT 1')
      .bind(id)
      .first();
    if (!existingRow) {
      throw new NotFoundError('成员不存在');
    }

    if (actor?.id !== id) {
      const existingAssignments = (await this._loadAssignmentsByUserIds([id])).get(id) || [];
      const actorIsOwner = await this._resolveActorIsOwner(actor);
      this._assertDelegatedAdminBoundary({
        actor,
        actorIsOwner,
        scope,
        isSelf: false,
        targetIsOwner: Boolean(existingRow.is_owner),
        existingAssignments,
        existingPermissions: parseJsonArray(existingRow.permissions, []),
      });
    }

    return this.sessionRepo.listActiveByUser(id);
  }

  async revokeMemberSession(id, sessionId, { actor, scope }) {
    if (actor?.id !== id) {
      const existingRow = await this.db
        .prepare('SELECT id, permissions, COALESCE(is_owner, 0) AS is_owner FROM users WHERE id = ? LIMIT 1')
        .bind(id)
        .first();
      if (!existingRow) {
        throw new NotFoundError('成员不存在');
      }
      const existingAssignments = (await this._loadAssignmentsByUserIds([id])).get(id) || [];
      const existingPermissions = parseJsonArray(existingRow.permissions, []);
      const actorIsOwner = await this._resolveActorIsOwner(actor);
      this._assertDelegatedAdminBoundary({
        actor,
        actorIsOwner,
        scope,
        isSelf: false,
        targetIsOwner: Boolean(existingRow.is_owner),
        existingAssignments,
        existingPermissions,
      });

      const targetHasAdmin =
        existingAssignments.some((a) => a.role === 'admin') ||
        existingPermissions.includes('admin:full');
      const timestamp = this.now();
      const revokeStmts = [
        this.db
          .prepare(
            `UPDATE user_sessions
             SET revoked_at = ?, revoke_reason = ?
             WHERE id = ?
               AND user_id = ?
               AND revoked_at IS NULL`
          )
          .bind(timestamp, 'admin_revoke_session', sessionId, id),
        buildPreviousWriteAssertionStatement(this.db),
        buildTargetIsNotOwnerAssertionStatement(this.db, id),
      ];
      if (targetHasAdmin && actor?.id) {
        revokeStmts.push(buildActorIsActiveGlobalOwnerAssertionStatement(this.db, actor.id));
      }
      try {
        await this.db.batch(revokeStmts);
        return true;
      } catch (err) {
        if (isPreviousWriteAssertionError(err)) {
          const activeSession = await this.db
            .prepare(
              'SELECT id FROM user_sessions WHERE id = ? AND user_id = ? AND revoked_at IS NULL LIMIT 1'
            )
            .bind(sessionId, id)
            .first();
          if (activeSession) {
            throw new ConflictError('目标成员或主理人状态已并发变更，请刷新后重试');
          }
          throw new NotFoundError('会话不存在或已下线');
        }
        throw err;
      }
    }
    const revoked = await this.sessionRepo.revokeById(sessionId, id, 'admin_revoke_session');
    if (!revoked) {
      throw new NotFoundError('会话不存在或已下线');
    }
    return true;
  }

  /**
   * 显式移交主理人（Owner）：仅当前启用中的全局主理人可调用，须验证当前密码，
   * 在单次 D1 batch 内原子将原主理人降为普通 admin、目标启用中全局 admin 升为主理人，
   * 并以后置 buildActiveGlobalOwnerInvariantStatement 断言全库精确 1 位活跃主理人。
   */
  async transferOwnership(targetUserId, { currentPassword, actor, scope }) {
    if (!actor?.id) {
      throw new ForbiddenError('仅主理人可执行主理人权限移交');
    }
    const actorIsOwner = await this._resolveActorIsOwner(actor);
    if (!actorIsOwner) {
      throw new ForbiddenError('仅主理人可执行主理人权限移交');
    }
    if (actor.id === targetUserId) {
      throw new BadRequestError('不能将主理人权限移交给自己');
    }

    const ownerRow = await this.db
      .prepare('SELECT id, password_hash, is_active, COALESCE(is_owner, 0) AS is_owner FROM users WHERE id = ? LIMIT 1')
      .bind(actor.id)
      .first();
    if (!ownerRow || !ownerRow.is_active || !ownerRow.is_owner) {
      throw new ForbiddenError('仅主理人可执行主理人权限移交');
    }

    let passwordMatched = await verifyPassword(
      String(currentPassword || ''),
      ownerRow.password_hash,
      this.passwordPepper
    );
    if (!passwordMatched && this.legacyPasswordPepper) {
      passwordMatched = await verifyPassword(
        String(currentPassword || ''),
        ownerRow.password_hash,
        this.legacyPasswordPepper
      );
    }
    if (!passwordMatched) {
      throw new BadRequestError('当前主理人密码错误，无法移交主理人权限');
    }

    const targetRow = await this.db
      .prepare('SELECT id, is_active, COALESCE(is_owner, 0) AS is_owner FROM users WHERE id = ? LIMIT 1')
      .bind(targetUserId)
      .first();
    if (!targetRow) {
      throw new NotFoundError('目标成员不存在');
    }
    if (!targetRow.is_active) {
      throw new BadRequestError('仅可将主理人权限移交给启用中的超级管理员');
    }
    const targetAssignments = (await this._loadAssignmentsByUserIds([targetUserId])).get(targetUserId) || [];
    const targetIsGlobalAdmin = targetAssignments.some(
      (a) => a.role === 'admin' && a.scope_type === 'global'
    );
    if (!targetIsGlobalAdmin) {
      throw new BadRequestError('仅可将主理人权限移交给启用中的超级管理员');
    }

    const timestamp = this.now();
    try {
      await this.db.batch([
        this.db
          .prepare(
            `UPDATE users
             SET is_owner = 0, updated_at = ?
             WHERE id = ? AND is_owner = 1 AND is_active = 1`
          )
          .bind(timestamp, actor.id),
        buildPreviousWriteAssertionStatement(this.db),
        this.db
          .prepare(
            `UPDATE users
             SET is_owner = 1, updated_at = ?
             WHERE id = ?
               AND COALESCE(is_owner, 0) = 0
               AND is_active = 1
               AND EXISTS (
                 SELECT 1 FROM user_role_assignments
                 WHERE user_id = ? AND role = 'admin' AND scope_type = 'global'
               )`
          )
          .bind(timestamp, targetUserId, targetUserId),
        buildPreviousWriteAssertionStatement(this.db),
        buildActiveGlobalOwnerInvariantStatement(this.db),
      ]);
    } catch (err) {
      if (isPreviousWriteAssertionError(err) || isUniqueConstraintError(err)) {
        throw new ConflictError('主理人状态或目标账户已并发变更，请刷新后重试');
      }
      throw err;
    }

    return this.getMemberById(targetUserId, { scope, actor });
  }

  /**
   * 成员本人自助改密：校验原密码后，同 batch 递增 token_version、清除 must_change_password、
   * 保留当前设备会话并踢下线其他全部设备。
   */
  async changeOwnPassword(userId, { currentPassword, newPassword, currentSessionId = null }) {
    if (!newPassword || String(newPassword).length < 6) {
      throw new BadRequestError('新密码长度至少为 6 位');
    }
    if (currentPassword === newPassword) {
      throw new BadRequestError('新密码不能与原密码相同');
    }

    const row = await this.db
      .prepare(
        `SELECT id, password_hash, is_active, COALESCE(token_version, 1) AS token_version
         FROM users WHERE id = ? LIMIT 1`
      )
      .bind(userId)
      .first();

    if (!row || !row.is_active) {
      throw new NotFoundError('用户不存在或已被禁用');
    }

    let matched = await verifyPassword(
      String(currentPassword || ''),
      row.password_hash,
      this.passwordPepper
    );
    if (!matched && this.legacyPasswordPepper) {
      matched = await verifyPassword(
        String(currentPassword || ''),
        row.password_hash,
        this.legacyPasswordPepper
      );
    }
    if (!matched) {
      throw new BadRequestError('原密码错误');
    }

    const currentTokenVersion = Number(row.token_version || 1);
    const nextHash = await hashPassword(String(newPassword), this.passwordPepper);
    const nextTokenVersion = currentTokenVersion + 1;
    const timestamp = this.now();

    const statements = [
      this.db
        .prepare(
          `UPDATE users
           SET password_hash = ?,
               must_change_password = 0,
               token_version = ?,
               updated_at = ?
           WHERE id = ?
             AND is_active = 1
             AND COALESCE(token_version, 1) = ?`
        )
        .bind(nextHash, nextTokenVersion, timestamp, userId, currentTokenVersion),
      buildPreviousWriteAssertionStatement(this.db),
    ];

    if (currentSessionId) {
      statements.push(
        this.sessionRepo.buildBumpSessionTokenVersionStatement(
          currentSessionId,
          userId,
          nextTokenVersion,
          timestamp
        )
      );
    }

    statements.push(
      ...buildRevokeAllUserCredentialsStatements(this.db, {
        userId,
        reason: 'self_password_changed',
        nowMs: timestamp,
        excludeSessionId: currentSessionId,
        skipUserTokenVersionBump: true,
      }),
      this._buildSalespersonPasswordSentinelStatement(userId, timestamp)
    );

    try {
      await this.db.batch(statements);
    } catch (err) {
      if (isPreviousWriteAssertionError(err)) {
        throw new ConflictError('账户状态或密码已被并发更新，请重新登录后重试');
      }
      throw err;
    }
    return { tokenVersion: nextTokenVersion };
  }
}
