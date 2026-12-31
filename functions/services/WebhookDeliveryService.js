import { generateHmacSignature, MSG } from '../_shared/utils.js';
import { safeJsonParse } from '../api/utils/json.js';
import { redactSensitiveText } from '../api/utils/sanitize.js';
import { isRemoteProtectedEnv } from '../api/utils/secret-guard.js';
import { WebhookRepository } from '../repositories/WebhookRepository.js';
import { runConcurrent } from '../lib/async/runConcurrent.js';
import { BadRequestError, ConflictError, NotFoundError } from '../lib/hono/errors.js';
import { assertSafeExternalUrl } from '../lib/hono/_shared/url-security.js';
import { isForbiddenWebhookHeaderName } from '../lib/hono/schemas/webhook.js';
import { safeExternalFetch, cancelResponseBodySafely } from '../lib/net/safe-fetch.js';
import { toSafeEventActor, sanitizeDomainEventPayload } from './_shared/event-payload-sanitizer.js';

const DEFAULT_ENDPOINT_CONCURRENCY = 4;
const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_DELAY_MS = 60_000;
const MIN_RETRY_AFTER_MS = 5_000;
const MAX_RETRY_AFTER_MS = 300_000;
const DEFAULT_DELIVERY_LEASE_MS = 60_000;
const DEFAULT_MAX_BODY_CHARS = 2000;

export function classifyWebhookStatusCode(statusCode) {
  if (statusCode >= 200 && statusCode < 300) return 'delivered';
  // 禁止 3xx 自动重定向：将其视为配置/合约级终态失败，防止盲目重试探测内网跳转
  if (statusCode >= 300 && statusCode < 400) return 'terminal';
  if (statusCode === 408 || statusCode === 429) return 'retryable';
  if (statusCode >= 400 && statusCode < 500) return 'terminal';
  return 'retryable';
}

/**
 * 解析 HTTP Retry-After（支持整数秒或 HTTP-date），钳制到 [5s, 300s]
 */
export function parseRetryAfterDelayMs(response, nowTs = Date.now(), fallbackMs = DEFAULT_RETRY_DELAY_MS) {
  const raw = response?.headers?.get?.('retry-after');
  if (!raw) return fallbackMs;

  const trimmed = String(raw).trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Math.min(Math.max(seconds * 1000, MIN_RETRY_AFTER_MS), MAX_RETRY_AFTER_MS);
  }

  const parsedMs = Date.parse(trimmed);
  if (Number.isFinite(parsedMs)) {
    const delta = parsedMs - nowTs;
    return Math.min(Math.max(delta, MIN_RETRY_AFTER_MS), MAX_RETRY_AFTER_MS);
  }

  return fallbackMs;
}

/**
 * 流式读取响应体前缀（B14 + OUT-10）：
 * 按流分块解码，读满上限即 cancel；异常路径在 catch/finally 中显式 cancel + releaseLock 杜绝连接泄漏。
 */
export async function readBodyPrefix(response, maxChars = DEFAULT_MAX_BODY_CHARS) {
  let reader = null;
  let canceled = false;
  try {
    reader = response?.body?.getReader?.() || null;
    if (!reader) {
      if (typeof response?.text === 'function') {
        return String(await response.text()).slice(0, maxChars);
      }
      return '';
    }
    const decoder = new TextDecoder();
    let text = '';
    while (text.length < maxChars) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    if (text.length >= maxChars) {
      canceled = true;
      await reader.cancel().catch(() => {});
      return text.slice(0, maxChars);
    }
    return text + decoder.decode();
  } catch {
    if (reader && !canceled) {
      canceled = true;
      await reader.cancel().catch(() => {});
    } else if (!reader) {
      await cancelResponseBodySafely(response);
    }
    return '';
  } finally {
    try {
      reader?.releaseLock?.();
    } catch {
      // ignore lock release error
    }
  }
}

