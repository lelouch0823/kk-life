import { generateHmacSignature } from '../_shared/utils.js';
import { safeJsonParse } from '../api/utils/json.js';
import { WebhookRepository } from '../repositories/WebhookRepository.js';
import { runConcurrent } from '../lib/async/runConcurrent.js';
import {
  assertSafeExternalUrl,
  buildSafeExternalFetchOptions,
} from '../lib/hono/_shared/url-security.js';

function classifyStatusCode(statusCode) {
  if (statusCode >= 200 && statusCode < 300) return 'delivered';
  if (statusCode === 408 || statusCode === 429) return 'retryable';
  if (statusCode >= 400 && statusCode < 500) return 'terminal';
  return 'retryable';
}

/**
 * 流式读取响应体前缀（B14）。
 *
 * response.text() 会把整个 body 缓冲进内存再做 substring——恶意/异常
 * 端点返回超大响应会打爆 Worker 内存。此处按流分块解码，读满上限
 * 字符即 cancel；无流（mock/异常运行时）时回退 text() 截断。
 */
async function readBodyPrefix(response, maxChars) {
  try {
    const reader = response?.body?.getReader?.();
    if (!reader) {
      return (await response.text()).substring(0, maxChars);
    }
    const decoder = new TextDecoder();
    let text = '';
    while (text.length < maxChars) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    if (text.length >= maxChars) {
      await reader.cancel().catch(() => {});
      return text.slice(0, maxChars);
    }
    return text + decoder.decode();
  } catch {
    return '';
  }
}

const DEFAULT_ENDPOINT_CONCURRENCY = 4;

