import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isCronAuthorized: vi.fn(),
  claimJobs: vi.fn(),
  countAvailableJobs: vi.fn(async () => 0),
  markPublished: vi.fn(async () => ({})),
  markFailed: vi.fn(async () => ({})),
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
    })),
  };
});

vi.mock('../../../repositories/OutboxRuntimeStateRepository.js', () => ({
  OutboxRuntimeStateRepository: vi.fn(() => ({
    tryAcquire: mocks.tryAcquire,
    finishLease: mocks.finishLease,
  })),
}));

vi.mock('../../../services/DomainOutboxConsumers.js', () => ({
  DOMAIN_OUTBOX_CONSUMERS: {
    audit: mocks.auditConsumer,
    cache: mocks.cacheConsumer,
    notification: mocks.notificationConsumer,
    webhook: mocks.webhookConsumer,
    emailNotify: mocks.emailNotifyConsumer,
  },
}));

import {
  DEFAULT_BLOB_GC_GRACE_MS,
  RETENTION_DELETE_BATCH_LIMIT,
  onRequest,
  runDelayedBlobGc,
  runOutboxPoller,
  runOutboxRetentionCleanup,
} from '../outbox.js';
import { createRealSqliteD1 } from '../../../../test/helpers/real-sqlite-d1.js';

