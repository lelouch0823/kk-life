import { MSG } from '../../../../../_shared/utils.js';
import { BadRequestError, ForbiddenError } from '../../../errors.js';
import { checkPermission } from '../../../middleware/auth.js';
import {
  assertStoreInScope,
  resolveDataScope,
  resolveEffectiveStoreFilter,
} from '../../../_shared/data-scope.js';

export async function assertAdminFull(c, user) {
  const allowed = await checkPermission(c, user, 'admin:full');
  if (!allowed) {
    throw new ForbiddenError(MSG.AUTH.PERMISSION_DENIED);
  }
}

export async function assertForceStatusTransitionAllowed(c, user, reason) {
  await assertAdminFull(c, user);
  if (!String(reason || '').trim()) {
    throw new BadRequestError('Reason is required for forced status transition');
  }
}

/**
 * 获取当前请求的数据作用域；在绕过 authMiddleware 的孤立单测中回退为全局作用域。
 */
export function getRequestDataScope(c) {
  const existing = c.get('dataScope');
  if (existing) return existing;
  const user = c.get('user');
  if (user) return resolveDataScope(user);
  return {
    mode: 'global',
    storeIds: null,
    canViewCost: true,
    isGlobalAdmin: true,
    isGlobalManager: false,
    isStoreManager: false,
    salesStoreIds: [],
  };
}

export function resolveRequestStoreFilter(c, requestedStoreId = null) {
  const scope = getRequestDataScope(c);
  return resolveEffectiveStoreFilter(scope, requestedStoreId);
}

export function assertOrderInRequestScope(c, order) {
  const scope = getRequestDataScope(c);
  if (scope.mode === 'stores') {
    assertStoreInScope(scope, order?.storeId || order?.store_id, '无权访问其他门店的订单');
  }
}