function shouldAllowLocalhostWebhook(env = {}) {
  const environment = String(env?.ENVIRONMENT || '').toLowerCase();
  return (
    environment === 'development' ||
    environment === 'test' ||
    env?.RUN_REAL_API_TESTS === '1' ||
    env?.ALLOW_LOCALHOST_WEBHOOKS === '1'
  );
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
  }

  buildEnvelope(event = {}) {
    return {
      event_id: event.event_id || event.id,
      event_type: event.event_type,
      event_version: event.event_version ?? 1,
      occurred_at: event.occurred_at ?? null,
      aggregate: {
        type: event.aggregate_type || null,
        id: event.aggregate_id || null,
      },
      payload: safeJsonParse(
        typeof event?.payload_json === 'string' ? event.payload_json || null : null,
        {}
      ),
    };
  }

  async deliverDomainEvent(event) {
    const endpoints = await this.webhookRepo.listActiveByEvent(event.event_type);
    if (!endpoints || endpoints.length === 0) {
      return {
        shouldRetry: false,
        deliveries: [],
      };
    }

    const deliveryStates =
      typeof this.webhookRepo.getDeliveryStates === 'function'
        ? await this.webhookRepo.getDeliveryStates(
            endpoints.map((endpoint) => `${event.event_id || event.id}:${endpoint.id}:v1`)
          )
        : null;
    const useBatchDeliveryStates =
      deliveryStates instanceof Map || typeof deliveryStates?.get === 'function';

    const deliveries = await runConcurrent(
      endpoints,
      async (endpoint) => {
        const deliveryKey = `${event.event_id || event.id}:${endpoint.id}:v1`;
        const deliveryState = useBatchDeliveryStates
          ? deliveryStates.get(deliveryKey) || null
          : null;

        // 批量预取成功时以批量结果为准，避免首次投递或未成功时穿透回退触发 N+1 查询
        const alreadyDelivered = useBatchDeliveryStates
          ? Boolean(deliveryState?.hasSuccess)
          : Boolean(await this.webhookRepo.hasSuccessfulDelivery?.(endpoint.id, deliveryKey));

        if (alreadyDelivered) {
          return {
            webhookId: endpoint.id,
            deliveryKey,
            skipped: true,
            classification: 'already_delivered',
          };
        }

        const latestAttempt = useBatchDeliveryStates
          ? { attempt_number: deliveryState?.latestAttemptNumber || 0 }
          : await this.webhookRepo.getLatestAttempt?.(endpoint.id, deliveryKey);
        const attemptNumber = Number(latestAttempt?.attempt_number || 0) + 1;
        const payload = this.buildEnvelope(event);

        // C-M5：原子认领本次尝试——租约过期双跑时两个 worker 得到相同
        // attempt_number，唯一索引保证只有一个认领成功，另一个跳过
        const claim = await this.webhookRepo.claimDeliveryAttempt?.({
          webhookId: endpoint.id,
          eventId: payload.event_id,
          eventType: payload.event_type,
          payload,
          deliveryKey,
          attemptNumber,
        });
        if (claim === undefined) {
          // 测试/旧仓储实现未提供 claim：保持既有行为
        } else if (!claim) {
          return {
            webhookId: endpoint.id,
            deliveryKey,
            attemptNumber,
            skipped: true,
            classification: 'claimed_elsewhere',
          };
        }
        const body = JSON.stringify(payload);
        const headers = {
          'Content-Type': 'application/json',
          'User-Agent': 'B1OCK-Index-OutboxWebhook/1.0',
          'X-Webhook-Event': payload.event_type,
          'X-Webhook-Delivery-Key': deliveryKey,
          ...(endpoint.headers || {}),
        };

        if (endpoint.secret) {
          headers['X-Webhook-Signature'] = await this.signPayload(body, endpoint.secret);
        }

        const startedAt = this.now();
        let urlValidationFailed = false;

        try {
          try {
            assertSafeExternalUrl(endpoint.url, {
              allowLocalhost: shouldAllowLocalhostWebhook(this.env),
            });
          } catch (urlError) {
            urlValidationFailed = true;
            throw urlError;
          }
          const response = await this.fetch(endpoint.url, {
            method: 'POST',
            headers,
            body,
            ...buildSafeExternalFetchOptions({ timeoutMs: 10000 }),
          });
          const durationMs = Math.max(this.now() - startedAt, 0);
          const classification = classifyStatusCode(response.status);
          const success = classification === 'delivered';
          // B14：流式截断读取——response.text() 会把整个响应体缓冲进内存，
          // 恶意/异常端点返回超大 body 会打爆 Worker；读满上限即 cancel 流
          const responseText = await readBodyPrefix(response, 2000);
          const nextRetryAt = classification === 'retryable' ? this.now() + 60_000 : null;

          const attemptResult = {
            webhookId: endpoint.id,
            eventId: payload.event_id,
            eventType: payload.event_type,
            payload,
            statusCode: response.status,
            response: responseText,
            durationMs,
            deliveryKey,
            attemptNumber,
            classification,
            nextRetryAt,
            success,
          };
          if (claim) {
            await this.webhookRepo.completeDeliveryAttempt({ logId: claim.logId, ...attemptResult });
          } else {
            await this.webhookRepo.logAttempt(attemptResult);
          }

          return {
            webhookId: endpoint.id,
            deliveryKey,
            attemptNumber,
            classification,
            success,
          };
        } catch (error) {
          const durationMs = Math.max(this.now() - startedAt, 0);
          // SSRF / 非法 URL 属于确定性配置错误，直接标记为 terminal 终止无意义重试
          const isTerminalError =
            urlValidationFailed ||
            error?.name === 'BadRequestError' ||
            Number(error?.statusCode) === 400;
          const classification = isTerminalError ? 'terminal' : 'retryable';
          const nextRetryAt = classification === 'retryable' ? this.now() + 60_000 : null;

          const attemptFailure = {
            webhookId: endpoint.id,
            eventId: payload.event_id,
            eventType: payload.event_type,
            payload,
            statusCode: null,
            response: String(error?.message || error || 'network error'),
            durationMs,
            deliveryKey,
            attemptNumber,
            classification,
            nextRetryAt,
            success: false,
          };
          if (claim) {
            await this.webhookRepo.completeDeliveryAttempt({ logId: claim.logId, ...attemptFailure });
          } else {
            await this.webhookRepo.logAttempt(attemptFailure);
          }

          return {
            webhookId: endpoint.id,
            deliveryKey,
            attemptNumber,
            classification,
            success: false,
          };
        }
      },
      this.endpointConcurrency
    );

    return {
      shouldRetry: deliveries.some((delivery) => delivery?.classification === 'retryable'),
      deliveries,
    };
  }
}
