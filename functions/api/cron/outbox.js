import { success } from '../utils/response.js';
import { guardCronRoute } from '../../lib/cron/runner.js';
import {
  DomainOutboxDispatchService,
  OUTBOX_MAX_ATTEMPTS,
} from '../../services/DomainOutboxDispatchService.js';
import {
  DOMAIN_OUTBOX_CONSUMERS,
  getActiveOutboxConsumerEntries,
} from '../../services/DomainOutboxConsumers.js';
import {
  INTERNAL_CACHE_ORIGIN,
  createPollerState,
} from '../../services/consumers/_shared.js';
import { runConcurrent } from '../../lib/async/runConcurrent.js';
import { OutboxRuntimeStateRepository } from '../../repositories/OutboxRuntimeStateRepository.js';
import { BlobRepository } from '../../repositories/BlobRepository.js';

const DEFAULT_JOB_CONCURRENCY = 4;
const DEFAULT_MAX_ROUNDS = 4;
const DEFAULT_CLAIM_BATCH_SIZE = 50;
const REQUEST_JOB_CONCURRENCY = 1;
const REQUEST_MAX_ROUNDS = 1;
const REQUEST_CLAIM_BATCH_SIZE = 10;
const DEFAULT_CRON_MAX_DURATION_MS = 25_000;
const DEFAULT_REQUEST_MAX_DURATION_MS = 10_000;
const PRE_EXECUTION_LEASE_SAFETY_MS = 5_000;

// ── 保留策略与 CAS 延迟 GC ──────────────────────────────────
const OUTBOX_RETENTION_DAYS = 7;
const OUTBOX_DEAD_LETTER_RETENTION_DAYS = 30;
const AI_TRACE_RETENTION_DAYS = 30;
const WEBHOOK_LOG_RETENTION_DAYS = 30;
const EMAIL_LOG_RETENTION_DAYS = 30;
const OUTBOX_REPLAY_RUN_RETENTION_DAYS = 90;
const COMMAND_IDEMPOTENCY_RETENTION_DAYS = 7;

export const RETENTION_DELETE_BATCH_LIMIT = 500;
export const DEFAULT_BLOB_GC_GRACE_MS = 10 * 60 * 1000;
export const DEFAULT_BLOB_GC_BATCH_LIMIT = 100;
export const DEFAULT_BLOB_GC_LEASE_MS = 60_000;
export const DEFAULT_BLOB_GC_MAX_DURATION_MS = 10_000;

function resolveActiveConsumerEntries() {
  if (typeof getActiveOutboxConsumerEntries === 'function') {
    const entries = getActiveOutboxConsumerEntries();
    if (Array.isArray(entries) && entries.length > 0) {
      return entries;
    }
  }
  // 兼容单测仅 mock DOMAIN_OUTBOX_CONSUMERS 的场景，仍强制按 Stage 1 -> 2 -> 3 排序并跳过未启用消费者
  return Object.entries(DOMAIN_OUTBOX_CONSUMERS || {})
    .filter(([, handler]) => typeof handler === 'function')
    .map(([name, handler]) => ({
      name,
      handler,
      stage:
        name === 'cache'
          ? 2
          : name === 'webhook' || name === 'emailNotify' || name === 'channelNotify'
            ? 3
            : 1,
      enabled: name !== 'channelNotify',
      leaseMs:
        name === 'webhook' || name === 'emailNotify'
          ? 60_000
          : name === 'visualIndex'
            ? 45_000
            : 30_000,
      claimBatchSize:
        name === 'webhook' || name === 'emailNotify'
          ? 10
          : name === 'visualIndex'
            ? 15
            : 25,
    }))
    .filter((entry) => entry.enabled)
    .sort((a, b) => a.stage - b.stage);
}

function resolvePollerBaseUrl(requestUrl) {
  if (requestUrl) {
    try {
      const parsed = new URL(requestUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.origin;
      }
    } catch {
      // fallback below
    }
  }
  return INTERNAL_CACHE_ORIGIN;
}

