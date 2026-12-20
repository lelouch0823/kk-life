import { POLICY_METADATA } from './generated/policy-artifact.js';
import { evaluateDecisionWithOpa } from './opa-engine.js';
export {
  POLICY_ROLES,
  POLICY_ROLE_SET,
  STORE_SCOPED_ROLES,
  GLOBAL_SCOPED_ROLES,
  getRoleRequiredScope,
  isStoreScopedRole,
  isGlobalScopedRole,
  isValidStoreScopeId,
  validateAndNormalizeRoleAssignment,
  validateRoleAssignments,
} from './role-scope.js';

const POLICY_ACTIONS = Array.isArray(POLICY_METADATA?.actions)
  ? POLICY_METADATA.actions.filter((action) => typeof action === 'string' && action)
  : [];
const POLICY_ACTION_SET = new Set(POLICY_ACTIONS);

export function getPolicyMetadata() {
  return POLICY_METADATA;
}

export function getPolicyActions() {
  return [...POLICY_ACTIONS];
}

export function findUnknownPolicyActions(actions = []) {
  if (!Array.isArray(actions)) return [];
  return [...new Set(actions.filter((action) => !POLICY_ACTION_SET.has(action)))];
}

export function buildAuthzInput({
  user,
  permission,
  path = null,
  method = null,
  resource = null,
}) {
  const assignmentsLoaded = Array.isArray(user?.assignments);
  const scopeType = user?.scopeType ?? user?.scope_type ?? null;
  const scopeId = user?.scopeId ?? user?.scope_id ?? null;

  const subject = {
    id: user?.id ?? null,
    type: user?.type ?? null,
    role: user?.role ?? (user?.type === 'admin' ? 'admin' : null),
    permissions: Array.isArray(user?.permissions) ? user.permissions : [],
    assignments_loaded: assignmentsLoaded,
  };
  if (assignmentsLoaded) {
    subject.assignments = user.assignments
      .filter((a) => a && typeof a === 'object')
      .map((a) => ({
        role: a.role,
        scope_type: a.scope_type ?? a.scopeType,
        scope_id: a.scope_id ?? a.scopeId,
      }));
  }
  if (scopeType) {
    subject.scope_type = scopeType;
  }
  if (scopeId) {
    subject.scope_id = scopeId;
  }

  const resolvedStoreId = resource?.store_id ?? resource?.storeId ?? null;
  const resolvedTargetRoles = resource?.target_roles ?? resource?.targetRoles ?? null;
  const normalizedResource = {
    type: resource?.type || 'api_route',
    path: path || null,
    ...(resolvedStoreId ? { store_id: resolvedStoreId } : {}),
    ...(Array.isArray(resolvedTargetRoles) ? { target_roles: resolvedTargetRoles } : {}),
  };

  return {
    subject,
    action: permission,
    resource: normalizedResource,
    context: {
      method: method || null,
    },
  };
}

export async function evaluateUserPermission({
  user,
  permission,
  path = null,
  method = null,
  resource = null,
}) {
  const input = buildAuthzInput({
    user,
    permission,
    path,
    method,
    resource,
  });
  return evaluatePermission({ input });
}

export async function evaluateScopedPermission({
  user,
  permission,
  storeId = null,
  targetRoles = null,
  resourceType = 'api_route',
  path = null,
  method = null,
}) {
  return evaluateUserPermission({
    user,
    permission,
    path,
    method,
    resource: {
      type: resourceType,
      ...(storeId ? { store_id: storeId } : {}),
      ...(Array.isArray(targetRoles) ? { target_roles: targetRoles } : {}),
    },
  });
}

export async function evaluateActionPermission({ user, permission, resource = null }) {
  return evaluateUserPermission({
    user,
    permission,
    path: null,
    method: null,
    resource,
  });
}

export async function evaluatePermission({ input = {} } = {}) {
  try {
    const decision = await evaluateDecisionWithOpa(input);
    return Boolean(decision.allow);
  } catch (err) {
    console.error('[authz] opa evaluation failed, fail-closed:', err);
    return false;
  }
}
