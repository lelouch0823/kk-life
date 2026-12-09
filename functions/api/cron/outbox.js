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

// ── 保留策略 ────────────────────────────────────────────────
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
// 请求路径触发的轮询按概率执行清理，避免每次写操作都付出 DELETE 代价
const REQUEST_PATH_CLEANUP_PROBABILITY = 0.02;

export async function runOutboxRetentionCleanup(db, nowTs, env = null) {
  const outboxCutoff = nowTs - OUTBOX_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const traceCutoff = nowTs - AI_TRACE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const deadLetterCutoff = nowTs - OUTBOX_DEAD_LETTER_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const commandRetentionDays = Math.max(
    1,
    Number(env?.COMMAND_IDEMPOTENCY_RETENTION_DAYS) || COMMAND_IDEMPOTENCY_RETENTION_DAYS
  );
  const commandCutoff = nowTs - commandRetentionDays * 24 * 60 * 60 * 1000;

  // 1) 已发布任务：保留 7 天后删除
  // 2) 已达重试上限的死信任务：保留 30 天（B-L4），期间支持操作员重放
  const jobsDeleted = await db
    .prepare(
      `DELETE FROM outbox_consumer_jobs
       WHERE (status = 'published' AND processed_at IS NOT NULL AND processed_at < ?)
          OR (status = 'failed' AND attempt_count >= ${OUTBOX_MAX_ATTEMPTS} AND updated_at < ?)`
    )
    .bind(outboxCutoff, deadLetterCutoff)
    .run();

  // 3) 无剩余消费者任务的事件本体（jobs 表对 event 有 ON DELETE CASCADE，反之不会）
  const eventsDeleted = await db
    .prepare(
      `DELETE FROM domain_outbox
       WHERE created_at < ?
         AND NOT EXISTS (
           SELECT 1 FROM outbox_consumer_jobs j WHERE j.event_id = domain_outbox.id
         )`
    )
    .bind(outboxCutoff)
    .run();

  // 4) AI 请求遥测（30 天）与其 span
  await db
    .prepare('DELETE FROM ai_request_spans WHERE created_at < ?')
    .bind(traceCutoff)
    .run();
  const tracesDeleted = await db
    .prepare('DELETE FROM ai_request_traces WHERE created_at < ?')
    .bind(traceCutoff)
    .run();

  // 5) 命令幂等终态记录（committed/failed）：仅清理超过保留期的终态行，
  //    in_flight 记录由 stale 接管机制自愈，不在此删除
  const commandsDeleted = await db
    .prepare(
      `DELETE FROM command_idempotency
       WHERE status IN ('committed', 'failed')
         AND updated_at < ?`
    )
    .bind(commandCutoff)
    .run();

  const jobsCount = Number(jobsDeleted?.meta?.changes || 0);
  const eventsCount = Number(eventsDeleted?.meta?.changes || 0);
  const commandsCount = Number(commandsDeleted?.meta?.changes || 0);
  if (jobsCount + eventsCount + commandsCount > 0) {
    console.log(
      `[OutboxRetention] removed ${jobsCount} consumer jobs, ${eventsCount} events, ${commandsCount} command idempotency records (cutoff=${outboxCutoff})`
    );
  }
  return {
    jobsDeleted: jobsCount,
    eventsDeleted: eventsCount,
    aiTracesDeleted: Number(tracesDeleted?.meta?.changes || 0),
    commandIdempotencyDeleted: commandsCount,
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

    // 保留策略清理：cron 路径每次执行；请求路径按低概率执行（避免热路径 DELETE 开销）。
    // 清理是尽力而为的维护任务，失败不中断轮询主流程
    let retention = null;
    if (!isRequestPathRun || Math.random() < REQUEST_PATH_CLEANUP_PROBABILITY) {
      try {
        retention = await runOutboxRetentionCleanup(env.DB, finishTs, env);
      } catch (cleanupError) {
        console.error('[OutboxRetention] Cleanup failed:', cleanupError?.message || cleanupError);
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
    };
  } catch (error) {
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
    throw error;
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