export function shouldAllowLocalhostWebhook(env = {}, options = {}) {
  // 远端受保护环境（production / preview）一律严禁任何开关放行 localhost/内网 Webhook
  if (isRemoteProtectedEnv(env)) {
    return false;
  }
  if (options?.allowLocalhostForTest === true) {
    return true;
  }
  const environment = String(env?.ENVIRONMENT || '').toLowerCase();
  return (
    environment === 'development' ||
    environment === 'test' ||
    env?.ALLOW_LOCALHOST_WEBHOOKS === '1'
  );
}

/**
 * 出站 Webhook 第二道敏感键裁剪与 Actor 白名单投影（防历史 Outbox/日志中的 PII 或会话字段外泄）
 */
export function sanitizeOutboundWebhookPayload(payload) {
  return sanitizeDomainEventPayload(payload);
}

/**
 * 使用标准 Headers 实例构建出站请求头：
 * 先写入过滤后的自定义头，最后用 .set() 写入系统协议头与双版本签名头，
 * 彻底杜绝小写键碰撞（如 x-webhook-signature / content-type）破坏 HMAC 验签。
 */
export async function buildWebhookRequestHeaders({
  customHeaders = {},
  eventType,
  deliveryKey = null,
  body,
  secret = null,
  timestampMs = Date.now(),
  signPayload = generateHmacSignature,
  userAgent = 'B1OCK-Index-Webhook/2.0',
}) {
  const headers = new Headers();

  if (customHeaders && typeof customHeaders === 'object') {
    for (const [rawKey, rawValue] of Object.entries(customHeaders)) {
      const key = String(rawKey || '').trim();
      if (!key || isForbiddenWebhookHeaderName(key)) continue;
      if (rawValue === undefined || rawValue === null) continue;
      const value = String(rawValue);
      if (/[\r\n]/.test(value)) continue;
      try {
        headers.set(key, value);
      } catch {
        // 跳过不合法的自定义头名
      }
    }
  }

  headers.set('Content-Type', 'application/json');
  headers.set('User-Agent', userAgent);
  if (eventType) {
    headers.set('X-Webhook-Event', String(eventType));
  }
  if (deliveryKey) {
    headers.set('X-Webhook-Delivery-Key', String(deliveryKey));
  }

  const tsSec = String(Math.floor(Number(timestampMs || Date.now()) / 1000));
  headers.set('X-Webhook-Timestamp', tsSec);

  if (secret) {
    const legacySignature = await signPayload(body, secret);
    const v2Signature = await signPayload(`${tsSec}.${body}`, secret);
    headers.set('X-Webhook-Signature', String(legacySignature));
    headers.set(
      'X-Webhook-Signature-V2',
      `t=${tsSec},v1=${String(v2Signature).replace(/^sha256=/, '')}`
    );
  }

  return headers;
}

function buildTestPayload(webhook, user, nowTs) {
  const entropy = crypto.randomUUID().slice(0, 8);
  return {
    event_id: `test_${nowTs}_${entropy}`,
    event_type: 'webhook.test',
    event_version: 1,
    occurred_at: new Date(nowTs).toISOString(),
    aggregate: {
      type: 'webhook',
      id: webhook.id,
    },
    payload: {
      message: 'This is a test webhook from B1OCK Index',
      webhook: { id: webhook.id, url: webhook.url },
      actor: toSafeEventActor(user) || { id: null, name: null },
    },
  };
}

const INVALID_RETRY_PAYLOAD_SENTINEL = Symbol('INVALID_RETRY_PAYLOAD');

function parseStoredRetryPayload(rawPayload) {
  if (rawPayload === null || rawPayload === undefined || rawPayload === '') {
    throw new BadRequestError('投递日志缺少原始载荷，禁止构造伪造载荷重试');
  }
  if (typeof rawPayload === 'string') {
    const parsed = safeJsonParse(rawPayload, INVALID_RETRY_PAYLOAD_SENTINEL);
    if (parsed === INVALID_RETRY_PAYLOAD_SENTINEL) {
      throw new BadRequestError('投递日志载荷 JSON 解析失败，无法重试');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new BadRequestError('投递日志载荷格式无效，无法重试');
    }
    return parsed;
  }
  if (typeof rawPayload === 'object' && !Array.isArray(rawPayload)) {
    return rawPayload;
  }
  throw new BadRequestError('投递日志载荷格式无效，无法重试');
}

