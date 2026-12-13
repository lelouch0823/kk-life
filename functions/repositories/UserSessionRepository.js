import { generateId, now } from '../api/utils/id.js';
import { bytesToBase64Url, bytesToHex } from '../api/utils/crypto.js';
import { hasChanges } from '../api/utils/result.js';
import { inClause } from '../api/utils/sql.js';
import { buildPreviousWriteAssertionStatement } from '../lib/db/assertions.js';

const REFRESH_TOKEN_BYTES = 32;
const REFRESH_HASH_DOMAIN = 'user-refresh:v1:';

function isMissingReplacedByColumnError(err) {
  return /no such column:\s*replaced_by_session_id/i.test(String(err?.message || err || ''));
}

export function generateUserRefreshToken() {
  const randomBytes = new Uint8Array(REFRESH_TOKEN_BYTES);
  crypto.getRandomValues(randomBytes);
  return bytesToBase64Url(randomBytes);
}

export async function hashUserRefreshToken(rawToken, pepper = '') {
  const normalizedToken = String(rawToken || '').trim();
  const normalizedPepper = String(pepper || '');
  const input = `${REFRESH_HASH_DOMAIN}${normalizedPepper}:${normalizedToken}`;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return bytesToHex(new Uint8Array(digest));
}

/**
 * 全站统一有状态双令牌会话仓库（user_sessions）
 *
 * - D1 仅存域分离 SHA-256 哈希，绝不存明文 Refresh Token；
 * - 刷新时同 batch 原子轮换 + changes()=1 断言，阻断并发重放；
 * - 检测已轮换/已吊销旧串被重放时，按 family_id 整家族熔断。
 */
