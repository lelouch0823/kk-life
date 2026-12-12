import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isCronAuthorized: vi.fn(),
  findStalePending: vi.fn(),
  findApproachingDeadline: vi.fn(),
  runOutboxPoller: vi.fn(async () => ({ claimed: 0, published: 0, failed: 0 })),
  tryAcquire: vi.fn(),
  finishLease: vi.fn(async () => ({})),
}));

vi.mock('../../utils/cron-auth.js', async () => {
  const actual = await vi.importActual('../../utils/cron-auth.js');
  return {
    ...actual,
    isCronAuthorized: mocks.isCronAuthorized,
  };
});

vi.mock('../../../repositories/OrderRepository.js', () => ({
  OrderRepository: vi.fn(() => ({
    findStalePending: mocks.findStalePending,
    findApproachingDeadline: mocks.findApproachingDeadline,
  })),
}));

vi.mock('../../../repositories/OutboxRuntimeStateRepository.js', () => ({
  OutboxRuntimeStateRepository: vi.fn(() => ({
    tryAcquire: mocks.tryAcquire,
    finishLease: mocks.finishLease,
  })),
}));

vi.mock('../outbox.js', () => ({
  runOutboxPoller: mocks.runOutboxPoller,
}));

import {
  MAX_REMINDER_ORDERS_PER_RUN,
  REMINDERS_LEASE_SCOPE,
  onRequest,
  publishReminderEventsIdempotently,
} from '../reminders.js';
import { createRealSqliteD1 } from '../../../../test/helpers/real-sqlite-d1.js';

