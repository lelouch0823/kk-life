import { MSG } from '../../../../../_shared/utils.js';
import { BadRequestError, ForbiddenError } from '../../../errors.js';
import { checkPermission } from '../../../middleware/auth.js';
import {
  assertStoreInScope,
  buildNoneDataScope,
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
 * 获取当前请求的数据作用域；缺失有效 dataScope/user 上下文时严格 Fail-Closed 返回 mode='none'。
 */
export function getRequestDataScope(c) {
  const existing = typeof c?.get === 'function' ? c.get('dataScope') : null;
  if (existing) return existing;
  const user = typeof c?.get === 'function' ? c.get('user') : null;
  if (
    user &&
    (user.role || user.type || Array.isArray(user.assignments) || Array.isArray(user.permissions))
  ) {
    return resolveDataScope(user);
  }
  return buildNoneDataScope();
}

export function resolveRequestStoreFilter(c, requestedStoreId = null) {
  const scope = getRequestDataScope(c);
  return resolveEffectiveStoreFilter(scope, requestedStoreId);
}

export function assertOrderInRequestScope(c, order) {
  const scope = getRequestDataScope(c);
  if (scope.mode === 'global') return;
  assertStoreInScope(scope, order?.storeId || order?.store_id, '无权访问其他门店的订单');
}

/**
 * 校验目标销售员归属门店是否在当前请求的门店作用域内（防止店长冒用他店销售员建单）
 */
export async function assertSalespersonInRequestScope(c, salespersonId) {
  const scope = getRequestDataScope(c);
  if (scope.mode === 'global') return null;
  if (scope.mode === 'none') {
    throw new ForbiddenError('无权为其他门店创建或调整订单');
  }
  if (!salespersonId || !c.env?.DB) {
    throw new ForbiddenError('无权在当前门店作用域下指定该销售人员');
  }
  const sp = await c.env.DB.prepare(
    `SELECT sp.id, sp.user_id, COALESCE(sp.store_id, u.primary_store_id) AS store_id
     FROM salespersons sp
     LEFT JOIN users u ON u.id = sp.user_id
     WHERE sp.id = ?
     LIMIT 1`
  )
    .bind(salespersonId)
    .first();
  if (!sp) {
    throw new ForbiddenError('所选销售人员未归属当前管辖门店');
  }
  const allowedStores = new Set(scope.storeIds || []);
  if (sp.store_id && allowedStores.has(sp.store_id)) {
    return sp.store_id;
  }
  if (sp.user_id && allowedStores.size > 0) {
    const scopedJson = JSON.stringify([...allowedStores]);
    const hit = await c.env.DB.prepare(
      `SELECT scope_id FROM user_role_assignments
       WHERE user_id = ? AND role = 'sales' AND scope_type = 'store'
         AND scope_id IN (SELECT value FROM json_each(?))
       ORDER BY created_at ASC, id ASC
       LIMIT 1`
    )
      .bind(sp.user_id, scopedJson)
      .first()
      .catch(() => null);
    if (hit?.scope_id) return hit.scope_id;
  }
  throw new ForbiddenError('无权为其他门店的销售人员创建或调整订单');
}
