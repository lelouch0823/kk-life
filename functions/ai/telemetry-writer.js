import { generateId } from '../api/utils/id.js';
import { executeBatchChunks } from '../lib/db/batch.js';
import { serializeLogSafe } from './log-safe-serializer.js';
import { aiLogger } from './logger.js';

function normalizeSampleRate(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 1;
  return Math.min(1, Math.max(0, parsed));
}

/**
 * 基于 traceId/requestId 的确定性采样，确保同一请求轨迹不会跨 span 割裂
 * @param {string} seed
 * @param {number} sampleRate
 * @returns {boolean}
 */
export function shouldSampleTelemetry(seed = '', sampleRate = 1) {
  const rate = normalizeSampleRate(sampleRate);
  if (rate >= 1) return true;
  if (rate <= 0) return false;

  const text = String(seed || '');
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const normalized = (hash >>> 0) / 0x1_0000_0000;
  return normalized < rate;
}

function buildTraceStatement(db, trace) {
  return db
    .prepare(
      `
      INSERT INTO ai_request_traces (
        request_id, trace_id, user_id, route_type, model, retry_count, tool_rounds,
        quota_decision, safety_decision, final_status, cancellation_reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
    )
    .bind(
      trace.requestId,
      trace.traceId || trace.requestId,
      trace.userId || null,
      trace.routeType || null,
      trace.model || null,
      Number(trace.retryCount || 0),
      Number(trace.toolRounds || 0),
      trace.quotaDecision || null,
      trace.safetyDecision || null,
      trace.finalStatus || null,
      trace.cancellationReason || null,
      Number(trace.createdAt || Date.now())
    );
}

function buildSpanStatement(db, span) {
  return db
    .prepare(
      `
      INSERT INTO ai_request_spans (
        id, request_id, span_type, status, detail, duration_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `
    )
    .bind(
      span.id || generateId(),
      span.requestId,
      span.spanType,
      span.status || null,
      span.detail
        ? serializeLogSafe({ payload: span.detail, maxLength: 4000 }).serialized
        : null,
      span.durationMs ?? null,
      Number(span.createdAt || Date.now())
    );
}

function buildUsageDailyStatement(db, usage, includeTokenUsage) {
  const estimatedTokens = includeTokenUsage ? Number(usage.estimatedTokens || 0) : 0;
  return db
    .prepare(
      `
      INSERT INTO ai_request_usage_daily (
        usage_date, user_id, request_count, estimated_tokens
      ) VALUES (?, ?, ?, ?)
      ON CONFLICT(usage_date, user_id) DO UPDATE SET
        request_count = request_count + excluded.request_count,
        estimated_tokens = estimated_tokens + excluded.estimated_tokens
    `
    )
    .bind(
      usage.usageDate,
      usage.userId,
      Number(usage.requestCount || 0),
      estimatedTokens
    );
}

export function createAITelemetryWriter({
  db,
  enabled = true,
  sampleRate = 1,
  includeTokenUsage = true,
} = {}) {
  const isEnabled = enabled !== false;
  const resolvedSampleRate = normalizeSampleRate(sampleRate);
  const trackTokens = includeTokenUsage !== false;

  return {
    async writeTrace(trace = {}) {
      if (!isEnabled || !db?.prepare || !trace) return null;
      await buildTraceStatement(db, trace).run();
      return trace;
    },

    async writeSpans(spans = []) {
      if (!isEnabled || !db?.prepare || !Array.isArray(spans) || spans.length === 0) return [];
      const statements = spans.map((span) => buildSpanStatement(db, span));
      if (typeof db.batch === 'function') {
        await executeBatchChunks(db, statements);
      } else {
        for (const stmt of statements) {
          await stmt.run();
        }
      }
      return spans;
    },

    async writeUsageDaily(usage = {}) {
      if (!isEnabled || !db?.prepare || !usage) return null;
      await buildUsageDailyStatement(db, usage, trackTokens).run();
      return usage;
    },

    /**
     * 将 trace + spans + usageDaily 合并为单次 D1 批处理写入（支持 enabled / sampleRate / includeTokenUsage 开关）
     */
    async writeAll({ trace = null, spans = [], usageDaily = null } = {}) {
      if (!isEnabled || !db?.prepare) return;

      const sampleSeed = trace?.traceId || trace?.requestId || spans?.[0]?.requestId || '';
      const sampled = shouldSampleTelemetry(sampleSeed, resolvedSampleRate);

      const statements = [];
      if (sampled && trace) {
        statements.push(buildTraceStatement(db, trace));
      }
      if (sampled && Array.isArray(spans) && spans.length > 0) {
        for (const span of spans) {
          statements.push(buildSpanStatement(db, span));
        }
      }
      if (usageDaily) {
        statements.push(buildUsageDailyStatement(db, usageDaily, trackTokens));
      }

      if (statements.length === 0) return;

      try {
        if (typeof db.batch === 'function') {
          await executeBatchChunks(db, statements);
        } else {
          for (const stmt of statements) {
            await stmt.run();
          }
        }
      } catch (error) {
        aiLogger.error('[AI TelemetryWriter]', {
          event: 'write_all_failed',
          statementCount: statements.length,
          message: error?.message || String(error),
        });
        // 隔离 trace/spans 批写失败，尽力单独补写 usageDaily 确保用量统计不丢
        if (usageDaily) {
          try {
            await buildUsageDailyStatement(db, usageDaily, trackTokens).run();
          } catch {
            // 忽略二次落盘异常
          }
        }
      }
    },
  };
}
