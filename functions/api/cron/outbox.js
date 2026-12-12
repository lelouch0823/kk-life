import { success, error } from '../utils/response.js';
import { isCronAuthorized } from '../utils/cron-auth.js';
import {
  DomainOutboxDispatchService,
  OUTBOX_MAX_ATTEMPTS,
} from '../../services/DomainOutboxDispatchService.js';
import { DOMAIN_OUTBOX_CONSUMERS } from '../../services/DomainOutboxConsumers.js';
import { createPollerState } from '../../services/consumers/_shared.js';
import { runConcurrent } from '../../lib/async/runConcurrent.js';
import { OutboxRuntimeStateRepository } from '../../repositories/OutboxRuntimeStateRepository.js';

// emailNotify 消费者已在 DomainEventCatalog 中为订单类事件注册：
// 邮件未配置（EMAIL_ENABLED 关闭）时 EmailService 会优雅降级为 no-op
// B-L3：从消费者注册表派生白名单，消除"注册表与 cron 白名单"双源漂移——
// 新增消费者（如 channelNotify）注册即可被执行，无需同步维护本清单
const ACTIVE_CONSUMERS = Object.keys(DOMAIN_OUTBOX_CONSUMERS);
const DEFAULT_JOB_CONCURRENCY = 4;
const DEFAULT_MAX_ROUNDS = 4;
const DEFAULT_CLAIM_BATCH_SIZE = 50;
const REQUEST_JOB_CONCURRENCY = 1;
const REQUEST_MAX_ROUNDS = 1;
const REQUEST_CLAIM_BATCH_SIZE = 10;

// ── 保留策略与 CAS 延迟 GC ──────────────────────────────────
// 已发布任务与陈旧失败任务定期清理，防止 outbox_consumer_jobs / domain_outbox
// 随写操作无限增长（每个事件产生 1 + N 消费者行）。AI 请求遥测同样按期清理。
const OUTBOX_RETENTION_DAYS = 7;
// B-L4：耗尽重试的死信任务保留 30 天——保留期从"7 天内送达"的投递保证
// 退化为"7 天"的窗口太短，外部端点恢复后无法重放
const OUTBOX_DEAD_LETTER_RETENTION_DAYS = 30;
const AI_TRACE_RETENTION_DAYS = 30;
// 命令幂等终态记录（committed/failed）保留期：in_flight 由 stale 接管自愈，
// 终态记录只服务于同键重放，过期即可清理（审查 M2）
const COMMAND_IDEMPOTENCY_RETENTION_DAYS = 7;
// 单次 Cron 保留期清理每条 DELETE 的分批硬上限，全部基于 0115 索引执行，杜绝全表扫与超时
export const RETENTION_DELETE_BATCH_LIMIT = 500;
// CAS 延迟 GC 默认宽限期（10 分钟）与单批清理上限（与 Wave 3 blob-utils.js 共享 blobs.gc_eligible_at 契约）
export const DEFAULT_BLOB_GC_GRACE_MS = 10 * 60 * 1000;
export const DEFAULT_BLOB_GC_BATCH_LIMIT = 100;

