import {
  generateId,
  hashPassword,
  verifyPassword,
  performDummyPasswordVerify,
  passwordHashNeedsMigration,
  now,
} from '../api/utils/id.js';
import { MSG } from '../api/utils/messages.js';
import { timingSafeCompare } from '../api/utils/crypto.js';
import { assertProductionSecret } from '../api/utils/secret-guard.js';
import { parseJsonArray } from '../api/utils/json.js';
import { generateJWT } from '../api/utils/auth.js';
import { ForbiddenError, UnauthorizedError } from '../lib/hono/errors.js';
import {
  deriveUserCapabilities,
  resolveDataScope,
} from '../lib/hono/_shared/data-scope.js';
import {
  UserSessionRepository,
  generateUserRefreshToken,
  hashUserRefreshToken,
} from '../repositories/UserSessionRepository.js';
import { hashSalesRefreshToken } from '../repositories/SalesSessionRepository.js';

export const UNIFIED_ACCESS_COOKIE = 'kk_access';
export const UNIFIED_REFRESH_COOKIE = 'kk_refresh';
export const UNIFIED_ACCESS_MAX_AGE = 15 * 60; // 15 分钟
export const UNIFIED_REFRESH_MAX_AGE = 14 * 24 * 60 * 60; // 14 天
export const CONCURRENT_REFRESH_GRACE_MS = 5000; // 多标签并发刷新 5 秒同源宽限窗

/**
 * 判断一次已轮换令牌的再次提交是否属于同源并发刷新宽限窗内（绝不触发家族自杀）。
 * 严格条件（全部满足才放行至 retryable 409，否则一律视为重放窃取并整家族熔断）：
 * 1. 未被吊销（revoked_at IS NULL）且存在 replaced_by_session_id；
 * 2. 距 rotated_at 在 [0, CONCURRENT_REFRESH_GRACE_MS] 内；
 * 3. 具有可核验的同源特征：至少提供非空 IP 或 UA 且匹配原会话（双端均提供时不得冲突），
 *    且若双端均提供 deviceLabel 亦须一致。
 */
export function isWithinConcurrentRefreshGraceWindow(
  sessionRow,
  { ipAddress = null, userAgent = null, deviceLabel = null, nowMs = Date.now(), graceMs = CONCURRENT_REFRESH_GRACE_MS } = {}
) {
  if (!sessionRow) return false;
  if (sessionRow.revoked_at !== null && sessionRow.revoked_at !== undefined) return false;
  if (!sessionRow.rotated_at || !sessionRow.replaced_by_session_id) return false;

  const elapsed = nowMs - Number(sessionRow.rotated_at);
  if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > graceMs) {
    return false;
  }

  const reqIp = String(ipAddress || '').trim();
  const prevIp = String(sessionRow.ip_address || '').trim();
  const reqUa = String(userAgent || '').trim();
  const prevUa = String(sessionRow.user_agent || '').trim();
  const reqDev = String(deviceLabel || '').trim();
  const prevDev = String(sessionRow.device_label || '').trim();

  if (reqDev && prevDev && reqDev !== prevDev) return false;

  const ipComparable = Boolean(reqIp && prevIp && reqIp !== 'unknown' && prevIp !== 'unknown');
  const uaComparable = Boolean(reqUa && prevUa && reqUa !== 'Unknown' && prevUa !== 'Unknown');
  if (!ipComparable && !uaComparable) return false;
  if (ipComparable && reqIp !== prevIp) return false;
  if (uaComparable && reqUa !== prevUa) return false;

  return true;
}

function resolvePasswordPeppers(env = {}) {
  const primary = env.PASSWORD_PEPPER || env.JWT_SECRET || '';
  const legacy = env.JWT_SECRET || '';
  return {
    primary,
    legacy: legacy && legacy !== primary ? legacy : '',
  };
}

