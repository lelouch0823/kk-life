import { recordAuditEvent } from '../lib/hono/_shared/audit-helpers.js';
import { ConflictError } from '../lib/hono/errors.js';
import { DOMAIN_OUTBOX_CONSUMERS } from './DomainOutboxConsumers.js';
import { DOMAIN_EVENT_CATALOG } from './DomainEventCatalog.js';
import { OutboxReplayRepository } from '../repositories/OutboxReplayRepository.js';
import { createPollerState } from './consumers/_shared.js';

const REPLAYABLE_CONSUMERS = new Set([
  'audit',
  'cache',
  'notification',
  'webhook',
  'emailNotify',
  'visualIndex',
]);
const DEFAULT_REPLAY_LEASE_MS = 60_000;

function normalizeBaseUrl(rawUrl) {
  if (!rawUrl) return null;
  const trimmed = String(rawUrl).trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed.replace(/\/+$/, '') || null;
  }
}

export class OutboxReplayService {
  constructor(db, deps = {}) {
    this.db = db;
    this.env = deps.env || {};
    this.baseUrl = normalizeBaseUrl(deps.baseUrl || null);
    this.now = deps.now || (() => Date.now());
    this.leaseMs = Number.isFinite(deps.leaseMs) ? deps.leaseMs : DEFAULT_REPLAY_LEASE_MS;
    this.outboxReplayRepo = deps.outboxReplayRepo || new OutboxReplayRepository(db);
    this.consumers = deps.consumers || DOMAIN_OUTBOX_CONSUMERS;
    this.eventCatalog = deps.eventCatalog || DOMAIN_EVENT_CATALOG;
    this.auditRecorder = deps.auditRecorder || recordAuditEvent;
  }

  resolveBaseUrl(baseUrl = null) {
    return normalizeBaseUrl(
      baseUrl ||
        this.baseUrl ||
        this.env?.APP_BASE_URL ||
        this.env?.PUBLIC_BASE_URL ||
        this.env?.BASE_URL ||
        null
    );
  }

  /**
   * 对目标 `(event_id, consumer_name)` 原子 CAS 抢占重放租约，拒绝正处于未过期 `processing` 态的任务，
   * 防止定时 Poller 或并发重放同时执行消费者（如 `emailNotify` 重复发信）。
   */
  async claimConsumerJobForReplay(eventId, consumerName, leaseOwner) {
    if (!this.db || typeof this.db.prepare !== 'function' || !eventId || !consumerName) {
      return { claimed: false, hasJobRow: false };
    }
    const nowTs = this.now();
    const leasedUntil = nowTs + this.leaseMs;
    const stmt = this.db.prepare(
      `UPDATE outbox_consumer_jobs
       SET status = 'processing',
           leased_by = ?,
           leased_until = ?,
           updated_at = ?
       WHERE event_id = ?
         AND consumer_name = ?
         AND NOT (status = 'processing' AND COALESCE(leased_until, 0) > ?)`
    );
    if (!stmt || typeof stmt.bind !== 'function') {
      return { claimed: false, hasJobRow: false };
    }
    const bound = stmt.bind(leaseOwner, leasedUntil, nowTs, eventId, consumerName, nowTs);
    if (!bound || typeof bound.run !== 'function') {
      return { claimed: false, hasJobRow: false };
    }
    const res = await bound.run();
    if (Number(res?.meta?.changes || 0) === 1) {
      return { claimed: true, hasJobRow: true };
    }

    // 未命中更新：检查是否因存在未过期的 processing 租约而被拒绝
    const checkStmt = this.db.prepare(
      `SELECT status, leased_by, leased_until
       FROM outbox_consumer_jobs
       WHERE event_id = ? AND consumer_name = ?`
    );
    const existingRow =
      checkStmt && typeof checkStmt.bind === 'function'
        ? await checkStmt.bind(eventId, consumerName).first?.()
        : null;
    if (
      existingRow &&
      existingRow.status === 'processing' &&
      Number(existingRow.leased_until || 0) > nowTs
    ) {
      throw new ConflictError(
        `Outbox consumer job (${eventId}, ${consumerName}) is currently processing`
      );
    }

    return { claimed: false, hasJobRow: Boolean(existingRow) };
  }

  async releaseReplayedConsumerJobOnFailure(eventId, consumerName, leaseOwner, errorMessage) {
    if (!this.db || typeof this.db.prepare !== 'function' || !eventId || !consumerName || !leaseOwner) {
      return null;
    }
    const timestamp = this.now();
    const stmt = this.db.prepare(
      `UPDATE outbox_consumer_jobs
       SET status = 'failed',
           leased_by = NULL,
           leased_until = NULL,
           last_error = ?,
           updated_at = ?
       WHERE event_id = ?
         AND consumer_name = ?
         AND leased_by = ?`
    );
    if (!stmt || typeof stmt.bind !== 'function') return null;
    const bound = stmt.bind(
      String(errorMessage || 'replay failed').slice(0, 500),
      timestamp,
      eventId,
      consumerName,
      leaseOwner
    );
    if (!bound || typeof bound.run !== 'function') return null;
    return bound.run();
  }

