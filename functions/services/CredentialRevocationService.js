/**
 * 全渠道凭证原子吊销服务（CredentialRevocationService）
 *
 * 解决 CORE-04（删除/禁用成员、强制下线、修改密码、全设备登出时多渠道凭证吊销断裂）：
 * 统一构造纯 `D1PreparedStatement[]`，允许调用方将业务主写与全渠道凭证吊销
 * 合并进同一个 `env.DB.batch()` / `executeAtomicBatch()` 原子执行，彻底消除
 * 跨表双写撕裂与已删/已禁用用户的 OAuth/销售端幽灵访问窗口。
 *
 * 覆盖范围：
 * 1. `users.token_version + 1`
 * 2. `user_sessions`（可选保留 `excludeSessionId`）
 * 3. `salespersons.token_version + 1`
 * 4. `sales_sessions`
 * 5. `oauth_tokens`
 * 6. `oauth_authorization_codes`
 *
 * @module services/CredentialRevocationService
 */

import { executeAtomicBatch } from '../lib/db/batch.js';

/**
 * 构建全渠道凭证吊销语句数组（纯 `D1PreparedStatement[]`，可与其他业务写同 batch 原子提交）。
 *
 * @param {D1Database} db
 * @param {object} options
 * @param {string|null} [options.userId=null] - 统一 users.id
 * @param {string|null} [options.salespersonId=null] - 关联 salespersons.id（可与 userId 不同或单独传入）
 * @param {string} [options.reason='credential_revoked'] - 吊销原因
 * @param {number} [options.nowMs=Date.now()] - 时间戳（毫秒）
 * @param {string|null} [options.excludeSessionId=null] - 保留的当前 user_sessions.id（如本人改密保当前设备）
 * @param {boolean} [options.skipUserTokenVersionBump=false] - 调用方已在同 batch 递增或删除 users 行时设为 true
 * @param {boolean} [options.skipSalespersonTokenVersionBump=false] - 调用方已在同 batch 递增或删除 salespersons 行时设为 true
 * @returns {Array<D1PreparedStatement>}
 */
