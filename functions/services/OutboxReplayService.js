import { recordAuditEvent } from '../lib/hono/_shared/audit-helpers.js';
import { BadRequestError, ConflictError, NotFoundError } from '../lib/hono/errors.js';
import {
  DOMAIN_OUTBOX_CONSUMERS,
  DOMAIN_OUTBOX_CONSUMER_REGISTRY,
  getReplayableConsumerNames,
} from './DomainOutboxConsumers.js';
import { DOMAIN_EVENT_CATALOG } from './DomainEventCatalog.js';
import { OUTBOX_MAX_ATTEMPTS } from './DomainOutboxDispatchService.js';
import { OutboxReplayRepository } from '../repositories/OutboxReplayRepository.js';
import { createPollerState } from './consumers/_shared.js';

const DEFAULT_REPLAY_LEASE_MS = 60_000;

function normalizeBaseUrl(rawUrl) {
  if (!rawUrl) return null;
  const trimmed = String(rawUrl).trim();
  if (!trimmed || trimmed === 'null') return null;
  try {
    const origin = new URL(trimmed).origin;
    return origin && origin !== 'null' ? origin : null;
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
    this.uuid = deps.uuid || (() => crypto.randomUUID());
    this.leaseMs = Number.isFinite(deps.leaseMs) ? deps.leaseMs : DEFAULT_REPLAY_LEASE_MS;
    this.outboxReplayRepo = deps.outboxReplayRepo || new OutboxReplayRepository(db);
    this.consumers = deps.consumers || DOMAIN_OUTBOX_CONSUMERS;
    this.consumerRegistry = deps.consumerRegistry || DOMAIN_OUTBOX_CONSUMER_REGISTRY;
    this.replayableConsumers = deps.replayableConsumers || getReplayableConsumerNames(this.consumerRegistry);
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
   *
   * 严格契约（OUT-08）：
   * - 在真实 D1 上若未能成功抢占（`changes !== 1`），一律抛 `ConflictError`，绝不允许未持租约强跑消费者；
   * - 同时快照重放前原状态（`previousStatus`/`previousAttemptCount`），失败回滚时避免把已发布或死信任务
   *   误拉回后台自动重试队列。
   */
  async claimConsumerJobForReplay(eventId, consumerName, leaseOwner) {
    if (!eventId || !consumerName) {
      throw new BadRequestError('eventId and consumerName are required for replay');
    }
    if (!this.db || typeof this.db.prepare !== 'function') {
      // 无 DB 句柄的纯单测桩环境兼容跳过租约写库
      return {
        claimed: true,
        hasJobRow: false,
        skippedDbCheck: true,
        previousStatus: null,
        previousAttemptCount: 0,
      };
    }

    const nowTs = this.now();
    const leasedUntil = nowTs + this.leaseMs;

    // 1. 快照既有任务行，用于区分原状态（published / dead_letter / failed / pending）及未过期租约冲突
    let existingRow = null;
    const selectStmt = this.db.prepare(
      `SELECT id, status, attempt_count, leased_by, leased_until, lease_epoch
       FROM outbox_consumer_jobs
       WHERE event_id = ? AND consumer_name = ?`
    );
    if (selectStmt && typeof selectStmt.bind === 'function') {
      const boundSelect = selectStmt.bind(eventId, consumerName);
      if (boundSelect && typeof boundSelect.first === 'function') {
        existingRow = await boundSelect.first();
      }
    }

    if (
      existingRow &&
      existingRow.status === 'processing' &&
      Number(existingRow.leased_until || 0) > nowTs
    ) {
      throw new ConflictError(
        `Outbox consumer job (${eventId}, ${consumerName}) is currently processing`
      );
    }

    // 2. 原子 CAS 抢占（递增 lease_epoch，要求非未过期 processing 态）
    const updateStmt = this.db.prepare(
      `UPDATE outbox_consumer_jobs
       SET status = 'processing',
           lease_epoch = COALESCE(lease_epoch, 0) + 1,
           leased_by = ?,
           leased_until = ?,
           updated_at = ?
       WHERE event_id = ?
         AND consumer_name = ?
         AND NOT (status = 'processing' AND COALESCE(leased_until, 0) > ?)`
    );
    if (!updateStmt || typeof updateStmt.bind !== 'function') {
      return {
        claimed: true,
        hasJobRow: Boolean(existingRow),
        skippedDbCheck: true,
        previousStatus: existingRow?.status || null,
        previousAttemptCount: Number(existingRow?.attempt_count || 0),
      };
    }
    const boundUpdate = updateStmt.bind(leaseOwner, leasedUntil, nowTs, eventId, consumerName, nowTs);
    if (!boundUpdate || typeof boundUpdate.run !== 'function') {
      return {
        claimed: true,
        hasJobRow: Boolean(existingRow),
        skippedDbCheck: true,
        previousStatus: existingRow?.status || null,
        previousAttemptCount: Number(existingRow?.attempt_count || 0),
      };
    }

    const res = await boundUpdate.run();
    if (Number(res?.meta?.changes || 0) === 1) {
      return {
        claimed: true,
        hasJobRow: true,
        skippedDbCheck: false,
        previousStatus: existingRow?.status || null,
        previousAttemptCount: Number(existingRow?.attempt_count || 0),
      };
    }

    // 3. UPDATE 命中 0 行：可能是并发刚被抢占，也可能是旧事件缺少该消费者任务行
    let latestRow = null;
    const recheckStmt = this.db.prepare(
      `SELECT status, leased_by, leased_until
       FROM outbox_consumer_jobs
       WHERE event_id = ? AND consumer_name = ?`
    );
    if (recheckStmt && typeof recheckStmt.bind === 'function') {
      const boundRecheck = recheckStmt.bind(eventId, consumerName);
      if (boundRecheck && typeof boundRecheck.first === 'function') {
        latestRow = await boundRecheck.first();
      }
    }

    if (latestRow) {
      throw new ConflictError(
        `Outbox consumer job (${eventId}, ${consumerName}) is currently processing or modified concurrently`
      );
    }

    // 任务行缺失（如历史保留期仅清了任务行或新增消费者补发）：原子插入一条 processing 认领行
    const insertStmt = this.db.prepare(
      `INSERT OR IGNORE INTO outbox_consumer_jobs (
         id, consumer_name, event_id, status, attempt_count, available_at,
         leased_by, leased_until, last_error, processed_at, created_at, updated_at, lease_epoch
       ) VALUES (?, ?, ?, 'processing', 0, ?, ?, ?, NULL, NULL, ?, ?, 1)`
    );
    if (insertStmt && typeof insertStmt.bind === 'function') {
      const boundInsert = insertStmt.bind(
        this.uuid(),
        consumerName,
        eventId,
        nowTs,
        leaseOwner,
        leasedUntil,
        nowTs,
        nowTs
      );
      if (boundInsert && typeof boundInsert.run === 'function') {
        const insertRes = await boundInsert.run();
        if (Number(insertRes?.meta?.changes || 0) === 1) {
          return {
            claimed: true,
            hasJobRow: true,
            skippedDbCheck: false,
            previousStatus: 'missing',
            previousAttemptCount: 0,
          };
        }
      }
    }

    throw new ConflictError(
      `Outbox consumer job (${eventId}, ${consumerName}) could not be claimed for replay`
    );
  }

  async releaseReplayedConsumerJobOnFailure(
    eventId,
    consumerName,
    leaseOwner,
    errorMessage,
    { previousStatus = null, previousAttemptCount = 0 } = {}
  ) {
    if (!this.db || typeof this.db.prepare !== 'function' || !eventId || !consumerName || !leaseOwner) {
      return null;
    }
    const timestamp = this.now();
    // 若重放前已是 published 或死信（>= OUTBOX_MAX_ATTEMPTS），人工重放失败时不再交还给后台自动轮询，
    // 通过将 attempt_count 置为至少 OUTBOX_MAX_ATTEMPTS 隔离后台重试风暴，同时保留明确 last_error 供运维排查
    const keepOutOfAutoRetry =
      previousStatus === 'published' || Number(previousAttemptCount || 0) >= OUTBOX_MAX_ATTEMPTS;

    const sql = keepOutOfAutoRetry
      ? `UPDATE outbox_consumer_jobs
         SET status = 'failed',
             attempt_count = CASE
               WHEN attempt_count < ${OUTBOX_MAX_ATTEMPTS} THEN ${OUTBOX_MAX_ATTEMPTS}
               ELSE attempt_count
             END,
             available_at = ?,
             leased_by = NULL,
             leased_until = NULL,
             last_error = ?,
             updated_at = ?
         WHERE event_id = ?
           AND consumer_name = ?
           AND status = 'processing'
           AND leased_by = ?`
      : `UPDATE outbox_consumer_jobs
         SET status = 'failed',
             available_at = ?,
             leased_by = NULL,
             leased_until = NULL,
             last_error = ?,
             updated_at = ?
         WHERE event_id = ?
           AND consumer_name = ?
           AND status = 'processing'
           AND leased_by = ?`;

    const nextAvailableAt = keepOutOfAutoRetry ? timestamp : timestamp + 60_000;
    const stmt = this.db.prepare(sql);
    if (!stmt || typeof stmt.bind !== 'function') return null;
    const bound = stmt.bind(
      nextAvailableAt,
      String(errorMessage || 'replay failed').slice(0, 500),
      timestamp,
      eventId,
      consumerName,
      leaseOwner
    );
    if (!bound || typeof bound.run !== 'function') return null;
    return bound.run();
  }

  async syncReplayedConsumerJob(eventId, consumerName, leaseOwner) {
    if (!this.db || typeof this.db.prepare !== 'function' || !eventId || !consumerName || !leaseOwner) {
      return null;
    }
    const timestamp = this.now();
    // OUT-08：严格租约围栏，彻底移除 `OR status != 'published'` 穿透条件
    const stmt = this.db.prepare(
      `UPDATE outbox_consumer_jobs
       SET status = 'published',
           processed_at = ?,
           leased_by = NULL,
           leased_until = NULL,
           last_error = NULL,
           updated_at = ?
       WHERE event_id = ?
         AND consumer_name = ?
         AND status = 'processing'
         AND leased_by = ?`
    );
    if (!stmt || typeof stmt.bind !== 'function') return null;
    const bound = stmt.bind(timestamp, timestamp, eventId, consumerName, leaseOwner);
    if (!bound || typeof bound.run !== 'function') return null;
    const res = await bound.run();
    if (res?.meta && Number(res.meta.changes) === 0) {
      throw new ConflictError(
        `Outbox replay lease lost before finalizing (${eventId}, ${consumerName})`
      );
    }
    return res;
  }

  resolveReplayConsumers(event, requestedConsumerName = null) {
    const eventDefinition = this.eventCatalog[event.event_type];
    if (!eventDefinition) {
      throw new BadRequestError(`unsupported replay event type: ${event.event_type}`);
    }

    const replayableConsumers = (eventDefinition.consumers || [])
      .filter((consumerName) => this.replayableConsumers.has(consumerName))
      .sort(
        (a, b) =>
          Number(this.consumerRegistry?.[a]?.stage ?? 99) -
          Number(this.consumerRegistry?.[b]?.stage ?? 99)
      );

    if (requestedConsumerName) {
      if (!this.replayableConsumers.has(requestedConsumerName)) {
        throw new BadRequestError(`consumer is not replayable: ${requestedConsumerName}`);
      }
      if (!replayableConsumers.includes(requestedConsumerName)) {
        throw new BadRequestError(
          `consumer is unsupported for event ${event.event_type}: ${requestedConsumerName}`
        );
      }
      return [requestedConsumerName];
    }

    return replayableConsumers;
  }

  async dryRun({ scopeType, scopeId, consumerName = null, requestedBy = null }) {
    const events = await this.outboxReplayRepo.findEventsByScope({ scopeType, scopeId });
    if (!events || events.length === 0) {
      throw new NotFoundError(`未找到重放目标事件（${scopeType}:${scopeId}）`);
    }

    // 先校验消费者合法性，避免为非法参数写入无效 replay_runs
    const consumerNames = [
      ...new Set(events.flatMap((event) => this.resolveReplayConsumers(event, consumerName))),
    ];

    const run = await this.outboxReplayRepo.createReplayRun({
      scopeType,
      scopeId,
      consumerName,
      dryRun: true,
      requestedBy,
    });

    const targetedEventIds = events.map((event) => event.id);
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
    if (!events || events.length === 0) {
      throw new NotFoundError(`未找到重放目标事件（${scopeType}:${scopeId}）`);
    }

    // 预校验全部事件与消费者映射，非法参数在落库前即以 400 拒绝
    const replayPlan = events.map((event) => ({
      event,
      consumerNames: this.resolveReplayConsumers(event, consumerName),
    }));

    const run = await this.outboxReplayRepo.createReplayRun({
      scopeType,
      scopeId,
      consumerName,
      dryRun: false,
      requestedBy,
    });

    const resolvedBaseUrl = this.resolveBaseUrl(baseUrl);
    const targetedEventIds = [];
    let replayedCount = 0;

    try {
      for (const { event, consumerNames } of replayPlan) {
        const targetEventId = event.event_id || event.id;
        // 每个重放事件使用独立 PollerState，结合 Stage 1 -> 2 -> 3 排序彻底杜绝跨消费者/跨事件缓存失效误去重（OUT-06）
        const state = createPollerState();
        targetedEventIds.push(targetEventId);

        for (const resolvedConsumerName of consumerNames) {
          const consumer = this.consumers[resolvedConsumerName];
          if (typeof consumer !== 'function') {
            throw new BadRequestError(`unknown outbox consumer: ${resolvedConsumerName}`);
          }

          const leaseOwner = `replay:${run.id}:${resolvedConsumerName}:${this.uuid()}`;
          const leaseResult = await this.claimConsumerJobForReplay(
            targetEventId,
            resolvedConsumerName,
            leaseOwner
          );

          if (!leaseResult?.claimed) {
            throw new ConflictError(
              `Outbox consumer job (${targetEventId}, ${resolvedConsumerName}) could not be claimed`
            );
          }

          // 规范化事件入参：保证 event.id === event.event_id === domain_outbox.id
          const normalizedEvent = {
            ...event,
            id: targetEventId,
            event_id: targetEventId,
          };

          try {
            await consumer({
              db: this.db,
              env: this.env,
              event: normalizedEvent,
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
            if (!leaseResult.skippedDbCheck) {
              try {
                await this.releaseReplayedConsumerJobOnFailure(
                  targetEventId,
                  resolvedConsumerName,
                  leaseOwner,
                  consumerError?.message || consumerError,
                  {
                    previousStatus: leaseResult.previousStatus,
                    previousAttemptCount: leaseResult.previousAttemptCount,
                  }
                );
              } catch (releaseError) {
                console.error('[OutboxReplay] failed to release replay lease:', releaseError);
              }
            }
            throw consumerError;
          }

          if (!leaseResult.skippedDbCheck) {
            await this.syncReplayedConsumerJob(targetEventId, resolvedConsumerName, leaseOwner);
          }

          replayedCount += 1;
          await this.auditRecorder(this.db, {
            actor_type: requestedBy ? 'admin' : 'system',
            actor_id: requestedBy || 'system',
            domain: 'audit-replay',
            action: 'outbox.replay.execute',
            result: 'success',
            severity: 'high',
            targetType: 'outbox_event',
            targetId: targetEventId,
            target_label: event.event_type,
            summary: `Replayed ${resolvedConsumerName} for ${targetEventId}`,
            metadata: {
              consumerName: resolvedConsumerName,
              replayRunId: run.id,
              requestedBy: requestedBy || null,
            },
          });
        }
      }

      const summary = {
        dryRun: false,
        targetedEventIds,
        consumerNames: consumerName
          ? [consumerName]
          : [...new Set(replayPlan.flatMap((item) => item.consumerNames))],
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
