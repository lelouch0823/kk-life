import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isCronAuthorized: vi.fn(),
  isCronAuthorizedAsync: vi.fn(),
  claimJobs: vi.fn(),
  countAvailableJobs: vi.fn(async () => 0),
  markPublished: vi.fn(async () => ({})),
  markFailed: vi.fn(async () => ({})),
  deferJob: vi.fn(async () => ({ meta: { changes: 1 } })),
  tryAcquire: vi.fn(async () => ({
    scope: 'default',
    leaseToken: 'lease-1',
    workerId: 'worker-1',
    leaseUntil: 1710000030000,
  })),
  finishLease: vi.fn(async () => ({})),
  auditConsumer: vi.fn(async () => {}),
  cacheConsumer: vi.fn(async () => {}),
  notificationConsumer: vi.fn(async () => {}),
  webhookConsumer: vi.fn(async () => {}),
  emailNotifyConsumer: vi.fn(async () => {}),
}));

vi.mock('../../utils/cron-auth.js', async () => {
  const actual = await vi.importActual('../../utils/cron-auth.js');
  return {
    ...actual,
    isCronAuthorized: mocks.isCronAuthorized,
    isCronAuthorizedAsync: mocks.isCronAuthorizedAsync,
  };
});

vi.mock('../../../services/DomainOutboxDispatchService.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    DomainOutboxDispatchService: vi.fn(() => ({
      claimJobs: mocks.claimJobs,
      countAvailableJobs: mocks.countAvailableJobs,
      markPublished: mocks.markPublished,
      markFailed: mocks.markFailed,
      deferJob: mocks.deferJob,
      lastClaimMeta: { claimed: 0, deadLettered: 0 },
    })),
  };
});

vi.mock('../../../repositories/OutboxRuntimeStateRepository.js', () => ({
  OutboxRuntimeStateRepository: vi.fn(() => ({
    tryAcquire: mocks.tryAcquire,
    finishLease: mocks.finishLease,
  })),
}));

vi.mock('../../../services/DomainOutboxConsumers.js', () => {
  const entries = [
    { name: 'audit', handler: mocks.auditConsumer, stage: 1, enabled: true, leaseMs: 30_000, claimBatchSize: 25 },
    { name: 'notification', handler: mocks.notificationConsumer, stage: 1, enabled: true, leaseMs: 30_000, claimBatchSize: 25 },
    { name: 'cache', handler: mocks.cacheConsumer, stage: 2, enabled: true, leaseMs: 30_000, claimBatchSize: 25 },
    { name: 'webhook', handler: mocks.webhookConsumer, stage: 3, enabled: true, leaseMs: 60_000, claimBatchSize: 10 },
    { name: 'emailNotify', handler: mocks.emailNotifyConsumer, stage: 3, enabled: true, leaseMs: 60_000, claimBatchSize: 10 },
  ];
  return {
    DOMAIN_OUTBOX_CONSUMERS: Object.fromEntries(entries.map((entry) => [entry.name, entry.handler])),
    getActiveOutboxConsumerEntries: () => entries,
  };
});

import {
  DEFAULT_BLOB_GC_GRACE_MS,
  RETENTION_DELETE_BATCH_LIMIT,
  onRequest,
  runDelayedBlobGc,
  runOutboxPoller,
  runOutboxRetentionCleanup,
} from '../outbox.js';
import { BlobRepository } from '../../../repositories/BlobRepository.js';
import { claimOrUploadCasBlob, uploadToBlobStorage } from '../../utils/blob-utils.js';
import { createRealSqliteD1 } from '../../../../test/helpers/real-sqlite-d1.js';