export async function runOutboxRetentionCleanup(db, nowTs, env = null, options = {}) {
  const dayMs = 24 * 60 * 60 * 1000;
  const outboxCutoff = nowTs - OUTBOX_RETENTION_DAYS * dayMs;
  const traceCutoff = nowTs - AI_TRACE_RETENTION_DAYS * dayMs;
  const deadLetterCutoff = nowTs - OUTBOX_DEAD_LETTER_RETENTION_DAYS * dayMs;
  const webhookLogCutoff = nowTs - WEBHOOK_LOG_RETENTION_DAYS * dayMs;
  const emailLogCutoff = nowTs - EMAIL_LOG_RETENTION_DAYS * dayMs;
  const replayRunCutoff = nowTs - OUTBOX_REPLAY_RUN_RETENTION_DAYS * dayMs;
  const commandRetentionDays = Math.max(
    1,
    Number(env?.COMMAND_IDEMPOTENCY_RETENTION_DAYS) || COMMAND_IDEMPOTENCY_RETENTION_DAYS
  );
  const commandCutoff = nowTs - commandRetentionDays * dayMs;
  const batchLimit =
    Number.isInteger(options.batchLimit) && options.batchLimit > 0
      ? options.batchLimit
      : RETENTION_DELETE_BATCH_LIMIT;

  // 1a) 已发布任务：保留 7 天后分批限量删除（命中 idx_outbox_consumer_jobs_status_processed）
  const publishedJobsDeleted = await db
    .prepare(
      `DELETE FROM outbox_consumer_jobs
       WHERE id IN (
         SELECT id
         FROM outbox_consumer_jobs
         WHERE status = 'published'
           AND processed_at IS NOT NULL
           AND processed_at < ?
         LIMIT ?
       )`
    )
    .bind(outboxCutoff, batchLimit)
    .run();

  // 1b) 已达重试上限的死信任务：保留 30 天后分批限量删除
  const deadLetterJobsDeleted = await db
    .prepare(
      `DELETE FROM outbox_consumer_jobs
       WHERE id IN (
         SELECT id
         FROM outbox_consumer_jobs
         WHERE status = 'failed'
           AND updated_at < ?
           AND attempt_count >= ?
         LIMIT ?
       )`
    )
    .bind(deadLetterCutoff, OUTBOX_MAX_ATTEMPTS, batchLimit)
    .run();

  // 2) 无剩余消费者任务的事件本体
  const eventsDeleted = await db
    .prepare(
      `DELETE FROM domain_outbox
       WHERE id IN (
         SELECT d.id
         FROM domain_outbox d
         WHERE d.created_at < ?
           AND NOT EXISTS (
             SELECT 1
             FROM outbox_consumer_jobs j
             WHERE j.event_id = d.id
           )
         LIMIT ?
       )`
    )
    .bind(outboxCutoff, batchLimit)
    .run();

  // 3) AI 请求遥测 span（30 天）
  const spansDeleted = await db
    .prepare(
      `DELETE FROM ai_request_spans
       WHERE id IN (
         SELECT id
         FROM ai_request_spans
         WHERE created_at < ?
         LIMIT ?
       )`
    )
    .bind(traceCutoff, batchLimit)
    .run();

  // 4) AI 请求遥测 trace（30 天）
  const tracesDeleted = await db
    .prepare(
      `DELETE FROM ai_request_traces
       WHERE request_id IN (
         SELECT request_id
         FROM ai_request_traces
         WHERE created_at < ?
         LIMIT ?
       )`
    )
    .bind(traceCutoff, batchLimit)
    .run();

  // 5) 命令幂等终态记录（committed/failed）
  const commandsDeleted = await db
    .prepare(
      `DELETE FROM command_idempotency
       WHERE id IN (
         SELECT id
         FROM command_idempotency
         WHERE status IN ('committed', 'failed')
           AND updated_at < ?
         LIMIT ?
       )`
    )
    .bind(commandCutoff, batchLimit)
    .run();

  // 6) Webhook 投递日志（30 天，命中 idx_webhook_logs_created）
  const webhookLogsDeleted = await db
    .prepare(
      `DELETE FROM webhook_logs
       WHERE id IN (
         SELECT id
         FROM webhook_logs
         WHERE created_at < ?
         LIMIT ?
       )`
    )
    .bind(webhookLogCutoff, batchLimit)
    .run();

  // 7) 邮件投递日志（30 天，PK 为 event_id，命中 0123 idx_email_delivery_logs_created_at）
  const emailLogsDeleted = await db
    .prepare(
      `DELETE FROM email_delivery_logs
       WHERE event_id IN (
         SELECT event_id
         FROM email_delivery_logs
         WHERE created_at < ?
         LIMIT ?
       )`
    )
    .bind(emailLogCutoff, batchLimit)
    .run();

  // 8) Outbox 重放记录（90 天）
  const replayRunsDeleted = await db
    .prepare(
      `DELETE FROM outbox_replay_runs
       WHERE id IN (
         SELECT id
         FROM outbox_replay_runs
         WHERE created_at < ?
         LIMIT ?
       )`
    )
    .bind(replayRunCutoff, batchLimit)
    .run();

  const publishedCount = Number(publishedJobsDeleted?.meta?.changes || 0);
  const deadLetterCount = Number(deadLetterJobsDeleted?.meta?.changes || 0);
  const jobsCount = publishedCount + deadLetterCount;
  const eventsCount = Number(eventsDeleted?.meta?.changes || 0);
  const spansCount = Number(spansDeleted?.meta?.changes || 0);
  const tracesCount = Number(tracesDeleted?.meta?.changes || 0);
  const commandsCount = Number(commandsDeleted?.meta?.changes || 0);
  const webhookLogsCount = Number(webhookLogsDeleted?.meta?.changes || 0);
  const emailLogsCount = Number(emailLogsDeleted?.meta?.changes || 0);
  const replayRunsCount = Number(replayRunsDeleted?.meta?.changes || 0);

  if (
    jobsCount +
      eventsCount +
      spansCount +
      tracesCount +
      commandsCount +
      webhookLogsCount +
      emailLogsCount +
      replayRunsCount >
    0
  ) {
    console.log(
      `[OutboxRetention] removed ${jobsCount} consumer jobs (published=${publishedCount}, deadLetter=${deadLetterCount}), ` +
        `${eventsCount} events, ${spansCount} spans, ${tracesCount} traces, ${commandsCount} command idempotency records, ` +
        `${webhookLogsCount} webhook logs, ${emailLogsCount} email logs, ${replayRunsCount} replay runs (cutoff=${outboxCutoff})`
    );
  }
  return {
    jobsDeleted: jobsCount,
    publishedJobsDeleted: publishedCount,
    deadLetterJobsDeleted: deadLetterCount,
    eventsDeleted: eventsCount,
    aiSpansDeleted: spansCount,
    aiTracesDeleted: tracesCount,
    commandIdempotencyDeleted: commandsCount,
    webhookLogsDeleted: webhookLogsCount,
    emailDeliveryLogsDeleted: emailLogsCount,
    outboxReplayRunsDeleted: replayRunsCount,
  };
}

