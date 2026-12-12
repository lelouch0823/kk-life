import { DomainOutboxPublisher } from '../../../services/DomainOutboxPublisher.js';
import { DomainOutboxDispatchService } from '../../../services/DomainOutboxDispatchService.js';
import { getDomainEventDefinition } from '../../../services/DomainEventCatalog.js';
import { runOutboxPoller } from '../../../api/cron/outbox.js';
import { scheduleCacheInvalidation } from './route-helpers.js';

const DEFAULT_OUTBOX_BACKLOG_THRESHOLD = 8;

/**
 * 判断领域事件是否属于纯缓存失效事件（DomainEventCatalog 唯一消费者仅为 cache）。
 * 仅此类弱一致事件在主表已提交后允许 Outbox 写失败优雅降级，
 * 任何含 notification / webhook / visualIndex / audit / emailNotify 消费者的事件绝不静默吞错。
 *
 * @param {string} eventType
 * @returns {boolean}
 */
export function isCacheOnlyDomainEvent(eventType) {
  try {
    const definition = getDomainEventDefinition(eventType);
    return (
      Array.isArray(definition.consumers) &&
      definition.consumers.length === 1 &&
      definition.consumers[0] === 'cache'
    );
  } catch {
    return false;
  }
}

function isCacheOnlyEventBatch(events = []) {
  return (
    Array.isArray(events) &&
    events.length > 0 &&
    events.every((event) => isCacheOnlyDomainEvent(event?.event_type))
  );
}

function extractPublisherOptions(publishOptions) {
  if (!publishOptions || typeof publishOptions !== 'object') {
    return {
      publisherOptions: publishOptions,
      fallbackCacheUrls: null,
      degradeCacheOnlyOnFailure: true,
    };
  }
  const {
    fallbackCacheUrls = null,
    degradeCacheOnlyOnFailure = true,
    ...rest
  } = publishOptions;
  return {
    publisherOptions: Object.keys(rest).length > 0 ? rest : undefined,
    fallbackCacheUrls,
    degradeCacheOnlyOnFailure,
  };
}

function shouldPollImmediately(eventType) {
  const normalized = String(eventType || '');
  if (
    normalized.startsWith('order_') ||
    normalized.startsWith('purchase_order_') ||
    normalized.startsWith('purchase_receipt_') ||
    normalized === 'order_pending_reminder_due' ||
    normalized === 'order_deadline_reminder_due' ||
    normalized === 'notification_read_by_admin' ||
    normalized === 'notification_read_by_sales'
  ) {
    return true;
  }

  try {
    const definition = getDomainEventDefinition(normalized);
    return (
      definition.consumers.includes('notification') ||
      definition.consumers.includes('webhook') ||
      (definition.consumers.length === 1 && definition.consumers[0] === 'cache')
    );
  } catch {
    return false;
  }
}

async function shouldSchedulePoller(c, sourceEvents = [], publishedEvents = [], options = {}) {
  const pollerMode = options.pollerMode || 'auto';
  if (pollerMode === 'never') return false;
  if (pollerMode === 'always') return true;

  const eventCatalog =
    Array.isArray(sourceEvents) && sourceEvents.length > 0 ? sourceEvents : publishedEvents;
  if ((eventCatalog || []).some((event) => shouldPollImmediately(event?.event_type))) {
    return true;
  }

  if (typeof c?.env?.DB?.prepare !== 'function' || typeof c?.env?.DB?.batch !== 'function') {
    return false;
  }

  try {
    const dispatchService = new DomainOutboxDispatchService(c.env.DB);
    const backlog = await dispatchService.countAvailableJobs();
    return backlog >= Number(options.backlogThreshold || DEFAULT_OUTBOX_BACKLOG_THRESHOLD);
  } catch {
    return false;
  }
}

export async function publishDomainEventsAndPoll(
  c,
  events = [],
  workerId = 'domain-outbox',
  publishOptions = undefined
) {
  if (!Array.isArray(events) || events.length === 0) return [];

  const { publisherOptions, fallbackCacheUrls, degradeCacheOnlyOnFailure } =
    extractPublisherOptions(publishOptions);

  const publisher = new DomainOutboxPublisher(c.env.DB);
  let publishedEvents;
  try {
    publishedEvents = await publisher.publish(events, publisherOptions);
  } catch (err) {
    if (degradeCacheOnlyOnFailure !== false && isCacheOnlyEventBatch(events)) {
      const eventTypes = events.map((event) => event?.event_type || 'unknown').join(',');
      console.error(
        `[Outbox] Degraded cache-only publish (${eventTypes}) [worker=${workerId}]:`,
        err?.message || err
      );
      if (fallbackCacheUrls) {
        try {
          const urls =
            typeof fallbackCacheUrls === 'function' ? fallbackCacheUrls(c) : fallbackCacheUrls;
          if (urls && (!Array.isArray(urls) || urls.length > 0)) {
            scheduleCacheInvalidation(c, urls);
          }
        } catch (fallbackErr) {
          console.error(
            `[Outbox] Cache invalidation fallback failed (${eventTypes}):`,
            fallbackErr?.message || fallbackErr
          );
        }
      }
      return [];
    }
    throw err;
  }

  if (await shouldSchedulePoller(c, events, publishedEvents, publisherOptions)) {
    // 双层兜底：Promise 自带 catch，且 executionCtx.waitUntil 外包 try/catch 防止上下文缺失拖垮主请求
    const pollPromise = runOutboxPoller({
      env: c.env,
      requestUrl: c.req.url,
      workerId,
    }).catch((err) => {
      console.error('[Outbox] Background poller failed:', err?.message || err);
    });
    try {
      c?.executionCtx?.waitUntil?.(pollPromise);
    } catch {
      // 非 Workers 上下文或 executionCtx getter 不可用时安全降级
    }
  }

  return publishedEvents;
}

export async function publishSingleDomainEventAndPoll(
  c,
  event,
  workerId = null,
  publishOptions = undefined
) {
  if (!event) return [];
  const resolvedWorkerId = workerId || `${event.event_type}:${event.aggregate_id || 'event'}`;
  return publishDomainEventsAndPoll(c, [event], resolvedWorkerId, publishOptions);
}
