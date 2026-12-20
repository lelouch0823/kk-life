import { executeBatchChunks } from '../lib/db/batch.js';
import { safeWaitUntil } from '../lib/async/wait-until.js';
import { DomainOutboxRepository } from '../repositories/DomainOutboxRepository.js';
import { getDomainEventDefinition } from './DomainEventCatalog.js';
import {
  toSafeEventActor,
  sanitizeDomainEventPayload,
} from './_shared/event-payload-sanitizer.js';
export { toSafeEventActor, sanitizeDomainEventPayload };
import { runOutboxPoller } from '../api/cron/outbox.js';
import { D1_MAX_BATCH_SIZE } from '../api/utils/constants.js';
import { INTERNAL_CACHE_ORIGIN } from './consumers/_shared.js';

export class DomainOutboxPublisher {
  constructor(db, deps = {}) {
    this.db = db;
    this.domainOutboxRepo =
      deps.domainOutboxRepo || new DomainOutboxRepository(db, { now: deps.now });
    this.now = deps.now || (() => Date.now());
    this.uuid = deps.uuid || (() => crypto.randomUUID());
  }

  normalizeEvent(event = {}, commandId, correlationId, sequenceInCommand) {
    const eventType = String(event.event_type || '').trim();
    const definition = getDomainEventDefinition(eventType);
    const resolvedCommandId = event.command_id || commandId;
    const resolvedSequence = event.sequence_in_command ?? sequenceInCommand;
    const defaultIdempotencyKey = event.aggregate_id
      ? `${resolvedCommandId}:${eventType}:${event.aggregate_id}:${resolvedSequence}`
      : `${resolvedCommandId}:${eventType}:${resolvedSequence}`;

    return {
      id: event.id || this.uuid(),
      command_id: resolvedCommandId,
      sequence_in_command: resolvedSequence,
      event_type: eventType,
      event_version: event.event_version || definition.version || 1,
      aggregate_type: event.aggregate_type,
      aggregate_id: event.aggregate_id,
      correlation_id: event.correlation_id || correlationId,
      causation_id: event.causation_id || correlationId,
      idempotency_key: event.idempotency_key || defaultIdempotencyKey,
      payload_json: JSON.stringify(sanitizeDomainEventPayload(event.payload || {})),
      occurred_at: event.occurred_at || this.now(),
    };
  }

  /**
   * 批量写入领域事件及关联消费者任务。
   * 单事件（1 + N 消费者）绝不跨 D1 100 语句边界劈裂；
   * 若需要严格单批原子（不允许部分提交），可传 `options.requireSingleBatch = true`。
   */
  async publish(events = [], options = {}) {
    if (!Array.isArray(events) || events.length === 0) return [];

    const commandId = options.commandId || this.uuid();
    const correlationId = options.correlationId || commandId;
    const normalizedEvents = events.map((event, index) =>
      this.normalizeEvent(event, commandId, correlationId, index + 1)
    );

    const eventChunks = [];
    let currentChunk = [];
    let currentStatementCount = 0;

    for (const event of normalizedEvents) {
      const statementCountForEvent =
        1 + getDomainEventDefinition(event.event_type).consumers.length;
      if (statementCountForEvent > D1_MAX_BATCH_SIZE) {
        throw new RangeError(
          `Single domain event ${event.event_type} requires ${statementCountForEvent} statements, exceeding D1 limit ${D1_MAX_BATCH_SIZE}`
        );
      }
      if (
        currentChunk.length > 0 &&
        currentStatementCount + statementCountForEvent > D1_MAX_BATCH_SIZE
      ) {
        eventChunks.push(currentChunk);
        currentChunk = [];
        currentStatementCount = 0;
      }
      currentChunk.push(event);
      currentStatementCount += statementCountForEvent;
    }

    if (currentChunk.length > 0) {
      eventChunks.push(currentChunk);
    }

    if (options.requireSingleBatch && eventChunks.length > 1) {
      throw new RangeError(
        `Atomic domain outbox publish requires ${eventChunks.length} chunks, exceeding single D1 batch limit ${D1_MAX_BATCH_SIZE}`
      );
    }

    const persistedEventIds = [];
    try {
      for (const eventChunk of eventChunks) {
        const statements = this.domainOutboxRepo.buildInsertStatements(
          eventChunk,
          (event) => getDomainEventDefinition(event.event_type).consumers
        );
        await this.db.batch(statements);
        persistedEventIds.push(...eventChunk.map((event) => event.id));
      }
    } catch (error) {
      if (persistedEventIds.length > 0) {
        // 仅清理仍处于 pending 态的消费者任务与尚未被认领的事件，降低跨块回滚副作用
        const rollbackStatements = persistedEventIds.flatMap((eventId) => [
          this.db
            .prepare("DELETE FROM outbox_consumer_jobs WHERE event_id = ? AND status = 'pending'")
            .bind(eventId),
          this.db
            .prepare(
              `DELETE FROM domain_outbox
               WHERE id = ?
                 AND NOT EXISTS (SELECT 1 FROM outbox_consumer_jobs WHERE event_id = ?)`
            )
            .bind(eventId, eventId),
        ]);
        try {
          await executeBatchChunks(this.db, rollbackStatements);
        } catch (rollbackError) {
          console.error('Domain outbox rollback failed:', rollbackError);
        }
      }
      throw error;
    }

    return normalizedEvents;
  }
}

/**
 * 兼容旧出口：发布 outbox 事件并经统一 `safeWaitUntil` 调度请求路径 Poller。
 * 新代码应统一使用 `functions/lib/hono/_shared/domain-outbox.js` 的 `publishDomainEventsAndPoll`。
 *
 * @deprecated 请使用 `publishDomainEventsAndPoll` / `publishSingleDomainEventAndPoll`
 */
export async function publishAndSchedulePoll(
  c,
  { events, workerId, commandId, correlationId } = {}
) {
  const publisher = new DomainOutboxPublisher(c.env.DB);
  const published = await publisher.publish(events, { commandId, correlationId });
  const safeRequestUrl = c?.req?.url || INTERNAL_CACHE_ORIGIN;
  const uniqueWorkerId = `${workerId || 'outbox'}:${crypto.randomUUID()}`;
  safeWaitUntil(
    c,
    () =>
      runOutboxPoller({
        env: c.env,
        requestUrl: safeRequestUrl,
        workerId: uniqueWorkerId,
        mode: 'request',
      }),
    'outbox-publish-poll'
  );
  return published;
}