/**
 * CAS 延迟 GC 两阶段墓碑清理（OUT-03）：
 * 1. 前置校验 `env?.R2_BUCKET`，缺绑定直接返回不触碰任何 D1 墓碑；
 * 2. 原子认领到期的 `pending_gc` 或租约过期的 `deleting`，绑定新 `gc_token` 与租约；
 * 3. 先删除物理键 `blob.storage_key || blob.content_hash` 对应的 R2 对象，再凭 `gc_token` 调用 `completeBlobGc` 删除行；
 *    若删除期间发生同 hash 并发重传，上传侧已分配新不可变物理键并重置 `gc_state='active'`，旧 `completeBlobGc` 必然命中 0 行，
 *    实现零 ABA 误删；
 * 4. R2 删除结果不明或 D1 收尾失败时保留墓碑和租约，到期后幂等重试；
 *    预算耗尽时只释放剩余租约，不撤销墓碑，避免复用上一轮可能已删除的键。
 */
export async function runDelayedBlobGc(db, env, nowTs, options = {}) {
  if (!env?.R2_BUCKET) {
    return {
      scanned: 0,
      claimed: 0,
      r2Deleted: 0,
      skipped: 0,
      failed: 0,
    };
  }

  const getNow = typeof options.now === 'function' ? options.now : () => Date.now();
  const startedAt = getNow();
  const envGraceMs = Number(env?.BLOB_GC_GRACE_MS);
  const gracePeriodMs =
    options.gracePeriodMs !== undefined && Number.isFinite(Number(options.gracePeriodMs))
      ? Math.max(0, Number(options.gracePeriodMs))
      : Number.isFinite(envGraceMs) && envGraceMs >= 0
        ? envGraceMs
        : DEFAULT_BLOB_GC_GRACE_MS;
  const batchLimit =
    Number.isInteger(options.batchLimit) && options.batchLimit > 0
      ? options.batchLimit
      : DEFAULT_BLOB_GC_BATCH_LIMIT;
  const leaseMs =
    Number.isFinite(Number(options.leaseMs)) && Number(options.leaseMs) > 0
      ? Math.trunc(Number(options.leaseMs))
      : DEFAULT_BLOB_GC_LEASE_MS;
  const maxDurationMs =
    Number.isFinite(Number(options.maxDurationMs)) && Number(options.maxDurationMs) > 0
      ? Number(options.maxDurationMs)
      : DEFAULT_BLOB_GC_MAX_DURATION_MS;

  const gcCutoff = nowTs - gracePeriodMs;
  const blobRepo = options.blobRepo || new BlobRepository(db, { now: () => nowTs });

  const claimedBlobs = await blobRepo.claimBlobsForGc({
    nowTs,
    eligibleBeforeTs: gcCutoff,
    limit: batchLimit,
    leaseMs,
  });

  let r2Deleted = 0;
  let skipped = 0;
  let failed = 0;

  for (let i = 0; i < claimedBlobs.length; i += 1) {
    if (i > 0 && getNow() - startedAt >= maxDurationMs) {
      for (let j = i; j < claimedBlobs.length; j += 1) {
        const remaining = claimedBlobs[j];
        await blobRepo
          .releaseBlobGcLease(remaining.content_hash, remaining.gc_token)
          .catch(() => {});
        skipped += 1;
      }
      break;
    }

    const blob = claimedBlobs[i];
    const physicalKey = blob.storage_key || blob.content_hash;
    if (!physicalKey) {
      skipped += 1;
      continue;
    }

    try {
      await env.R2_BUCKET.delete(physicalKey);
    } catch (itemError) {
      failed += 1;
      console.error(
        '[BlobGC] R2 deletion unconfirmed:',
        blob.content_hash,
        itemError?.message || itemError
      );
      continue;
    }

    r2Deleted += 1;
    try {
      await blobRepo.completeBlobGc(blob.content_hash, blob.gc_token);
    } catch (itemError) {
      failed += 1;
      console.error(
        '[BlobGC] Failed to finalize blob metadata:',
        blob.content_hash,
        itemError?.message || itemError
      );
    }
  }

  if (claimedBlobs.length > 0 || failed > 0) {
    console.log(
      `[BlobGC] scanned=${claimedBlobs.length}, claimed=${claimedBlobs.length}, r2Deleted=${r2Deleted}, skipped=${skipped}, failed=${failed} (cutoff=${gcCutoff})`
    );
  }

  return {
    scanned: claimedBlobs.length,
    claimed: claimedBlobs.length,
    r2Deleted,
    skipped,
    failed,
  };
}