function isUrlValidationError(error) {
  return error?.name === 'BadRequestError' || Number(error?.statusCode) === 400;
}

function formatSafeErrorMessage(error) {
  const raw = String(error?.message || error || 'network error');
  return redactSensitiveText(raw).slice(0, 500) || 'network error';
}

export class WebhookDeliveryService {
  constructor(db, deps = {}) {
    this.db = db;
    this.env = deps.env || {};
    this.webhookRepo = deps.webhookRepo || new WebhookRepository(db);
    this.fetch = deps.fetch || globalThis.fetch?.bind(globalThis);
    this.signPayload = deps.signPayload || generateHmacSignature;
    this.now = deps.now || (() => Date.now());
    this.endpointConcurrency = deps.endpointConcurrency || DEFAULT_ENDPOINT_CONCURRENCY;
    this.timeoutMs = deps.timeoutMs || DEFAULT_WEBHOOK_TIMEOUT_MS;
    this.leaseMs = deps.leaseMs || DEFAULT_DELIVERY_LEASE_MS;
    this.workerId = deps.workerId || `whw_${crypto.randomUUID()}`;
    this.allowLocalhostForTest = Boolean(deps.allowLocalhostForTest);
  }

  buildEnvelope(event = {}) {
    const canonicalEventId = event.event_id || event.id;
    const rawPayload = safeJsonParse(
      typeof event?.payload_json === 'string' ? event.payload_json || null : null,
      {}
    );
    return {
      event_id: canonicalEventId,
      event_type: event.event_type,
      event_version: event.event_version ?? 1,
      occurred_at: event.occurred_at ?? null,
      aggregate: {
        type: event.aggregate_type || null,
        id: event.aggregate_id || null,
      },
      payload: sanitizeOutboundWebhookPayload(rawPayload),
    };
  }

  async _executeHttpPost({ url, customHeaders, eventType, deliveryKey, payload, secret, userAgent }) {
    const startedAt = this.now();
    const body = JSON.stringify(payload);
    const headers = await buildWebhookRequestHeaders({
      customHeaders,
      eventType,
      deliveryKey,
      body,
      secret,
      timestampMs: startedAt,
      signPayload: this.signPayload,
      userAgent,
    });

    const allowLocalhost = shouldAllowLocalhostWebhook(this.env, {
      allowLocalhostForTest: this.allowLocalhostForTest,
    });
    let urlValidationFailed = false;
    try {
      assertSafeExternalUrl(url, { allowHttp: true, allowLocalhost });
    } catch (urlError) {
      urlValidationFailed = true;
      return {
        ok: false,
        urlValidationFailed,
        urlError,
        statusCode: null,
        responseText: formatSafeErrorMessage(urlError),
        durationMs: Math.max(this.now() - startedAt, 0),
        classification: 'terminal',
        nextRetryAt: null,
        error: formatSafeErrorMessage(urlError),
      };
    }

    try {
      const response = await safeExternalFetch(url, {
        method: 'POST',
        headers,
        body,
        timeoutMs: this.timeoutMs,
        allowHttp: true,
        allowLocalhost,
        rejectRedirect: false,
        fetchImpl: this.fetch,
      });

      const finishedAt = this.now();
      const durationMs = Math.max(finishedAt - startedAt, 0);
      const classification = classifyWebhookStatusCode(response.status);
      const ok = classification === 'delivered';

      let responseText = '';
      if (response.status >= 300 && response.status < 400) {
        await cancelResponseBodySafely(response);
        responseText = `HTTP redirect blocked (${response.status})`;
      } else {
        responseText = await readBodyPrefix(response, DEFAULT_MAX_BODY_CHARS);
      }

      const retryDelayMs =
        classification === 'retryable'
          ? parseRetryAfterDelayMs(response, finishedAt, DEFAULT_RETRY_DELAY_MS)
          : null;
      const nextRetryAt = retryDelayMs != null ? finishedAt + retryDelayMs : null;

      return {
        ok,
        urlValidationFailed: false,
        statusCode: response.status,
        responseText,
        durationMs,
        classification,
        nextRetryAt,
        error: ok ? null : responseText || `HTTP ${response.status}`,
      };
    } catch (error) {
      const finishedAt = this.now();
      const durationMs = Math.max(finishedAt - startedAt, 0);
      const isTerminal = isUrlValidationError(error);
      const classification = isTerminal ? 'terminal' : 'retryable';
      const nextRetryAt = classification === 'retryable' ? finishedAt + DEFAULT_RETRY_DELAY_MS : null;
      const safeMessage = formatSafeErrorMessage(error);

      return {
        ok: false,
        urlValidationFailed: isTerminal,
        urlError: isTerminal ? error : null,
        statusCode: null,
        responseText: safeMessage,
        durationMs,
        classification,
        nextRetryAt,
        error: safeMessage,
      };
    }
  }