export function buildRevokeAllUserCredentialsStatements(
  db,
  {
    userId = null,
    salespersonId = null,
    reason = 'credential_revoked',
    nowMs = Date.now(),
    excludeSessionId = null,
    skipUserTokenVersionBump = false,
    skipSalespersonTokenVersionBump = false,
  } = {}
) {
  if (!db || typeof db.prepare !== 'function') {
    return [];
  }

  const normalizedUserId = userId ? String(userId).trim() : null;
  const normalizedSalespersonId = salespersonId ? String(salespersonId).trim() : null;
  if (!normalizedUserId && !normalizedSalespersonId) {
    return [];
  }

  const timestamp = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const normalizedReason = String(reason || 'credential_revoked').trim() || 'credential_revoked';
  const statements = [];

  if (normalizedUserId) {
    if (!skipUserTokenVersionBump) {
      statements.push(
        db
          .prepare(
            'UPDATE users SET token_version = COALESCE(token_version, 1) + 1, updated_at = ? WHERE id = ?'
          )
          .bind(timestamp, normalizedUserId)
      );
    }

    if (excludeSessionId) {
      statements.push(
        db
          .prepare(
            `UPDATE user_sessions
             SET revoked_at = COALESCE(revoked_at, ?),
                 revoke_reason = COALESCE(revoke_reason, ?)
             WHERE user_id = ?
               AND id != ?
               AND revoked_at IS NULL`
          )
          .bind(timestamp, normalizedReason, normalizedUserId, excludeSessionId)
      );
    } else {
      statements.push(
        db
          .prepare(
            `UPDATE user_sessions
             SET revoked_at = COALESCE(revoked_at, ?),
                 revoke_reason = COALESCE(revoke_reason, ?)
             WHERE user_id = ?
               AND revoked_at IS NULL`
          )
          .bind(timestamp, normalizedReason, normalizedUserId)
      );
    }

    if (!skipSalespersonTokenVersionBump) {
      if (normalizedSalespersonId && normalizedSalespersonId !== normalizedUserId) {
        statements.push(
          db
            .prepare(
              `UPDATE salespersons
               SET token_version = COALESCE(token_version, 1) + 1, updated_at = ?
               WHERE user_id = ? OR id = ? OR id = ?`
            )
            .bind(timestamp, normalizedUserId, normalizedUserId, normalizedSalespersonId)
        );
      } else {
        statements.push(
          db
            .prepare(
              `UPDATE salespersons
               SET token_version = COALESCE(token_version, 1) + 1, updated_at = ?
               WHERE user_id = ? OR id = ?`
            )
            .bind(timestamp, normalizedUserId, normalizedUserId)
        );
      }
    }

    if (normalizedSalespersonId && normalizedSalespersonId !== normalizedUserId) {
      statements.push(
        db
          .prepare(
            `UPDATE sales_sessions
             SET revoked_at = COALESCE(revoked_at, ?),
                 revoke_reason = COALESCE(revoke_reason, ?)
             WHERE revoked_at IS NULL
               AND (
                 salesperson_id IN (SELECT id FROM salespersons WHERE user_id = ? OR id = ?)
                 OR salesperson_id = ?
                 OR salesperson_id = ?
               )`
          )
          .bind(
            timestamp,
            normalizedReason,
            normalizedUserId,
            normalizedUserId,
            normalizedUserId,
            normalizedSalespersonId
          )
      );
    } else {
      statements.push(
        db
          .prepare(
            `UPDATE sales_sessions
             SET revoked_at = COALESCE(revoked_at, ?),
                 revoke_reason = COALESCE(revoke_reason, ?)
             WHERE revoked_at IS NULL
               AND (
                 salesperson_id IN (SELECT id FROM salespersons WHERE user_id = ? OR id = ?)
                 OR salesperson_id = ?
               )`
          )
          .bind(timestamp, normalizedReason, normalizedUserId, normalizedUserId, normalizedUserId)
      );
    }

    statements.push(
      db
        .prepare(
          `UPDATE oauth_tokens
           SET revoked = 1,
               revoked_at = COALESCE(revoked_at, ?)
           WHERE user_id = ?
             AND revoked = 0`
        )
        .bind(timestamp, normalizedUserId)
    );

    statements.push(
      db
        .prepare('UPDATE oauth_authorization_codes SET used = 1 WHERE user_id = ? AND used = 0')
        .bind(normalizedUserId)
    );

    return statements;
  }

  // 仅传入 salespersonId 的历史路由场景：同时覆盖关联 users / user_sessions / OAuth 凭证
  if (!skipSalespersonTokenVersionBump) {
    statements.push(
      db
        .prepare(
          'UPDATE salespersons SET token_version = COALESCE(token_version, 1) + 1, updated_at = ? WHERE id = ?'
        )
        .bind(timestamp, normalizedSalespersonId)
    );
  }

  statements.push(
    db
      .prepare(
        `UPDATE sales_sessions
         SET revoked_at = COALESCE(revoked_at, ?),
             revoke_reason = COALESCE(revoke_reason, ?)
         WHERE salesperson_id = ?
           AND revoked_at IS NULL`
      )
      .bind(timestamp, normalizedReason, normalizedSalespersonId)
  );

  if (!skipUserTokenVersionBump) {
    statements.push(
      db
        .prepare(
          `UPDATE users
           SET token_version = COALESCE(token_version, 1) + 1, updated_at = ?
           WHERE id = ? OR id IN (SELECT user_id FROM salespersons WHERE id = ? AND user_id IS NOT NULL)`
        )
        .bind(timestamp, normalizedSalespersonId, normalizedSalespersonId)
    );
  }

  statements.push(
    db
      .prepare(
        `UPDATE user_sessions
         SET revoked_at = COALESCE(revoked_at, ?),
             revoke_reason = COALESCE(revoke_reason, ?)
         WHERE revoked_at IS NULL
           AND (
             user_id = ?
             OR user_id IN (SELECT user_id FROM salespersons WHERE id = ? AND user_id IS NOT NULL)
           )`
      )
      .bind(timestamp, normalizedReason, normalizedSalespersonId, normalizedSalespersonId)
  );

  statements.push(
    db
      .prepare(
        `UPDATE oauth_tokens
         SET revoked = 1,
             revoked_at = COALESCE(revoked_at, ?)
         WHERE revoked = 0
           AND (
             user_id = ?
             OR user_id IN (SELECT user_id FROM salespersons WHERE id = ? AND user_id IS NOT NULL)
           )`
      )
      .bind(timestamp, normalizedSalespersonId, normalizedSalespersonId)
  );

  statements.push(
    db
      .prepare(
        `UPDATE oauth_authorization_codes
         SET used = 1
         WHERE used = 0
           AND (
             user_id = ?
             OR user_id IN (SELECT user_id FROM salespersons WHERE id = ? AND user_id IS NOT NULL)
           )`
      )
      .bind(normalizedSalespersonId, normalizedSalespersonId)
  );

  return statements;
}

/**
 * 单批原子执行全渠道凭证吊销。
 */
export async function revokeAllUserCredentials(db, options = {}) {
  const statements = buildRevokeAllUserCredentialsStatements(db, options);
  if (statements.length === 0) return [];
  return executeAtomicBatch(db, statements);
}