async function processOutboxJob({
  consumerEntry,
  job,
  env,
  baseUrl,
  dispatchService,
  workerId,
  getNow,
  state,
}) {
  const consumerName = consumerEntry.name;
  const ownerWorkerId = job?.leased_by || workerId || null;
  const hasLeaseEpoch = Number.isInteger(job?.lease_epoch);

  // 临期尚未执行：按原租约延期，避免被下一轮当作崩溃消耗重试次数。
  const executionTs = getNow();
  if (
    job?.leased_until !== undefined &&
    job?.leased_until !== null &&
    executionTs >= Number(job.leased_until) - PRE_EXECUTION_LEASE_SAFETY_MS
  ) {
    const result = await dispatchService.deferJob(job, executionTs + PRE_EXECUTION_LEASE_SAFETY_MS, executionTs);
    console.warn('[outbox] skipping job execution due to near-expired lease', {
      jobId: job.id,
      consumerName,
      leasedUntil: job.leased_until,
      deferred: result?.meta?.changes === 1,
    });
    return { published: 0, failed: 0 };
  }

  try {
    const consumer = consumerEntry.handler || DOMAIN_OUTBOX_CONSUMERS[consumerName];
    if (typeof consumer !== 'function') {
      throw new Error(`unknown outbox consumer: ${consumerName}`);
    }

    // 统一规范事件契约：event.id 恒等于 domain_outbox.id，消除与 OutboxReplayService 的双套契约漂移（OUT-05）
    const canonicalEventId = job.event_id || job.id;
    await consumer({
      db: env.DB,
      env,
      event: {
        id: canonicalEventId,
        event_id: canonicalEventId,
        job_id: job.id,
        event_type: job.event_type,
        event_version: job.event_version ?? 1,
        aggregate_type: job.aggregate_type,
        aggregate_id: job.aggregate_id,
        correlation_id: job.correlation_id,
        causation_id: job.causation_id,
        occurred_at: job.occurred_at ?? null,
        payload_json: job.payload_json,
      },
      job,
      baseUrl,
      state,
    });

    const result = hasLeaseEpoch
      ? await dispatchService.markPublished(job.id, getNow(), ownerWorkerId, job.lease_epoch)
      : await dispatchService.markPublished(job.id, getNow(), ownerWorkerId);
    if (result?.meta && Number(result.meta.changes) === 0) {
      console.warn('[outbox] markPublished skipped due to lost lease ownership', {
        jobId: job.id,
        consumerName,
        workerId: ownerWorkerId,
        leaseEpoch: job?.lease_epoch ?? null,
      });
      return { published: 0, failed: 0 };
    }
    return { published: 1, failed: 0 };
  } catch (jobError) {
    const result = hasLeaseEpoch
      ? await dispatchService.markFailed(job, jobError, getNow(), ownerWorkerId, job.lease_epoch)
      : await dispatchService.markFailed(job, jobError, getNow(), ownerWorkerId);
    if (result?.meta && Number(result.meta.changes) === 0) {
      console.warn('[outbox] markFailed skipped due to lost lease ownership', {
        jobId: job.id,
        consumerName,
        workerId: ownerWorkerId,
        leaseEpoch: job?.lease_epoch ?? null,
      });
      return { published: 0, failed: 0 };
    }
    return { published: 0, failed: result?.deferred ? 0 : 1 };
  }
}

