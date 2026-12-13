/**
 * 统一 Cron 端点守卫与运行器（guardCronRoute）
 *
 * 为全部保留 Pages 文件式 Cron 端点提供统一架构壳层：
 * 1. HTTP 方法白名单校验（非允许方法返回 405 + Allow 头）。
 * 2. 强密钥 fail-closed 鉴权（`isCronAuthorizedAsync` 固定 SHA-256 `timingSafeEqual`）。
 * 3. 基于 `OutboxRuntimeStateRepository` 的 UUID 唯一租约重入锁 + `finally` 容错释放。
 * 4. 统一安全响应头：`X-Trace-Id`、`X-Request-Id`、`Cache-Control: private, no-store, max-age=0`、
 *    `X-Content-Type-Options: nosniff`、`Referrer-Policy`、`Strict-Transport-Security`。
 * 5. 结构化 JSON 日志 + 500 脱敏（绝不向调用方回显内部异常详情）+ 容错运维审计日志。
 *
 * @module lib/cron/runner
 */

import { isCronAuthorizedAsync } from '../../api/utils/cron-auth.js';
import { jsonResponse } from '../../api/utils/response.js';
import { redactSensitiveText } from '../../api/utils/sanitize.js';
import { generateId } from '../../api/utils/id.js';
import { OutboxRuntimeStateRepository } from '../../repositories/OutboxRuntimeStateRepository.js';
import { safeWaitUntil } from '../async/wait-until.js';

const CRON_SECURITY_HEADERS = Object.freeze({
  'Cache-Control': 'private, no-store, max-age=0',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
});

function withCronSecurityHeaders(response, traceId, extraHeaders = {}) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CRON_SECURITY_HEADERS)) {
    headers.set(key, value);
  }
  headers.set('X-Trace-Id', traceId);
  headers.set('X-Request-Id', traceId);
  for (const [key, value] of Object.entries(extraHeaders)) {
    if (value !== undefined && value !== null) {
      headers.set(key, String(value));
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function logCronEvent(level, payload) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    component: 'cron-runner',
    level,
    ...payload,
  });
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

