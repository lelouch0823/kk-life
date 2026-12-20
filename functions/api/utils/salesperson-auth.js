/**
 * 销售端有状态鉴权工具（双令牌会话模型，彻底废弃 URL access_token）
 * @module utils/salesperson-auth
 */

import { MSG } from './messages.js';
import { verifyJWT, extractRequestToken } from './auth.js';

function isMissingOptionalColumnError(err) {
  return /no such (table|column)/i.test(String(err?.message || err || ''));
}

function extractSalespersonJwt(request) {
  const rawAuthHeader = String(request?.headers?.get?.('Authorization') || '').trim();
  // 严格凭据优先级：一旦携带显式 Authorization 头，仅允许按 Bearer 校验，绝不回退读取浏览器 Cookie
  if (rawAuthHeader) {
    if (!rawAuthHeader.startsWith('Bearer ')) {
      throw new Error(MSG.AUTH.JWT_INVALID);
    }
    const bearer = rawAuthHeader
      .slice(7)
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .trim();
    if (!bearer) {
      throw new Error(MSG.AUTH.JWT_INVALID);
    }
    return bearer;
  }

  const rawApiKey = String(request?.headers?.get?.('X-API-Key') || '').trim();
  if (rawApiKey) {
    // 封堵携带伪造 X-API-Key 绕过 CSRF 后回退消费 sales_token Cookie
    throw new Error(MSG.AUTH.INVALID_TOKEN || MSG.AUTH.JWT_INVALID);
  }

  return extractRequestToken(request, {
    cookieName: 'sales_token',
    preferBearer: false,
    includeBearer: false,
  });
}

async function querySalespersonSessionRow(db, sessionId, salespersonId) {
  const primarySql = `SELECT
       sp.id,
       sp.name,
       sp.store,
       sp.store_id,
       sp.user_id,
       sp.phone,
       sp.is_active,
       COALESCE(sp.token_version, 1) AS token_version,
       ss.id AS session_id,
       ss.family_id AS session_family_id,
       ss.revoked_at AS session_revoked_at,
       ss.rotated_at AS session_rotated_at,
       ss.expires_at AS session_expires_at
     FROM salespersons sp
     LEFT JOIN sales_sessions ss
       ON ss.id = ?
      AND ss.salesperson_id = sp.id
     WHERE sp.id = ?
     LIMIT 1`;

  const legacySql = `SELECT
       sp.id,
       sp.name,
       sp.store,
       sp.phone,
       sp.is_active,
       COALESCE(sp.token_version, 1) AS token_version,
       ss.id AS session_id,
       ss.family_id AS session_family_id,
       ss.revoked_at AS session_revoked_at,
       ss.rotated_at AS session_rotated_at,
       ss.expires_at AS session_expires_at
     FROM salespersons sp
     LEFT JOIN sales_sessions ss
       ON ss.id = ?
      AND ss.salesperson_id = sp.id
     WHERE sp.id = ?
     LIMIT 1`;

  try {
    return await db.prepare(primarySql).bind(sessionId, salespersonId).first();
  } catch (err) {
    if (!isMissingOptionalColumnError(err)) throw err;
    return db.prepare(legacySql).bind(sessionId, salespersonId).first();
  }
}

/**
 * 验证销售端短效 Access JWT 与服务端活跃会话，返回销售员上下文
 * @param {Request} request - HTTP 请求对象
 * @param {Object} env - Cloudflare 环境绑定
 * @returns {Promise<Object>} 销售人员信息（含 sessionId）
 * @throws {Error} 鉴权失败时抛出错误
 */
export async function authenticateSalesperson(request, env) {
  const jwt = extractSalespersonJwt(request);

  if (!jwt) {
    throw new Error(MSG.AUTH.REQUIRED);
  }

  const payload = await verifyJWT(jwt, env);
  if (payload.type !== 'salesperson') {
    throw new Error(MSG.AUTH.FORBIDDEN);
  }

  if (!payload.sid) {
    // 强制淘汰无 sid 的旧无状态 7 天 JWT
    throw new Error(MSG.AUTH.EXPIRED);
  }

  const tokenVersion = Number(payload.ver ?? 0);
  if (!Number.isInteger(tokenVersion) || tokenVersion < 1) {
    throw new Error(MSG.AUTH.EXPIRED);
  }

  const currentTime = Date.now();
  const row = await querySalespersonSessionRow(env.DB, payload.sid, payload.id);

  if (!row) {
    throw new Error(MSG.SALESPERSON.NOT_FOUND);
  }

  if (!row.is_active) {
    throw new Error(MSG.SALESPERSON.DISABLED);
  }

  // 若该销售员已关联统一 users 表，同步核验统一账户未停用且未处于强制改密状态
  if (row.user_id) {
    try {
      const linkedUser = await env.DB.prepare(
        'SELECT is_active, must_change_password FROM users WHERE id = ? LIMIT 1'
      )
        .bind(row.user_id)
        .first();
      if (linkedUser) {
        if (!linkedUser.is_active) {
          throw new Error(MSG.SALESPERSON.DISABLED);
        }
        if (linkedUser.must_change_password) {
          throw new Error(MSG.AUTH.FORBIDDEN);
        }
      }
    } catch (err) {
      if (
        err?.message === MSG.SALESPERSON.DISABLED ||
        err?.message === MSG.AUTH.FORBIDDEN
      ) {
        throw err;
      }
      if (!isMissingOptionalColumnError(err)) {
        throw err;
      }
    }
  }

  if (Number(row.token_version || 1) !== tokenVersion) {
    throw new Error(MSG.AUTH.EXPIRED);
  }

  if (
    !row.session_id ||
    row.session_revoked_at !== null ||
    row.session_rotated_at !== null ||
    Number(row.session_expires_at || 0) <= currentTime
  ) {
    throw new Error(MSG.AUTH.EXPIRED);
  }

  return {
    id: row.id,
    name: row.name,
    store: row.store,
    storeId: row.store_id || null,
    phone: row.phone,
    is_active: row.is_active,
    token_version: Number(row.token_version || 1),
    sessionId: row.session_id,
    sessionFamilyId: row.session_family_id,
  };
}