export const RETENTION_LEASE_SCOPE = 'outbox:retention';
export const BLOB_GC_LEASE_SCOPE = 'outbox:blob_gc';
const DEFAULT_RETENTION_MIN_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_BLOB_GC_MIN_INTERVAL_MS = 60 * 1000;

/**
 * P1-10：独立于 Outbox 事件投递的后台维护任务（Retention 9 表清理 & 延迟 Blob R2 GC），
 * 各自持有独立 `OutboxRuntimeStateRepository` 租约 scope，绝不与高频 Outbox 投递争抢 `default` 租约。
 */
export async function runOutboxMaintenance({
  env,
  nowTs = Date.now(),
  workerId = null,
  retentionMinIntervalMs = DEFAULT_RETENTION_MIN_INTERVAL_MS,
  blobGcMinIntervalMs = DEFAULT_BLOB_GC_MIN_INTERVAL_MS,
  force = false,
} = {}) {
  const runtimeStateRepo = new OutboxRuntimeStateRepository(env.DB);
  const baseWorkerPrefix = workerId ? String(workerId) : `maintenance:${nowTs}`;
  let retention = null;
  let blobGc = null;

  let retentionLease = null;
  try {
    retentionLease = await runtimeStateRepo.tryAcquire({
      scope: RETENTION_LEASE_SCOPE,
      workerId: `${baseWorkerPrefix}:retention:${crypto.randomUUID()}`,
      nowTs,
      leaseMs: 120_000,
      minRunIntervalMs: retentionMinIntervalMs,
      force,
    });
  } catch (acquireErr) {
    console.error('[OutboxRetention] Lease acquire failed:', acquireErr?.message || acquireErr);
  }
  if (retentionLease) {
    try {
      retention = await runOutboxRetentionCleanup(env.DB, nowTs, env);
    } catch (cleanupError) {
      console.error('[OutboxRetention] Cleanup failed:', cleanupError?.message || cleanupError);
    } finally {
      try {
        await runtimeStateRepo.finishLease({
          scope: retentionLease.scope || RETENTION_LEASE_SCOPE,
          leaseToken: retentionLease.leaseToken,
          nowTs: Date.now(),
        });
      } catch (releaseErr) {
        console.error('[OutboxRetention] finishLease failed:', releaseErr?.message || releaseErr);
      }
    }
  }

  let blobGcLease = null;
  if (env?.R2_BUCKET) {
    try {
      blobGcLease = await runtimeStateRepo.tryAcquire({
        scope: BLOB_GC_LEASE_SCOPE,
        workerId: `${baseWorkerPrefix}:blob_gc:${crypto.randomUUID()}`,
        nowTs,
        leaseMs: 120_000,
        minRunIntervalMs: blobGcMinIntervalMs,
        force,
      });
    } catch (acquireErr) {
      console.error('[BlobGC] Lease acquire failed:', acquireErr?.message || acquireErr);
    }
    if (blobGcLease) {
      try {
        blobGc = await runDelayedBlobGc(env.DB, env, nowTs);
      } catch (gcError) {
        console.error('[BlobGC] Cleanup failed:', gcError?.message || gcError);
      } finally {
        try {
          await runtimeStateRepo.finishLease({
            scope: blobGcLease.scope || BLOB_GC_LEASE_SCOPE,
            leaseToken: blobGcLease.leaseToken,
            nowTs: Date.now(),
          });
        } catch (releaseErr) {
          console.error('[BlobGC] finishLease failed:', releaseErr?.message || releaseErr);
        }
      }
    }
  }

  return { retention, blobGc };
}