async function writeCronAuditLogBestEffort(db, {
  scope,
  traceId,
  result,
  severity,
  durationMs,
  summary,
  metadata,
}) {
  if (!db || typeof db.prepare !== 'function') return;
  try {
    const nowMs = Date.now();
    await db
      .prepare(
        `INSERT INTO audit_logs (
           id, user_id, actor_type, actor_id, actor_name, actor_role,
           source_app, request_id, trace_id, domain, action, result, severity,
           target_type, target_id, target_label, summary, payload, changes_json,
           metadata_json, ip_address, user_agent, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        generateId(),
        null,
        'system',
        'cron',
        'cron',
        'system',
        'cron',
        traceId,
        traceId,
        'cron',
        `cron.${scope}`,
        result,
        severity,
        'cron_job',
        scope,
        scope,
        redactSensitiveText(summary).slice(0, 240),
        null,
        null,
        JSON.stringify({
          scope,
          durationMs,
          ...(metadata || {}),
        }),
        null,
        'cloudflare-cron',
        nowMs
      )
      .run();
  } catch (err) {
    console.warn(`[cron-runner] failed to write audit log for ${scope}:`, err?.message || err);
  }
}

/**
 * 统一 Cron 端点守卫执行器。
 *
 * @param {{ request: Request, env?: Record<string, any>, waitUntil?: Function }} context
 * @param {object} options
 * @param {string} options.scope - 任务作用域标识（如 'backup'、'outbox'、'reconcile'、'reminders'、'visual-index'）
 * @param {number} [options.leaseMs=120000] - 重入锁租约时长（毫秒）
 * @param {string[]} [options.allowedMethods=['GET', 'POST']] - 允许的 HTTP 方法
 * @param {boolean} [options.useLease=true] - 是否启用 D1 租约重入锁
 * @param {(ctx: { request: Request, env: Record<string, any>, traceId: string, lease: any, context: any }) => Promise<Response|object>} options.handler
 * @returns {Promise<Response>}
 */
export async function guardCronRoute(
  context,
  {
    scope,
    leaseMs = 120000,
    allowedMethods = ['GET', 'POST'],
    useLease = true,
    handler,
  } = {}
) {
  const request = context?.request;
  const env = context?.env || {};
  const startedAt = Date.now();
  const traceId =
    request?.headers?.get?.('X-Trace-Id') ||
    request?.headers?.get?.('X-Request-Id') ||
    generateId();
  const normalizedScope = String(scope || 'unknown').trim() || 'unknown';
  const allowedUpper = (Array.isArray(allowedMethods) ? allowedMethods : ['GET', 'POST']).map((m) =>
    String(m).toUpperCase()
  );

  // 1. 方法白名单检查
  const method = String(request?.method || 'GET').toUpperCase();
  if (!allowedUpper.includes(method)) {
    const res = jsonResponse(
      {
        success: false,
        error: 'Method Not Allowed',
        code: 'METHOD_NOT_ALLOWED',
        traceId,
      },
      405,
      { Allow: allowedUpper.join(', ') }
    );
    return withCronSecurityHeaders(res, traceId);
  }

  // 2. 鉴权检查（远端环境弱密钥 fail-closed + 固定 SHA-256 恒时比对）
  const authorized = await isCronAuthorizedAsync(request, env);
  if (!authorized) {
    logCronEvent('warn', {
      scope: normalizedScope,
      traceId,
      method,
      status: 401,
      event: 'unauthorized',
    });
    const res = jsonResponse(
      {
        success: false,
        error: 'Unauthorized',
        code: 'UNAUTHORIZED',
        traceId,
      },
      401
    );
    return withCronSecurityHeaders(res, traceId);
  }

  // 3. UUID 唯一租约重入锁
  let runtimeRepo = null;
  let lease = null;
  const leaseScope = normalizedScope.startsWith('cron:')
    ? normalizedScope
    : `cron:${normalizedScope}`;

  if (useLease && env?.DB && typeof env.DB.prepare === 'function') {
    runtimeRepo = new OutboxRuntimeStateRepository(env.DB, {
      scope: leaseScope,
      leaseMs,
      minRunIntervalMs: 0,
    });
    const workerId = `cron:${normalizedScope}:${generateId()}`;
    try {
      lease = await runtimeRepo.tryAcquire({
        scope: leaseScope,
        workerId,
        leaseMs,
        minRunIntervalMs: 0,
        force: true,
      });
    } catch (err) {
      logCronEvent('error', {
        scope: normalizedScope,
        traceId,
        event: 'lease_acquire_error',
        error: redactSensitiveText(err?.message || String(err)).slice(0, 200),
      });
      const res = jsonResponse(
        {
          success: false,
          error: 'Internal Server Error',
          code: 'CRON_LEASE_ERROR',
          traceId,
        },
        500
      );
      return withCronSecurityHeaders(res, traceId);
    }

    if (!lease) {
      const durationMs = Date.now() - startedAt;
      logCronEvent('info', {
        scope: normalizedScope,
        traceId,
        durationMs,
        event: 'skipped_lease_held',
      });
      const res = jsonResponse(
        {
          success: true,
          skipped: true,
          reason: 'lease_held',
          scope: normalizedScope,
          traceId,
        },
        200
      );
      return withCronSecurityHeaders(res, traceId);
    }
  }

  // 4. 执行业务 handler + finally 容错释放租约 + 500 脱敏 + 审计
  let handlerFailed = false;
  let errorDetailForAudit = null;
  try {
    const result = await handler({
      request,
      env,
      traceId,
      lease,
      context,
    });

    const durationMs = Date.now() - startedAt;
    const response =
      result instanceof Response
        ? withCronSecurityHeaders(result, traceId)
        : withCronSecurityHeaders(
            jsonResponse(
              result && typeof result === 'object' ? { ...result, traceId } : { success: true, data: result, traceId },
              200
            ),
            traceId
          );

    const isSuccessStatus = response.status < 400;
    logCronEvent(isSuccessStatus ? 'info' : 'warn', {
      scope: normalizedScope,
      traceId,
      method,
      status: response.status,
      durationMs,
      event: 'completed',
    });

    safeWaitUntil(
      context,
      () =>
        writeCronAuditLogBestEffort(env.DB, {
          scope: normalizedScope,
          traceId,
          result: isSuccessStatus ? 'success' : 'failed',
          severity: isSuccessStatus ? 'low' : 'medium',
          durationMs,
          summary: `Cron ${normalizedScope} completed with status ${response.status}`,
          metadata: { status: response.status },
        }),
      `cron-audit:${normalizedScope}`
    );

    return response;
  } catch (err) {
    handlerFailed = true;
    const durationMs = Date.now() - startedAt;
    errorDetailForAudit = redactSensitiveText(err?.message || String(err)).slice(0, 200);

    logCronEvent('error', {
      scope: normalizedScope,
      traceId,
      method,
      status: 500,
      durationMs,
      event: 'failed',
      error: errorDetailForAudit,
    });

    safeWaitUntil(
      context,
      () =>
        writeCronAuditLogBestEffort(env.DB, {
          scope: normalizedScope,
          traceId,
          result: 'failed',
          severity: 'high',
          durationMs,
          summary: `Cron ${normalizedScope} execution failed`,
          metadata: { error_detail: errorDetailForAudit },
        }),
      `cron-audit-err:${normalizedScope}`
    );

    // 500 强制脱敏，绝不向外部透传内部异常原文
    const res = jsonResponse(
      {
        success: false,
        error: 'Internal Server Error',
        code: 'INTERNAL_ERROR',
        traceId,
      },
      500
    );
    return withCronSecurityHeaders(res, traceId);
  } finally {
    if (runtimeRepo && lease?.leaseToken) {
      try {
        await runtimeRepo.finishLease({
          scope: leaseScope,
          leaseToken: lease.leaseToken,
          failed: handlerFailed ? 1 : 0,
        });
      } catch (releaseErr) {
        logCronEvent('warn', {
          scope: normalizedScope,
          traceId,
          event: 'lease_release_failed',
          error: redactSensitiveText(releaseErr?.message || String(releaseErr)).slice(0, 200),
        });
      }
    }
  }
}
