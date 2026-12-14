/**
 * 系统主理人（Owner）实时查库守卫（全仓单一真源）
 * ================================================
 *
 * 严格实时核验 D1 `users.is_owner = 1` 且处于启用态并持有全局 `admin` 授权，
 * 杜绝主理人移交后的 JWT 过期窗口残留越权。
 *
 * @module lib/hono/_shared/owner-guard
 */
import { isRemoteProtectedEnv } from '../../../api/utils/secret-guard.js';
import { ForbiddenError } from '../errors.js';

function isMissingOwnerSchemaError(err) {
  return /no such (table|column)/i.test(String(err?.message || err || ''));
}

/**
 * 实时核验操作者是否为当前启用中的全局主理人（Owner）。
 *
 * @param {Object} envOrDb - Worker env 对象或 D1Database 实例
 * @param {Object|null} actor - 当前认证主体
 * @returns {Promise<boolean>}
 */
export async function resolveActorIsOwner(envOrDb, actor) {
  if (!actor || typeof actor !== 'object') return false;
  // 机器凭据（API Key）与历史销售令牌绝不可拥有系统主理人权限
  if (actor.type === 'api_key' || actor.type === 'salesperson') {
    return false;
  }

  const db = envOrDb && typeof envOrDb.prepare === 'function' ? envOrDb : envOrDb?.DB;
  const env = envOrDb && typeof envOrDb.prepare === 'function' ? {} : envOrDb || {};
  const remoteProtected = isRemoteProtectedEnv(env);

  // 远端受保护环境（production / preview）强制要求统一 user 主体且必须实时命中 D1（缺 DB 一律 fail-closed）
  if (remoteProtected) {
    if (actor.type !== 'user' || !db || typeof db.prepare !== 'function' || !actor.id) {
      return false;
    }
  }

  if (db && typeof db.prepare === 'function' && actor.id) {
    try {
      const row = await db
        .prepare(
          `SELECT COALESCE(u.is_owner, 0) AS is_owner,
                  COALESCE(u.is_active, 1) AS is_active,
                  EXISTS (
                    SELECT 1
                    FROM user_role_assignments ura
                    WHERE ura.user_id = u.id
                      AND ura.role = 'admin'
                      AND ura.scope_type = 'global'
                  ) AS has_global_admin
           FROM users u
           WHERE u.id = ?
           LIMIT 1`
        )
        .bind(actor.id)
        .first();
      if (row) {
        return Boolean(
          Number(row.is_owner) === 1 &&
            Number(row.is_active) === 1 &&
            Number(row.has_global_admin) === 1
        );
      }
      return false;
    } catch (err) {
      if (!remoteProtected && isMissingOwnerSchemaError(err)) {
        return Boolean(actor.isOwner === true || actor.is_owner === 1 || actor.is_owner === true);
      }
      if (remoteProtected) return false;
      throw err;
    }
  }

  // 无 DB 绑定的本地轻量单测环境：仅接受显式标注 isOwner === true 的人类管理员测试夹具
  return Boolean(actor.isOwner === true || actor.is_owner === 1 || actor.is_owner === true);
}

/**
 * 断言操作者为当前系统主理人（Owner），否则抛出 403 ForbiddenError。
 *
 * @param {Object} envOrDb
 * @param {Object|null} actor
 * @param {string} [message]
 */
export async function assertActorIsOwner(envOrDb, actor, message = '仅系统主理人可执行该高危操作') {
  const ok = await resolveActorIsOwner(envOrDb, actor);
  if (!ok) {
    throw new ForbiddenError(message);
  }
}