export async function runOutboxPoller({
  env,
  requestUrl,
  workerId = null,
  mode = undefined,
  dispatchOnly = false,
  scope = undefined,
  nowTs = undefined,
  now = undefined,
  jobConcurrency = undefined,
  maxRounds = undefined,
  claimBatchSize = undefined,
  minRunIntervalMs = undefined,
  force = undefined,
  maxDurationMs = undefined,
}) {
  const getNow =
    typeof now === 'function'
      ? now
      : nowTs !== undefined && nowTs !== null
        ? () => nowTs
        : () => Date.now();
  const startTs = getNow();
  const resolvedMode =
    mode === 'cron' || mode === 'request' ? mode : workerId != null ? 'request' : 'cron';
  const isRequestPathRun = resolvedMode === 'request';
  const resolvedForce = force ?? false;
  const resolvedJobConcurrency =
    jobConcurrency ?? (isRequestPathRun ? REQUEST_JOB_CONCURRENCY : DEFAULT_JOB_CONCURRENCY);
  const resolvedMaxRounds =
    maxRounds ?? (isRequestPathRun ? REQUEST_MAX_ROUNDS : DEFAULT_MAX_ROUNDS);
  const explicitBatchSize =
    Number.isInteger(claimBatchSize) && claimBatchSize > 0 ? claimBatchSize : null;
  const resolvedMinRunIntervalMs = minRunIntervalMs ?? (isRequestPathRun ? 0 : undefined);
  const resolvedMaxDurationMs =
    Number.isFinite(Number(maxDurationMs)) && Number(maxDurationMs) > 0
      ? Number(maxDurationMs)
      : isRequestPathRun
        ? DEFAULT_REQUEST_MAX_DURATION_MS
        : DEFAULT_CRON_MAX_DURATION_MS;

  const dispatchService = new DomainOutboxDispatchService(env.DB);
  const runtimeStateRepo = new OutboxRuntimeStateRepository(env.DB);
  const baseUrl = resolvePollerBaseUrl(requestUrl);
  // 强制每次运行附带不可碰撞 UUID 围栏后缀，彻底消除同名 workerId 租约碰撞（OUT-07）
  const baseWorkerPrefix = workerId ? String(workerId) : `cron:${startTs}`;
  const resolvedWorkerId = `${baseWorkerPrefix}:${crypto.randomUUID()}`;
  const activeConsumers = resolveActiveConsumerEntries();

  const lease = await runtimeStateRepo.tryAcquire({
    ...(scope ? { scope } : {}),
    workerId: resolvedWorkerId,
    nowTs: startTs,
    force: resolvedForce,
    ...(resolvedMinRunIntervalMs === undefined
      ? {}
      : { minRunIntervalMs: resolvedMinRunIntervalMs }),
  });

  const consumerStats = Object.fromEntries(
    activeConsumers.map((entry) => [
      entry.name,
      {
        claimed: 0,
        published: 0,
        failed: 0,
      },
    ])
  );

  if (!lease) {
    return {
      claimed: 0,
      published: 0,
      failed: 0,
      rounds: 0,
      skipped: true,
      backlog: null,
      consumers: consumerStats,
    };
  }

  let rounds = 0;
  let claimedCount = 0;
  let publishedCount = 0;
  let failedCount = 0;
  let finalBacklog = null;

  try {
    while (rounds < resolvedMaxRounds) {
      if (rounds > 0 && getNow() - startTs >= resolvedMaxDurationMs) {
        break;
      }

      const roundNowTs = getNow();
      let roundClaimedCount = 0;
      let roundDeadLetteredCount = 0;
      // 每轮创建独立 PollerState：防止上一轮的 invalidatedScopes / refreshedReadModels 误伤下一轮新事件（OUT-06）
      const state = createPollerState();

      for (const consumerEntry of activeConsumers) {
        const consumerName = consumerEntry.name;
        const claimNowTs = Math.max(roundNowTs, getNow());
        const perConsumerBatch =
          explicitBatchSize ??
          (isRequestPathRun
            ? Math.min(consumerEntry.claimBatchSize || REQUEST_CLAIM_BATCH_SIZE, REQUEST_CLAIM_BATCH_SIZE)
            : consumerEntry.claimBatchSize || DEFAULT_CLAIM_BATCH_SIZE);

        let jobs = [];
        let deadLettered = 0;
        if (typeof dispatchService.claimJobsWithMeta === 'function') {
          const claimRes = await dispatchService.claimJobsWithMeta(
            consumerName,
            resolvedWorkerId,
            claimNowTs,
            perConsumerBatch,
            { leaseMs: consumerEntry.leaseMs }
          );
          jobs = Array.isArray(claimRes?.claimed) ? claimRes.claimed : [];
          deadLettered = Number(claimRes?.deadLettered || 0);
        } else {
          const claimedArr = await dispatchService.claimJobs(
            consumerName,
            resolvedWorkerId,
            claimNowTs,
            perConsumerBatch,
            { leaseMs: consumerEntry.leaseMs }
          );
          jobs = Array.isArray(claimedArr) ? claimedArr : [];
          deadLettered = Number(dispatchService?.lastClaimMeta?.deadLettered || 0);
        }

        claimedCount += jobs.length;
        roundClaimedCount += jobs.length;
        roundDeadLetteredCount += deadLettered;
        consumerStats[consumerName].claimed += jobs.length;

        const outcomes = await runConcurrent(
          jobs,
          (job) =>
            processOutboxJob({
              consumerEntry,
              job,
              env,
              baseUrl,
              dispatchService,
              workerId: resolvedWorkerId,
              getNow,
              state,
            }),
          resolvedJobConcurrency
        );

        const consumerPublished = outcomes.reduce(
          (sum, outcome) => sum + Number(outcome?.published || 0),
          0
        );
        const consumerFailed = outcomes.reduce(
          (sum, outcome) => sum + Number(outcome?.failed || 0),
          0
        );
        publishedCount += consumerPublished;
        failedCount += consumerFailed;
        consumerStats[consumerName].published += consumerPublished;
        consumerStats[consumerName].failed += consumerFailed;
      }

      // 仅当本轮既未认领新任务、也未死信推进队头毒丸时才认为队列排空（OUT-07）
      if (roundClaimedCount === 0 && roundDeadLetteredCount === 0) {
        break;
      }

      rounds += 1;
    }

    const finishTs = getNow();

    // P1-10：保留期清理与 CAS 延迟 GC 彻底移出写请求热路径与 dispatchOnly 轻量投递（如 reminders 唤醒）
    let retention = null;
    let blobGc = null;
    if (!isRequestPathRun && !dispatchOnly) {
      try {
        retention = await runOutboxRetentionCleanup(env.DB, finishTs, env);
      } catch (cleanupError) {
        console.error('[OutboxRetention] Cleanup failed:', cleanupError?.message || cleanupError);
      }

      try {
        blobGc = await runDelayedBlobGc(env.DB, env, finishTs);
      } catch (gcError) {
        console.error('[BlobGC] Cleanup failed:', gcError?.message || gcError);
      }
    }

    finalBacklog = await dispatchService.countAvailableJobs(finishTs);

    return {
      claimed: claimedCount,
      published: publishedCount,
      failed: failedCount,
      rounds,
      skipped: false,
      backlog: finalBacklog,
      consumers: consumerStats,
      ...(retention && { retention }),
      ...(blobGc && { blobGc }),
    };
  } finally {
    // 租约释放统一置于 finally 且吞掉二次异常，绝不覆盖主异常或导致租约卡死（OUT-07）
    try {
      await runtimeStateRepo.finishLease({
        scope: lease.scope,
        leaseToken: lease.leaseToken,
        nowTs: getNow(),
        claimed: claimedCount,
        published: publishedCount,
        failed: failedCount,
        backlog: finalBacklog,
        rounds,
      });
    } catch (releaseError) {
      console.error('[outbox] finishLease failed:', releaseError?.message || releaseError);
    }
  }
}

