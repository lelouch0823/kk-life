import { generateId, now } from '../api/utils/id.js';
import { bytesToBase64Url, bytesToHex } from '../api/utils/crypto.js';
import { hasChanges } from '../api/utils/result.js';
import { buildPreviousWriteAssertionStatement } from '../lib/db/assertions.js';

const REFRESH_TOKEN_BYTES = 32;
const REFRESH_HASH_DOMAIN = 'sales-refresh:v1:';

function isMissingReplacedByColumnError(err) {
  return /no such column:\s*replaced_by_session_id/i.test(String(err?.message || err || ''));
}

/**
 * 生成 256-bit 加密随机 Refresh Token（URL-safe Base64）
 * @returns {string}
 */
export function generateSalesRefreshToken() {
  const randomBytes = new Uint8Array(REFRESH_TOKEN_BYTES);
  crypto.getRandomValues(randomBytes);
  return bytesToBase64Url(randomBytes);
}

/**
 * 计算 Refresh Token 的域分离 SHA-256 哈希（数据库绝不存明文 Refresh Token）
 * @param {string} rawToken
 * @param {string} pepper
 * @returns {Promise<string>}
 */
export async function hashSalesRefreshToken(rawToken, pepper = '') {
  const normalizedToken = String(rawToken || '').trim();
  const normalizedPepper = String(pepper || '');
  const input = `${REFRESH_HASH_DOMAIN}${normalizedPepper}:${normalizedToken}`;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return bytesToHex(new Uint8Array(digest));
}

/**
 * 销售端有状态会话仓库
 *
 * 安全设计：
 * - D1 仅存 Refresh Token 的 SHA-256 哈希，不存明文；
 * - 每次刷新使用原子条件 UPDATE + changes()=1 断言完成轮换，阻断并发重放；
 * - 一旦检测到已轮换/已吊销旧串被复用，按 family_id 整家族熔断。
 */
export class SalesSessionRepository {
  db;

  constructor(db) {
    this.db = db;
  }

  async create({
    id = generateId(),
    familyId = generateId(),
    salespersonId,
    refreshTokenHash,
    tokenVersion = 1,
    deviceLabel = null,
    userAgent = null,
    ipAddress = null,
    expiresAt,
    createdAt = now(),
  }) {
    await this.db
      .prepare(
        `INSERT INTO sales_sessions (
          id, family_id, salesperson_id, refresh_token_hash, token_version,
          device_label, user_agent, ip_address, expires_at,
          rotated_at, revoked_at, revoke_reason, last_used_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`
      )
      .bind(
        id,
        familyId,
        salespersonId,
        refreshTokenHash,
        Number(tokenVersion || 1),
        deviceLabel,
        userAgent,
        ipAddress,
        expiresAt,
        createdAt,
        createdAt
      )
      .run();

    return {
      id,
      familyId,
      salespersonId,
      tokenVersion: Number(tokenVersion || 1),
      deviceLabel,
      ipAddress,
      expiresAt,
      lastUsedAt: createdAt,
      createdAt,
    };
  }

  async findByRefreshHash(refreshTokenHash) {
    if (!refreshTokenHash) return null;
    try {
      return await this.db
        .prepare(
          `SELECT id, family_id, salesperson_id, refresh_token_hash, token_version,
                  device_label, user_agent, ip_address, expires_at,
                  rotated_at, revoked_at, revoke_reason, replaced_by_session_id,
                  last_used_at, created_at
           FROM sales_sessions
           WHERE refresh_token_hash = ?
           LIMIT 1`
        )
        .bind(refreshTokenHash)
        .first();
    } catch (error) {
      if (!isMissingReplacedByColumnError(error)) throw error;
      return this.db
        .prepare(
          `SELECT id, family_id, salesperson_id, refresh_token_hash, token_version,
                  device_label, user_agent, ip_address, expires_at,
                  rotated_at, revoked_at, revoke_reason, last_used_at, created_at
           FROM sales_sessions
           WHERE refresh_token_hash = ?
           LIMIT 1`
        )
        .bind(refreshTokenHash)
        .first();
    }
  }

  async findActiveById(sessionId, salespersonId, currentTime = now()) {
    if (!sessionId || !salespersonId) return null;
    return this.db
      .prepare(
        `SELECT id, family_id, salesperson_id, token_version,
                device_label, user_agent, ip_address, expires_at,
                rotated_at, revoked_at, last_used_at, created_at
         FROM sales_sessions
         WHERE id = ?
           AND salesperson_id = ?
           AND revoked_at IS NULL
           AND rotated_at IS NULL
           AND expires_at > ?
         LIMIT 1`
      )
      .bind(sessionId, salespersonId, currentTime)
      .first();
  }