  async deliverDomainEvent(event) {
    const endpoints = await this.webhookRepo.listActiveByEvent(event.event_type);
    if (!endpoints || endpoints.length === 0) {
      return {
        shouldRetry: false,
        nextRetryAt: null,
        deliveries: [],
      };
    }

    const canonicalEventId = event.event_id || event.id;
    const useEndpointStateMachine =
      typeof this.webhookRepo.claimEndpointDelivery === 'function' &&
      typeof this.webhookRepo.completeEndpointDelivery === 'function';

    const endpointStates =
      useEndpointStateMachine && typeof this.webhookRepo.getEndpointDeliveryStates === 'function'
        ? await this.webhookRepo.getEndpointDeliveryStates(
            canonicalEventId,
            endpoints.map((ep) => ep.id)
          )
        : null;

    // 兼容历史预迁移日志及不提供 webhook_deliveries 的测试 stub：单次批量查询避免 N+1
    const unseededDeliveryKeys = useEndpointStateMachine
      ? endpoints
          .filter((ep) => !endpointStates?.has(ep.id))
          .map((ep) => `${canonicalEventId}:${ep.id}:v1`)
      : endpoints.map((ep) => `${canonicalEventId}:${ep.id}:v1`);

    const legacyDeliveryStates =
      unseededDeliveryKeys.length > 0 && typeof this.webhookRepo.getDeliveryStates === 'function'
        ? await this.webhookRepo.getDeliveryStates(unseededDeliveryKeys)
        : null;
    const useBatchLegacyStates =
      legacyDeliveryStates instanceof Map || typeof legacyDeliveryStates?.get === 'function';

    const deliveries = await runConcurrent(
      endpoints,
      async (endpoint) => {
        const deliveryKey = `${canonicalEventId}:${endpoint.id}:v1`;
        const nowTs = this.now();

        if (useEndpointStateMachine) {
          return this._deliverToEndpointWithStateMachine({
            event,
            canonicalEventId,
            endpoint,
            deliveryKey,
            existingState: endpointStates?.get(endpoint.id) || null,
            legacyState: useBatchLegacyStates ? legacyDeliveryStates.get(deliveryKey) || null : null,
            nowTs,
          });
        }

        return this._deliverToEndpointLegacy({
          event,
          endpoint,
          deliveryKey,
          useBatchLegacyStates,
          legacyState: useBatchLegacyStates ? legacyDeliveryStates.get(deliveryKey) || null : null,
        });
      },
      this.endpointConcurrency
    );

    const retryableDeliveries = deliveries.filter(
      (delivery) =>
        delivery?.classification === 'retryable' ||
        delivery?.classification === 'in_flight' ||
        delivery?.classification === 'retry_wait' ||
        delivery?.classification === 'claimed_elsewhere'
    );
    const shouldRetry = retryableDeliveries.length > 0;
    const wakeCandidates = retryableDeliveries
      .map((item) => item?.nextRetryAt ?? item?.nextWakeAt)
      .filter((ts) => Number.isFinite(ts));
    const nextRetryAt = wakeCandidates.length > 0 ? Math.min(...wakeCandidates) : null;

    return {
      shouldRetry,
      nextRetryAt,
      // 仅持久化状态机按端点的实际认领次数收敛到 dead_letter；旧日志模式仍需父任务兜底。
      endpointRetryManaged: useEndpointStateMachine && shouldRetry && nextRetryAt !== null,
      deliveries,
    };
  }

