import { generatePrefixedId } from '../_shared/utils.js';
import { bytesToBase64Url, sha256Hex, timingSafeCompare } from '../api/utils/crypto.js';
import { generateId } from '../api/utils/id.js';
import { parseJsonArray, safeJsonParse } from '../api/utils/json.js';
import { buildSetClause } from '../api/utils/sql.js';
import { MS_PER_DAY } from '../api/utils/constants.js';
import { buildPreviousWriteAssertionStatement } from '../lib/db/assertions.js';
import { executeAtomicBatch } from '../lib/db/batch.js';
import { NotFoundError } from '../lib/hono/errors.js';

/** 允许动态更新 oauth_clients 的列名白名单 */
const ALLOWED_CLIENT_UPDATE_COLUMNS = new Set([
  'name',
  'description',
  'redirect_uris',
  'grant_types',
  'scopes',
  'enabled',
]);

/** 允许按令牌值查询与原地升级哈希的列名白名单 */
const ALLOWED_TOKEN_LOOKUP_COLUMNS = new Set(['access_token', 'refresh_token']);

const CLIENT_SECRET_V2_PREFIX = 'v2:';
const CLIENT_SECRET_V2_DOMAIN = 'oauth-client-secret:v2:';

/**
 * 计算字符串的 SHA-256 哈希（hex 编码，兼容历史 OAuth 令牌与密钥）
 * @param {string} secret
 * @returns {Promise<string>}
 */
export async function hashSecret(secret) {
  return sha256Hex(String(secret));
}

/**
 * 生成 256-bit 高熵客户端密钥（32 字节 Base64URL + ocs_ 前缀）
 */
export function generateClientSecretValue() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `ocs_${bytesToBase64Url(bytes)}`;
}

/**
 * 域分离加 pepper 哈希客户端密钥（缺失 pepper 时降级为纯 SHA-256 以兼容轻量单测）
 */
export async function hashClientSecret(secret, pepper = '') {
  const normalizedPepper = String(pepper || '').trim();
  if (!normalizedPepper) {
    return hashSecret(secret);
  }
  const digest = await sha256Hex(`${CLIENT_SECRET_V2_DOMAIN}${normalizedPepper}:${secret}`);
  return `${CLIENT_SECRET_V2_PREFIX}${digest}`;
}

/**
 * 恒时校验客户端密钥：自动识别 v2 域分离加 pepper 哈希与历史无盐 SHA-256 哈希
 */
export async function verifyClientSecretHash(inputSecret, storedHash, pepper = '') {
  if (typeof inputSecret !== 'string' || typeof storedHash !== 'string' || !storedHash) {
    return false;
  }
  if (storedHash.startsWith(CLIENT_SECRET_V2_PREFIX)) {
    const expected = await hashClientSecret(inputSecret, pepper);
    return timingSafeCompare(expected, storedHash);
  }
  const legacyHash = await hashSecret(inputSecret);
  return timingSafeCompare(legacyHash, storedHash);
}

/**
 * 生成 128-bit 熵的令牌值（S-L8）
 */
function generateTokenValue(prefix) {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `${prefix}${hex}`;
}

function serializeAuthorizationCodeScopes(
  scopes = [],
  { codeChallenge = null, codeChallengeMethod = null } = {}
) {
  const normalizedScopes = Array.isArray(scopes) ? scopes : [];
  if (!codeChallenge) {
    return JSON.stringify(normalizedScopes);
  }
  return JSON.stringify({
    scopes: normalizedScopes,
    pkce: {
      challenge: codeChallenge,
      method: codeChallengeMethod || 'S256',
    },
  });
}

function parseAuthorizationCodeScopes(rawValue) {
  const parsed = safeJsonParse(rawValue, []);
  if (Array.isArray(parsed)) {
    return {
      scopes: parsed,
      codeChallenge: null,
      codeChallengeMethod: null,
    };
  }
  if (parsed && typeof parsed === 'object' && Array.isArray(parsed.scopes)) {
    return {
      scopes: parsed.scopes,
      codeChallenge: typeof parsed.pkce?.challenge === 'string' ? parsed.pkce.challenge : null,
      codeChallengeMethod: typeof parsed.pkce?.method === 'string' ? parsed.pkce.method : null,
    };
  }
  return {
    scopes: [],
    codeChallenge: null,
    codeChallengeMethod: null,
  };
}

