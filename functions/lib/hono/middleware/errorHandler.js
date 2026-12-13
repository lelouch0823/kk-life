import { AppError } from '../errors.js';
import { isD1QuotaExceededError } from '../../db/errors.js';
import { redactSensitiveText } from '../../../api/utils/sanitize.js';
import {
  getAuditScheduler,
  getRequestAuditContext,
  inferAuditDomainFromPath,
  inferAuditTargetFromPath,
  recordAuditEvent,
  setAuditFailureRecorded,
  shouldAuditRequest,
} from '../_shared/audit-helpers.js';

const LEGACY_ERROR_STATUS_MAP = Object.freeze({
  ValidationError: 400,
  AuthenticationError: 401,
  AuthorizationError: 403,
  NotFoundError: 404,
  ConflictError: 409,
  RateLimitError: 429,
});

/**
 * 全局错误处理句柄 (app.onError)
 *
 * 安全红线（CORE-09 / CORE-17）：
 * 1. 仅 `err instanceof AppError` 或显式白名单 `LEGACY_ERROR_STATUS_MAP[err.name]` 视为客户端安全错误；
 *    严禁因第三方错误对象偶然带 `err.statusCode`（鸭子类型）而对外泄露原始内部 `err.message`。
 * 2. 写入 `audit_logs.metadata.error_detail` 与控制台日志的异常消息必须经 `redactSensitiveText` 值级脱敏。
 */
export function errorHandler(err, c) {
  const traceId = c.get('traceId') || null;
  const isD1QuotaError = isD1QuotaExceededError(err);

  const isTrustedDomainError =
    err instanceof AppError ||
    Boolean(err?.name && Object.prototype.hasOwnProperty.call(LEGACY_ERROR_STATUS_MAP, err.name));

  const resolvedStatus = isD1QuotaError
    ? 503
    : isTrustedDomainError
      ? Number(err.statusCode) || LEGACY_ERROR_STATUS_MAP[err.name] || 500
      : 500;
  const status = Number.isInteger(resolvedStatus) && resolvedStatus >= 400 && resolvedStatus <= 599
    ? resolvedStatus
    : 500;

  const errorCode = isD1QuotaError
    ? 'D1_QUOTA_EXCEEDED'
    : isTrustedDomainError
      ? err.code || err.name || 'APP_ERROR'
      : 'INTERNAL_ERROR';

  const message = isD1QuotaError
    ? '数据库读写额度已达上限，请升级 Cloudflare D1 套餐或等待次日 00:00 UTC 重置后再试'
    : !isTrustedDomainError || (status >= 500 && !(err instanceof AppError))
      ? 'Internal Server Error'
      : err.message || 'Internal Server Error';

  const sanitizedMessage = redactSensitiveText(err?.message || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);

  console.error(
    JSON.stringify({
      ts: new Date().toISOString(),
      component: 'GlobalErrorHandler',
      traceId,
      method: c.req.method,
      path: c.req.path,
      status,
      errorCode,
      errorName: err?.name || 'Error',
      message: sanitizedMessage,
    })
  );

  // 将 trace ID 附加到 Sentry 事件（如果 Sentry 已初始化）
  try {
    const Sentry = globalThis.__SENTRY__;
    if (Sentry && traceId) {
      Sentry.setTag('traceId', traceId);
      Sentry.setContext('request', { traceId, path: c.req.path, method: c.req.method });
    }
  } catch {
    // Sentry 不可用时静默忽略
  }

  if (shouldAuditRequest(c.req.method, c.req.path) && c.env?.DB && !c.get('auditFailureRecorded')) {
    const auditContext = getRequestAuditContext(c);
    const domain = inferAuditDomainFromPath(c.req.path);
    const targetId = inferAuditTargetFromPath(c.req.path);
    const scheduler = getAuditScheduler(c);
    setAuditFailureRecorded(c);
    scheduler(
      recordAuditEvent(c.env.DB, {
        ...auditContext,
        userId: auditContext.actor_id,
        domain,
        action: `${domain}.${c.req.method.toLowerCase()}.failed`,
        result: 'failed',
        severity: status >= 500 ? 'critical' : 'high',
        targetType: domain,
        targetId,
        summary: `${c.req.method} ${c.req.path} failed`,
        metadata: {
          path: c.req.path,
          method: c.req.method,
          error_code: errorCode,
          status,
          error_name: err?.name || 'Error',
          ...(status >= 500 && sanitizedMessage
            ? {
                error_detail: sanitizedMessage,
              }
            : {}),
        },
        ip: auditContext.ip_address,
        user_agent: auditContext.user_agent,
      })
    );
  }

  return c.json(
    {
      success: false,
      error: message,
      code: errorCode,
      ...(traceId && { traceId }),
      // 仅在明确配置为开发环境时才返回堆栈
      ...(c.env?.ENVIRONMENT === 'development' && { stack: err?.stack }),
    },
    status
  );
}