  async _deliverToEndpointWithStateMachine({
    event,
    canonicalEventId,
    endpoint,
    deliveryKey,
    existingState,
    legacyState,
    nowTs,
  }) {
    if (existingState) {
      if (existingState.status === 'delivered') {
        return {
          webhookId: endpoint.id,
          deliveryKey,
          skipped: true,
          classification: 'already_delivered',
        };
      }
      if (existingState.status === 'terminal_failed') {
        return {
          webhookId: endpoint.id,
          deliveryKey,
          skipped: true,
          classification: 'terminal_skipped',
        };
      }
      if (existingState.status === 'dead_letter') {
        return {
          webhookId: endpoint.id,
          deliveryKey,
          skipped: true,
          classification: 'dead_letter_skipped',
        };
      }
      if (
        existingState.status === 'in_flight' &&
        Number(existingState.leased_until || 0) > nowTs
      ) {
        return {
          webhookId: endpoint.id,
          deliveryKey,
          skipped: true,
          classification: 'in_flight',
          nextWakeAt: Number(existingState.leased_until),
        };
      }
      if (
        existingState.status === 'retry_wait' &&
        Number(existingState.next_retry_at || 0) > nowTs
      ) {
        return {
          webhookId: endpoint.id,
          deliveryKey,
          skipped: true,
          classification: 'retry_wait',
          nextWakeAt: Number(existingState.next_retry_at),
        };
      }
    } else if (legacyState?.hasSuccess) {
      return {
        webhookId: endpoint.id,
        deliveryKey,
        skipped: true,
        classification: 'already_delivered',
      };
    }

    const payload = this.buildEnvelope(event);
    const leasedBy = `${this.workerId}:${endpoint.id}`;
    const claim = await this.webhookRepo.claimEndpointDelivery({
      eventId: canonicalEventId,
      webhookId: endpoint.id,
      deliveryKey,
      eventType: payload.event_type,
      payload,
      leasedBy,
      leaseMs: this.leaseMs,
      nowTs,
    });

    if (!claim?.claimed) {
      if (claim?.status === 'delivered') {
        return {
          webhookId: endpoint.id,
          deliveryKey,
          skipped: true,
          classification: 'already_delivered',
        };
      }
      if (claim?.status === 'terminal_failed') {
        return {
          webhookId: endpoint.id,
          deliveryKey,
          skipped: true,
          classification: 'terminal_skipped',
        };
      }
      if (claim?.status === 'dead_letter') {
        return {
          webhookId: endpoint.id,
          deliveryKey,
          skipped: true,
          classification: 'dead_letter_skipped',
        };
      }
      // 并发 worker 持有有效租约或尚在退避窗口：绝不误标 published，强制要求 Outbox 延迟再检
      return {
        webhookId: endpoint.id,
        deliveryKey,
        attemptNumber: claim?.attemptNumber || 0,
        skipped: true,
        classification: claim?.status === 'retry_wait' ? 'retry_wait' : 'in_flight',
        nextWakeAt: claim?.nextWakeAt ?? nowTs + this.leaseMs,
      };
    }

    const startedAt = this.now();
    let postResult = null;
    let unexpectedError = null;
    try {
      postResult = await this._executeHttpPost({
        url: endpoint.url,
        customHeaders: endpoint.headers,
        eventType: payload.event_type,
        deliveryKey,
        payload,
        secret: endpoint.secret,
        userAgent: 'B1OCK-Index-OutboxWebhook/2.0',
      });
    } catch (err) {
      unexpectedError = err;
      const safeMessage = formatSafeErrorMessage(err);
      postResult = {
        ok: false,
        statusCode: null,
        responseText: safeMessage,
        durationMs: Math.max(this.now() - startedAt, 0),
        classification: isUrlValidationError(err) ? 'terminal' : 'retryable',
        nextRetryAt: isUrlValidationError(err) ? null : this.now() + DEFAULT_RETRY_DELAY_MS,
        error: safeMessage,
      };
    }

    const completion = await this.webhookRepo.completeEndpointDelivery({
      eventId: canonicalEventId,
      webhookId: endpoint.id,
      logId: claim.logId,
      leasedBy: claim.leasedBy || leasedBy,
      statusCode: postResult.statusCode,
      response: postResult.responseText,
      durationMs: postResult.durationMs,
      classification: postResult.classification,
      nextRetryAt: postResult.nextRetryAt,
      success: postResult.ok,
      errorMessage: postResult.error,
      attemptNumber: claim.attemptNumber,
      nowTs: this.now(),
    });

    if (unexpectedError) {
      throw unexpectedError;
    }

    const finalClassification =
      completion?.deliveryStatus === 'dead_letter' ? 'dead_letter' : postResult.classification;

    return {
      webhookId: endpoint.id,
      deliveryKey,
      attemptNumber: claim.attemptNumber,
      classification: finalClassification,
      nextRetryAt: finalClassification === 'dead_letter' ? null : completion?.nextRetryAt ?? postResult.nextRetryAt,
      success: postResult.ok,
    };
  }