function isMissingFamilyIdColumnError(err) {
  return /no such column:\s*family_id/i.test(String(err?.message || err || ''));
}

/**
 * OAuth2.0 数据访问层
 * @module repositories/OAuthRepository
 */
export class OAuthRepository {
  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || (() => Date.now());
    this.pepper = String(deps.pepper || '').trim();
    this.clientIdFactory = deps.clientIdFactory || (() => generatePrefixedId('oacli_'));
    this.codeIdFactory = deps.codeIdFactory || (() => generatePrefixedId('oacode_'));
    this.tokenIdFactory = deps.tokenIdFactory || (() => generatePrefixedId('oatok_'));
    this.familyIdFactory = deps.familyIdFactory || (() => generateId());
  }

  // ============================================
  // OAuth 客户端管理
  // ============================================

  async listClients({ limit = 200, offset = 0 } = {}) {
    const parsedLimit = Number(limit);
    const safeLimit =
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(Math.floor(parsedLimit), 500)
        : 200;
    const parsedOffset = Number(offset);
    const safeOffset =
      Number.isFinite(parsedOffset) && parsedOffset > 0 ? Math.floor(parsedOffset) : 0;

    const { results } = await this.db
      .prepare('SELECT * FROM oauth_clients ORDER BY created_at DESC LIMIT ? OFFSET ?')
      .bind(safeLimit, safeOffset)
      .all();
    return (results || []).map((row) => this._rowToClient(row));
  }

  async getClientById(id) {
    const row = await this.db.prepare('SELECT * FROM oauth_clients WHERE id = ?').bind(id).first();
    return row ? this._rowToClient(row) : null;
  }

  async getClientByClientId(clientId) {
    const row = await this.db
      .prepare('SELECT * FROM oauth_clients WHERE client_id = ?')
      .bind(clientId)
      .first();
    return row ? this._rowToClient(row, { includeSecret: true }) : null;
  }

  async isUserActive(userId) {
    if (!userId) return false;
    const row = await this.db
      .prepare('SELECT is_active FROM users WHERE id = ? LIMIT 1')
      .bind(userId)
      .first();
    return Boolean(row && (row.is_active === 1 || row.is_active === true));
  }

  async createClient({
    name,
    description,
    redirectUris = [],
    grantTypes = ['authorization_code'],
    scopes = ['read'],
    actorId = null,
  }) {
    const id = this.clientIdFactory();
    const clientId = generatePrefixedId('oc_');
    const clientSecret = generateClientSecretValue();
    const hashedSecret = await hashClientSecret(clientSecret, this.pepper);
    const timestamp = this.now();
    await this.db
      .prepare(
        `INSERT INTO oauth_clients (id, client_id, client_secret, name, description, redirect_uris, grant_types, scopes, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        id,
        clientId,
        hashedSecret,
        name,
        description || null,
        JSON.stringify(redirectUris),
        JSON.stringify(grantTypes),
        JSON.stringify(scopes),
        actorId,
        timestamp,
        timestamp
      )
      .run();
    return { id, clientId, clientSecret, name, description, redirectUris, grantTypes, scopes };
  }

  async updateClient(
    id,
    { name, description, redirectUris, grantTypes, scopes, enabled, actorId: _actorId }
  ) {
    const dbUpdates = {};
    if (name !== undefined) dbUpdates.name = name;
    if (description !== undefined) dbUpdates.description = description;
    if (redirectUris !== undefined) dbUpdates.redirect_uris = JSON.stringify(redirectUris);
    if (grantTypes !== undefined) dbUpdates.grant_types = JSON.stringify(grantTypes);
    if (scopes !== undefined) dbUpdates.scopes = JSON.stringify(scopes);
    if (enabled !== undefined) dbUpdates.enabled = enabled ? 1 : 0;
    const safeKeys = Object.keys(dbUpdates).filter((k) => ALLOWED_CLIENT_UPDATE_COLUMNS.has(k));
    if (safeKeys.length === 0) return this.getClientById(id);
    const filteredUpdates = Object.fromEntries(safeKeys.map((k) => [k, dbUpdates[k]]));
    filteredUpdates.updated_at = this.now();
    const { clause, values } = buildSetClause(filteredUpdates);
    await this.db
      .prepare(`UPDATE oauth_clients SET ${clause} WHERE id = ?`)
      .bind(...values, id)
      .run();
    return this.getClientById(id);
  }

  async deleteClient(id) {
    const existing = await this.getClientById(id);
    if (!existing) return false;
    const timestamp = this.now();
    await executeAtomicBatch(this.db, [
      this.db
        .prepare('UPDATE oauth_tokens SET revoked = 1, revoked_at = ? WHERE client_id = ? AND revoked = 0')
        .bind(timestamp, existing.clientId),
      this.db
        .prepare('DELETE FROM oauth_authorization_codes WHERE client_id = ?')
        .bind(existing.clientId),
      this.db.prepare('DELETE FROM oauth_clients WHERE id = ?').bind(id),
    ]);
    return true;
  }

  /**
   * 轮换客户端密钥（CORE-04）：
   * 1. 目标不存在抛出 404 NotFoundError；
   * 2. 生成 256-bit 高熵新密钥并同 batch 原子更新 + 吊销该应用全部旧令牌。
   */
  async regenerateSecret(id) {
    const existing = await this.getClientById(id);
    if (!existing) {
      throw new NotFoundError('应用不存在');
    }

    const newSecret = generateClientSecretValue();
    const hashedSecret = await hashClientSecret(newSecret, this.pepper);
    const timestamp = this.now();

    try {
      await executeAtomicBatch(this.db, [
        this.db
          .prepare('UPDATE oauth_clients SET client_secret = ?, updated_at = ? WHERE id = ?')
          .bind(hashedSecret, timestamp, id),
        buildPreviousWriteAssertionStatement(this.db),
        this.db
          .prepare(
            'UPDATE oauth_tokens SET revoked = 1, revoked_at = ? WHERE client_id = ? AND revoked = 0'
          )
          .bind(timestamp, existing.clientId),
      ]);
    } catch (error) {
      const msg = String(error?.message || error || '');
      if (msg.includes('malformed JSON') || msg.includes('malformed json')) {
        throw new NotFoundError('应用不存在');
      }
      throw error;
    }

    return newSecret;
  }

  // ============================================
  // 授权码
  // ============================================

  async createAuthorizationCode({
    clientId,
    userId,
    redirectUri,
    scopes,
    codeChallenge = null,
    codeChallengeMethod = null,
    expiresInMs = 600000,
  }) {
    const id = this.codeIdFactory();
    const code = generateTokenValue('code_');
    const codeHash = await hashSecret(code);
    const timestamp = this.now();
    const expiresAt = timestamp + expiresInMs;
    const serializedScopes = serializeAuthorizationCodeScopes(scopes, {
      codeChallenge,
      codeChallengeMethod,
    });
    await this.db
      .prepare(
        `INSERT INTO oauth_authorization_codes (id, code, client_id, user_id, redirect_uri, scopes, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(id, codeHash, clientId, userId, redirectUri, serializedScopes, expiresAt, timestamp)
      .run();
    return { code, expiresAt };
  }

  async consumeAuthorizationCode(code) {
    const codeHash = await hashSecret(code);
    const result = await this.db
      .prepare(
        'UPDATE oauth_authorization_codes SET used = 1 WHERE code IN (?, ?) AND used = 0 AND expires_at > ?'
      )
      .bind(codeHash, code, this.now())
      .run();
    if ((result?.meta?.changes || 0) !== 1) return null;

    const row = await this.db
      .prepare('SELECT * FROM oauth_authorization_codes WHERE code IN (?, ?) LIMIT 1')
      .bind(codeHash, code)
      .first();
    if (!row) return null;
    const { scopes, codeChallenge, codeChallengeMethod } = parseAuthorizationCodeScopes(row.scopes);
    return {
      clientId: row.client_id,
      userId: row.user_id,
      redirectUri: row.redirect_uri,
      scopes,
      codeChallenge,
      codeChallengeMethod,
    };
  }

  // ============================================
  // 访问令牌
  // ============================================

  generateAccessTokenValue() {
    return generateTokenValue('oat_');
  }

  generateRefreshTokenValue() {
    return generateTokenValue('ort_');
  }

  /**
   * 创建令牌行：access/refresh 一律以 SHA-256 哈希入库，同时绑定独立 family_id（CORE-07）。
   */
  async createToken({
    clientId,
    userId,
    scopes,
    accessToken,
    refreshToken,
    familyId = this.familyIdFactory(),
    expiresInMs = 3600000,
    refreshExpiresInMs = MS_PER_DAY,
  }) {
    const id = this.tokenIdFactory();
    const timestamp = this.now();
    const expiresAt = timestamp + expiresInMs;
    const refreshExpiresAt = refreshToken ? timestamp + refreshExpiresInMs : null;
    const accessHash = await hashSecret(accessToken);
    const refreshHash = refreshToken ? await hashSecret(refreshToken) : null;
    const scopesJson = JSON.stringify(scopes);

    try {
      await this.db
        .prepare(
          `INSERT INTO oauth_tokens (id, access_token, refresh_token, client_id, user_id, scopes, expires_at, refresh_expires_at, created_at, family_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          id,
          accessHash,
          refreshHash,
          clientId,
          userId,
          scopesJson,
          expiresAt,
          refreshExpiresAt,
          timestamp,
          familyId
        )
        .run();
    } catch (err) {
      if (!isMissingFamilyIdColumnError(err)) throw err;
      await this.db
        .prepare(
          `INSERT INTO oauth_tokens (id, access_token, refresh_token, client_id, user_id, scopes, expires_at, refresh_expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          id,
          accessHash,
          refreshHash,
          clientId,
          userId,
          scopesJson,
          expiresAt,
          refreshExpiresAt,
          timestamp
        )
        .run();
    }
    return { accessToken, refreshToken, expiresAt, scopes, familyId };
  }

  /**
   * 按原文查活跃令牌（CORE-04 读侧纵深防御）：
   * 单条 SQL JOIN oauth_clients + users 强检 oc.enabled = 1 AND u.is_active = 1 AND ot.revoked = 0，
   * 确保禁用 OAuth 应用或删除/禁用成员后存量 access/refresh 令牌立即失效。
   */
  async _findActiveTokenRowByValue(column, rawValue) {
    if (!ALLOWED_TOKEN_LOOKUP_COLUMNS.has(column)) {
      throw new Error(`Invalid token lookup column: ${String(column)}`);
    }
    const hashed = await hashSecret(rawValue);
    const activeJoinSql = `SELECT ot.*
       FROM oauth_tokens ot
       JOIN oauth_clients oc ON oc.client_id = ot.client_id
       JOIN users u ON u.id = ot.user_id
       WHERE ot.${column} = ?
         AND ot.revoked = 0
         AND oc.enabled = 1
         AND u.is_active = 1
       LIMIT 1`;

    const selectByHash = await this.db.prepare(activeJoinSql).bind(hashed).first();
    if (selectByHash) return { row: selectByHash, upgraded: true };

    const legacyRow = await this.db.prepare(activeJoinSql).bind(rawValue).first();
    if (legacyRow) {
      await this.db
        .prepare(`UPDATE oauth_tokens SET ${column} = ? WHERE id = ?`)
        .bind(hashed, legacyRow.id)
        .run();
    }
    return legacyRow ? { row: legacyRow, upgraded: false } : null;
  }

  /**
   * 兼容别名：保留内部方法名供白名单列名防注入安全单测与既有调用复用。
   */
  async _findTokenRowByValue(column, rawValue) {
    return this._findActiveTokenRowByValue(column, rawValue);
  }

  async getTokenByAccessToken(accessToken) {
    const found = await this._findActiveTokenRowByValue('access_token', accessToken);
    if (!found) return null;
    const { row } = found;
    if (row.revoked) return null;
    if (row.expires_at < this.now()) return null;
    return this._rowToToken(row);
  }

  async getTokenByRefreshToken(refreshToken) {
    const found = await this._findActiveTokenRowByValue('refresh_token', refreshToken);
    if (!found) return null;
    const { row } = found;
    if (row.revoked) return null;
    if (row.refresh_expires_at && row.refresh_expires_at < this.now()) return null;
    return this._rowToToken(row);
  }

  /**
   * 原子轮换 refresh token（继承原 family_id，避免单点竞争波及同客户端其他用户）。
   */
  async rotateRefreshToken({
    rawRefreshToken,
    clientId,
    userId,
    scopes,
    newAccessToken,
    newRefreshToken,
    familyId = null,
    expiresInMs = 3600000,
    refreshExpiresInMs = MS_PER_DAY,
  }) {
    const hashed = await hashSecret(rawRefreshToken);
    const timestamp = this.now();
    const expiresAt = timestamp + expiresInMs;
    const refreshExpiresAt = timestamp + refreshExpiresInMs;
    const id = this.tokenIdFactory();
    const effectiveFamilyId = familyId || this.familyIdFactory();

    const revokeStatement = this.db
      .prepare(
        'UPDATE oauth_tokens SET revoked = 1, revoked_at = ? WHERE refresh_token IN (?, ?) AND client_id = ? AND revoked = 0'
      )
      .bind(timestamp, hashed, rawRefreshToken, clientId);

    const revokeChangesAssertion = buildPreviousWriteAssertionStatement(this.db);

    const nextAccessHash = await hashSecret(newAccessToken);
    const nextRefreshHash = await hashSecret(newRefreshToken);
    const scopesJson = JSON.stringify(scopes);

    const runRotation = async (includeFamilyId) => {
      const insertStatement = includeFamilyId
        ? this.db
            .prepare(
              `INSERT INTO oauth_tokens (id, access_token, refresh_token, client_id, user_id, scopes, expires_at, refresh_expires_at, created_at, family_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              id,
              nextAccessHash,
              nextRefreshHash,
              clientId,
              userId,
              scopesJson,
              expiresAt,
              refreshExpiresAt,
              timestamp,
              effectiveFamilyId
            )
        : this.db
            .prepare(
              `INSERT INTO oauth_tokens (id, access_token, refresh_token, client_id, user_id, scopes, expires_at, refresh_expires_at, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              id,
              nextAccessHash,
              nextRefreshHash,
              clientId,
              userId,
              scopesJson,
              expiresAt,
              refreshExpiresAt,
              timestamp
            );

      await this.db.batch([revokeStatement, revokeChangesAssertion, insertStatement]);
    };

    try {
      await runRotation(true);
    } catch (err) {
      if (!isMissingFamilyIdColumnError(err)) throw err;
      await runRotation(false);
    }

    return {
      token: {
        accessToken: newAccessToken,
        refreshToken: newRefreshToken,
        expiresAt,
        scopes,
        familyId: effectiveFamilyId,
      },
      reuseDetected: false,
    };
  }

  /**
   * 精准按 family_id 隔离重用检测（CORE-07）：
   * - 有 family_id：仅吊销涉事 family_id，绝不连坐同客户端其他用户（杜绝全应用 DoS）；
   * - 无 family_id 但有 user_id：仅吊销该 client_id + user_id 的令牌；
   * - 仅历史孤儿行无 family_id/user_id 时回退 client_id 级吊销。
   */
  async detectAndContainRefreshTokenReuse(rawRefreshToken, clientId = null) {
    const hashed = await hashSecret(rawRefreshToken);
    let row = null;
    try {
      row = await this.db
        .prepare(
          'SELECT client_id, user_id, family_id FROM oauth_tokens WHERE refresh_token IN (?, ?) AND revoked = 1 LIMIT 1'
        )
        .bind(hashed, rawRefreshToken)
        .first();
    } catch (err) {
      if (!isMissingFamilyIdColumnError(err)) throw err;
      row = await this.db
        .prepare(
          'SELECT client_id, user_id FROM oauth_tokens WHERE refresh_token IN (?, ?) AND revoked = 1 LIMIT 1'
        )
        .bind(hashed, rawRefreshToken)
        .first();
    }

    if (!row) return false;
    if (clientId && row.client_id !== clientId) {
      return false;
    }

    if (row.family_id) {
      await this.revokeByFamily(row.family_id);
      return true;
    }
    if (row.user_id) {
      await this.revokeAllForClientUser(row.client_id, row.user_id);
      return true;
    }
    await this.revokeAllForClient(row.client_id);
    return true;
  }

  async revokeByFamily(familyId) {
    if (!familyId) return 0;
    const result = await this.db
      .prepare('UPDATE oauth_tokens SET revoked = 1, revoked_at = ? WHERE family_id = ? AND revoked = 0')
      .bind(this.now(), familyId)
      .run();
    return Number(result?.meta?.changes || 0);
  }

  async revokeAllForClientUser(clientId, userId) {
    if (!clientId || !userId) return 0;
    const result = await this.db
      .prepare(
        'UPDATE oauth_tokens SET revoked = 1, revoked_at = ? WHERE client_id = ? AND user_id = ? AND revoked = 0'
      )
      .bind(this.now(), clientId, userId)
      .run();
    return Number(result?.meta?.changes || 0);
  }

  async revokeToken(rawToken, clientId = null) {
    const hashed = await hashSecret(rawToken);
    if (clientId) {
      await this.db
        .prepare(
          `UPDATE oauth_tokens
           SET revoked = 1, revoked_at = ?
           WHERE client_id = ?
             AND revoked = 0
             AND (access_token IN (?, ?) OR refresh_token IN (?, ?))`
        )
        .bind(this.now(), clientId, hashed, rawToken, hashed, rawToken)
        .run();
      return;
    }
    await this.db
      .prepare(
        `UPDATE oauth_tokens
         SET revoked = 1, revoked_at = ?
         WHERE revoked = 0
           AND (access_token IN (?, ?) OR refresh_token IN (?, ?))`
      )
      .bind(this.now(), hashed, rawToken, hashed, rawToken)
      .run();
  }

  async revokeAllForClient(clientId) {
    const result = await this.db
      .prepare('UPDATE oauth_tokens SET revoked = 1, revoked_at = ? WHERE client_id = ? AND revoked = 0')
      .bind(this.now(), clientId)
      .run();
    return Number(result?.meta?.changes || 0);
  }

  async revokeAllForUser(userId) {
    if (!userId) return 0;
    const result = await this.db
      .prepare('UPDATE oauth_tokens SET revoked = 1, revoked_at = ? WHERE user_id = ? AND revoked = 0')
      .bind(this.now(), userId)
      .run();
    return Number(result?.meta?.changes || 0);
  }

  async listTokensByClient(clientId, { limit = 200, offset = 0 } = {}) {
    const parsedLimit = Number(limit);
    const safeLimit =
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(Math.floor(parsedLimit), 500)
        : 200;
    const parsedOffset = Number(offset);
    const safeOffset =
      Number.isFinite(parsedOffset) && parsedOffset > 0 ? Math.floor(parsedOffset) : 0;

    const { results } = await this.db
      .prepare(
        'SELECT id, client_id, user_id, scopes, expires_at, refresh_expires_at, revoked, created_at FROM oauth_tokens WHERE client_id = ? AND revoked = 0 ORDER BY created_at DESC LIMIT ? OFFSET ?'
      )
      .bind(clientId, safeLimit, safeOffset)
      .all();
    return (results || []).map((row) => ({
      id: row.id,
      clientId: row.client_id,
      userId: row.user_id,
      scopes: parseJsonArray(row.scopes, []),
      expiresAt: row.expires_at,
      refreshExpiresAt: row.refresh_expires_at,
      revoked: Boolean(row.revoked),
      createdAt: row.created_at,
    }));
  }

  // ============================================
  // 内部映射
  // ============================================

  _rowToClient(row, { includeSecret = false } = {}) {
    if (!row) return null;
    return {
      id: row.id,
      clientId: row.client_id,
      ...(includeSecret ? { clientSecret: row.client_secret } : {}),
      name: row.name,
      description: row.description,
      redirectUris: parseJsonArray(row.redirect_uris, []),
      grantTypes: parseJsonArray(row.grant_types, []),
      scopes: parseJsonArray(row.scopes, []),
      enabled: Boolean(row.enabled),
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  _rowToToken(row) {
    if (!row) return null;
    return {
      id: row.id,
      accessToken: row.access_token,
      refreshToken: row.refresh_token,
      clientId: row.client_id,
      userId: row.user_id,
      familyId: row.family_id || null,
      scopes: parseJsonArray(row.scopes, []),
      expiresAt: row.expires_at,
      refreshExpiresAt: row.refresh_expires_at,
      revoked: Boolean(row.revoked),
      createdAt: row.created_at,
    };
  }
}