/**
 * 全站统一身份认证与有状态双令牌会话引擎（AuthSessionService）
 *
 * 1. 单表认证（users）+ 精确匹配 username 或 phone；
 * 2. First-Boot Bootstrap：仅当库中无任何活跃全局 admin 时允许 BASIC_USER/BASIC_PASS 首次引导并自动落库；
 * 3. 全站统一 15m Access JWT (kk_access) + 14d 可轮换 Refresh Session (kk_refresh / user_sessions) + 重放家族熔断。
 */
export class AuthSessionService {
  db;
  env;
  sessionRepo;
  now;

  constructor(env = {}, deps = {}) {
    this.env = env;
    this.db = deps.db || env.DB;
    this.sessionRepo = deps.sessionRepo || new UserSessionRepository(this.db, { now: deps.now });
    this.now = deps.now || now;
  }

  async _loadUserAssignments(userId) {
    const { results = [] } = await this.db
      .prepare(
        `SELECT ura.role, ura.scope_type, ura.scope_id,
                st.name AS store_name, st.code AS store_code
         FROM user_role_assignments ura
         LEFT JOIN stores st ON ura.scope_type = 'store' AND st.id = ura.scope_id
         WHERE ura.user_id = ?
         ORDER BY ura.created_at ASC, ura.id ASC`
      )
      .bind(userId)
      .all();

    return results.map((row) => ({
      role: row.role,
      scope_type: row.scope_type,
      scope_id: row.scope_id,
      storeName: row.store_name || null,
      storeCode: row.store_code || null,
    }));
  }

  async _hydrateUserProfile(userRow, sessionId = null) {
    if (!userRow) return null;
    const assignments = await this._loadUserAssignments(userRow.id);
    const permissions = parseJsonArray(userRow.permissions, []);
    const cap = deriveUserCapabilities({
      id: userRow.id,
      role: userRow.role,
      permissions,
      assignments,
      isOwner: Boolean(userRow.is_owner),
    });
    const dataScope = resolveDataScope({
      id: userRow.id,
      role: cap.primaryRole,
      permissions,
      assignments,
      isOwner: Boolean(userRow.is_owner),
    });

    const managedStores = assignments
      .filter((a) => a.role === 'store_manager' && a.scope_type === 'store')
      .map((a) => ({ id: a.scope_id, name: a.storeName || a.scope_id, code: a.storeCode || null }));

    const salesStores = assignments
      .filter((a) => a.role === 'sales' && a.scope_type === 'store')
      .map((a) => ({ id: a.scope_id, name: a.storeName || a.scope_id, code: a.storeCode || null }));

    return {
      id: userRow.id,
      username: userRow.username,
      name: userRow.name || userRow.username,
      email: userRow.email || null,
      phone: userRow.phone || null,
      primaryStoreId: userRow.primary_store_id || null,
      store: userRow.store || null,
      role: cap.primaryRole,
      roles: cap.roles,
      assignments: cap.assignments,
      permissions,
      type: 'user',
      isOwner: cap.isOwner,
      isActive: Boolean(userRow.is_active),
      mustChangePassword: Boolean(userRow.must_change_password),
      tokenVersion: Number(userRow.token_version || 1),
      capabilities: {
        canAccessAdmin: cap.canAccessAdmin,
        canAccessSales: cap.canAccessSales,
        hasSalesRole: cap.hasSalesRole,
        isOwner: cap.isOwner,
        isGlobalAdmin: cap.isGlobalAdmin,
        isGlobalManager: cap.isGlobalManager,
        isBuyer: cap.isBuyer,
        isStoreManager: cap.isStoreManager,
        canViewCost: cap.canViewCost,
      },
      dataScope,
      managedStores,
      salesStores,
      defaultHome: cap.defaultHome,
      ...(sessionId ? { sessionId } : {}),
    };
  }