  async _deliverToEndpointLegacy({ event, endpoint, deliveryKey, useBatchLegacyStates, legacyState }) {
    const alreadyDelivered = useBatchLegacyStates
      ? Boolean(legacyState?.hasSuccess)
      : Boolean(await this.webhookRepo.hasSuccessfulDelivery?.(endpoint.id, deliveryKey));

    if (alreadyDelivered) {
      return {
        webhookId: endpoint.id,
        deliveryKey,
        skipped: true,
        classification: 'already_delivered',
      };
    }

    const latestAttempt = useBatchLegacyStates
      ? { attempt_number: legacyState?.latestAttemptNumber || 0 }
      : await this.webhookRepo.getLatestAttempt?.(endpoint.id, deliveryKey);
    const attemptNumber = Number(latestAttempt?.attempt_number || 0) + 1;
    const payload = this.buildEnvelope(event);

    const claim = await this.webhookRepo.claimDeliveryAttempt?.({
      webhookId: endpoint.id,
      eventId: payload.event_id,
      eventType: payload.event_type,
      payload,
      deliveryKey,
      attemptNumber,
    });
    if (claim !== undefined && !claim) {
      return {
        webhookId: endpoint.id,
        deliveryKey,
        attemptNumber,
        skipped: true,
        classification: 'claimed_elsewhere',
        nextWakeAt: this.now() + this.leaseMs,
      };
    }

    const postResult = await this._executeHttpPost({
      url: endpoint.url,
      customHeaders: endpoint.headers,
      eventType: payload.event_type,
      deliveryKey,
      payload,
      secret: endpoint.secret,
      userAgent: 'B1OCK-Index-OutboxWebhook/2.0',
    });

    const attemptRecord = {
      webhookId: endpoint.id,
      eventId: payload.event_id,
      eventType: payload.event_type,
      payload,
      statusCode: postResult.statusCode,
      response: postResult.responseText,
      durationMs: postResult.durationMs,
      deliveryKey,
      attemptNumber,
      classification: postResult.classification,
      nextRetryAt: postResult.nextRetryAt,
      success: postResult.ok,
    };

    if (claim) {
      await this.webhookRepo.completeDeliveryAttempt({ logId: claim.logId, ...attemptRecord });
    } else {
      await this.webhookRepo.logAttempt(attemptRecord);
    }

    return {
      webhookId: endpoint.id,
      deliveryKey,
      attemptNumber,
      classification: postResult.classification,
      nextRetryAt: postResult.nextRetryAt,
      success: postResult.ok,
    };
  }

