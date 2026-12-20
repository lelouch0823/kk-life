/**
 * OPA 单一真源角色-作用域校验器（从 `policy/metadata.json` 编译产物 `POLICY_METADATA` 派生）
 * ==================================================================================
 *
 * 消除 Schema、`data-scope.js`、`MemberService` 与 `v1/users.js` 之间的角色作用域硬编码漂移，
 * 确保任意在 `policy/metadata.json` 中声明 `scope: "store"` 的角色（如 `store_manager` / `sales`）
 * 缺失合法门店 ID（`storeId`）或企图设为 `global` / `*` 时一律 400 Fail-Closed 拒绝。
 *
 * @module lib/authz/role-scope
 */

import { POLICY_METADATA } from './generated/policy-artifact.js';

const POLICY_ROLE_ENTRIES = Object.entries(POLICY_METADATA?.roles || {});

/**
 * 全部合法 OPA 角色名列表（派生自 `policy/metadata.json`）
 * @type {readonly string[]}
 */
export const POLICY_ROLES = Object.freeze(POLICY_ROLE_ENTRIES.map(([role]) => role));

/**
 * 全部合法 OPA 角色集合
 * @type {Set<string>}
 */
export const POLICY_ROLE_SET = new Set(POLICY_ROLES);

/**
 * 强制门店作用域角色集合（`roles[r].scope === 'store'`，如 `store_manager` / `sales`）
 * @type {Set<string>}
 */
export const STORE_SCOPED_ROLES = new Set(
  POLICY_ROLE_ENTRIES.filter(([, def]) => def?.scope === 'store').map(([role]) => role)
);

/**
 * 全局作用域角色集合（`roles[r].scope === 'global'`）
 * @type {Set<string>}
 */
export const GLOBAL_SCOPED_ROLES = new Set(
  POLICY_ROLE_ENTRIES.filter(([, def]) => def?.scope === 'global').map(([role]) => role)
);

/**
 * 查询角色在 `policy/metadata.json` 中声明的强制作用域（'store' | 'global' | null）
 * @param {string} role
 * @returns {'store'|'global'|null}
 */
export function getRoleRequiredScope(role) {
  const normalized = String(role || '').trim();
  const def = POLICY_METADATA?.roles?.[normalized];
  if (!def || typeof def !== 'object') return null;
  if (def.scope === 'store') return 'store';
  if (def.scope === 'global') return 'global';
  return null;
}

export function isStoreScopedRole(role) {
  return STORE_SCOPED_ROLES.has(String(role || '').trim());
}

export function isGlobalScopedRole(role) {
  return GLOBAL_SCOPED_ROLES.has(String(role || '').trim());
}

export function isValidStoreScopeId(storeId) {
  const normalized = String(storeId ?? '').trim();
  return Boolean(normalized && normalized !== '*');
}

/**
 * 按 OPA `policy/metadata.json` 校验并规范化单条角色授权记录。
 *
 * @param {Object} item
 * @param {{ fallbackStoreId?: string|null, deferMissingStore?: boolean }} [options]
 *   - `deferMissingStore` 仅用于局部 PATCH Schema（省略 `primaryStoreId` 且未显式声明非法 scope）时放行至 Service 层结合库内存量 `primary_store_id` 再次严格校验；
 *     所有 Service 层写入路径必须保持默认值 `false`（Fail-Closed）。
 * @returns {{ ok: true, deferred?: boolean, assignment: { role: string, scope_type: 'global'|'store', scope_id: string } } | { ok: false, error: string }}
 */
export function validateAndNormalizeRoleAssignment(
  item,
  { fallbackStoreId = null, deferMissingStore = false } = {}
) {
  const role = String(item?.role || '').trim();
  const requiredScope = getRoleRequiredScope(role);
  if (!requiredScope) {
    return { ok: false, error: `不支持的角色类型: ${role || '(empty)'}` };
  }

  const rawScopeType = item?.scopeType ?? item?.scope_type;
  const rawScopeId = item?.scopeId ?? item?.scope_id;
  const trimmedScopeId = String(rawScopeId ?? '').trim();
  const trimmedFallbackStoreId = String(fallbackStoreId ?? '').trim();

  if (requiredScope === 'store') {
    if (rawScopeType === 'global') {
      return {
        ok: false,
        error: `门店作用域角色（${role}）必须绑定合法门店（storeId），禁止设为 global`,
      };
    }
    if (trimmedScopeId === '*') {
      return {
        ok: false,
        error: `门店作用域角色（${role}）必须绑定具体门店（storeId），禁止使用通配符 "*"`,
      };
    }
    const resolvedStoreId = isValidStoreScopeId(trimmedScopeId)
      ? trimmedScopeId
      : isValidStoreScopeId(trimmedFallbackStoreId)
        ? trimmedFallbackStoreId
        : '';
    if (!resolvedStoreId) {
      if (deferMissingStore) {
        return {
          ok: true,
          deferred: true,
          assignment: {
            role,
            scope_type: 'store',
            scope_id: '',
          },
        };
      }
      return {
        ok: false,
        error: `门店作用域角色（${role}）必须绑定具体门店（storeId）`,
      };
    }
    return {
      ok: true,
      assignment: {
        role,
        scope_type: 'store',
        scope_id: resolvedStoreId,
      },
    };
  }

  return {
    ok: true,
    assignment: {
      role,
      scope_type: 'global',
      scope_id: '*',
    },
  };
}

/**
 * 批量校验并去重规范化角色授权数组（Fail-Closed）。
 *
 * @param {Array<Object>} rawAssignments
 * @param {{ fallbackStoreId?: string|null }} [options]
 * @returns {{ ok: true, assignments: Array<{ role: string, scope_type: 'global'|'store', scope_id: string }> } | { ok: false, error: string, index: number }}
 */
export function validateRoleAssignments(rawAssignments = [], { fallbackStoreId = null } = {}) {
  if (!Array.isArray(rawAssignments) || rawAssignments.length === 0) {
    return { ok: false, error: '至少需要为成员分配一个角色', index: -1 };
  }

  const deduped = new Map();
  for (let index = 0; index < rawAssignments.length; index += 1) {
    const check = validateAndNormalizeRoleAssignment(rawAssignments[index], { fallbackStoreId });
    if (!check.ok) {
      return { ok: false, error: check.error, index };
    }
    const { role, scope_type, scope_id } = check.assignment;
    deduped.set(`${role}:${scope_type}:${scope_id}`, check.assignment);
  }

  return { ok: true, assignments: [...deduped.values()] };
}