export async function runOutboxRetentionCleanup(db, nowTs, env = null, options = {}) {
  const outboxCutoff = nowTs - OUTBOX_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const traceCutoff = nowTs - AI_TRACE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const deadLetterCutoff = nowTs - OUTBOX_DEAD_LETTER_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const commandRetentionDays = Math.max(
    1,
    Number(env?.COMMAND_IDEMPOTENCY_RETENTION_DAYS) || COMMAND_IDEMPOTENCY_RETENTION_DAYS
  );
  const commandCutoff = nowTs - commandRetentionDays * 24 * 60 * 60 * 1000;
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

  // 1b) 已达重试上限的死信任务：保留 30 天后分批限量删除（拆分 OR 以命中 idx_outbox_consumer_jobs_status_updated）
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

  // 2) 无剩余消费者任务的事件本体（命中 idx_domain_outbox_created_sequence + idx_outbox_consumer_jobs_event_id）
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

  // 3) AI 请求遥测 span（30 天，命中 idx_ai_request_spans_created_at）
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

  // 4) AI 请求遥测 trace（30 天，PK 为 request_id，命中 idx_ai_request_traces_created_at）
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

  // 5) 命令幂等终态记录（committed/failed）：仅分批清理超过保留期的终态行，
  //    in_flight 记录由 stale 接管机制自愈（命中 idx_command_idempotency_status_updated_at）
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

  const publishedCount = Number(publishedJobsDeleted?.meta?.changes || 0);
  const deadLetterCount = Number(deadLetterJobsDeleted?.meta?.changes || 0);
  const jobsCount = publishedCount + deadLetterCount;
  const eventsCount = Number(eventsDeleted?.meta?.changes || 0);
  const spansCount = Number(spansDeleted?.meta?.changes || 0);
  const tracesCount = Number(tracesDeleted?.meta?.changes || 0);
  const commandsCount = Number(commandsDeleted?.meta?.changes || 0);
  if (jobsCount + eventsCount + spansCount + tracesCount + commandsCount > 0) {
    console.log(
      `[OutboxRetention] removed ${jobsCount} consumer jobs (published=${publishedCount}, deadLetter=${deadLetterCount}), ${eventsCount} events, ${spansCount} spans, ${tracesCount} traces, ${commandsCount} command idempotency records (cutoff=${outboxCutoff})`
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
  };
}

/**
 * CAS 延迟 GC 清理步骤（与 Wave 3 blob-utils.js 共享 blobs.gc_eligible_at 契约）
 * - blob-utils.js 在 ref_count 归零时写入 gc_eligible_at = Date.now()，复命中递增时清空为 NULL
 * - 本步骤在宽限期（默认 10 分钟）后分批扫描，先原子认领 DELETE FROM blobs，仅当 changes === 1 时删除 R2 对象
 * - 单条容错（try/catch），单条失败不中断整批
 */
export async function runDelayedBlobGc(db, env, nowTs, options = {}) {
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
  const gcCutoff = nowTs - gracePeriodMs;

  const { results: candidates = [] } = await db
    .prepare(
      `SELECT content_hash, size, mime_type
       FROM blobs
       WHERE ref_count <= 0
         AND gc_eligible_at IS NOT NULL
         AND gc_eligible_at <= ?
       LIMIT ?`
    )
    .bind(gcCutoff, batchLimit)
    .all();

  let claimed = 0;
  let r2Deleted = 0;
  let skipped = 0;
  let failed = 0;

  for (const row of candidates || []) {
    const contentHash = row?.content_hash;
    if (!contentHash) continue;

    try {
      const claimResult = await db
        .prepare(
          `DELETE FROM blobs
           WHERE content_hash = ?
             AND ref_count <= 0
             AND gc_eligible_at IS NOT NULL
             AND gc_eligible_at <= ?`
        )
        .bind(contentHash, gcCutoff)
        .run();

      if (Number(claimResult?.meta?.changes || 0) !== 1) {
        skipped += 1;
        continue;
      }

      claimed += 1;

      if (env?.R2_BUCKET) {
        try {
          await env.R2_BUCKET.delete(contentHash);
          r2Deleted += 1;
        } catch (r2Error) {
          // R2 删除失败时幂等补回墓碑行，保留下次 Cron 重试入口（不干扰并发重新上传行）
          try {
            await db
              .prepare(
                `INSERT OR IGNORE INTO blobs (content_hash, size, mime_type, ref_count, created_at, gc_eligible_at)
                 VALUES (?, ?, ?, 0, ?, ?)`
              )
              .bind(contentHash, row.size ?? 0, row.mime_type ?? null, nowTs, gcCutoff)
              .run();
          } catch (tombstoneError) {
            console.error(
              '[BlobGC] Failed to restore tombstone row after R2 delete failure:',
              contentHash,
              tombstoneError?.message || tombstoneError
            );
          }
          throw r2Error;
        }
      }
    } catch (itemError) {
      failed += 1;
      console.error(
        '[BlobGC] Failed to clean blob:',
        contentHash,
        itemError?.message || itemError
      );
    }
  }

  if (claimed > 0 || failed > 0) {
    console.log(
      `[BlobGC] scanned=${candidates.length}, claimed=${claimed}, r2Deleted=${r2Deleted}, skipped=${skipped}, failed=${failed} (cutoff=${gcCutoff})`
    );
  }

  return {
    scanned: (candidates || []).length,
    claimed,
    r2Deleted,
    skipped,
    failed,
  };
}

async function processOutboxJob({
  consumerName,
  job,
  env,
  baseUrl,
  dispatchService,
  workerId,
  getNow,
  state,
}) {
  const ownerWorkerId = job?.leased_by || workerId || null;
  try {
    const consumer = DOMAIN_OUTBOX_CONSUMERS[consumerName];
    if (typeof consumer !== 'function') {
      throw new Error(`unknown outbox consumer: ${consumerName}`);
    }

    await consumer({
      db: env.DB,
      env,
      event: {
        id: job.id,
        event_id: job.event_id,
        event_type: job.event_type,
        aggregate_type: job.aggregate_type,
        aggregate_id: job.aggregate_id,
        correlation_id: job.correlation_id,
        causation_id: job.causation_id,
        payload_json: job.payload_json,
      },
      job,
      baseUrl,
      state,
    });

    const result = await dispatchService.markPublished(job.id, getNow(), ownerWorkerId);
    if (result?.meta && Number(result.meta.changes) === 0) {
      console.warn('[outbox] markPublished skipped due to lost lease ownership', {
        jobId: job.id,
        consumerName,
        workerId: ownerWorkerId,
      });
      return { published: 0, failed: 0 };
    }
    return { published: 1, failed: 0 };
  } catch (jobError) {
    const result = await dispatchService.markFailed(job, jobError, getNow(), ownerWorkerId);
    if (result?.meta && Number(result.meta.changes) === 0) {
      console.warn('[outbox] markFailed skipped due to lost lease ownership', {
        jobId: job.id,
        consumerName,
        workerId: ownerWorkerId,
      });
      return { published: 0, failed: 0 };
    }
    return { published: 0, failed: 1 };
  }
}

export async function runOutboxPoller({
  env,
  requestUrl,
  workerId = null,
  nowTs = undefined,
  now = undefined,
  jobConcurrency = undefined,
  maxRounds = undefined,
  claimBatchSize = undefined,
  minRunIntervalMs = undefined,
  force = undefined,
}) {
  const getNow =
    typeof now === 'function'
      ? now
      : nowTs !== undefined && nowTs !== null
        ? () => nowTs
        : () => Date.now();
  const startTs = getNow();
  const isRequestPathRun = workerId != null;
  const resolvedForce = force ?? false;
  const resolvedJobConcurrency =
    jobConcurrency ?? (isRequestPathRun ? REQUEST_JOB_CONCURRENCY : DEFAULT_JOB_CONCURRENCY);
  const resolvedMaxRounds =
    maxRounds ?? (isRequestPathRun ? REQUEST_MAX_ROUNDS : DEFAULT_MAX_ROUNDS);
  const resolvedClaimBatchSize =
    claimBatchSize ?? (isRequestPathRun ? REQUEST_CLAIM_BATCH_SIZE : DEFAULT_CLAIM_BATCH_SIZE);
  const resolvedMinRunIntervalMs = minRunIntervalMs ?? (isRequestPathRun ? 0 : undefined);
  const dispatchService = new DomainOutboxDispatchService(env.DB);
  const runtimeStateRepo = new OutboxRuntimeStateRepository(env.DB);
  const baseUrl = new URL(requestUrl).origin;
  const resolvedWorkerId = workerId || `cron:${startTs}`;
  const lease = await runtimeStateRepo.tryAcquire({
    workerId: resolvedWorkerId,
    nowTs: startTs,
    force: resolvedForce,
    ...(resolvedMinRunIntervalMs === undefined
      ? {}
      : { minRunIntervalMs: resolvedMinRunIntervalMs }),
  });

  const consumerStats = Object.fromEntries(
    ACTIVE_CONSUMERS.map((consumerName) => [
      consumerName,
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
  // 共享状态一律由工厂函数创建（避免字面量漂移漏字段，如 invalidatedScopes）
  const state = createPollerState();

  try {
    while (rounds < resolvedMaxRounds) {
      // 每轮刷新当前时间戳，避免长耗时轮次后复用初始 nowTs 导致后续轮次租约/退避漂移
      const roundNowTs = getNow();
      let roundClaimedCount = 0;

      for (const consumerName of ACTIVE_CONSUMERS) {
        const claimNowTs = Math.max(roundNowTs, getNow());
        const jobs = await dispatchService.claimJobs(
          consumerName,
          resolvedWorkerId,
          claimNowTs,
          resolvedClaimBatchSize
        );
        claimedCount += jobs.length;
        roundClaimedCount += jobs.length;
        consumerStats[consumerName].claimed += jobs.length;
        const outcomes = await runConcurrent(
          jobs,
          (job) =>
            processOutboxJob({
              consumerName,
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

      if (roundClaimedCount === 0) {
        break;
      }

      rounds += 1;
    }

    const finishTs = getNow();

    // 保留期清理与 CAS 延迟 GC 仅在 Cron 路径执行，彻底移出写请求热路径。
    // 两者独立 try/catch，均为尽力而为的维护任务，失败不中断轮询主流程。
    let retention = null;
    let blobGc = null;
    if (!isRequestPathRun) {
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

    const backlog = await dispatchService.countAvailableJobs(finishTs);
    await runtimeStateRepo.finishLease({
      scope: lease.scope,
      leaseToken: lease.leaseToken,
      nowTs: finishTs,
      claimed: claimedCount,
      published: publishedCount,
      failed: failedCount,
      backlog,
      rounds,
    });

    return {
      claimed: claimedCount,
      published: publishedCount,
      failed: failedCount,
      rounds,
      skipped: false,
      backlog,
      consumers: consumerStats,
      ...(retention && { retention }),
      ...(blobGc && { blobGc }),
    };
  } catch (err) {
    await runtimeStateRepo.finishLease({
      scope: lease.scope,
      leaseToken: lease.leaseToken,
      nowTs: getNow(),
      claimed: claimedCount,
      published: publishedCount,
      failed: failedCount,
      backlog: null,
      rounds,
    });
    throw err;
  }
}

export async function onRequest(context) {
  const { env, request } = context;

  if (!isCronAuthorized(request, env)) {
    return error('Unauthorized', 401);
  }

  try {
    const result = await runOutboxPoller({
      env,
      requestUrl: request.url,
    });

    return success(result, 'Outbox poller completed');
  } catch (err) {
    return error(`Cron Outbox Failed: ${err.message}`, 500);
  }
}