  /**
   * 统一管理端 Webhook 测试投递（OUT-10）：
   * SSRF 校验失败抛 400；网络/超时异常脱敏后落库日志并返回失败结果（路由层返 502 与失败审计）。
   */
  async sendTest(webhook, user = {}) {
    const allowLocalhost = shouldAllowLocalhostWebhook(this.env, {
      allowLocalhostForTest: this.allowLocalhostForTest,
    });
    assertSafeExternalUrl(webhook.url, { allowHttp: true, allowLocalhost });

    const nowTs = this.now();
    const payload = buildTestPayload(webhook, user, nowTs);
    const deliveryKey = `${payload.event_id}:${webhook.id}:test`;

    const postResult = await this._executeHttpPost({
      url: webhook.url,
      customHeaders: webhook.headers,
      eventType: payload.event_type,
      deliveryKey,
      payload,
      secret: webhook.secret,
      userAgent: 'B1OCK-Index-Webhook/2.0',
    });

    if (postResult.urlValidationFailed && postResult.urlError) {
      throw postResult.urlError;
    }

    if (typeof this.webhookRepo.logAttempt === 'function') {
      await this.webhookRepo.logAttempt({
        webhookId: webhook.id,
        eventId: payload.event_id,
        eventType: payload.event_type,
        payload,
        statusCode: postResult.statusCode,
        response: postResult.responseText,
        durationMs: postResult.durationMs,
        deliveryKey,
        attemptNumber: 1,
        classification: postResult.classification,
        nextRetryAt: null,
        success: postResult.ok,
      });
    }

    return {
      success: postResult.ok,
      statusCode: postResult.statusCode,
      durationMs: postResult.durationMs,
      classification: postResult.classification,
      deliveryKey,
      error: postResult.error,
    };
  }

  async _finalizeManualRetryAttempt({
    manualClaim,
    webhook,
    eventId,
    eventType,
    payload,
    deliveryKey,
    attemptNumber,
    outcome,
    bestEffort = false,
  }) {
    try {
      if (manualClaim?.logId && typeof this.webhookRepo.completeDeliveryAttempt === 'function') {
        await this.webhookRepo.completeDeliveryAttempt({
          logId: manualClaim.logId,
          statusCode: outcome.statusCode ?? null,
          response: outcome.responseText ?? null,
          durationMs: outcome.durationMs ?? null,
          classification: outcome.classification || 'failed',
          nextRetryAt: outcome.nextRetryAt ?? null,
          success: Boolean(outcome.ok),
        });
      } else if (typeof this.webhookRepo.logAttempt === 'function') {
        await this.webhookRepo.logAttempt({
          webhookId: webhook.id,
          eventId,
          eventType,
          payload,
          statusCode: outcome.statusCode ?? null,
          response: outcome.responseText ?? null,
          durationMs: outcome.durationMs ?? null,
          deliveryKey,
          attemptNumber,
          classification: outcome.classification || 'failed',
          nextRetryAt: outcome.nextRetryAt ?? null,
          success: Boolean(outcome.ok),
        });
      }

      if (typeof this.webhookRepo.syncManualRetryDeliveryState === 'function') {
        await this.webhookRepo.syncManualRetryDeliveryState({
          eventId,
          webhookId: webhook.id,
          deliveryKey,
          attemptNumber,
          statusCode: outcome.statusCode ?? null,
          errorMessage: outcome.error ?? null,
          success: Boolean(outcome.ok),
          nowTs: this.now(),
        });
      }
    } catch (finalizeError) {
      if (!bestEffort) throw finalizeError;
      console.error(
        '[WebhookDeliveryService] Best-effort manual retry finalize failed:',
        finalizeError
      );
    }
  }