describe('cron outbox poller (OUT-05 / OUT-06 / OUT-07 / OUT-09)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isCronAuthorized.mockReturnValue(true);
    mocks.isCronAuthorizedAsync.mockResolvedValue(true);
    mocks.countAvailableJobs.mockResolvedValue(0);
    mocks.tryAcquire.mockResolvedValue({
      scope: 'default',
      leaseToken: 'lease-1',
      workerId: 'worker-1',
      leaseUntil: 1710000030000,
    });
    // 按 Stage 1 (audit, notification) -> Stage 2 (cache) -> Stage 3 (webhook, emailNotify) 顺序认领
    mocks.claimJobs
      .mockResolvedValueOnce([
        {
          id: 'job-audit-1',
          consumer_name: 'audit',
          event_id: 'evt-1',
          event_type: 'purchase_receipt_recorded',
          payload_json: '{"purchase_order_id":"po-1"}',
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'job-notification-1',
          consumer_name: 'notification',
          event_id: 'evt-3',
          event_type: 'purchase_receipt_recorded',
          payload_json: '{"purchase_order_id":"po-1","order_id":"o-1","receipt_id":"receipt-1"}',
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'job-cache-1',
          consumer_name: 'cache',
          event_id: 'evt-2',
          event_type: 'order_procurement_progressed',
          payload_json: '{"purchase_order_id":"po-1","order_id":"o-1"}',
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'job-webhook-1',
          consumer_name: 'webhook',
          event_id: 'evt-4',
          event_type: 'purchase_receipt_recorded',
          payload_json: '{"purchase_order_id":"po-1","receipt_id":"receipt-1"}',
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValue([]);
  });

  it('runs Stage 1 (audit/notification) strictly before Stage 2 (cache) and passes canonical event_id', async () => {
    const executionOrder = [];
    mocks.auditConsumer.mockImplementation(async () => {
      executionOrder.push('audit');
    });
    mocks.notificationConsumer.mockImplementation(async () => {
      executionOrder.push('notification');
    });
    mocks.cacheConsumer.mockImplementation(async () => {
      executionOrder.push('cache');
    });
    mocks.webhookConsumer.mockImplementation(async () => {
      executionOrder.push('webhook');
    });

    const response = await onRequest({
      env: { DB: {}, CRON_SECRET: 'secret' },
      request: new Request('https://kk.example.com/api/cron/outbox', {
        method: 'POST',
        headers: { Authorization: 'Bearer secret' },
      }),
      waitUntil: vi.fn(),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(response.headers.get('X-Trace-Id')).toBeTruthy();

    // Stage 1 通知必须早于 Stage 2 缓存失效执行
    expect(executionOrder).toEqual(['audit', 'notification', 'cache', 'webhook']);

    const json = await response.json();
    expect(json).toEqual(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          claimed: 4,
          published: 4,
          failed: 0,
          rounds: 1,
          skipped: false,
          backlog: 0,
        }),
      })
    );
    // 统一规范事件契约：event.id 恒等于 domain_outbox.id（event_id）
    expect(mocks.auditConsumer).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({ id: 'evt-1', event_id: 'evt-1', job_id: 'job-audit-1' }),
        baseUrl: 'https://kk.example.com',
        state: expect.any(Object),
      })
    );
    expect(mocks.notificationConsumer).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({ id: 'evt-3', event_id: 'evt-3', job_id: 'job-notification-1' }),
      })
    );
    expect(mocks.cacheConsumer).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({ id: 'evt-2', event_id: 'evt-2', job_id: 'job-cache-1' }),
      })
    );
    expect(mocks.webhookConsumer).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({ id: 'evt-4', event_id: 'evt-4', job_id: 'job-webhook-1' }),
      })
    );
    expect(mocks.markPublished).toHaveBeenCalledTimes(4);
    expect(mocks.markFailed).not.toHaveBeenCalled();
    expect(mocks.finishLease).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'default',
        leaseToken: 'lease-1',
        claimed: 4,
        published: 4,
        failed: 0,
        rounds: 1,
        backlog: 0,
      })
    );
  });

  it('rejects unsupported HTTP methods with 405 and sanitizes 500 failures via guardCronRoute', async () => {
    const res405 = await onRequest({
      env: { DB: {}, CRON_SECRET: 'secret' },
      request: new Request('https://kk.example.com/api/cron/outbox', { method: 'DELETE' }),
    });
    expect(res405.status).toBe(405);

    mocks.tryAcquire.mockRejectedValueOnce(new Error('D1 password=topsecret exploded'));
    const res500 = await onRequest({
      env: { DB: {}, CRON_SECRET: 'secret' },
      request: new Request('https://kk.example.com/api/cron/outbox', {
        method: 'POST',
        headers: { Authorization: 'Bearer secret' },
      }),
    });
    expect(res500.status).toBe(500);
    const body = await res500.json();
    expect(body.error).toBe('Internal Server Error');
    expect(JSON.stringify(body)).not.toContain('topsecret');
  });

  it('processes jobs within a consumer under the configured concurrency limit', async () => {
    const releases = [];
    const started = [];
    let activeCount = 0;
    let maxActiveCount = 0;

    mocks.claimJobs.mockReset();
    mocks.claimJobs
      .mockResolvedValueOnce([
        {
          id: 'job-audit-1',
          consumer_name: 'audit',
          event_id: 'evt-1',
          event_type: 'purchase_receipt_recorded',
          payload_json: '{}',
        },
        {
          id: 'job-audit-2',
          consumer_name: 'audit',
          event_id: 'evt-2',
          event_type: 'purchase_receipt_recorded',
          payload_json: '{}',
        },
        {
          id: 'job-audit-3',
          consumer_name: 'audit',
          event_id: 'evt-3',
          event_type: 'purchase_receipt_recorded',
          payload_json: '{}',
        },
      ])
      .mockResolvedValue([]);

    mocks.auditConsumer.mockImplementation(async ({ job }) => {
      started.push(job.id);
      activeCount += 1;
      maxActiveCount = Math.max(maxActiveCount, activeCount);
      await new Promise((resolve) => {
        releases.push(() => {
          activeCount -= 1;
          resolve();
        });
      });
    });

    const pollerPromise = runOutboxPoller({
      env: { DB: {} },
      requestUrl: 'https://kk.example.com/api/cron/outbox',
      jobConcurrency: 2,
    });

    await vi.waitFor(() => {
      expect(started).toEqual(['job-audit-1', 'job-audit-2']);
    });

    releases.shift()?.();

    await vi.waitFor(() => {
      expect(started).toEqual(['job-audit-1', 'job-audit-2', 'job-audit-3']);
    });

    releases.splice(0).forEach((release) => release());

    const result = await pollerPromise;
    expect(result).toEqual(
      expect.objectContaining({
        claimed: 3,
        published: 3,
        failed: 0,
        rounds: 1,
        skipped: false,
        backlog: 0,
      })
    );
    expect(maxActiveCount).toBe(2);
  });

  it('never executes retention cleanup or blob GC on write request-path runs and appends UUID fencing to workerId', async () => {
    const prepareSpy = vi.fn(() => {
      throw new Error('Request path must not execute retention or blob GC SQL');
    });

    mocks.claimJobs.mockReset();
    mocks.claimJobs
      .mockResolvedValueOnce([
        {
          id: 'job-audit-1',
          consumer_name: 'audit',
          event_id: 'evt-1',
          event_type: 'purchase_order_status_changed',
          payload_json: '{}',
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'job-notification-1',
          consumer_name: 'notification',
          event_id: 'evt-3',
          event_type: 'order_procurement_progressed',
          payload_json: '{}',
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'job-cache-1',
          consumer_name: 'cache',
          event_id: 'evt-2',
          event_type: 'purchase_order_status_changed',
          payload_json: '{}',
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'job-webhook-1',
          consumer_name: 'webhook',
          event_id: 'evt-4',
          event_type: 'order_procurement_progressed',
          payload_json: '{}',
        },
      ])
      .mockResolvedValue([]);

    const result = await runOutboxPoller({
      env: { DB: { prepare: prepareSpy } },
      requestUrl: 'https://kk.example.com/api/manage/purchase-orders/po-1/status',
      workerId: 'purchase_order_status_changed:po-1',
    });

    expect(result).toEqual(
      expect.objectContaining({
        claimed: 4,
        published: 4,
        failed: 0,
        rounds: 1,
        skipped: false,
        backlog: 0,
      })
    );
    expect(result.retention).toBeUndefined();
    expect(result.blobGc).toBeUndefined();
    expect(prepareSpy).not.toHaveBeenCalled();
    expect(mocks.claimJobs).toHaveBeenCalledTimes(5);
    expect(mocks.tryAcquire).toHaveBeenCalledWith(
      expect.objectContaining({
        workerId: expect.stringMatching(/^purchase_order_status_changed:po-1:[0-9a-f-]{36}$/i),
        force: false,
        minRunIntervalMs: 0,
      })
    );
  });

  it('skips processing when another poller lease is still active', async () => {
    mocks.tryAcquire.mockResolvedValueOnce(null);
    mocks.claimJobs.mockReset();

    const result = await runOutboxPoller({
      env: { DB: {} },
      requestUrl: 'https://kk.example.com/api/cron/outbox',
    });

    expect(result).toEqual({
      claimed: 0,
      published: 0,
      failed: 0,
      rounds: 0,
      skipped: true,
      backlog: null,
      consumers: {
        audit: { claimed: 0, published: 0, failed: 0 },
        notification: { claimed: 0, published: 0, failed: 0 },
        cache: { claimed: 0, published: 0, failed: 0 },
        webhook: { claimed: 0, published: 0, failed: 0 },
        emailNotify: { claimed: 0, published: 0, failed: 0 },
      },
    });
    expect(mocks.claimJobs).not.toHaveBeenCalled();
    expect(mocks.finishLease).not.toHaveBeenCalled();
  });

  it('creates an isolated PollerState per round so round 1 invalidation dedup does not bleed into round 2', async () => {
    const observedStates = [];
    mocks.claimJobs.mockReset();
    mocks.claimJobs
      .mockResolvedValueOnce([
        { id: 'job-r1', consumer_name: 'audit', event_id: 'evt-1', event_type: 'v1_file_deleted', payload_json: '{}' },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: 'job-r2', consumer_name: 'audit', event_id: 'evt-2', event_type: 'v1_file_deleted', payload_json: '{}' },
      ])
      .mockResolvedValue([]);

    mocks.auditConsumer.mockImplementation(async ({ state }) => {
      state.invalidatedScopes.add('api:manage:files');
      observedStates.push(state);
    });

    await runOutboxPoller({
      env: { DB: {} },
      requestUrl: 'https://kk.example.com/api/cron/outbox',
      maxRounds: 3,
    });

    expect(observedStates).toHaveLength(2);
    expect(observedStates[0]).not.toBe(observedStates[1]);
    expect(observedStates[0].invalidatedScopes).toBeInstanceOf(Set);
    expect(observedStates[1].invalidatedScopes).toBeInstanceOf(Set);
  });

  it('uses bounded indexed subqueries (LIMIT 500) across all 9 retention tables (OUT-12)', async () => {
    const statements = [];
    const retentionDb = {
      prepare: (sql) => {
        const statement = {
          sql,
          params: [],
          bind: (...params) => {
            statement.params = params;
            return statement;
          },
          run: async () => ({ success: true, meta: { changes: 2 } }),
        };
        statements.push(statement);
        return statement;
      },
    };

    const result = await runOutboxRetentionCleanup(retentionDb, 1710000000000, {
      COMMAND_IDEMPOTENCY_RETENTION_DAYS: '3',
    });

    // 9 条分批限量 DELETE（6 条原有 + webhook_logs / email_delivery_logs / outbox_replay_runs）
    expect(statements).toHaveLength(9);
    for (const stmt of statements) {
      expect(stmt.sql).toContain('LIMIT ?');
      expect(stmt.sql).not.toMatch(/\bOR\b/i);
      expect(stmt.params.at(-1)).toBe(RETENTION_DELETE_BATCH_LIMIT);
    }

    expect(result.commandIdempotencyDeleted).toBe(2);
    expect(result.webhookLogsDeleted).toBe(2);
    expect(result.emailDeliveryLogsDeleted).toBe(2);
    expect(result.outboxReplayRunsDeleted).toBe(2);
    expect(result.jobsDeleted).toBe(4);
  });

  it('refreshes Date.now() across poller rounds, skips near-expired leases, and passes lease_epoch to markPublished/markFailed', async () => {
    let currentTs = 1710000000000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentTs);

    mocks.claimJobs.mockReset();
    mocks.claimJobs
      .mockResolvedValueOnce([
        {
          id: 'job-r1',
          consumer_name: 'audit',
          event_id: 'evt-r1',
          event_type: 'purchase_receipt_recorded',
          payload_json: '{}',
          leased_by: 'cron:1710000000000:u1',
          leased_until: 1710000060000,
          lease_epoch: 3,
        },
        {
          // 第一条推进时钟 5s 后只剩 4s：应带原租约延期，不执行也不记失败。
          id: 'job-near-expiry',
          consumer_name: 'audit',
          event_id: 'evt-exp',
          event_type: 'purchase_receipt_recorded',
          payload_json: '{}',
          leased_by: 'cron:1710000000000:u1',
          leased_until: 1710000009000,
          lease_epoch: 1,
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: 'job-r2',
          consumer_name: 'audit',
          event_id: 'evt-r2',
          event_type: 'purchase_receipt_recorded',
          payload_json: '{}',
          leased_by: 'cron:1710000000000:u1',
          leased_until: 1710000090000,
          lease_epoch: 4,
        },
      ])
      .mockResolvedValue([]);

    mocks.auditConsumer
      .mockImplementationOnce(async () => {
        currentTs += 5_000;
      })
      .mockImplementationOnce(async () => {
        currentTs += 5_000;
        throw new Error('round 2 failure');
      });

    try {
      const result = await runOutboxPoller({
        env: { DB: {} },
        requestUrl: 'https://kk.example.com/api/cron/outbox',
        maxRounds: 3,
        maxDurationMs: 60_000,
      });

      expect(result.rounds).toBe(2);
      expect(result.published).toBe(1);
      expect(result.failed).toBe(1);
      expect(result.consumers.audit).toEqual({ claimed: 3, published: 1, failed: 1 });
      expect(mocks.auditConsumer).toHaveBeenCalledTimes(2);
      expect(mocks.deferJob).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          id: 'job-near-expiry',
          leased_by: 'cron:1710000000000:u1',
          lease_epoch: 1,
        }),
        1710000010000,
        1710000005000
      );
      expect(mocks.markPublished).toHaveBeenCalledTimes(1);
      expect(mocks.markFailed).toHaveBeenCalledTimes(1);

      expect(mocks.markPublished).toHaveBeenCalledWith(
        'job-r1',
        1710000005000,
        'cron:1710000000000:u1',
        3
      );
      expect(mocks.markFailed).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'job-r2' }),
        expect.any(Error),
        1710000010000,
        'cron:1710000000000:u1',
        4
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not count jobs whose lease ownership was lost before markPublished', async () => {
    mocks.claimJobs.mockReset();
    mocks.claimJobs
      .mockResolvedValueOnce([
        {
          id: 'job-lost-lease',
          consumer_name: 'audit',
          event_id: 'evt-lost',
          event_type: 'purchase_receipt_recorded',
          payload_json: '{}',
          leased_by: 'worker-old',
        },
      ])
      .mockResolvedValue([]);
    mocks.markPublished.mockResolvedValueOnce({ meta: { changes: 0 } });

    const result = await runOutboxPoller({
      env: { DB: {} },
      requestUrl: 'https://kk.example.com/api/cron/outbox',
      workerId: 'worker-old',
    });

    expect(result.claimed).toBe(1);
    expect(result.published).toBe(0);
    expect(result.failed).toBe(0);
  });
});