export async function onRequest(context) {
  return guardCronRoute(context, {
    scope: 'outbox',
    leaseMs: 120_000,
    allowedMethods: ['GET', 'POST'],
    // runOutboxPoller 内部已持有共享的 default 租约（与请求路径热唤醒互斥），此处不重复加第二道锁
    useLease: false,
    handler: async ({ env, request }) => {
      let phase = 'all';
      try {
        const rawPhase = String(new URL(request.url).searchParams.get('phase') || '').toLowerCase();
        if (rawPhase === 'dispatch' || rawPhase === 'maintenance') {
          phase = rawPhase;
        }
      } catch {
        // 忽略非法 URL
      }

      // P1-10：Outbox 事件投递（dispatchOnly）与 Retention / R2 Blob GC（独立租约维护）解耦执行，
      // 防止慢 R2 删除或 9 表保留清理拖慢/饿死事件投递主租约
      const dispatchResult =
        phase === 'maintenance'
          ? { claimed: 0, published: 0, failed: 0, rounds: 0, skipped: true }
          : await runOutboxPoller({
              env,
              requestUrl: request.url,
              mode: 'cron',
              dispatchOnly: true,
            });

      const maintenanceResult =
        phase === 'dispatch'
          ? { retention: null, blobGc: null }
          : await runOutboxMaintenance({
              env,
              nowTs: Date.now(),
            });

      return success(
        {
          ...dispatchResult,
          ...(maintenanceResult.retention ? { retention: maintenanceResult.retention } : {}),
          ...(maintenanceResult.blobGc ? { blobGc: maintenanceResult.blobGc } : {}),
        },
        'Outbox poller completed'
      );
    },
  });
}
