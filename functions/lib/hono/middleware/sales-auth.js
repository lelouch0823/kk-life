import { MSG } from '../../../_shared/utils.js';
import { authenticateSalesperson } from '../../../api/utils/salesperson-auth.js';
import { checkPermission } from './auth.js';
import { csrfOriginGuardMiddleware } from './csrf.js';
import { deriveUserCapabilities, resolveDataScope } from '../_shared/data-scope.js';

export { csrfOriginGuardMiddleware as salesOriginGuardMiddleware };

const resolveAuthStatus = (message) => {
  if (message === MSG.SALESPERSON.NOT_FOUND) return 401;
  if (message === MSG.SALESPERSON.DISABLED || message === MSG.AUTH.FORBIDDEN) return 403;
  if (
    message === MSG.AUTH.REQUIRED ||
    message === MSG.AUTH.EXPIRED ||
    message === MSG.AUTH.JWT_REQUIRED ||
    message === MSG.AUTH.JWT_SECRET_MISSING ||
    message === MSG.AUTH.JWT_INVALID ||
    message === MSG.AUTH.JWT_EXPIRED ||
    (typeof message === 'string' && message.startsWith(`${MSG.AUTH.JWT_FAILED}:`))
  ) {
    return 401;
  }
  return null;
};

async function ensureSalespersonAnchorForUnifiedUser(db, user) {
  const existing = await db
    .prepare(
      `SELECT id, name, store, phone, is_active, COALESCE(token_version, 1) AS token_version, store_id
       FROM salespersons
       WHERE user_id = ? OR id = ?
       LIMIT 1`
    )
    .bind(user.id, user.id)
    .first();

  if (existing) {
    return {
      id: existing.id,
      userId: user.id,
      name: user.name || existing.name,
      store: user.store || existing.store || null,
      storeId: user.primaryStoreId || existing.store_id || null,
      phone: user.phone || existing.phone || null,
      is_active: 1,
      token_version: Number(user.tokenVersion || user.tv || existing.token_version || 1),
      sessionId: user.sessionId || user.sid || null,
      isUnifiedUser: true,
    };
  }

  // 全局超管/多角色用户切入销售端时，若尚未有 salespersons 外键锚点行，惰性补齐（支持下单 FK）。
  // 若为环境变量 Root Admin（不在 users 表），须将 user_id 置为 NULL，避免触发 salespersons.user_id 外键约束失败。
  const nowMs = Date.now();
  let linkedUserId = null;
  try {
    const userRow = await db
      .prepare('SELECT id FROM users WHERE id = ? LIMIT 1')
      .bind(user.id)
      .first();
    if (userRow?.id) {
      linkedUserId = userRow.id;
    }
  } catch (err) {
    if (!/no such (table|column)/i.test(String(err?.message || ''))) {
      throw err;
    }
  }

  try {
    await db
      .prepare(
        `INSERT OR IGNORE INTO salespersons (
           id, name, store, phone, access_token, password_hash, plain_password,
           is_active, token_version, user_id, store_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, '__delegated_to_users__', NULL, 1, 1, ?, ?, ?, ?)`
      )
      .bind(
        user.id,
        user.name || user.username || 'Sales',
        user.store || null,
        user.phone || null,
        user.id,
        linkedUserId,
        user.primaryStoreId || null,
        nowMs,
        nowMs
      )
      .run();
  } catch (err) {
    if (!/no such (table|column)/i.test(String(err?.message || ''))) {
      console.error('[sales-auth] Failed to ensure salesperson anchor:', err?.message || err);
      throw err;
    }
  }

  return {
    id: user.id,
    userId: user.id,
    name: user.name || user.username || 'Sales',
    store: user.store || null,
    storeId: user.primaryStoreId || null,
    phone: user.phone || null,
    is_active: 1,
    token_version: Number(user.tokenVersion || user.tv || 1),
    sessionId: user.sessionId || user.sid || null,
    isUnifiedUser: true,
  };
}

/**
 * 销售端有状态会话鉴权中间件（SOTA v3.0 统一身份 + 历史 sales_token 平滑兼容）
 *
 * 1. 若前置 authMiddleware 已解析出统一身份（type === 'user' / 'admin'），经 OPA 校验 portal:sales 后直接派生 salesperson 上下文；
 * 2. 否则兼容历史独立 sales_token（type === 'salesperson'）路径，确保存量单测与平滑迁移无回归。
 */
export const salesAuthMiddleware = async (c, next) => {
  const unifiedUser = c.get('user');
  if (unifiedUser && (unifiedUser.type === 'user' || unifiedUser.type === 'admin')) {
    const allowed = await checkPermission(c, unifiedUser, 'portal:sales');
    if (!allowed) {
      return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
    }

    const cap = deriveUserCapabilities(unifiedUser);
    const salesperson = c.env?.DB
      ? await ensureSalespersonAnchorForUnifiedUser(c.env.DB, unifiedUser)
      : {
          id: unifiedUser.id,
          userId: unifiedUser.id,
          name: unifiedUser.name || unifiedUser.username || 'Sales',
          store: unifiedUser.store || null,
          storeId: unifiedUser.primaryStoreId || null,
          phone: unifiedUser.phone || null,
          is_active: 1,
          token_version: Number(unifiedUser.tokenVersion || unifiedUser.tv || 1),
          sessionId: unifiedUser.sessionId || unifiedUser.sid || null,
          isUnifiedUser: true,
        };

    salesperson.salesStoreIds = cap.salesStoreIds;
    salesperson.canAccessAdmin = cap.canAccessAdmin;
    salesperson.isGlobalSales = Boolean(cap.isGlobalAdmin || cap.isGlobalManager);
    const derivedStoreMap = new Map();
    if (Array.isArray(unifiedUser.assignments)) {
      for (const a of unifiedUser.assignments) {
        if (a?.role === 'sales' && a?.scope_type === 'store' && a?.scope_id) {
          derivedStoreMap.set(a.scope_id, {
            id: a.scope_id,
            name: a.storeName || a.store_name || a.scope_id,
            code: a.storeCode || a.store_code || '',
          });
        }
      }
    }
    if (Array.isArray(unifiedUser.salesStores)) {
      for (const s of unifiedUser.salesStores) {
        if (s?.id && !derivedStoreMap.has(s.id)) {
          derivedStoreMap.set(s.id, {
            id: s.id,
            name: s.name || s.id,
            code: s.code || '',
          });
        }
      }
    }
    salesperson.salesStores = Array.from(derivedStoreMap.values());
    c.set('salesperson', salesperson);
    c.set('dataScope', unifiedUser.dataScope || resolveDataScope(unifiedUser));
    await next();
    return;
  }

  let salesperson = null;
  try {
    salesperson = await authenticateSalesperson(c.req.raw, c.env);
  } catch (err) {
    const errorMessage =
      typeof err?.message === 'string' && err.message ? err.message : MSG.AUTH.EXPIRED;
    const status = resolveAuthStatus(errorMessage);
    if (status) {
      return c.json({ success: false, error: errorMessage }, status);
    }
    console.error('salesAuthMiddleware unexpected error');
    return c.json({ success: false, error: MSG.COMMON.OP_FAILED }, 500);
  }

  c.set('salesperson', salesperson);
  await next();
};
