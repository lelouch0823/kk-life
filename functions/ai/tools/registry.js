/**
 * AI 工具统一注册表（单一真源）
 * - 一处定义 { name, description, parameters, argSchema, permission, globalOnly, execute } 四处生效：
 *   AI_TOOLS（OpenAI Function Schema）、AI_TOOL_PERMISSIONS、TOOL_ARG_SCHEMAS、ContentGate 已知工具名
 * - 支持单权限 permission、多权限任一放行 anyOfPermissions 与角色白名单 allowedRoles
 * @module ai/tools/registry
 */
import { evaluateActionPermission } from '../../lib/authz/index.js';
import { normalizeUserAssignments, resolveActionScope } from '../../lib/hono/_shared/data-scope.js';
import { statsTools } from './stats.js';
import { ordersTools } from './orders.js';
import { productsTools } from './products.js';
import { inventoryTools } from './inventory.js';
import { customersTools } from './customers.js';
import { storesTools } from './stores.js';
import { workspaceTools } from './workspace.js';
import { proposeTools } from './propose.js';

const ALL_DEFINITIONS = [
  ...statsTools,
  ...ordersTools,
  ...productsTools,
  ...inventoryTools,
  ...customersTools,
  ...storesTools,
  ...workspaceTools,
  ...proposeTools,
];

const DEFINITION_MAP = new Map();
for (const def of ALL_DEFINITIONS) {
  if (!def?.name || typeof def.execute !== 'function' || !def.argSchema) {
    throw new Error(`Invalid AI tool definition: ${def?.name || 'unknown'}`);
  }
  if (DEFINITION_MAP.has(def.name)) {
    throw new Error(`Duplicate AI tool definition: ${def.name}`);
  }
  DEFINITION_MAP.set(def.name, Object.freeze({ ...def }));
}

export const TOOL_DEFINITIONS = Object.freeze([...DEFINITION_MAP.values()]);

export function getToolDefinition(name) {
  return DEFINITION_MAP.get(String(name || '').trim()) || null;
}

/**
 * OpenAI Function Calling 工具 Schema（从注册表自动派生）
 */
export const AI_TOOLS = Object.freeze(
  TOOL_DEFINITIONS.map((def) => ({
    type: 'function',
    function: {
      name: def.name,
      description: def.description,
      parameters: def.parameters || { type: 'object', properties: {} },
    },
  }))
);

/**
 * 工具权限映射（从注册表自动派生；多权限工具值为权限数组）
 */
export const AI_TOOL_PERMISSIONS = Object.freeze(
  Object.fromEntries(
    TOOL_DEFINITIONS.map((def) => [
      def.name,
      def.permission || (Array.isArray(def.anyOfPermissions) ? [...def.anyOfPermissions] : null),
    ])
  )
);

/**
 * 工具参数 Zod Schema 映射（从注册表自动派生）
 */
export const TOOL_ARG_SCHEMAS = Object.freeze(
  Object.fromEntries(TOOL_DEFINITIONS.map((def) => [def.name, def.argSchema]))
);

/**
 * 全局专用工具集合（scope.mode === 'stores' 时拒绝执行）
 */
export const GLOBAL_ONLY_AI_TOOLS = new Set(
  TOOL_DEFINITIONS.filter((def) => def.globalOnly).map((def) => def.name)
);

export function getToolRequiredPermission(name) {
  const def = getToolDefinition(name);
  return def?.permission || null;
}

function matchesAllowedRoles(user, allowedRoles) {
  if (!Array.isArray(allowedRoles) || allowedRoles.length === 0) return true;
  if (Array.isArray(user?.permissions) && user.permissions.includes('admin:full')) return true;
  const roles = new Set(normalizeUserAssignments(user).map((a) => a.role));
  if (user?.role) roles.add(String(user.role));
  if (user?.type === 'admin') roles.add('admin');
  return allowedRoles.some((role) => roles.has(role));
}

async function hasPermissionWithScope(user, permission, globalOnly) {
  const ok = await evaluateActionPermission({ user, permission });
  if (!ok) return false;
  const scope = resolveActionScope(user, permission);
  if (!scope || scope.mode === 'none') return false;
  if (globalOnly && scope.mode === 'stores') return false;
  return true;
}

/**
 * 工具级准入统一判定（filterAIToolsForUser 与 executeAITool 共用同一真源）
 */
export async function checkToolAccess(defOrName, user) {
  const def = typeof defOrName === 'string' ? getToolDefinition(defOrName) : defOrName;
  if (!def || !user || typeof user !== 'object') return false;
  if (!matchesAllowedRoles(user, def.allowedRoles)) return false;
  if (typeof def.canAccess === 'function') {
    try {
      if (!(await def.canAccess(user))) return false;
    } catch {
      return false;
    }
  }

  let primaryOk = false;
  if (Array.isArray(def.anyOfPermissions) && def.anyOfPermissions.length > 0) {
    const checks = await Promise.all(
      def.anyOfPermissions.map((perm) => hasPermissionWithScope(user, perm, def.globalOnly))
    );
    primaryOk = checks.some(Boolean);
  } else {
    if (!def.permission) return false;
    primaryOk = await hasPermissionWithScope(user, def.permission, def.globalOnly);
  }
  if (!primaryOk) return false;

  if (Array.isArray(def.extraPermissions) && def.extraPermissions.length > 0) {
    for (const extraPerm of def.extraPermissions) {
      if (!(await hasPermissionWithScope(user, extraPerm, false))) return false;
    }
  }
  return true;
}

/**
 * 为已通过准入的工具解析网关动作级数据作用域（Fail-Closed）
 */
export async function resolveToolGatewayScope(def, user) {
  if (def?.permission) {
    return resolveActionScope(user, def.permission);
  }
  if (Array.isArray(def?.anyOfPermissions)) {
    for (const perm of def.anyOfPermissions) {
      const ok = await evaluateActionPermission({ user, permission: perm });
      if (!ok) continue;
      const scope = resolveActionScope(user, perm);
      if (scope && scope.mode !== 'none') return scope;
    }
  }
  return null;
}