  async syncReplayedConsumerJob(eventId, consumerName, leaseOwner = null) {
    if (!this.db || typeof this.db.prepare !== 'function' || !eventId || !consumerName) {
      return null;
    }
    const timestamp = this.now();
    const sql = leaseOwner
      ? `UPDATE outbox_consumer_jobs
         SET status = 'published',
             processed_at = ?,
             leased_by = NULL,
             leased_until = NULL,
             last_error = NULL,
             updated_at = ?
         WHERE event_id = ?
           AND consumer_name = ?
           AND (leased_by = ? OR status != 'published')`
      : `UPDATE outbox_consumer_jobs
         SET status = 'published',
             processed_at = ?,
             leased_by = NULL,
             leased_until = NULL,
             last_error = NULL,
             updated_at = ?
         WHERE event_id = ?
           AND consumer_name = ?
           AND status != 'published'`;
    const stmt = this.db.prepare(sql);
    if (!stmt || typeof stmt.bind !== 'function') return null;
    const bound = leaseOwner
      ? stmt.bind(timestamp, timestamp, eventId, consumerName, leaseOwner)
      : stmt.bind(timestamp, timestamp, eventId, consumerName);
    if (!bound || typeof bound.run !== 'function') return null;
    return bound.run();
  }

  resolveReplayConsumers(event, requestedConsumerName = null) {
    const eventDefinition = this.eventCatalog[event.event_type];
    if (!eventDefinition) {
      throw new Error(`unsupported replay event type: ${event.event_type}`);
    }

    const replayableConsumers = (eventDefinition.consumers || []).filter((consumerName) =>
      REPLAYABLE_CONSUMERS.has(consumerName)
    );

    if (requestedConsumerName) {
      if (!REPLAYABLE_CONSUMERS.has(requestedConsumerName)) {
        throw new Error(`consumer is not replayable: ${requestedConsumerName}`);
      }
      if (!replayableConsumers.includes(requestedConsumerName)) {
        throw new Error(
          `consumer is unsupported for event ${event.event_type}: ${requestedConsumerName}`
        );
      }
      return [requestedConsumerName];
    }

    return replayableConsumers;
  }

  async dryRun({ scopeType, scopeId, consumerName = null, requestedBy = null }) {
    const events = await this.outboxReplayRepo.findEventsByScope({ scopeType, scopeId });
    const run = await this.outboxReplayRepo.createReplayRun({
      scopeType,
      scopeId,
      consumerName,
      dryRun: true,
      requestedBy,
    });

    const targetedEventIds = events.map((event) => event.id);
    const consumerNames = [
      ...new Set(events.flatMap((event) => this.resolveReplayConsumers(event, consumerName))),
    ];
    const summary = {
      dryRun: true,
      targetedEventIds,
      consumerNames,
      replayedCount: 0,
    };

    await this.outboxReplayRepo.finalizeReplayRun(run.id, summary, 'completed');

    return {
      runId: run.id,
      dryRun: true,
      ...summary,
    };
  }

  async executeReplay({
    scopeType,
    scopeId,
    consumerName = null,
    requestedBy = null,
    baseUrl = null,
  }) {
    const events = await this.outboxReplayRepo.findEventsByScope({ scopeType, scopeId });
    const run = await this.outboxReplayRepo.createReplayRun({
      scopeType,
      scopeId,
      consumerName,
      dryRun: false,
      requestedBy,
    });

    const resolvedBaseUrl = this.resolveBaseUrl(baseUrl);
    const state = createPollerState();
    const targetedEventIds = [];
    let replayedCount = 0;

    try {
      for (const event of events) {
        targetedEventIds.push(event.id);
        const consumerNames = this.resolveReplayConsumers(event, consumerName);

        for (const resolvedConsumerName of consumerNames) {
          const consumer = this.consumers[resolvedConsumerName];
          if (typeof consumer !== 'function') {
            throw new Error(`unknown outbox consumer: ${resolvedConsumerName}`);
          }

          const targetEventId = event.id || event.event_id;
          const leaseOwner = `replay:${run.id}:${resolvedConsumerName}`;
          const leaseResult = await this.claimConsumerJobForReplay(
            targetEventId,
            resolvedConsumerName,
            leaseOwner
          );

          try {
            await consumer({
              db: this.db,
              env: this.env,
              event,
              baseUrl: resolvedBaseUrl,
              state,
              replay: {
                runId: run.id,
                requestedBy,
                mode: 'operator_replay',
                dryRun: false,
                consumerName: resolvedConsumerName,
              },
            });
          } catch (consumerError) {
            if (leaseResult.claimed) {
              try {
                await this.releaseReplayedConsumerJobOnFailure(
                  targetEventId,
                  resolvedConsumerName,
                  leaseOwner,
                  consumerError?.message || consumerError
                );
              } catch (releaseError) {
                console.error('[OutboxReplay] failed to release replay lease:', releaseError);
              }
            }
            throw consumerError;
          }

          await this.syncReplayedConsumerJob(
            targetEventId,
            resolvedConsumerName,
            leaseResult.claimed ? leaseOwner : null
          );

          replayedCount += 1;
          await this.auditRecorder(this.db, {
            domain: 'audit-replay',
            action: 'outbox.replay.execute',
            result: 'success',
            severity: 'high',
            targetType: 'outbox_event',
            targetId: event.id,
            target_label: event.event_type,
            summary: `Replayed ${resolvedConsumerName} for ${event.id}`,
            metadata: {
              consumerName: resolvedConsumerName,
              replayRunId: run.id,
            },
          });
        }
      }

      const summary = {
        dryRun: false,
        targetedEventIds,
        consumerNames: consumerName
          ? [consumerName]
          : [...new Set(events.flatMap((event) => this.resolveReplayConsumers(event, null)))],
        replayedCount,
      };

      await this.outboxReplayRepo.finalizeReplayRun(run.id, summary, 'completed');

      return {
        runId: run.id,
        dryRun: false,
        ...summary,
      };
    } catch (error) {
      await this.outboxReplayRepo.finalizeReplayRun(
        run.id,
        {
          dryRun: false,
          targetedEventIds,
          replayedCount,
          error: String(error?.message || error || 'unknown replay error'),
        },
        'failed'
      );
      throw error;
    }
  }
}