export class UserSessionRepository {
  db;
  now;

  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || now;
  }

  async create({
    id = generateId(),
    familyId = generateId(),
    userId,
    refreshTokenHash,
    tokenVersion = 1,
    clientSurface = 'web',
    deviceLabel = null,
    userAgent = null,
    ipAddress = null,
    expiresAt,
    createdAt = this.now(),
  }) {
    await this.db
      .prepare(
        `INSERT INTO user_sessions (
          id, family_id, user_id, refresh_token_hash, token_version,
          client_surface, device_label, user_agent, ip_address, expires_at,
          rotated_at, revoked_at, revoke_reason, last_used_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`
      )
      .bind(
        id,
        familyId,
        userId,
        refreshTokenHash,
        Number(tokenVersion || 1),
        clientSurface || 'web',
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
      userId,
      tokenVersion: Number(tokenVersion || 1),
      clientSurface: clientSurface || 'web',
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
          `SELECT id, family_id, user_id, refresh_token_hash, token_version,
                  client_surface, device_label, user_agent, ip_address, expires_at,
                  rotated_at, revoked_at, revoke_reason, replaced_by_session_id,
                  last_used_at, created_at
           FROM user_sessions
           WHERE refresh_token_hash = ?
           LIMIT 1`
        )
        .bind(refreshTokenHash)
        .first();
    } catch (error) {
      if (!isMissingReplacedByColumnError(error)) throw error;
      return this.db
        .prepare(
          `SELECT id, family_id, user_id, refresh_token_hash, token_version,
                  client_surface, device_label, user_agent, ip_address, expires_at,
                  rotated_at, revoked_at, revoke_reason, last_used_at, created_at
           FROM user_sessions
           WHERE refresh_token_hash = ?
           LIMIT 1`
        )
        .bind(refreshTokenHash)
        .first();
    }
  }

  async rotate({
    previousSessionId,
    familyId,
    userId,
    nextSessionId = generateId(),
    nextRefreshTokenHash,
    tokenVersion = 1,
    clientSurface = 'web',
    deviceLabel = null,
    userAgent = null,
    ipAddress = null,
    expiresAt,
    timestamp = this.now(),
  }) {
    const runBatch = async (includeReplacedBy) => {
      const updateStmt = includeReplacedBy
        ? this.db
            .prepare(
              `UPDATE user_sessions
               SET rotated_at = ?, last_used_at = ?, replaced_by_session_id = ?
               WHERE id = ?
                 AND user_id = ?
                 AND rotated_at IS NULL
                 AND revoked_at IS NULL
                 AND expires_at > ?`
            )
            .bind(timestamp, timestamp, nextSessionId, previousSessionId, userId, timestamp)
        : this.db
            .prepare(
              `UPDATE user_sessions
               SET rotated_at = ?, last_used_at = ?
               WHERE id = ?
                 AND user_id = ?
                 AND rotated_at IS NULL
                 AND revoked_at IS NULL
                 AND expires_at > ?`
            )
            .bind(timestamp, timestamp, previousSessionId, userId, timestamp);

      await this.db.batch([
        updateStmt,
        buildPreviousWriteAssertionStatement(this.db),
        this.db
          .prepare(
            `INSERT INTO user_sessions (
              id, family_id, user_id, refresh_token_hash, token_version,
              client_surface, device_label, user_agent, ip_address, expires_at,
              rotated_at, revoked_at, revoke_reason, last_used_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`
          )
          .bind(
            nextSessionId,
            familyId,
            userId,
            nextRefreshTokenHash,
            Number(tokenVersion || 1),
            clientSurface || 'web',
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
          userId,
          tokenVersion: Number(tokenVersion || 1),
          clientSurface: clientSurface || 'web',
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

  async revokeFamily(familyId, reason = 'reuse_detected', timestamp = this.now()) {
    if (!familyId) return false;
    const result = await this.db
      .prepare(
        `UPDATE user_sessions
         SET revoked_at = COALESCE(revoked_at, ?),
             revoke_reason = COALESCE(revoke_reason, ?)
         WHERE family_id = ?
           AND revoked_at IS NULL`
      )
      .bind(timestamp, reason, familyId)
      .run();
    return hasChanges(result);
  }

  async revokeById(sessionId, userId, reason = 'logout', timestamp = this.now()) {
    if (!sessionId || !userId) return false;
    const result = await this.db
      .prepare(
        `UPDATE user_sessions
         SET revoked_at = ?, revoke_reason = ?
         WHERE id = ?
           AND user_id = ?
           AND revoked_at IS NULL`
      )
      .bind(timestamp, reason, sessionId, userId)
      .run();
    return hasChanges(result);
  }

  buildRevokeAllForUserStatement(userId, reason = 'logout_all', timestamp = this.now()) {
    return this.db
      .prepare(
        `UPDATE user_sessions
         SET revoked_at = ?, revoke_reason = ?
         WHERE user_id = ?
           AND revoked_at IS NULL`
      )
      .bind(timestamp, reason, userId);
  }

  buildRevokeOtherSessionsStatement(
    userId,
    keepSessionId,
    reason = 'password_changed',
    timestamp = this.now()
  ) {
    return this.db
      .prepare(
        `UPDATE user_sessions
         SET revoked_at = ?, revoke_reason = ?
         WHERE user_id = ?
           AND id != ?
           AND revoked_at IS NULL`
      )
      .bind(timestamp, reason, userId, keepSessionId);
  }

  buildBumpSessionTokenVersionStatement(sessionId, userId, nextTokenVersion, timestamp = this.now()) {
    return this.db
      .prepare(
        `UPDATE user_sessions
         SET token_version = ?, last_used_at = ?
         WHERE id = ?
           AND user_id = ?
           AND revoked_at IS NULL
           AND rotated_at IS NULL`
      )
      .bind(Number(nextTokenVersion), timestamp, sessionId, userId);
  }

  async revokeAllForUser(userId, reason = 'logout_all', timestamp = this.now()) {
    if (!userId) return false;
    const result = await this.buildRevokeAllForUserStatement(userId, reason, timestamp).run();
    return hasChanges(result);
  }

  async listActiveByUser(userId, currentTime = this.now(), limit = 30) {
    if (!userId) return [];
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 30));
    const { results = [] } = await this.db
      .prepare(
        `SELECT id, family_id, client_surface, device_label, ip_address, expires_at, last_used_at, created_at
         FROM user_sessions
         WHERE user_id = ?
           AND revoked_at IS NULL
           AND rotated_at IS NULL
           AND expires_at > ?
         ORDER BY last_used_at DESC, created_at DESC
         LIMIT ?`
      )
      .bind(userId, currentTime, safeLimit)
      .all();

    return results.map((row) => ({
      id: row.id,
      familyId: row.family_id,
      clientSurface: row.client_surface || 'web',
      deviceLabel: row.device_label || 'Web Browser',
      ipAddress: row.ip_address || '',
      expiresAt: row.expires_at,
      lastUsedAt: row.last_used_at,
      createdAt: row.created_at,
    }));
  }

  async countActiveByUserIds(userIds = [], currentTime = this.now()) {
    const uniqueIds = [...new Set((userIds || []).filter(Boolean))];
    const counts = new Map();
    if (uniqueIds.length === 0) return counts;

    for (let i = 0; i < uniqueIds.length; i += 85) {
      const chunk = uniqueIds.slice(i, i + 85);
      const { results = [] } = await this.db
        .prepare(
          `SELECT user_id, COUNT(*) AS cnt
           FROM user_sessions
           WHERE user_id IN ${inClause(chunk)}
             AND revoked_at IS NULL
             AND rotated_at IS NULL
             AND expires_at > ?
           GROUP BY user_id`
        )
        .bind(...chunk, currentTime)
        .all();
      for (const row of results) {
        counts.set(row.user_id, Number(row.cnt || 0));
      }
    }
    return counts;
  }

  async pruneExpired(currentTime = this.now(), { limit = 500 } = {}) {
    const retentionCutoff = currentTime - 30 * 24 * 3600 * 1000;
    const parsedLimit = Number(limit);
    const safeLimit =
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(Math.floor(parsedLimit), 2000)
        : 500;

    await this.db
      .prepare(
        `DELETE FROM user_sessions
         WHERE id IN (
           SELECT id FROM user_sessions
           WHERE expires_at < ?
           LIMIT ?
         )`
      )
      .bind(retentionCutoff, safeLimit)
      .run();

    await this.db
      .prepare(
        `DELETE FROM user_sessions
         WHERE id IN (
           SELECT id FROM user_sessions
           WHERE revoked_at IS NOT NULL AND revoked_at < ?
           LIMIT ?
         )`
      )
      .bind(retentionCutoff, safeLimit)
      .run();
  }
}
