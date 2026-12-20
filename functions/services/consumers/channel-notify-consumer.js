/**
 * DomainOutboxConsumers — 渠道通知 consumer
 *
 * 将特定事件类型通过 WebhookNotificationService 推送到通知渠道（如企业微信、钉钉、飞书）。
 * 当前在 `DOMAIN_OUTBOX_CONSUMER_REGISTRY` 中标记为 `enabled: false`（不占用每轮空查询），
 * 启用后若存在可重试失败（5xx / 429 / 网络超时），抛出错误由 Outbox 退避重试。
 */
import { safeJsonParse } from '../../api/utils/json.js';
import { WebhookNotificationService } from '../WebhookNotificationService.js';

const CHANNEL_NOTIFY_EVENTS = new Set([
  'order_created_by_admin',
  'order_created_by_sales',
  'order_status_changed_by_admin',
  'order_status_changed_by_sales',
  'order_comment_created_by_admin',
  'order_delivery_confirmed',
]);

export async function channelNotifyOutboxEvent({ db, env, event, state }) {
  const eventType = event?.event_type;
  if (!CHANNEL_NOTIFY_EVENTS.has(eventType)) return null;

  const payload = safeJsonParse(
    typeof event?.payload_json === 'string' ? event.payload_json : null,
    {}
  );

  const resolvedEnv = env || state?.env || {};
  const serviceKey = 'WebhookNotificationService';
  const services = state?.services || {};
  if (!services[serviceKey]) {
    services[serviceKey] = new WebhookNotificationService(db, { env: resolvedEnv });
    if (state) state.services = services;
  }

  const results = await services[serviceKey].notify(eventType, payload);
  const retryableFailures = (results || []).filter((item) => item && !item.success && item.retryable);
  if (retryableFailures.length > 0) {
    throw new Error(
      `retryable channel notify failures: ${retryableFailures.map((f) => `${f.channel}(${f.error})`).join(', ')}`
    );
  }

  return results;
}