function createDbMock() {
  const batchedStatements = [];
  return {
    batchedStatements,
    prepare: vi.fn((sql) => {
      if (sql.trimStart().startsWith('SELECT idempotency_key')) {
        return {
          bind: vi.fn(() => ({
            all: vi.fn(async () => ({ results: [] })),
          })),
        };
      }
      if (sql.includes('INSERT INTO domain_outbox') || sql.includes('INSERT INTO outbox_consumer_jobs')) {
        return {
          bind: vi.fn((...params) => ({ sql, params })),
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    }),
    batch: vi.fn(async (statements) => {
      batchedStatements.push(...statements);
      return statements.map(() => ({ success: true, meta: { changes: 1 } }));
    }),
  };
}

describe('cron reminders outbox publishing & lease locking', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isCronAuthorized.mockReturnValue(true);
    mocks.tryAcquire.mockResolvedValue({
      scope: REMINDERS_LEASE_SCOPE,
      leaseToken: 'reminders-lease-1',
      workerId: 'reminders:1710000000000',
    });
    mocks.findStalePending.mockResolvedValue([{ id: 'o-pending', order_no: 'SO-PENDING' }]);
    mocks.findApproachingDeadline.mockResolvedValue([
      {
        id: 'o-deadline',
        order_no: 'SO-DEADLINE',
        salesperson_id: 'sp-2',
        deadline_date: '2026-04-01',
      },
    ]);
  });

  it('acquires lease lock, publishes reminder events with ON CONFLICT DO NOTHING, runs poller, and releases lease', async () => {
    const db = createDbMock();
    const response = await onRequest({
      env: { DB: db, CRON_SECRET: 'secret' },
      request: new Request('https://kk.example.com/api/cron/reminders', {
        method: 'POST',
        headers: { Authorization: 'Bearer secret' },
      }),
    });

    expect(response.status).toBe(200);
    expect(mocks.tryAcquire).toHaveBeenCalledWith(
      expect.objectContaining({ scope: REMINDERS_LEASE_SCOPE })
    );
    expect(mocks.finishLease).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: REMINDERS_LEASE_SCOPE,
        leaseToken: 'reminders-lease-1',
      })
    );

    const outboxInserts = db.batchedStatements.filter((s) =>
      s.sql.includes('INSERT INTO domain_outbox')
    );
    expect(outboxInserts).toHaveLength(3);
    for (const stmt of outboxInserts) {
      expect(stmt.sql).toContain('ON CONFLICT(idempotency_key) DO NOTHING');
    }
    expect(mocks.runOutboxPoller).toHaveBeenCalledTimes(1);

    const payload = await response.json();
    expect(payload).toEqual(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          skipped: false,
          processed: expect.objectContaining({
            pending: 1,
            approaching: 1,
            notificationsSent: 3,
          }),
        }),
      })
    );
  });

  it('skips execution immediately when another reminders cron holds the lease', async () => {
    mocks.tryAcquire.mockResolvedValueOnce(null);
    const db = createDbMock();

    const response = await onRequest({
      env: { DB: db, CRON_SECRET: 'secret' },
      request: new Request('https://kk.example.com/api/cron/reminders', {
        method: 'POST',
        headers: { Authorization: 'Bearer secret' },
      }),
    });

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.data.skipped).toBe(true);
    expect(mocks.findStalePending).not.toHaveBeenCalled();
    expect(mocks.findApproachingDeadline).not.toHaveBeenCalled();
    expect(mocks.runOutboxPoller).not.toHaveBeenCalled();
    expect(mocks.finishLease).not.toHaveBeenCalled();
  });

  it('caps pendingOrders and deadlineOrders at MAX_REMINDER_ORDERS_PER_RUN (200) and chunks idempotency checks <= 90', async () => {
    const stalePending = Array.from({ length: 260 }, (_, index) => ({
      id: `order-${index + 1}`,
      order_no: `SO-${index + 1}`,
    }));
    mocks.findStalePending.mockResolvedValue(stalePending);
    mocks.findApproachingDeadline.mockResolvedValue([]);

    const bindCalls = [];
    const db = {
      prepare: vi.fn((sql) => {
        if (sql.trimStart().startsWith('SELECT idempotency_key')) {
          return {
            bind: vi.fn((...params) => {
              bindCalls.push(params);
              return {
                all: vi.fn(async () => ({
                  results: params.length > 0 ? [{ idempotency_key: params[0] }] : [],
                })),
              };
            }),
          };
        }
        return {
          bind: vi.fn((...params) => ({ sql, params })),
        };
      }),
      batch: vi.fn(async (statements) => statements.map(() => ({ success: true, meta: { changes: 1 } }))),
    };

    const response = await onRequest({
      env: { DB: db, CRON_SECRET: 'secret' },
      request: new Request('https://kk.example.com/api/cron/reminders', {
        method: 'POST',
        headers: { Authorization: 'Bearer secret' },
      }),
    });

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.data.processed.pending).toBe(MAX_REMINDER_ORDERS_PER_RUN);
    expect(payload.data.processed.truncated.pending).toBe(true);
    // 200 keys 按 90 分块：90 + 90 + 20
    expect(bindCalls.map((params) => params.length)).toEqual([90, 90, 20]);
    expect(Math.max(...bindCalls.map((params) => params.length))).toBeLessThanOrEqual(90);
    // 每块各跳过 1 条已存在键 => 实际写入 197 条
    expect(payload.data.processed.notificationsSent).toBe(197);
  });

  it('real node:sqlite: ignores duplicate idempotency_key conflicts without rolling back other valid reminders', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const nowTs = 1740000000000;
      // 模拟并发实例已先写入第 1 条提醒事件
      const firstBatch = await publishReminderEventsIdempotently(
        db,
        [
          {
            event_type: 'order_pending_reminder_due',
            aggregate_type: 'order',
            aggregate_id: 'ord-dup',
            idempotency_key: 'order_pending_reminder_due:ord-dup:2026-04-01',
            payload: { order_id: 'ord-dup', order_no: 'SO-DUP', receiver: 'admin' },
          },
        ],
        { nowTs }
      );
      expect(firstBatch).toEqual({ insertedCount: 1, skippedDuplicates: 0, attemptedCount: 1 });

      // 同批次混入重复键与 2 条全新合法提醒事件，必须全部无异常完成且仅新增 2 条事件 + 2 条消费者任务
      const mixedBatch = await publishReminderEventsIdempotently(
        db,
        [
          {
            event_type: 'order_pending_reminder_due',
            aggregate_type: 'order',
            aggregate_id: 'ord-new-1',
            idempotency_key: 'order_pending_reminder_due:ord-new-1:2026-04-01',
            payload: { order_id: 'ord-new-1', order_no: 'SO-1', receiver: 'admin' },
          },
          {
            event_type: 'order_pending_reminder_due',
            aggregate_type: 'order',
            aggregate_id: 'ord-dup',
            idempotency_key: 'order_pending_reminder_due:ord-dup:2026-04-01',
            payload: { order_id: 'ord-dup', order_no: 'SO-DUP', receiver: 'admin' },
          },
          {
            event_type: 'order_deadline_reminder_due',
            aggregate_type: 'order',
            aggregate_id: 'ord-new-2',
            idempotency_key: 'order_deadline_reminder_due:admin:ord-new-2:2026-04-03',
            payload: { order_id: 'ord-new-2', order_no: 'SO-2', receiver: 'admin' },
          },
        ],
        { nowTs }
      );

      expect(mixedBatch).toEqual({ insertedCount: 2, skippedDuplicates: 1, attemptedCount: 3 });

      const { results: events } = await db
        .prepare('SELECT idempotency_key FROM domain_outbox ORDER BY idempotency_key ASC')
        .all();
      expect(events).toHaveLength(3);

      const { results: jobs } = await db.prepare('SELECT id, event_id FROM outbox_consumer_jobs').all();
      expect(jobs).toHaveLength(3);
    } finally {
      db.close();
    }
  });
});