  async _findUserByLoginIdentifier(identifier) {
    const normalized = String(identifier || '').trim();
    if (!normalized) return null;

    // 1. 优先精确匹配 username（唯一索引）
    const byUsername = await this.db
      .prepare(
        `SELECT id, username, password_hash, name, email, phone, primary_store_id, store,
                role, permissions, is_active, must_change_password,
                COALESCE(is_owner, 0) AS is_owner,
                COALESCE(token_version, 1) AS token_version
         FROM users WHERE username = ? LIMIT 1`
      )
      .bind(normalized)
      .first();
    if (byUsername) return byUsername;

    // 2. 其次精确匹配 phone（唯一部分索引）
    return this.db
      .prepare(
        `SELECT id, username, password_hash, name, email, phone, primary_store_id, store,
                role, permissions, is_active, must_change_password,
                COALESCE(is_owner, 0) AS is_owner,
                COALESCE(token_version, 1) AS token_version
         FROM users WHERE phone = ? LIMIT 1`
      )
      .bind(normalized)
      .first();
  }

  async _hasAnyActiveGlobalAdmin() {
    const row = await this.db
      .prepare(
        `SELECT 1
         FROM users u
         JOIN user_role_assignments ura ON ura.user_id = u.id
         WHERE ura.role = 'admin'
           AND ura.scope_type = 'global'
           AND u.is_active = 1
         LIMIT 1`
      )
      .first();
    return Boolean(row);
  }