  /**
   * 统一管理端手工重试投递（OUT-10）：
   * 1. 严禁对空载荷/损坏 JSON 伪造假消息，一律抛 400；
   * 2. 完整保留原始 delivery_key，通过单调递增 attempt_number 避免唯一索引冲突并保障下游端到端幂等；
   * 3. 确定性 try / finally 状态机：认领占位后无论发生 URL 校验失败、签名异常还是网络故障，
   *    必定原子写回 `failed`（或投递分类终态），绝不残留 `in_flight` 阻塞后续重试；
   * 4. 配合 claimManualRetryAttempt 租约超时自动回收历史卡死占位；
   * 5. 若重试成功同步回写 webhook_deliveries='delivered'，阻止 Outbox 重复投递。
   */
  async retryDeliveryLog(logId) {
    const logEntry =
      typeof this.webhookRepo.getLogById === 'function'
        ? await this.webhookRepo.getLogById(logId)
        : await this.db?.prepare?.('SELECT * FROM webhook_logs WHERE id = ?').bind(logId).first();

    if (!logEntry) {
      throw new NotFoundError('投递日志不存在');
    }

    const webhook = await this.webhookRepo.getByIdWithSecret(logEntry.webhook_id);
    if (!webhook) {
      throw new NotFoundError(MSG.WEBHOOK.NOT_FOUND);
    }

    const rawParsedPayload = parseStoredRetryPayload(logEntry.payload);
    const payload = sanitizeOutboundWebhookPayload(rawParsedPayload);
    const allowLocalhost = shouldAllowLocalhostWebhook(this.env, {
      allowLocalhostForTest: this.allowLocalhostForTest,
    });
    assertSafeExternalUrl(webhook.url, { allowHttp: true, allowLocalhost });

    const originalDeliveryKey = logEntry.delivery_key || null;
    const eventType = payload.event_type || logEntry.event || 'retry';
    const eventId = logEntry.event_id || payload.event_id || null;

    let manualClaim = null;
    if (typeof this.webhookRepo.claimManualRetryAttempt === 'function') {
      manualClaim = await this.webhookRepo.claimManualRetryAttempt({
        webhookId: webhook.id,
        eventId,
        eventType,
        payload,
        deliveryKey: originalDeliveryKey,
        fallbackAttemptNumber: logEntry.attempt_number || 1,
        leaseMs: this.leaseMs,
        nowTs: this.now(),
      });
      if (!manualClaim) {
        throw new ConflictError('该投递日志正在并发重试中，请稍后刷新重试');
      }
    }

    const attemptNumber = manualClaim?.attemptNumber || Number(logEntry.attempt_number || 1) + 1;
    const startedAt = this.now();
    let finalized = false;
    let fallbackOutcome = {
      ok: false,
      statusCode: null,
      responseText: 'Manual retry failed before completion',
      durationMs: 0,
      classification: 'failed',
      nextRetryAt: null,
      error: 'Manual retry failed before completion',
    };

    try {
      const postResult = await this._executeHttpPost({
        url: webhook.url,
        customHeaders: webhook.headers,
        eventType,
        deliveryKey: originalDeliveryKey,
        payload,
        secret: webhook.secret,
        userAgent: 'B1OCK-Index-Webhook/2.0',
      });

      if (postResult.urlValidationFailed && postResult.urlError) {
        fallbackOutcome = {
          ok: false,
          statusCode: null,
          responseText: postResult.responseText || formatSafeErrorMessage(postResult.urlError),
          durationMs: postResult.durationMs ?? Math.max(this.now() - startedAt, 0),
          classification: 'failed',
          nextRetryAt: null,
          error: postResult.error || formatSafeErrorMessage(postResult.urlError),
        };
        throw postResult.urlError;
      }

      await this._finalizeManualRetryAttempt({
        manualClaim,
        webhook,
        eventId,
        eventType,
        payload,
        deliveryKey: originalDeliveryKey,
        attemptNumber,
        outcome: postResult,
        bestEffort: false,
      });
      finalized = true;

      return {
        webhook,
        originalLogId: logId,
        success: postResult.ok,
        statusCode: postResult.statusCode,
        durationMs: postResult.durationMs,
        classification: postResult.classification,
        deliveryKey: originalDeliveryKey,
        attemptNumber,
        error: postResult.error,
      };
    } catch (err) {
      if (!finalized && fallbackOutcome.responseText === 'Manual retry failed before completion') {
        const safeMessage = formatSafeErrorMessage(err);
        fallbackOutcome = {
          ok: false,
          statusCode: null,
          responseText: safeMessage,
          durationMs: Math.max(this.now() - startedAt, 0),
          classification: 'failed',
          nextRetryAt: null,
          error: safeMessage,
        };
      }
      throw err;
    } finally {
      if (!finalized && manualClaim?.logId) {
        await this._finalizeManualRetryAttempt({
          manualClaim,
          webhook,
          eventId,
          eventType,
          payload,
          deliveryKey: originalDeliveryKey,
          attemptNumber,
          outcome: fallbackOutcome,
          bestEffort: true,
        });
      }
    }
  }
}
