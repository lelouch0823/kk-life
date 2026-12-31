/**
 * DomainOutboxConsumers — Webhook 分发 consumer
 *
 * 将领域事件通过 WebhookDeliveryService 投递到外部订阅端点。
 */
import { WebhookDeliveryService } from '../WebhookDeliveryService.js';
import { OutboxDeferredError } from '../DomainOutboxDispatchService.js';

export async function webhookOutboxEvent({ db, env, event, state }) {
  const resolvedEnv = env || state?.env || {};
  const serviceKey = 'WebhookDeliveryService';
  const services = state?.services || {};
  if (!services[serviceKey]) {
    services[serviceKey] = new WebhookDeliveryService(db, { env: resolvedEnv });
    if (state) state.services = services;
  }
  const service = services[serviceKey];
  const result = await service.deliverDomainEvent(event);

  if (result?.shouldRetry) {
    // 重放仍须抛错，不能将尚未完成的投递同步为 published。仅自动调度识别延期信号。
    const message = 'retryable webhook delivery failures remain';
    if (result.endpointRetryManaged && Number.isFinite(result.nextRetryAt)) {
      throw new OutboxDeferredError(message, result.nextRetryAt);
    }
    const retryError = new Error(message);
    if (Number.isFinite(result.nextRetryAt)) {
      retryError.nextRetryAt = result.nextRetryAt;
    }
    throw retryError;
  }

  return result;
}