  /**
   * 一次性 First-Boot Bootstrap：仅当库内尚无任何活跃全局 admin 时，
   * 允许环境变量 BASIC_USER/BASIC_PASS 完成首次引导并自动落库，之后环境变量凭据自动失效。
   */
  async _tryBootstrapEnvAdmin(identifier, password) {
    const basicUser = String(this.env?.BASIC_USER || '').trim();
    const basicPass = String(this.env?.BASIC_PASS || '');
    if (!basicUser || !basicPass) return null;

    // 生产/预发环境对首次引导口令强制 fail-closed 弱密钥拦截
    assertProductionSecret(this.env, 'BASIC_PASS', basicPass, { minLength: 10 });

    if (!timingSafeCompare(String(identifier || '').trim(), basicUser)) return null;
    if (!timingSafeCompare(String(password || ''), basicPass)) return null;

    // 库内已有活跃全局超管时彻底禁用环境变量常驻后门
    if (await this._hasAnyActiveGlobalAdmin()) {
      return null;
    }

    const { primary: pepper } = resolvePasswordPeppers(this.env);
    const passwordHash = await hashPassword(basicPass, pepper);
    const id = generateId();
    const timestamp = this.now();

    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO users (
             id, username, password_hash, name, email, role, permissions,
             created_at, updated_at, token_version, is_active, must_change_password, is_owner
           ) VALUES (
             ?, ?, ?, ?, NULL, 'admin', '[]', ?, ?, 1, 1, 0,
             CASE WHEN EXISTS (SELECT 1 FROM users WHERE is_owner = 1) THEN 0 ELSE 1 END
           )`
        )
        .bind(id, basicUser, passwordHash, 'Administrator', timestamp, timestamp),
      this.db
        .prepare(
          `INSERT INTO user_role_assignments (
             id, user_id, role, scope_type, scope_id, granted_by, created_at
           ) VALUES (?, ?, 'admin', 'global', '*', 'system:bootstrap', ?)`
        )
        .bind(`ura_${generateId().replace(/-/g, '').slice(0, 16)}`, id, timestamp),
    ]);

    return this._findUserByLoginIdentifier(basicUser);
  }

  /**
   * 统一账号密码认证（恒时防枚举顺序：先验口令，缺用户执行等价迭代 dummy PBKDF2；
   * 口令不匹配一律抛 UnauthorizedError 供路由记入 LoginLockoutService；仅验密通过后再校验 is_active）
   */
  async authenticateByPassword(identifier, password) {
    const normalized = String(identifier || '').trim();
    const rawPassword = String(password || '');
    const { primary, legacy } = resolvePasswordPeppers(this.env);

    if (!normalized || !rawPassword) {
      throw new UnauthorizedError(MSG.AUTH.INVALID_CREDENTIALS);
    }

    let userRow = await this._findUserByLoginIdentifier(normalized);
    let verifiedViaBootstrap = false;

    if (!userRow) {
      userRow = await this._tryBootstrapEnvAdmin(normalized, rawPassword);
      if (!userRow) {
        await performDummyPasswordVerify(rawPassword, primary);
        throw new UnauthorizedError(MSG.AUTH.INVALID_CREDENTIALS);
      }
      verifiedViaBootstrap = true;
    }

    let needsPasswordMigration = false;
    if (!verifiedViaBootstrap) {
      const primaryOk = await verifyPassword(rawPassword, userRow.password_hash, primary);
      let passwordMatched = primaryOk;
      if (primaryOk) {
        needsPasswordMigration = passwordHashNeedsMigration(userRow.password_hash);
      } else if (legacy) {
        const legacyOk = await verifyPassword(rawPassword, userRow.password_hash, legacy);
        if (legacyOk) {
          passwordMatched = true;
          needsPasswordMigration = true;
        }
      }

      if (!passwordMatched) {
        throw new UnauthorizedError(MSG.AUTH.INVALID_CREDENTIALS);
      }
    }

    // 仅在口令验证通过后才暴露禁用态 403，彻底消除未认证账号枚举与登录锁定旁路
    if (!userRow.is_active) {
      throw new ForbiddenError('账户已被禁用，请联系管理员');
    }

    if (needsPasswordMigration && primary) {
      const upgraded = await hashPassword(rawPassword, primary);
      await this.db
        .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
        .bind(upgraded, this.now(), userRow.id)
        .run();
    }

    return this._hydrateUserProfile(userRow);
  }

  /**
   * 判断登录标识是否已归属统一 users 表（用于阻断密码错误时回退旧 salespersons 表）
   */
  async hasUnifiedUserForIdentifier(identifier) {
    const normalized = String(identifier || '').trim();
    if (!normalized) return false;
    const row = await this._findUserByLoginIdentifier(normalized);
    return Boolean(row);
  }

  /**
   * 按微信 OpenID 认证统一账号（禁用账号显式抛出 ForbiddenError）
   */
  async authenticateByWechatOpenid(openid) {
    const normalized = String(openid || '').trim();
    if (!normalized) return null;
    const userRow = await this.db
      .prepare(
        `SELECT id, username, password_hash, name, email, phone, primary_store_id, store,
                role, permissions, is_active, must_change_password,
                COALESCE(is_owner, 0) AS is_owner,
                COALESCE(token_version, 1) AS token_version, wechat_openid
         FROM users
         WHERE wechat_openid = ?
         LIMIT 1`
      )
      .bind(normalized)
      .first();
    if (!userRow) return null;
    if (!userRow.is_active) {
      throw new ForbiddenError('账户已被禁用，请联系管理员');
    }
    return this._hydrateUserProfile(userRow);
  }

  async recordLoginBestEffort(userId, ipAddress, userAgent) {
    const timestamp = this.now();
    await this.db
      .prepare(
        `UPDATE users
         SET last_login_at = ?, last_login_ip = ?, last_login_device = ?, updated_at = ?
         WHERE id = ?`
      )
      .bind(timestamp, ipAddress || null, userAgent || null, timestamp, userId)
      .run();
  }

  async signAccessJwt(userProfile, sessionId) {
    return generateJWT(
      {
        id: userProfile.id,
        name: userProfile.name,
        role: userProfile.role,
        permissions: userProfile.permissions || [],
        type: 'user',
        sid: sessionId,
        tv: userProfile.tokenVersion || 1,
        ver: userProfile.tokenVersion || 1,
        ...(userProfile.mustChangePassword ? { mcp: 1 } : {}),
      },
      this.env,
      UNIFIED_ACCESS_MAX_AGE
    );
  }

  async issueSession(
    userProfile,
    { clientSurface = 'web', deviceLabel = null, userAgent = null, ipAddress = null } = {}
  ) {
    const { primary: pepper } = resolvePasswordPeppers(this.env);
    const rawRefreshToken = generateUserRefreshToken();
    const refreshTokenHash = await hashUserRefreshToken(rawRefreshToken, pepper);
    const expiresAt = this.now() + UNIFIED_REFRESH_MAX_AGE * 1000;

    const session = await this.sessionRepo.create({
      userId: userProfile.id,
      refreshTokenHash,
      tokenVersion: userProfile.tokenVersion || 1,
      clientSurface,
      deviceLabel,
      userAgent,
      ipAddress,
      expiresAt,
    });

    const accessToken = await this.signAccessJwt(userProfile, session.id);
    return {
      accessToken,
      refreshToken: rawRefreshToken,
      session,
      expiresIn: UNIFIED_ACCESS_MAX_AGE,
      user: { ...userProfile, sessionId: session.id },
    };
  }

  /**
   * 原子轮换双令牌会话；重放旧 Refresh Token 时立即整家族熔断
   */
  async rotateSession(
    rawRefreshToken,
    { clientSurface = 'web', deviceLabel = null, userAgent = null, ipAddress = null } = {}
  ) {
    const { primary: pepper } = resolvePasswordPeppers(this.env);
    const refreshTokenHash = await hashUserRefreshToken(rawRefreshToken, pepper);
    let existing = await this.sessionRepo.findByRefreshHash(refreshTokenHash);
    // 兼容由 0118 从 sales_sessions 迁入的存量会话（旧域前缀 sales-refresh:v1:），轮换后自动升级为 user-refresh:v1:
    if (!existing && pepper) {
      const legacySalesHash = await hashSalesRefreshToken(rawRefreshToken, pepper);
      existing = await this.sessionRepo.findByRefreshHash(legacySalesHash);
    }

    if (!existing) {
      return { ok: false, reason: 'not_found' };
    }

    if (existing.rotated_at || existing.revoked_at) {
      if (
        isWithinConcurrentRefreshGraceWindow(existing, {
          ipAddress,
          userAgent,
          deviceLabel,
          nowMs: this.now(),
        })
      ) {
        return {
          ok: false,
          reason: 'concurrent_refresh',
          retryable: true,
          userId: existing.user_id,
          familyId: existing.family_id,
          sessionId: existing.id,
          replacedBySessionId: existing.replaced_by_session_id,
        };
      }
      await this.sessionRepo.revokeFamily(existing.family_id, 'reuse_detected');
      return {
        ok: false,
        reason: 'reuse_detected',
        userId: existing.user_id,
        familyId: existing.family_id,
        sessionId: existing.id,
      };
    }

    if (Number(existing.expires_at) <= this.now()) {
      await this.sessionRepo.revokeById(existing.id, existing.user_id, 'expired');
      return { ok: false, reason: 'expired', userId: existing.user_id };
    }

    const userRow = await this.db
      .prepare(
        `SELECT id, username, name, email, phone, primary_store_id, store,
                role, permissions, is_active, must_change_password,
                COALESCE(is_owner, 0) AS is_owner,
                COALESCE(token_version, 1) AS token_version
         FROM users WHERE id = ? LIMIT 1`
      )
      .bind(existing.user_id)
      .first();

    if (!userRow || !userRow.is_active) {
      await this.sessionRepo.revokeFamily(existing.family_id, 'account_disabled');
      return { ok: false, reason: 'disabled', userId: existing.user_id };
    }

    const currentVersion = Number(userRow.token_version || 1);
    if (currentVersion !== Number(existing.token_version || 1)) {
      await this.sessionRepo.revokeFamily(existing.family_id, 'version_mismatch');
      return { ok: false, reason: 'version_mismatch', userId: userRow.id };
    }

    const nextRawRefreshToken = generateUserRefreshToken();
    const nextRefreshTokenHash = await hashUserRefreshToken(nextRawRefreshToken, pepper);
    const nextExpiresAt = this.now() + UNIFIED_REFRESH_MAX_AGE * 1000;

    const rotation = await this.sessionRepo.rotate({
      previousSessionId: existing.id,
      familyId: existing.family_id,
      userId: userRow.id,
      nextRefreshTokenHash,
      tokenVersion: currentVersion,
      clientSurface: existing.client_surface || clientSurface,
      deviceLabel: deviceLabel || existing.device_label,
      userAgent: userAgent || existing.user_agent,
      ipAddress: ipAddress || existing.ip_address,
      expiresAt: nextExpiresAt,
    });

    if (!rotation.rotated) {
      // 并发冲突后重读最新行：若刚在 5 秒宽限窗内由同源并发请求合法轮换，返回可重试 409 且不熔断家族
      const latest = await this.sessionRepo.findByRefreshHash(existing.refresh_token_hash);
      if (
        isWithinConcurrentRefreshGraceWindow(latest, {
          ipAddress,
          userAgent,
          deviceLabel,
          nowMs: this.now(),
        })
      ) {
        return {
          ok: false,
          reason: 'concurrent_refresh',
          retryable: true,
          userId: userRow.id,
          familyId: existing.family_id,
          sessionId: existing.id,
          replacedBySessionId: latest.replaced_by_session_id,
        };
      }
      await this.sessionRepo.revokeFamily(existing.family_id, 'concurrent_reuse');
      return {
        ok: false,
        reason: 'reuse_detected',
        userId: userRow.id,
        familyId: existing.family_id,
        sessionId: existing.id,
      };
    }

    const userProfile = await this._hydrateUserProfile(userRow, rotation.session.id);
    const accessToken = await this.signAccessJwt(userProfile, rotation.session.id);

    return {
      ok: true,
      accessToken,
      refreshToken: nextRawRefreshToken,
      session: rotation.session,
      expiresIn: UNIFIED_ACCESS_MAX_AGE,
      user: userProfile,
    };
  }

  /**
   * 单次 JOIN 核验 Access JWT 对应的 D1 用户启用态、token_version 与活跃 user_sessions
   */
  async verifyActiveSession(accessPayload) {
    if (!accessPayload?.id || !accessPayload?.sid) {
      return { active: false, reason: 'missing_session_claim', user: null };
    }

    const tokenVersion = Number(accessPayload.tv ?? accessPayload.ver ?? 0);
    if (!Number.isInteger(tokenVersion) || tokenVersion < 1) {
      return { active: false, reason: 'invalid_token_version', user: null };
    }

    const row = await this.db
      .prepare(
        `SELECT
           u.id, u.username, u.name, u.email, u.phone, u.primary_store_id, u.store,
           u.role, u.permissions, u.is_active, u.must_change_password,
           COALESCE(u.is_owner, 0) AS is_owner,
           COALESCE(u.token_version, 1) AS token_version,
           us.id AS session_id,
           us.family_id AS session_family_id,
           us.revoked_at AS session_revoked_at,
           us.rotated_at AS session_rotated_at,
           us.expires_at AS session_expires_at
         FROM users u
         LEFT JOIN user_sessions us
           ON us.id = ? AND us.user_id = u.id
         WHERE u.id = ?
         LIMIT 1`
      )
      .bind(accessPayload.sid, accessPayload.id)
      .first();

    if (!row) return { active: false, reason: 'user_deleted', user: null };
    if (!row.is_active) return { active: false, reason: 'user_disabled', user: null };
    if (Number(row.token_version || 1) !== tokenVersion) {
      return { active: false, reason: 'token_version_mismatch', user: null };
    }
    if (
      !row.session_id ||
      row.session_revoked_at !== null ||
      row.session_rotated_at !== null ||
      Number(row.session_expires_at || 0) <= this.now()
    ) {
      return { active: false, reason: 'session_inactive', user: null };
    }

    const userProfile = await this._hydrateUserProfile(row, row.session_id);
    return { active: true, reason: null, user: userProfile };
  }
}
