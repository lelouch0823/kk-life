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

import { onRequest, runOutboxPoller } from '../outbox.js';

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

  it('uses bounded request-path defaults when forced by a route worker id', async () => {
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

    const result = await runOutboxPoller({
      env: { DB: {} },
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
    // 请求路径轮数上限为 1：5 个活跃消费者各认领一次
    expect(mocks.claimJobs).toHaveBeenCalledTimes(5);
    expect(mocks.claimJobs).toHaveBeenNthCalledWith(
      1,
      'audit',
      'purchase_order_status_changed:po-1',
      expect.any(Number),
      10
    );
    expect(mocks.claimJobs).toHaveBeenNthCalledWith(
      2,
      'cache',
      'purchase_order_status_changed:po-1',
      expect.any(Number),
      10
    );
    expect(mocks.claimJobs).toHaveBeenNthCalledWith(
      3,
      'notification',
      'purchase_order_status_changed:po-1',
      expect.any(Number),
      10
    );
    expect(mocks.claimJobs).toHaveBeenNthCalledWith(
      4,
      'webhook',
      'purchase_order_status_changed:po-1',
      expect.any(Number),
      10
    );
    expect(mocks.tryAcquire).toHaveBeenCalledWith(
      expect.objectContaining({
        workerId: 'purchase_order_status_changed:po-1',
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
    // 回归：runOutboxPoller 曾用手工字面量构造 state，漏掉 invalidatedScopes
    // 只能靠 getPollerState 兜底；现在必须与 createPollerState 工厂完全一致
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

  it('cleans up expired terminal command idempotency records during retention', async () => {
    // 回归：command_idempotency 终态记录此前无任何清理，无限累积。
    // 保留期清理只删过期 committed/failed，in_flight 交给 stale 接管自愈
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

    const { runOutboxRetentionCleanup } = await import('../outbox.js');
    const result = await runOutboxRetentionCleanup(retentionDb, 1710000000000, {
      COMMAND_IDEMPOTENCY_RETENTION_DAYS: '3',
    });

    const commandStatement = statements.find((entry) =>
      entry.sql.includes('DELETE FROM command_idempotency')
    );
    expect(commandStatement).toBeTruthy();
    expect(commandStatement.sql).toContain("status IN ('committed', 'failed')");
    expect(commandStatement.sql).toContain('updated_at < ?');
    // 保留期环境变量生效：默认 7 天，这里配置 3 天
    expect(commandStatement.params).toEqual([1710000000000 - 3 * 24 * 60 * 60 * 1000]);
    expect(result.commandIdempotencyDeleted).toBe(2);
  });

  it('refreshes Date.now() across poller rounds and passes worker lease ownership to markPublished/markFailed', async () => {
    let currentTs = 1710000000000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => currentTs);

    mocks.claimJobs.mockReset();
    mocks.claimJobs
      // Round 1: audit claims 1 job (which takes 25s), other 4 consumers empty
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
      // Round 2: audit claims 1 job (which takes 10s then fails), other 4 consumers empty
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

      // Round 1 audit claim at t0, Round 2 audit claim at t0 + 25_000
      const auditClaimCalls = mocks.claimJobs.mock.calls.filter(([name]) => name === 'audit');
      expect(auditClaimCalls[0][2]).toBe(1710000000000);
      expect(auditClaimCalls[1][2]).toBe(1710000025000);

      // markPublished / markFailed receive refreshed timestamps and workerId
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
