/**
 * DomainOutboxConsumers — 领域事件 outbox 消费者单一结构化注册表
 *
 * SOTA 分阶段契约（OUT-06 / OUT-07 / OUT-11）：
 * - Stage 1（事实数据/派生写入）：`audit`、`notification`、`visualIndex` — 先把派生行写入 D1；
 * - Stage 2（读模型与边缘缓存失效）：`cache` — 严格在 Stage 1 写入完成后刷新投影并递增 KV 代际，
 *   彻底根治“先失效通知缓存、再写通知、写后因去重跳过失效”的 Cache-Aside 反转竞态；
 * - Stage 3（外部网络 I/O 与异步视觉推理）：`webhook`、`emailNotify`、`preorderVisualTriage`、`channelNotify` —
 *   独立配置更长租约与小微批，避免外部超时或视觉推理拖垮队尾任务。
 *
 * `channelNotify` 当前未在 `DomainEventCatalog` 中接入任何事件，显式标记 `enabled: false`
 * 以消除每轮 Poller 无意义的空表查询，待渠道配置上线后改为 `enabled: true` 即可自动生效。
 */
import { auditOutboxEvent } from './consumers/audit-consumer.js';
import { invalidateReceiptCaches } from './consumers/cache-consumer.js';
import { notifyOutboxEvent } from './consumers/notification-consumer.js';
import { webhookOutboxEvent } from './consumers/webhook-consumer.js';
import { channelNotifyOutboxEvent } from './consumers/channel-notify-consumer.js';
import { emailNotifyOutboxEvent } from './consumers/email-consumer.js';
import { markVisualIndexDirty } from './consumers/visual-index-consumer.js';
import { preorderVisualTriageOutboxEvent } from './consumers/preorder-visual-triage-consumer.js';

export const DOMAIN_OUTBOX_CONSUMER_REGISTRY = Object.freeze({
  audit: Object.freeze({
    name: 'audit',
    handler: auditOutboxEvent,
    stage: 1,
    enabled: true,
    replayable: true,
    leaseMs: 30_000,
    claimBatchSize: 25,
  }),
  notification: Object.freeze({
    name: 'notification',
    handler: notifyOutboxEvent,
    stage: 1,
    enabled: true,
    replayable: true,
    leaseMs: 30_000,
    claimBatchSize: 25,
  }),
  visualIndex: Object.freeze({
    name: 'visualIndex',
    handler: markVisualIndexDirty,
    stage: 1,
    enabled: true,
    replayable: true,
    leaseMs: 45_000,
    claimBatchSize: 15,
  }),
  cache: Object.freeze({
    name: 'cache',
    handler: invalidateReceiptCaches,
    stage: 2,
    enabled: true,
    replayable: true,
    leaseMs: 30_000,
    claimBatchSize: 25,
  }),
  webhook: Object.freeze({
    name: 'webhook',
    handler: webhookOutboxEvent,
    stage: 3,
    enabled: true,
    replayable: true,
    leaseMs: 60_000,
    claimBatchSize: 10,
  }),
  emailNotify: Object.freeze({
    name: 'emailNotify',
    handler: emailNotifyOutboxEvent,
    stage: 3,
    enabled: true,
    replayable: true,
    leaseMs: 60_000,
    claimBatchSize: 10,
  }),
  preorderVisualTriage: Object.freeze({
    name: 'preorderVisualTriage',
    handler: preorderVisualTriageOutboxEvent,
    stage: 3,
    enabled: true,
    replayable: true,
    leaseMs: 180_000,
    claimBatchSize: 2,
  }),
  channelNotify: Object.freeze({
    name: 'channelNotify',
    handler: channelNotifyOutboxEvent,
    stage: 3,
    enabled: false,
    replayable: false,
    leaseMs: 60_000,
    claimBatchSize: 10,
  }),
});

/** 向后兼容的消费者处理函数映射表 */
export const DOMAIN_OUTBOX_CONSUMERS = Object.fromEntries(
  Object.entries(DOMAIN_OUTBOX_CONSUMER_REGISTRY).map(([name, meta]) => [name, meta.handler])
);

/** 返回按阶段（1 -> 2 -> 3）排序的已启用消费者元数据列表 */
export function getActiveOutboxConsumerEntries(registry = DOMAIN_OUTBOX_CONSUMER_REGISTRY) {
  return Object.values(registry)
    .filter((entry) => entry && entry.enabled !== false && typeof entry.handler === 'function')
    .sort((a, b) => Number(a.stage || 99) - Number(b.stage || 99));
}

/** 返回允许人工运维重放的消费者名称集合 */
export function getReplayableConsumerNames(registry = DOMAIN_OUTBOX_CONSUMER_REGISTRY) {
  return new Set(
    Object.values(registry)
      .filter((entry) => entry && entry.replayable === true && typeof entry.handler === 'function')
      .map((entry) => entry.name)
  );
}