describe('real node:sqlite retention cleanup & two-phase CAS delayed blob GC (OUT-03 / OUT-12)', () => {
  it('cleans expired outbox/telemetry/idempotency/webhook_logs/email_delivery_logs/replay_runs without touching active records', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const nowTs = 1740000000000;
      const dayMs = 24 * 60 * 60 * 1000;
      const old10d = nowTs - 10 * dayMs;
      const old40d = nowTs - 40 * dayMs;
      const old100d = nowTs - 100 * dayMs;
      const recent1d = nowTs - 1 * dayMs;

      await db.batch([
        db
          .prepare(
            `INSERT INTO domain_outbox (id, command_id, sequence_in_command, event_type, aggregate_type, aggregate_id, correlation_id, idempotency_key, payload_json, occurred_at, created_at)
             VALUES ('evt-old-pub', 'cmd-1', 1, 'file_updated', 'file', 'f1', 'c1', 'k-old-pub', '{}', ?, ?)`
          )
          .bind(old10d, old10d),
        db
          .prepare(
            `INSERT INTO domain_outbox (id, command_id, sequence_in_command, event_type, aggregate_type, aggregate_id, correlation_id, idempotency_key, payload_json, occurred_at, created_at)
             VALUES ('evt-old-dlq', 'cmd-2', 1, 'file_updated', 'file', 'f2', 'c2', 'k-old-dlq', '{}', ?, ?)`
          )
          .bind(old40d, old40d),
        db
          .prepare(
            `INSERT INTO domain_outbox (id, command_id, sequence_in_command, event_type, aggregate_type, aggregate_id, correlation_id, idempotency_key, payload_json, occurred_at, created_at)
             VALUES ('evt-recent', 'cmd-3', 1, 'file_updated', 'file', 'f3', 'c3', 'k-recent', '{}', ?, ?)`
          )
          .bind(recent1d, recent1d),
        db
          .prepare(
            `INSERT INTO outbox_consumer_jobs (id, consumer_name, event_id, status, attempt_count, available_at, processed_at, created_at, updated_at)
             VALUES ('job-old-pub', 'cache', 'evt-old-pub', 'published', 1, ?, ?, ?, ?)`
          )
          .bind(old10d, old10d, old10d, old10d),
        db
          .prepare(
            `INSERT INTO outbox_consumer_jobs (id, consumer_name, event_id, status, attempt_count, available_at, created_at, updated_at)
             VALUES ('job-old-dlq', 'cache', 'evt-old-dlq', 'failed', 20, ?, ?, ?)`
          )
          .bind(old40d, old40d, old40d),
        db
          .prepare(
            `INSERT INTO outbox_consumer_jobs (id, consumer_name, event_id, status, attempt_count, available_at, processed_at, created_at, updated_at)
             VALUES ('job-recent', 'cache', 'evt-recent', 'published', 1, ?, ?, ?, ?)`
          )
          .bind(recent1d, recent1d, recent1d, recent1d),
        db
          .prepare(
            `INSERT INTO ai_request_spans (id, request_id, span_type, created_at) VALUES ('sp-old', 'req-old', 'llm', ?)`
          )
          .bind(old40d),
        db
          .prepare(
            `INSERT INTO ai_request_spans (id, request_id, span_type, created_at) VALUES ('sp-new', 'req-new', 'llm', ?)`
          )
          .bind(recent1d),
        db
          .prepare(
            `INSERT INTO ai_request_traces (request_id, trace_id, created_at) VALUES ('req-old', 'tr-1', ?)`
          )
          .bind(old40d),
        db
          .prepare(
            `INSERT INTO ai_request_traces (request_id, trace_id, created_at) VALUES ('req-new', 'tr-2', ?)`
          )
          .bind(recent1d),
        db
          .prepare(
            `INSERT INTO command_idempotency (id, command_type, scope_key, idempotency_key, command_id, request_fingerprint, status, created_at, updated_at)
             VALUES ('ci-old', 'create_order', 's1', 'ik1', 'c1', 'fp1', 'committed', ?, ?)`
          )
          .bind(old10d, old10d),
        db
          .prepare(
            `INSERT INTO command_idempotency (id, command_type, scope_key, idempotency_key, command_id, request_fingerprint, status, created_at, updated_at)
             VALUES ('ci-inflight', 'create_order', 's1', 'ik2', 'c2', 'fp2', 'in_flight', ?, ?)`
          )
          .bind(old10d, old10d),
        db
          .prepare(
            `INSERT INTO webhooks (id, url, events, enabled, created_at)
             VALUES ('wh-ret-1', 'https://example.com/hook', '[]', 1, ?)`
          )
          .bind(old40d),
        db
          .prepare(
            `INSERT INTO webhook_logs (id, webhook_id, event, status_code, success, created_at)
             VALUES ('whlog-old', 'wh-ret-1', 'file_uploaded', 200, 1, ?)`
          )
          .bind(old40d),
        db
          .prepare(
            `INSERT INTO webhook_logs (id, webhook_id, event, status_code, success, created_at)
             VALUES ('whlog-new', 'wh-ret-1', 'file_uploaded', 200, 1, ?)`
          )
          .bind(recent1d),
        db
          .prepare(
            `INSERT INTO email_delivery_logs (event_id, recipient, status, created_at)
             VALUES ('em-old', 'a@b.com', 'sent', ?)`
          )
          .bind(old40d),
        db
          .prepare(
            `INSERT INTO email_delivery_logs (event_id, recipient, status, created_at)
             VALUES ('em-new', 'a@b.com', 'sent', ?)`
          )
          .bind(recent1d),
        db
          .prepare(
            `INSERT INTO outbox_replay_runs (id, scope_type, scope_id, dry_run, status, created_at, updated_at)
             VALUES ('rep-old', 'event', 'evt-1', 0, 'completed', ?, ?)`
          )
          .bind(old100d, old100d),
        db
          .prepare(
            `INSERT INTO outbox_replay_runs (id, scope_type, scope_id, dry_run, status, created_at, updated_at)
             VALUES ('rep-new', 'event', 'evt-1', 0, 'completed', ?, ?)`
          )
          .bind(recent1d, recent1d),
      ]);

      const stats = await runOutboxRetentionCleanup(db, nowTs, null, { batchLimit: 500 });
      expect(stats).toEqual({
        jobsDeleted: 2,
        publishedJobsDeleted: 1,
        deadLetterJobsDeleted: 1,
        eventsDeleted: 2,
        aiSpansDeleted: 1,
        aiTracesDeleted: 1,
        commandIdempotencyDeleted: 1,
        webhookLogsDeleted: 1,
        emailDeliveryLogsDeleted: 1,
        outboxReplayRunsDeleted: 1,
      });

      expect(await db.prepare('SELECT id FROM webhook_logs').all()).toMatchObject({
        results: [{ id: 'whlog-new' }],
      });
      expect(await db.prepare('SELECT event_id FROM email_delivery_logs').all()).toMatchObject({
        results: [{ event_id: 'em-new' }],
      });
      expect(await db.prepare('SELECT id FROM outbox_replay_runs').all()).toMatchObject({
        results: [{ id: 'rep-new' }],
      });
    } finally {
      db.close();
    }
  });

  it('uses two-phase tombstone locks, skips when R2_BUCKET is absent, and prevents ABA deletion on concurrent re-upload (OUT-03)', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const nowTs = 1740000000000;
      const expiredAt = nowTs - DEFAULT_BLOB_GC_GRACE_MS - 1000;
      const withinGraceAt = nowTs - DEFAULT_BLOB_GC_GRACE_MS + 60_000;

      await db.batch([
        db
          .prepare(
            `INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at, gc_eligible_at, storage_key, gc_state)
             VALUES ('hash-expired-ok', 100, 'image/webp', 0, ?, ?, 'hash-expired-ok', 'pending_gc')`
          )
          .bind(expiredAt, expiredAt),
        db
          .prepare(
            `INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at, gc_eligible_at, storage_key, gc_state)
             VALUES ('hash-expired-r2-fail', 200, 'image/png', 0, ?, ?, 'hash-expired-r2-fail', 'pending_gc')`
          )
          .bind(expiredAt, expiredAt),
        db
          .prepare(
            `INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at, gc_eligible_at, storage_key, gc_state)
             VALUES ('hash-aba-race', 300, 'image/jpeg', 0, ?, ?, 'hash-aba-race', 'pending_gc')`
          )
          .bind(expiredAt, expiredAt),
        db
          .prepare(
            `INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at, gc_eligible_at, storage_key, gc_state)
             VALUES ('hash-in-grace', 400, 'image/webp', 0, ?, ?, 'hash-in-grace', 'pending_gc')`
          )
          .bind(withinGraceAt, withinGraceAt),
        db
          .prepare(
            `INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at, gc_eligible_at, storage_key, gc_state)
             VALUES ('hash-revived', 500, 'image/webp', 1, ?, NULL, 'hash-revived', 'active')`
          )
          .bind(expiredAt),
      ]);

      // 无 R2_BUCKET 绑定时必须前置直接返回，绝不触碰 D1
      const noBucketStats = await runDelayedBlobGc(db, {}, nowTs);
      expect(noBucketStats).toEqual({ scanned: 0, claimed: 0, r2Deleted: 0, skipped: 0, failed: 0 });

      const r2Objects = new Map([
        ['hash-expired-ok', 'old-bytes-1'],
        ['hash-expired-r2-fail', 'old-bytes-2'],
        ['hash-aba-race', 'old-bytes-aba'],
      ]);
      let newReuploadedStorageKey = null;

      const r2Bucket = {
        put: vi.fn(async (key, body) => {
          r2Objects.set(key, body);
        }),
        delete: vi.fn(async (key) => {
          if (key === 'hash-expired-r2-fail') {
            throw new Error('R2 temporary 503');
          }
          if (key === 'hash-aba-race') {
            // 模拟 GC 删除旧物理键期间，同 hash 发生并发重新上传！
            const uploadRes = await uploadToBlobStorage(
              { DB: db, R2_BUCKET: r2Bucket },
              'hash-aba-race',
              'brand-new-bytes',
              'image/jpeg',
              300
            );
            newReuploadedStorageKey = uploadRes.storageKey;
          }
          r2Objects.delete(key);
        }),
      };

      const gcStats = await runDelayedBlobGc(db, { R2_BUCKET: r2Bucket }, nowTs, { leaseMs: 1000 });
      expect(gcStats).toEqual({
        scanned: 3,
        claimed: 3,
        r2Deleted: 2,
        skipped: 0,
        failed: 1,
      });

      // 验证 ABA 防护：并发重传写入了全新物理键 cas/hash-aba-race/<uuid>，未被旧 GC 误删！
      expect(newReuploadedStorageKey).toMatch(/^cas\/hash-aba-race\/[0-9a-f-]{36}$/i);
      expect(r2Objects.has('hash-aba-race')).toBe(false);
      expect(r2Objects.get(newReuploadedStorageKey)).toBe('brand-new-bytes');

      const blobRepo = new BlobRepository(db);
      const abaRow = await blobRepo.findByHash('hash-aba-race');
      expect(abaRow).toEqual(
        expect.objectContaining({
          content_hash: 'hash-aba-race',
          storage_key: newReuploadedStorageKey,
          ref_count: 1,
          gc_state: 'active',
        })
      );

      // R2 报错不代表对象还在；保留墓碑，租约过期后再幂等删除。
      const failedRow = await blobRepo.findByHash('hash-expired-r2-fail');
      expect(failedRow).toMatchObject({
        ref_count: 0,
        gc_state: 'deleting',
        gc_token: expect.any(String),
      });
      const retryAt = nowTs + 1000;
      expect(
        await blobRepo.claimBlobsForGc({ nowTs: retryAt - 1, eligibleBeforeTs: expiredAt })
      ).toEqual([]);
      r2Bucket.delete.mockImplementationOnce(async (key) => r2Objects.delete(key));
      const retry = await runDelayedBlobGc(db, { R2_BUCKET: r2Bucket }, retryAt);
      expect(retry).toMatchObject({ claimed: 1, r2Deleted: 1, failed: 0 });
      expect(r2Objects.has('hash-expired-r2-fail')).toBe(false);
      expect(await blobRepo.findByHash('hash-expired-r2-fail')).toBeNull();
    } finally {
      db.close();
    }
  });

  it.each([
    { scenario: 'R2 已删除但响应丢失', lostResponse: true, skipRetry: false },
    { scenario: 'R2 成功但 D1 收尾失败', lostResponse: false, skipRetry: false },
    { scenario: '收尾失败后过期重领又因预算不足跳过', lostResponse: false, skipRetry: true },
  ])('B-04：$scenario 时重传必须写入新的不可变键', async ({ lostResponse, skipRetry }) => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const nowTs = 1740000000000;
      const blobRepo = new BlobRepository(db, { now: () => nowTs });
      const options = { blobRepo, gracePeriodMs: 0, leaseMs: 1000 };
      const objects = new Map();
      const bucket = {
        put: async (key, body) => objects.set(key, body),
        delete: vi.fn(async (key) => {
          objects.delete(key);
          if (lostResponse) throw new Error('R2 response lost');
        }),
      };
      const env = { DB: db, R2_BUCKET: bucket };
      const upload = { hash: 'hash-retry', body: 'bytes', size: 5, mimeType: 'image/png' };
      const first = await claimOrUploadCasBlob(env, upload);
      await blobRepo.decrementRefCount(upload.hash);
      if (!lostResponse) {
        vi.spyOn(blobRepo, 'completeBlobGc').mockRejectedValueOnce(new Error('D1 unavailable'));
      }

      const stats = await runDelayedBlobGc(db, env, nowTs, options);
      expect(stats).toMatchObject({ claimed: 1, r2Deleted: lostResponse ? 0 : 1, failed: 1 });
      expect(objects.has(first.storageKey)).toBe(false);
      const tombstone = await blobRepo.findByHash(upload.hash);
      expect(tombstone).toMatchObject({
        gc_state: 'deleting',
        gc_token: expect.any(String),
        gc_lease_until: nowTs + options.leaseMs,
      });

      if (skipRetry) {
        // 同一到期时间按哈希排序，首个对象耗尽预算，第二个是旧墓碑。
        await claimOrUploadCasBlob(env, { ...upload, hash: 'a-first' });
        await blobRepo.decrementRefCount('a-first');
        let elapsed = 0;
        bucket.delete.mockImplementationOnce(async (key) => {
          objects.delete(key);
          elapsed = 10;
        });
        const retry = await runDelayedBlobGc(db, env, tombstone.gc_lease_until, {
          ...options,
          now: () => elapsed,
          maxDurationMs: 10,
        });
        expect(retry).toMatchObject({ claimed: 2, r2Deleted: 1, skipped: 1, failed: 0 });
        expect(await blobRepo.findByHash(upload.hash)).toMatchObject({
          gc_state: 'deleting',
          gc_token: null,
          gc_lease_until: null,
        });
      }

      const second = await claimOrUploadCasBlob(env, upload);
      expect(second.instantUpload).toBe(false);
      expect(second.storageKey).toMatch(/^cas\/hash-retry\/[0-9a-f-]{36}$/i);
      expect(second.storageKey).not.toBe(first.storageKey);
      expect(objects.get(second.storageKey)).toBe(upload.body);
      expect(await blobRepo.completeBlobGc(upload.hash, tombstone.gc_token)).toBe(false);
      expect(await blobRepo.findByHash(upload.hash)).toMatchObject({
        storage_key: second.storageKey,
        gc_state: 'active',
        ref_count: 1,
      });
      expect(await claimOrUploadCasBlob(env, upload)).toMatchObject({
        instantUpload: true,
        storageKey: second.storageKey,
      });
    } finally {
      db.close();
    }
  });
});
