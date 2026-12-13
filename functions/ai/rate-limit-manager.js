/**
 * AI 配额限流管理器
 *
 * 架构设计（AI-04）：
 * - 生产优先使用 D1 原子配额桶（`ai_rate_limit_buckets`，迁移 0123），在单次 `executeAtomicBatch` 内
 *   同时原子递增 `rpm` / `tpd` / `image_rpm` 并用 `buildPreviousWriteAssertionStatement` 断言回滚，
 *   彻底根除 KV 读改写并发竞态与半扣减脏数据。
 * - 仅在无 D1 绑定时回退 KV（保留历史单测兼容）。
 * - 修复 `requestsPerMinute <= 0` 或 `NaN` 时的死锁判定：<= 0 视为未启用该维上限。
 */

import { executeAtomicBatch } from '../lib/db/batch.js';
import { buildPreviousWriteAssertionStatement } from '../lib/db/assertions.js';

/** 一分钟的毫秒数 */
const MINUTE_MS = 60_000;
/** 一天的毫秒数 */
const DAY_MS = 24 * 60 * 60 * 1000;
/** KV 限流数据 TTL：2 天（秒） */
const RATE_LIMIT_KV_TTL = 2 * 24 * 60 * 60;

function toDateKey(timestamp) {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function toWindowKey(timestamp, windowMs) {
  return Math.floor(timestamp / windowMs);
}

function parseCount(value) {
  const parsed = Number.parseInt(String(value ?? '0'), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function normalizePositiveLimit(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

function normalizeTokenCost(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : 0;
}

function isAssertionRollbackError(error) {
  const msg = String(error?.message || error || '').toLowerCase();
  return msg.includes('malformed json') || msg.includes('json_extract');
}

function buildAtomicBucketUpsertStatement(
  db,
  { identity, bucketType, bucketKey, delta, limit, expiresAt, updatedAt }
) {
  // 使用 SELECT ... WHERE delta <= limit 防止首次插入绕过限额，
  // 并在 ON CONFLICT DO UPDATE 中强制校验 used + excluded.used <= limit，
  // 紧跟 buildPreviousWriteAssertionStatement(db, 1) 实现整批原子回滚。
  return db
    .prepare(
      `INSERT INTO ai_rate_limit_buckets (
        identity, bucket_type, bucket_key, used, expires_at, updated_at
      )
      SELECT ?, ?, ?, ?, ?, ?
      WHERE ? <= ?
      ON CONFLICT(identity, bucket_type, bucket_key) DO UPDATE SET
        used = ai_rate_limit_buckets.used + excluded.used,
        expires_at = excluded.expires_at,
        updated_at = excluded.updated_at
      WHERE ai_rate_limit_buckets.used + excluded.used <= ?`
    )
    .bind(identity, bucketType, bucketKey, delta, expiresAt, updatedAt, delta, limit, limit);
}

function buildBucketReadStatement(db, { identity, minuteKeyStr, dayKey }) {
  return db
    .prepare(
      `SELECT bucket_type, used
       FROM ai_rate_limit_buckets
       WHERE identity = ?
         AND (
           (bucket_type = 'rpm' AND bucket_key = ?)
           OR (bucket_type = 'tpd' AND bucket_key = ?)
           OR (bucket_type = 'image_rpm' AND bucket_key = ?)
         )`
    )
    .bind(identity, minuteKeyStr, dayKey, minuteKeyStr);
}

function extractBucketUsageMap(rows = []) {
  const usage = { rpm: 0, tpd: 0, image_rpm: 0 };
  if (!Array.isArray(rows)) return usage;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const type = String(row.bucket_type || '');
    if (Object.prototype.hasOwnProperty.call(usage, type)) {
      usage[type] = parseCount(row.used);
    }
  }
  return usage;
}

function createD1RateLimitManager({ db, now }) {
  return {
    backend: 'd1',

    async checkAndConsume({
      userId,
      requestsPerMinute,
      estimatedTokens = 0,
      tokensPerDay,
      imageRequestsPerMinute = null,
      imageBearing = false,
    } = {}) {
      const ts = now();
      const identity = String(userId || 'anonymous').trim() || 'anonymous';
      const minuteKey = toWindowKey(ts, MINUTE_MS);
      const minuteKeyStr = String(minuteKey);
      const dayKey = toDateKey(ts);
      const minuteExpiresAt = (minuteKey + 2) * MINUTE_MS;
      const dayExpiresAt = ts + 2 * DAY_MS;

      const rpmLimit = normalizePositiveLimit(requestsPerMinute);
      const tpdLimit = normalizePositiveLimit(tokensPerDay);
      const imgRpmLimit = imageBearing ? normalizePositiveLimit(imageRequestsPerMinute) : 0;
      const tokensDelta = normalizeTokenCost(estimatedTokens);

      const statements = [];
      if (rpmLimit > 0) {
        statements.push(
          buildAtomicBucketUpsertStatement(db, {
            identity,
            bucketType: 'rpm',
            bucketKey: minuteKeyStr,
            delta: 1,
            limit: rpmLimit,
            expiresAt: minuteExpiresAt,
            updatedAt: ts,
          }),
          buildPreviousWriteAssertionStatement(db, 1)
        );
      }

      if (tpdLimit > 0 && tokensDelta > 0) {
        statements.push(
          buildAtomicBucketUpsertStatement(db, {
            identity,
            bucketType: 'tpd',
            bucketKey: dayKey,
            delta: tokensDelta,
            limit: tpdLimit,
            expiresAt: dayExpiresAt,
            updatedAt: ts,
          }),
          buildPreviousWriteAssertionStatement(db, 1)
        );
      }

      if (imgRpmLimit > 0) {
        statements.push(
          buildAtomicBucketUpsertStatement(db, {
            identity,
            bucketType: 'image_rpm',
            bucketKey: minuteKeyStr,
            delta: 1,
            limit: imgRpmLimit,
            expiresAt: minuteExpiresAt,
            updatedAt: ts,
          }),
          buildPreviousWriteAssertionStatement(db, 1)
        );
      }

      if (statements.length === 0) {
        return {
          allowed: true,
          reason: null,
          remaining: {
            requests: rpmLimit,
            tokens: tpdLimit,
          },
        };
      }

      // 将消费后读取拼入同一 D1 batch 末尾，成功路径仅 1 次 DB 往返
      statements.push(buildBucketReadStatement(db, { identity, minuteKeyStr, dayKey }));

      try {
        const batchResults = await executeAtomicBatch(db, statements);
        const lastResult = Array.isArray(batchResults)
          ? batchResults[batchResults.length - 1]
          : null;
        const rows = Array.isArray(lastResult?.results) ? lastResult.results : [];
        const usage = extractBucketUsageMap(rows);
        const usedRpm = rows.length > 0 ? usage.rpm : rpmLimit > 0 ? 1 : 0;
        const usedTpd = rows.length > 0 ? usage.tpd : tpdLimit > 0 ? tokensDelta : 0;

        return {
          allowed: true,
          reason: null,
          remaining: {
            requests: rpmLimit > 0 ? Math.max(0, rpmLimit - usedRpm) : 0,
            tokens: tpdLimit > 0 ? Math.max(0, tpdLimit - usedTpd) : 0,
          },
        };
      } catch (err) {
        if (!isAssertionRollbackError(err)) {
          throw err;
        }

        // 整批已原子回滚（无半扣减），回读当前真实水位并精确定位触发限额的维度
        const readResult = await buildBucketReadStatement(db, {
          identity,
          minuteKeyStr,
          dayKey,
        }).all();
        const usage = extractBucketUsageMap(readResult?.results || []);

        let reason = 'rpm_exceeded';
        if (rpmLimit > 0 && usage.rpm + 1 > rpmLimit) {
          reason = 'rpm_exceeded';
        } else if (tpdLimit > 0 && tokensDelta > 0 && usage.tpd + tokensDelta > tpdLimit) {
          reason = 'tpd_exceeded';
        } else if (imgRpmLimit > 0 && usage.image_rpm + 1 > imgRpmLimit) {
          reason = 'image_rpm_exceeded';
        }

        return {
          allowed: false,
          reason,
          remaining: {
            requests: rpmLimit > 0 ? Math.max(0, rpmLimit - usage.rpm) : 0,
            tokens: tpdLimit > 0 ? Math.max(0, tpdLimit - usage.tpd) : 0,
          },
        };
      }
    },
  };
}

function createKvRateLimitManager({ kv, now }) {
  return {
    backend: 'kv',

    async checkAndConsume({
      userId,
      requestsPerMinute,
      estimatedTokens = 0,
      tokensPerDay,
      imageRequestsPerMinute = null,
      imageBearing = false,
    } = {}) {
      const ts = now();
      const identity = String(userId || 'anonymous').trim() || 'anonymous';
      const minuteKey = toWindowKey(ts, MINUTE_MS);
      const dayKey = toDateKey(ts);

      const rpmLimit = normalizePositiveLimit(requestsPerMinute);
      const tpdLimit = normalizePositiveLimit(tokensPerDay);
      const imgRpmLimit = imageBearing ? normalizePositiveLimit(imageRequestsPerMinute) : 0;
      const tokensDelta = normalizeTokenCost(estimatedTokens);

      const consolidatedKey = `ai_quota:${identity}`;
      const raw = await kv.get(consolidatedKey, 'json');
      const data = raw && typeof raw === 'object' ? raw : {};

      const currentRequests = data.rpmWindow === minuteKey ? parseCount(data.rpm) : 0;
      const currentTokens = data.tpdDay === dayKey ? parseCount(data.tpd) : 0;
      const currentImageRequests = data.imgWindow === minuteKey ? parseCount(data.imgRpm) : 0;

      if (rpmLimit > 0 && currentRequests >= rpmLimit) {
        return {
          allowed: false,
          reason: 'rpm_exceeded',
          remaining: {
            requests: 0,
            tokens: tpdLimit > 0 ? Math.max(0, tpdLimit - currentTokens) : 0,
          },
        };
      }

      if (tpdLimit > 0 && currentTokens + tokensDelta > tpdLimit) {
        return {
          allowed: false,
          reason: 'tpd_exceeded',
          remaining: {
            requests: rpmLimit > 0 ? Math.max(0, rpmLimit - currentRequests) : 0,
            tokens: 0,
          },
        };
      }

      if (imgRpmLimit > 0 && currentImageRequests >= imgRpmLimit) {
        return {
          allowed: false,
          reason: 'image_rpm_exceeded',
          remaining: {
            requests: rpmLimit > 0 ? Math.max(0, rpmLimit - currentRequests) : 0,
            tokens: tpdLimit > 0 ? Math.max(0, tpdLimit - currentTokens) : 0,
          },
        };
      }

      const updated = {
        rpm: rpmLimit > 0 ? currentRequests + 1 : currentRequests,
        rpmWindow: minuteKey,
        tpd: tpdLimit > 0 ? currentTokens + tokensDelta : currentTokens,
        tpdDay: dayKey,
        imgRpm: imgRpmLimit > 0 ? currentImageRequests + 1 : currentImageRequests,
        imgWindow: minuteKey,
      };
      await kv.put(consolidatedKey, JSON.stringify(updated), { expirationTtl: RATE_LIMIT_KV_TTL });

      return {
        allowed: true,
        reason: null,
        remaining: {
          requests: rpmLimit > 0 ? Math.max(0, rpmLimit - updated.rpm) : 0,
          tokens: tpdLimit > 0 ? Math.max(0, tpdLimit - updated.tpd) : 0,
        },
      };
    },
  };
}

export function createAIRateLimitManager({ db = null, kv = null, now = () => Date.now() } = {}) {
  if (db && typeof db.prepare === 'function' && typeof db.batch === 'function') {
    return createD1RateLimitManager({ db, now });
  }
  if (kv) {
    return createKvRateLimitManager({ kv, now });
  }
  throw new Error('D1 or KV binding is required for AI rate limit manager');
}