  /**
   * 原子轮换会话：标记旧会话已轮换，同时在同一 batch 内插入继承同一 family_id 的新会话。
   * 并发重放时，第二个请求在 WHERE rotated_at IS NULL AND revoked_at IS NULL 处 changes()=0，
   * 触发 malformed json 回滚，交由调用方触发家族熔断。
   */
  async rotate({
    previousSessionId,
    familyId,
    salespersonId,
    nextSessionId = generateId(),
    nextRefreshTokenHash,
    tokenVersion = 1,
    deviceLabel = null,
    userAgent = null,
    ipAddress = null,
    expiresAt,
    timestamp = now(),
  }) {
    const runBatch = async (includeReplacedBy) => {
      const updateStmt = includeReplacedBy
        ? this.db
            .prepare(
              `UPDATE sales_sessions
               SET rotated_at = ?, last_used_at = ?, replaced_by_session_id = ?
               WHERE id = ?
                 AND salesperson_id = ?
                 AND rotated_at IS NULL
                 AND revoked_at IS NULL
                 AND expires_at > ?`
            )
            .bind(timestamp, timestamp, nextSessionId, previousSessionId, salespersonId, timestamp)
        : this.db
            .prepare(
              `UPDATE sales_sessions
               SET rotated_at = ?, last_used_at = ?
               WHERE id = ?
                 AND salesperson_id = ?
                 AND rotated_at IS NULL
                 AND revoked_at IS NULL
                 AND expires_at > ?`
            )
            .bind(timestamp, timestamp, previousSessionId, salespersonId, timestamp);

      await this.db.batch([
        updateStmt,
        buildPreviousWriteAssertionStatement(this.db),
        this.db
          .prepare(
            `INSERT INTO sales_sessions (
              id, family_id, salesperson_id, refresh_token_hash, token_version,
              device_label, user_agent, ip_address, expires_at,
              rotated_at, revoked_at, revoke_reason, last_used_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`
          )
          .bind(
            nextSessionId,
            familyId,
            salespersonId,
            nextRefreshTokenHash,
            Number(tokenVersion || 1),
            deviceLabel,
            userAgent,
            ipAddress,
            expiresAt,
            timestamp,
            timestamp
          ),
      ]);
    };

    try {
      try {
        await runBatch(true);
      } catch (err) {
        if (!isMissingReplacedByColumnError(err)) throw err;
        await runBatch(false);
      }

      return {
        rotated: true,
        session: {
          id: nextSessionId,
          familyId,
          salespersonId,
          tokenVersion: Number(tokenVersion || 1),
          deviceLabel,
          ipAddress,
          expiresAt,
          lastUsedAt: timestamp,
          createdAt: timestamp,
        },
      };
    } catch (error) {
      const msg = String(error?.message || error || '');
      if (msg.includes('malformed JSON') || msg.includes('malformed json')) {
        return { rotated: false, conflict: true };
      }
      throw error;
    }
  }

  async revokeFamily(familyId, reason = 'reuse_detected', timestamp = now()) {
    if (!familyId) return false;
    const result = await this.db
      .prepare(
        `UPDATE sales_sessions
         SET revoked_at = COALESCE(revoked_at, ?),
             revoke_reason = COALESCE(revoke_reason, ?)
         WHERE family_id = ?
           AND revoked_at IS NULL`
      )
      .bind(timestamp, reason, familyId)
      .run();
    return hasChanges(result);
  }

  async revokeById(sessionId, salespersonId, reason = 'logout', timestamp = now()) {
    if (!sessionId || !salespersonId) return false;
    const result = await this.db
      .prepare(
        `UPDATE sales_sessions
         SET revoked_at = ?, revoke_reason = ?
         WHERE id = ?
           AND salesperson_id = ?
           AND revoked_at IS NULL`
      )
      .bind(timestamp, reason, sessionId, salespersonId)
      .run();
    return hasChanges(result);
  }

  buildRevokeAllForSalespersonStatement(salespersonId, reason = 'logout_all', timestamp = now()) {
    return this.db
      .prepare(
        `UPDATE sales_sessions
         SET revoked_at = ?, revoke_reason = ?
         WHERE salesperson_id = ?
           AND revoked_at IS NULL`
      )
      .bind(timestamp, reason, salespersonId);
  }

  async revokeAllForSalesperson(salespersonId, reason = 'logout_all', timestamp = now()) {
    if (!salespersonId) return false;
    const result = await this.buildRevokeAllForSalespersonStatement(
      salespersonId,
      reason,
      timestamp
    ).run();
    return hasChanges(result);
  }

  async listActiveBySalesperson(salespersonId, currentTime = now(), limit = 20) {
    if (!salespersonId) return [];
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 20));
    const result = await this.db
      .prepare(
        `SELECT id, family_id, device_label, ip_address, expires_at, last_used_at, created_at
         FROM sales_sessions
         WHERE salesperson_id = ?
           AND revoked_at IS NULL
           AND rotated_at IS NULL
           AND expires_at > ?
         ORDER BY last_used_at DESC, created_at DESC
         LIMIT ?`
      )
      .bind(salespersonId, currentTime, safeLimit)
      .all();

    return (result.results || []).map((row) => ({
      id: row.id,
      familyId: row.family_id,
      deviceLabel: row.device_label || 'Mobile Browser',
      ipAddress: row.ip_address || '',
      expiresAt: row.expires_at,
      lastUsedAt: row.last_used_at,
      createdAt: row.created_at,
    }));
  }

  async pruneExpired(currentTime = now(), { limit = 500 } = {}) {
    const retentionCutoff = currentTime - 30 * 24 * 3600 * 1000;
    const parsedLimit = Number(limit);
    const safeLimit =
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(Math.floor(parsedLimit), 2000)
        : 500;

    // 拆成两条带索引限量 DELETE，分别命中 idx_sales_sessions_expires 与 idx_sales_sessions_revoked_at
    await this.db
      .prepare(
        `DELETE FROM sales_sessions
         WHERE id IN (
           SELECT id FROM sales_sessions
           WHERE expires_at < ?
           LIMIT ?
         )`
      )
      .bind(retentionCutoff, safeLimit)
      .run();

    await this.db
      .prepare(
        `DELETE FROM sales_sessions
         WHERE id IN (
           SELECT id FROM sales_sessions
           WHERE revoked_at IS NOT NULL AND revoked_at < ?
           LIMIT ?
         )`
      )
      .bind(retentionCutoff, safeLimit)
      .run();
  }
}
