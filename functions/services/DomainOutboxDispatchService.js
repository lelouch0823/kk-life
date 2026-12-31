import { executeBatchChunks } from '../lib/db/batch.js';
import { execute, query, queryFirst } from '../lib/db/query.js';

// 父任务的异常与崩溃上限；Webhook 端点的 HTTP 重试由 webhook_deliveries 单独计数。
export const OUTBOX_MAX_ATTEMPTS = 20;

export class OutboxDeferredError extends Error {
  constructor(message, nextRetryAt) {
    super(message);
    this.nextRetryAt = nextRetryAt;
  }
}

export class DomainOutboxDispatchService {
  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || (() => Date.now());
    this.leaseMs = deps.leaseMs || 30_000;
    this.retryBackoffMs =
      deps.retryBackoffMs || ((attemptCount) => Math.min(attemptCount * 5_000, 60_000));
    this.lastClaimMeta = { claimed: 0, deadLettered: 0 };
  }

  /**
   * 认领指定消费者的可处理任务，并返回完整统计（claimed + deadLettered）。
   *
   * SOTA 围栏与队头防阻塞加固（OUT-07）：
   * 1. 每次认领递增 `lease_epoch = COALESCE(lease_epoch, 0) + 1`，叠加唯一 `leased_by` 双重围栏，
   *    彻底阻断旧 Worker 租约超时后覆盖新 Worker 状态；
   * 2. 过期 `processing` 毒丸重认领时同步推进 `available_at = nowTs + retryBackoffMs(nextAttemptCount)`，
   *    避免毒丸永远霸占 `ORDER BY available_at ASC` 队头造成 HOL 阻塞；
   * 3. 显式返回 `deadLettered` 计数，防止整批死信返回空 `claimed` 导致 Poller 误判队列清空而提前退出。
   */
  async claimJobsWithMeta(consumerName, workerId, nowTs = this.now(), limit = 10, options = {}) {
    const effectiveLeaseMs =
      Number.isFinite(Number(options?.leaseMs)) && Number(options.leaseMs) > 0
        ? Math.trunc(Number(options.leaseMs))
        : this.leaseMs;

    const { results } = await query(
      this.db,
      `WITH candidate_jobs AS (
           SELECT id, available_at, created_at
           FROM (
             SELECT id, available_at, created_at
             FROM outbox_consumer_jobs
             WHERE consumer_name = ?
               AND status = 'pending'
               AND available_at <= ?
             ORDER BY available_at ASC, created_at ASC
             LIMIT ?
           )
           UNION ALL
           SELECT id, available_at, created_at
           FROM (
             SELECT id, available_at, created_at
             FROM outbox_consumer_jobs
             WHERE consumer_name = ?
               AND status = 'failed'
               AND available_at <= ?
               AND attempt_count < ${OUTBOX_MAX_ATTEMPTS}
             ORDER BY available_at ASC, created_at ASC
             LIMIT ?
           )
           UNION ALL
           SELECT id, available_at, created_at
           FROM (
             SELECT id, available_at, created_at
             FROM outbox_consumer_jobs
             WHERE consumer_name = ?
               AND status = 'processing'
               AND leased_until IS NULL
             ORDER BY created_at ASC
             LIMIT ?
           )
           UNION ALL
           SELECT id, available_at, created_at
           FROM (
             SELECT id, available_at, created_at
             FROM outbox_consumer_jobs
             WHERE consumer_name = ?
               AND status = 'processing'
               AND leased_until < ?
             ORDER BY leased_until ASC, created_at ASC
             LIMIT ?
           )
         )
         SELECT
            jobs.*,
            evt.command_id,
            evt.event_type,
            evt.event_version,
            evt.aggregate_type,
            evt.aggregate_id,
            evt.correlation_id,
            evt.causation_id,
            evt.occurred_at,
            evt.payload_json
         FROM outbox_consumer_jobs jobs
         JOIN candidate_jobs cj ON cj.id = jobs.id
         JOIN domain_outbox evt ON evt.id = jobs.event_id
         ORDER BY jobs.available_at ASC, jobs.created_at ASC
         LIMIT ?`,
      [
        consumerName,
        nowTs,
        limit,
        consumerName,
        nowTs,
        limit,
        consumerName,
        limit,
        consumerName,
        nowTs,
        limit,
        limit,
      ],
      { label: 'outbox.claimJobs.select' }
    );

    const candidates = results || [];
    if (candidates.length === 0) {
      this.lastClaimMeta = { claimed: 0, deadLettered: 0 };
      return { claimed: [], deadLettered: 0 };
    }

    const deadLetterError = `outbox job lease expired after ${OUTBOX_MAX_ATTEMPTS} attempts (dead_letter)`;
    const leasedUntil = nowTs + effectiveLeaseMs;
    const candidateActions = candidates.map((job) => {
      const isStaleProcessing = job.status === 'processing';
      const nextAttemptCount = isStaleProcessing
        ? Number(job.attempt_count || 0) + 1
        : Number(job.attempt_count || 0);
      const nextLeaseEpoch = Number(job.lease_epoch || 0) + 1;
      const shouldDeadLetter = isStaleProcessing && nextAttemptCount >= OUTBOX_MAX_ATTEMPTS;

      if (shouldDeadLetter) {
        return {
          type: 'dead_letter',
          job,
          nextAttemptCount,
          nextLeaseEpoch,
          statement: this.db
            .prepare(
              `UPDATE outbox_consumer_jobs
               SET status = 'failed',
                   attempt_count = attempt_count + 1,
                   lease_epoch = COALESCE(lease_epoch, 0) + 1,
                   available_at = ?,
                   last_error = ?,
                   leased_by = NULL,
                   leased_until = NULL,
                   updated_at = ?
               WHERE id = ?
                 AND consumer_name = ?
                 AND status = 'processing'
                 AND COALESCE(leased_until, 0) < ?
                 AND attempt_count + 1 >= ${OUTBOX_MAX_ATTEMPTS}`
            )
            .bind(nowTs, deadLetterError, nowTs, job.id, consumerName, nowTs),
        };
      }

      // 过期 processing 重认领时同步将 available_at 推进至退避点，防毒丸长期霸占队头
      const nextAvailableAt = isStaleProcessing
        ? nowTs + this.retryBackoffMs(Math.max(1, nextAttemptCount))
        : Number(job.available_at ?? nowTs);

      return {
        type: 'claim',
        job,
        nextAttemptCount,
        nextLeaseEpoch,
        nextAvailableAt,
        statement: this.db
          .prepare(
            `UPDATE outbox_consumer_jobs
             SET status = 'processing',
                 attempt_count = CASE
                   WHEN status = 'processing' THEN attempt_count + 1
                   ELSE attempt_count
                 END,
                 available_at = CASE
                   WHEN status = 'processing' THEN ?
                   ELSE available_at
                 END,
                 lease_epoch = COALESCE(lease_epoch, 0) + 1,
                 leased_by = ?,
                 leased_until = ?,
                 updated_at = ?
             WHERE id = ?
               AND consumer_name = ?
               AND (
                 (status = 'pending' AND available_at <= ?)
                 OR (status = 'failed' AND available_at <= ? AND attempt_count < ${OUTBOX_MAX_ATTEMPTS})
                 OR (
                   status = 'processing'
                   AND COALESCE(leased_until, 0) < ?
                   AND attempt_count + 1 < ${OUTBOX_MAX_ATTEMPTS}
                 )
               )`
          )
          .bind(
            nextAvailableAt,
            workerId,
            leasedUntil,
            nowTs,
            job.id,
            consumerName,
            nowTs,
            nowTs,
            nowTs
          ),
      };
    });

    const claimResults = await executeBatchChunks(
      this.db,
      candidateActions.map((action) => action.statement)
    );

    const claimed = [];
    let deadLettered = 0;
    for (let index = 0; index < candidateActions.length; index += 1) {
      if ((claimResults?.[index]?.meta?.changes || 0) !== 1) continue;
      const action = candidateActions[index];
      if (action.type === 'dead_letter') {
        deadLettered += 1;
        try {
          await this.notifyDeadLetter(
            { ...action.job, attempt_count: action.nextAttemptCount },
            deadLetterError
          );
        } catch (notifyError) {
          console.error('[outbox] dead-letter notification failed:', notifyError);
        }
        continue;
      }
      claimed.push({
        ...action.job,
        status: 'processing',
        attempt_count: action.nextAttemptCount,
        available_at: action.nextAvailableAt,
        lease_epoch: action.nextLeaseEpoch,
        leased_by: workerId,
        leased_until: leasedUntil,
      });
    }

    this.lastClaimMeta = { claimed: claimed.length, deadLettered };
    return { claimed, deadLettered };
  }

  /** 向后兼容的认领接口：直接返回已认领任务数组 */
  async claimJobs(consumerName, workerId, nowTs = this.now(), limit = 10, options = {}) {
    const { claimed } = await this.claimJobsWithMeta(consumerName, workerId, nowTs, limit, options);
    return claimed;
  }

  async markPublished(jobOrId, nowTs = this.now(), workerId = null, leaseEpoch = null) {
    const isJobObj = typeof jobOrId === 'object' && jobOrId !== null;
    const resolvedJobId = isJobObj ? jobOrId.id : jobOrId;
    const resolvedWorkerId = workerId ?? (isJobObj ? jobOrId.leased_by : null);
    const resolvedLeaseEpoch =
      leaseEpoch ?? (isJobObj && Number.isInteger(jobOrId.lease_epoch) ? jobOrId.lease_epoch : null);

    if (resolvedWorkerId) {
      const epochClause = Number.isInteger(resolvedLeaseEpoch) ? '\n             AND lease_epoch = ?' : '';
      const bindings = Number.isInteger(resolvedLeaseEpoch)
        ? [nowTs, nowTs, resolvedJobId, resolvedWorkerId, resolvedLeaseEpoch]
        : [nowTs, nowTs, resolvedJobId, resolvedWorkerId];

      return execute(
        this.db,
        `UPDATE outbox_consumer_jobs
           SET status = 'published',
               processed_at = ?,
               leased_by = NULL,
               leased_until = NULL,
               updated_at = ?
           WHERE id = ?
             AND status = 'processing'
             AND leased_by = ?${epochClause}`,
        bindings,
        { label: 'outbox.markPublished' }
      );
    }

    return execute(
      this.db,
      `UPDATE outbox_consumer_jobs
         SET status = 'published',
             processed_at = ?,
             leased_by = NULL,
             leased_until = NULL,
             updated_at = ?
         WHERE id = ?`,
      [nowTs, nowTs, resolvedJobId],
      { label: 'outbox.markPublished' }
    );
  }

  // 主动延期不覆盖历史失败次数和错误，也不回退到无围栏写入。
  async deferJob(job, availableAt, nowTs = this.now(), workerId = job?.leased_by, leaseEpoch = job?.lease_epoch) {
    if (!workerId || !Number.isInteger(leaseEpoch)) return { meta: { changes: 0 } };

    return execute(
      this.db,
      `UPDATE outbox_consumer_jobs
         SET status = 'pending', available_at = ?, leased_by = NULL, leased_until = NULL, updated_at = ?
         WHERE id = ? AND status = 'processing' AND leased_by = ? AND lease_epoch = ?`,
      [Math.max(nowTs + 1, Math.trunc(availableAt)), nowTs, job.id, workerId, leaseEpoch],
      { label: 'outbox.deferJob' }
    );
  }

  async markFailed(job, error, nowTs = this.now(), workerId = null, leaseEpoch = null) {
    const resolvedWorkerId = workerId ?? job?.leased_by ?? null;
    const resolvedLeaseEpoch =
      leaseEpoch ?? (Number.isInteger(job?.lease_epoch) ? job.lease_epoch : null);
    // 普通异常即使指定了 nextRetryAt，也必须消耗父任务预算。
    if (error instanceof OutboxDeferredError && Number.isFinite(error.nextRetryAt)) {
      const result = await this.deferJob(job, error.nextRetryAt, nowTs, resolvedWorkerId, resolvedLeaseEpoch);
      return { ...result, deferred: true };
    }

    const attemptCount = Number(job?.attempt_count || 0) + 1;
    const explicitNextRetryAt = Number(error?.nextRetryAt);
    const nextAvailableAt =
      Number.isFinite(explicitNextRetryAt) && explicitNextRetryAt > nowTs
        ? Math.trunc(explicitNextRetryAt)
        : nowTs + this.retryBackoffMs(attemptCount);
    const errorMessage = String(error?.message || error || 'unknown outbox consumer error');
    let result;
    if (resolvedWorkerId) {
      const epochClause = Number.isInteger(resolvedLeaseEpoch) ? '\n               AND lease_epoch = ?' : '';
      const bindings = Number.isInteger(resolvedLeaseEpoch)
        ? [nextAvailableAt, errorMessage, attemptCount, nowTs, job?.id, resolvedWorkerId, resolvedLeaseEpoch]
        : [nextAvailableAt, errorMessage, attemptCount, nowTs, job?.id, resolvedWorkerId];

      result = await execute(
        this.db,
        `UPDATE outbox_consumer_jobs
           SET status = 'failed',
               available_at = ?,
               last_error = ?,
               attempt_count = ?,
               leased_by = NULL,
               leased_until = NULL,
               updated_at = ?
           WHERE id = ?
             AND status = 'processing'
             AND leased_by = ?${epochClause}`,
        bindings,
        { label: 'outbox.markFailed' }
      );
    } else {
      result = await execute(
        this.db,
        `UPDATE outbox_consumer_jobs
           SET status = 'failed',
               available_at = ?,
               last_error = ?,
               attempt_count = ?,
               leased_by = NULL,
               leased_until = NULL,
               updated_at = ?
           WHERE id = ?`,
        [nextAvailableAt, errorMessage, attemptCount, nowTs, job?.id],
        { label: 'outbox.markFailed' }
      );
    }

    const updated =
      result?.meta?.changes === undefined ? true : Number(result.meta.changes) > 0;

    // 任务耗尽全部重试（进入死信）且本 Worker 确实持有租约完成状态落库时写入管理员通知，
    // 避免超时旧 Worker 误报死信告警
    if (updated && attemptCount >= OUTBOX_MAX_ATTEMPTS) {
      try {
        await this.notifyDeadLetter(job, errorMessage);
      } catch (notifyError) {
        console.error('[outbox] dead-letter notification failed:', notifyError);
      }
    }

    return result;
  }

  /**
   * 死信告警：写入 notifications 表（admin 收件箱），带 dedupeKey 幂等
   * @private
   */
  async notifyDeadLetter(job, errorMessage) {
    if (!this.db || typeof this.db.prepare !== 'function') return;
    const { NotificationRepository } = await import('../repositories/NotificationRepository.js');
    const notificationRepo = new NotificationRepository(this.db);
    await notificationRepo.createFromDomainEvent({
      receiver: 'admin',
      type: 'system',
      title: 'Outbox 任务投递失败（已耗尽重试）',
      content: `事件 ${job?.event_type || job?.event_id || 'unknown'} 消费任务 ${job?.consumer_name || ''} 在 ${OUTBOX_MAX_ATTEMPTS} 次尝试后失败：${errorMessage}`.slice(0, 500),
      sourceConsumer: 'outbox',
      sourceEventId: job?.event_id || job?.id || null,
      dedupeKey: `outbox_dead_letter:${job?.id || 'unknown'}`,
    });
  }

  async countAvailableJobs(nowTs = this.now()) {
    const row = await queryFirst(
      this.db,
      `SELECT COUNT(*) AS total
         FROM outbox_consumer_jobs
         WHERE (status = 'pending' AND available_at <= ?)
            OR (status = 'failed' AND available_at <= ? AND attempt_count < ${OUTBOX_MAX_ATTEMPTS})
            OR (status = 'processing' AND COALESCE(leased_until, 0) < ? AND attempt_count < ${OUTBOX_MAX_ATTEMPTS})`,
      [nowTs, nowTs, nowTs],
      { label: 'outbox.countAvailableJobs' }
    );

    return Number(row?.total || 0);
  }
}
