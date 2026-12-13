/**
 * DomainOutboxConsumers — Webhook 分发 consumer
 *
 * 将领域事件通过 WebhookDeliveryService 投递到外部订阅端点。
 */
import { WebhookDeliveryService } from '../WebhookDeliveryService.js';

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
    const retryError = new Error('retryable webhook delivery failures remain');
    if (Number.isFinite(result.nextRetryAt)) {
      retryError.nextRetryAt = result.nextRetryAt;
    }
    throw retryError;
  }

  return result;
}