describe('cron outbox poller', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isCronAuthorized.mockReturnValue(true);
    mocks.countAvailableJobs.mockResolvedValue(0);
    mocks.tryAcquire.mockResolvedValue({
      scope: 'default',
      leaseToken: 'lease-1',
      workerId: 'worker-1',
      leaseUntil: 1710000030000,
    });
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
          id: 'job-cache-1',
          consumer_name: 'cache',
          event_id: 'evt-2',
          event_type: 'order_procurement_progressed',
          payload_json: '{"purchase_order_id":"po-1","order_id":"o-1"}',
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
          id: 'job-webhook-1',
          consumer_name: 'webhook',
          event_id: 'evt-4',
          event_type: 'purchase_receipt_recorded',
          payload_json: '{"purchase_order_id":"po-1","receipt_id":"receipt-1"}',
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValue([]);
  });

  it('runs the outbox poller and returns processed counts', async () => {
    const response = await onRequest({
      env: { DB: {}, CRON_SECRET: 'secret' },
      request: new Request('https://kk.example.com/api/cron/outbox', {
        method: 'POST',
        headers: { Authorization: 'Bearer secret' },
      }),
      waitUntil: vi.fn(),
    });

    expect(response.status).toBe(200);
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
    expect(mocks.auditConsumer).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({ id: 'job-audit-1' }),
        baseUrl: 'https://kk.example.com',
        state: expect.any(Object),
      })
    );
    expect(mocks.cacheConsumer).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({ id: 'job-cache-1' }),
        baseUrl: 'https://kk.example.com',
        state: expect.any(Object),
      })
    );
    expect(mocks.notificationConsumer).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({ id: 'job-notification-1', event_id: 'evt-3' }),
        baseUrl: 'https://kk.example.com',
        state: expect.any(Object),
      })
    );
    expect(mocks.webhookConsumer).toHaveBeenCalledWith(
      expect.objectContaining({
        event: expect.objectContaining({ id: 'job-webhook-1', event_id: 'evt-4' }),
        baseUrl: 'https://kk.example.com',
        state: expect.any(Object),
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
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValue([])
      .mockResolvedValueOnce([])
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

  it('never executes retention cleanup or blob GC on write request-path runs even if Math.random returns 0', async () => {
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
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
          id: 'job-cache-1',
          consumer_name: 'cache',
          event_id: 'evt-2',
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
          id: 'job-webhook-1',
          consumer_name: 'webhook',
          event_id: 'evt-4',
          event_type: 'order_procurement_progressed',
          payload_json: '{}',
        },
      ])
      .mockResolvedValue([]);

    try {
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
          workerId: 'purchase_order_status_changed:po-1',
          force: false,
          minRunIntervalMs: 0,
        })
      );
    } finally {
      randomSpy.mockRestore();
    }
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
        cache: { claimed: 0, published: 0, failed: 0 },
        notification: { claimed: 0, published: 0, failed: 0 },
        webhook: { claimed: 0, published: 0, failed: 0 },
        emailNotify: { claimed: 0, published: 0, failed: 0 },
      },
    });
    expect(mocks.claimJobs).not.toHaveBeenCalled();
    expect(mocks.finishLease).not.toHaveBeenCalled();
  });

  it('passes poller state created by the shared factory (no field drift)', async () => {
    let observedState = null;
    mocks.claimJobs.mockReset();
    mocks.claimJobs
      .mockResolvedValueOnce([
        {
          id: 'job-audit-1',
          consumer_name: 'audit',
          event_id: 'evt-1',
          event_type: 'v1_file_deleted',
          payload_json: '{}',
        },
      ])
      .mockResolvedValue([]);
    mocks.auditConsumer.mockImplementation(async ({ state }) => {
      observedState = state;
    });

    await runOutboxPoller({
      env: { DB: {} },
      requestUrl: 'https://kk.example.com/api/cron/outbox',
    });

    expect(observedState).not.toBeNull();
    expect(observedState.invalidatedScopes).toBeInstanceOf(Set);
    expect(observedState.invalidatedUrls).toBeInstanceOf(Set);
    expect(observedState.allSalesTokens).toBeNull();
    expect(observedState.salesTokensById).toBeInstanceOf(Map);
    expect(observedState.refreshedReadModels).toBeInstanceOf(Set);
    expect(observedState.readModelRefreshes).toBeInstanceOf(Map);
    expect(observedState.services).toEqual({});
  });

  it('uses bounded indexed subqueries (LIMIT 500) and splits OR conditions during retention cleanup', async () => {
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

    // 共 6 条分批限量 DELETE（outbox_consumer_jobs 拆为 published 与 dead-letter 两条消除 OR）
    expect(statements).toHaveLength(6);
    for (const stmt of statements) {
      expect(stmt.sql).toContain('LIMIT ?');
      expect(stmt.sql).not.toMatch(/\bOR\b/i);
      expect(stmt.params.at(-1)).toBe(RETENTION_DELETE_BATCH_LIMIT);
    }

    const commandStatement = statements.find((entry) =>
      entry.sql.includes('DELETE FROM command_idempotency')
    );
    expect(commandStatement).toBeTruthy();
    expect(commandStatement.sql).toContain("status IN ('committed', 'failed')");
    expect(commandStatement.sql).toContain('updated_at < ?');
    expect(commandStatement.params).toEqual([
      1710000000000 - 3 * 24 * 60 * 60 * 1000,
      RETENTION_DELETE_BATCH_LIMIT,
    ]);
    expect(result.commandIdempotencyDeleted).toBe(2);
    expect(result.jobsDeleted).toBe(4);
  });

  it('refreshes Date.now() across poller rounds and passes worker lease ownership to markPublished/markFailed', async () => {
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
          leased_by: 'cron:1710000000000',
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
          leased_by: 'cron:1710000000000',
        },
      ])
      .mockResolvedValue([]);

    mocks.auditConsumer
      .mockImplementationOnce(async () => {
        currentTs += 25_000;
      })
      .mockImplementationOnce(async () => {
        currentTs += 10_000;
        throw new Error('round 2 failure');
      });

    try {
      const result = await runOutboxPoller({
        env: { DB: {} },
        requestUrl: 'https://kk.example.com/api/cron/outbox',
        maxRounds: 3,
      });

      expect(result.rounds).toBe(2);
      expect(result.published).toBe(1);
      expect(result.failed).toBe(1);

      const auditClaimCalls = mocks.claimJobs.mock.calls.filter(([name]) => name === 'audit');
      expect(auditClaimCalls[0][2]).toBe(1710000000000);
      expect(auditClaimCalls[1][2]).toBe(1710000025000);

      expect(mocks.markPublished).toHaveBeenCalledWith(
        'job-r1',
        1710000025000,
        'cron:1710000000000'
      );
      expect(mocks.markFailed).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'job-r2' }),
        expect.any(Error),
        1710000035000,
        'cron:1710000000000'
      );
      expect(mocks.finishLease).toHaveBeenCalledWith(
        expect.objectContaining({
          nowTs: 1710000035000,
        })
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

describe('real node:sqlite retention cleanup & CAS delayed blob GC', () => {
  it('cleans expired outbox/telemetry/idempotency records in bounded batches without touching active records', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const nowTs = 1740000000000;
      const dayMs = 24 * 60 * 60 * 1000;
      const old10d = nowTs - 10 * dayMs;
      const old40d = nowTs - 40 * dayMs;
      const recent1d = nowTs - 1 * dayMs;

      await db.batch([
        // 过期事件（已发布任务过期 + 死信过期）与近期事件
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
        // AI 遥测 span 与 trace（PK 为 request_id）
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
        // command_idempotency：过期 committed 应删，过期 in_flight 必须保留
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
      });

      // 近期记录与 in_flight 完好无损
      expect(await db.prepare('SELECT id FROM outbox_consumer_jobs').all()).toMatchObject({
        results: [{ id: 'job-recent' }],
      });
      expect(await db.prepare('SELECT id FROM domain_outbox').all()).toMatchObject({
        results: [{ id: 'evt-recent' }],
      });
      expect(await db.prepare('SELECT request_id FROM ai_request_traces').all()).toMatchObject({
        results: [{ request_id: 'req-new' }],
      });
      expect(await db.prepare('SELECT id FROM command_idempotency').all()).toMatchObject({
        results: [{ id: 'ci-inflight' }],
      });
    } finally {
      db.close();
    }
  });

  it('atomically claims eligible blobs after grace period, deletes R2 objects, and isolates per-item errors', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const nowTs = 1740000000000;
      const expiredAt = nowTs - DEFAULT_BLOB_GC_GRACE_MS - 1000;
      const withinGraceAt = nowTs - DEFAULT_BLOB_GC_GRACE_MS + 60_000;

      await db.batch([
        // 超过宽限期且 ref_count=0：应清理
        db
          .prepare(
            `INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at, gc_eligible_at)
             VALUES ('hash-expired-ok', 100, 'image/webp', 0, ?, ?)`
          )
          .bind(expiredAt, expiredAt),
        // 超过宽限期但 R2 删除抛错：应容错并补回墓碑行，不中断后续 hash-expired-ok2
        db
          .prepare(
            `INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at, gc_eligible_at)
             VALUES ('hash-expired-r2-fail', 200, 'image/png', 0, ?, ?)`
          )
          .bind(expiredAt, expiredAt),
        db
          .prepare(
            `INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at, gc_eligible_at)
             VALUES ('hash-expired-ok2', 300, 'image/jpeg', 0, ?, ?)`
          )
          .bind(expiredAt, expiredAt),
        // 仍在宽限期内：不可清理
        db
          .prepare(
            `INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at, gc_eligible_at)
             VALUES ('hash-in-grace', 400, 'image/webp', 0, ?, ?)`
          )
          .bind(withinGraceAt, withinGraceAt),
        // 已被并发上传复活（ref_count = 1）：不可清理
        db
          .prepare(
            `INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at, gc_eligible_at)
             VALUES ('hash-revived', 500, 'image/webp', 1, ?, ?)`
          )
          .bind(expiredAt, expiredAt),
      ]);

      const deletedR2Keys = [];
      const r2Bucket = {
        delete: vi.fn(async (key) => {
          if (key === 'hash-expired-r2-fail') {
            throw new Error('R2 temporary 503');
          }
          deletedR2Keys.push(key);
        }),
      };

      const gcStats = await runDelayedBlobGc(db, { R2_BUCKET: r2Bucket }, nowTs);
      expect(gcStats).toEqual({
        scanned: 3,
        claimed: 3,
        r2Deleted: 2,
        skipped: 0,
        failed: 1,
      });
      expect(deletedR2Keys.sort()).toEqual(['hash-expired-ok', 'hash-expired-ok2']);

      // 剩余行应为：宽限期内、已复活、以及 R2 失败补回的墓碑行
      const { results: remaining } = await db
        .prepare('SELECT content_hash, ref_count, size FROM blobs ORDER BY content_hash ASC')
        .all();
      expect(remaining).toEqual([
        { content_hash: 'hash-expired-r2-fail', ref_count: 0, size: 200 },
        { content_hash: 'hash-in-grace', ref_count: 0, size: 400 },
        { content_hash: 'hash-revived', ref_count: 1, size: 500 },
      ]);
    } finally {
      db.close();
    }
  });
});
