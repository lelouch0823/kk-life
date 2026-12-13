import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isCronAuthorized: vi.fn(),
  isCronAuthorizedAsync: vi.fn(),
  runOutboxPoller: vi.fn(async () => ({ claimed: 0, published: 0, failed: 0 })),
  tryAcquire: vi.fn(),
  finishLease: vi.fn(async () => ({})),
}));

vi.mock('../../utils/cron-auth.js', async () => {
  const actual = await vi.importActual('../../utils/cron-auth.js');
  return {
    ...actual,
    isCronAuthorized: mocks.isCronAuthorized,
    isCronAuthorizedAsync: mocks.isCronAuthorizedAsync,
  };
});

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
import { getChinaDateStr } from '../../utils/date.js';

function createDbMock({ pendingOrders = [], deadlineOrders = [], existingKeyHitFirst = false } = {}) {
  const batchedStatements = [];
  const keyCheckBindCalls = [];
  return {
    batchedStatements,
    keyCheckBindCalls,
    prepare: vi.fn((sql) => {
      if (sql.includes('FROM orders o') && sql.includes("o.status = 'pending'")) {
        return {
          bind: vi.fn((_threshold, _today, limitPlusOne) => ({
            all: vi.fn(async () => ({ results: pendingOrders.slice(0, limitPlusOne) })),
          })),
        };
      }
      if (sql.includes('FROM orders o') && sql.includes('o.deadline_date BETWEEN')) {
        return {
          bind: vi.fn((_start, _end, limitPlusOne) => ({
            all: vi.fn(async () => ({ results: deadlineOrders.slice(0, limitPlusOne) })),
          })),
        };
      }
      if (sql.trimStart().startsWith('SELECT idempotency_key')) {
        return {
          bind: vi.fn((...params) => {
            keyCheckBindCalls.push(params);
            return {
              all: vi.fn(async () => ({
                results:
                  existingKeyHitFirst && params.length > 0 ? [{ idempotency_key: params[0] }] : [],
              })),
            };
          }),
        };
      }
      if (sql.includes('INSERT INTO domain_outbox') || sql.includes('INSERT INTO outbox_consumer_jobs')) {
        return {
          bind: vi.fn((...params) => ({ sql, params })),
        };
      }
      if (sql.includes('INSERT INTO audit_logs')) {
        return {
          bind: vi.fn(() => ({ run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })) })),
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

describe('cron reminders outbox publishing, guardCronRoute & anti-starvation (OUT-09)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isCronAuthorized.mockReturnValue(true);
    mocks.isCronAuthorizedAsync.mockResolvedValue(true);
    mocks.tryAcquire.mockResolvedValue({
      scope: REMINDERS_LEASE_SCOPE,
      leaseToken: 'reminders-lease-1',
      workerId: 'cron:reminders:uuid-1',
    });
  });

  it('acquires lease lock via guardCronRoute, skips null salesperson sales reminder, and runs poller in cron mode', async () => {
    const db = createDbMock({
      pendingOrders: [{ id: 'o-pending', order_no: 'SO-PENDING', archived_at: null }],
      deadlineOrders: [
        {
          id: 'o-deadline',
          order_no: 'SO-DEADLINE',
          salesperson_id: 'sp-2',
          deadline_date: '2026-04-01',
          archived_at: null,
        },
        {
          id: 'o-no-sales',
          order_no: 'SO-NO-SALES',
          salesperson_id: null,
          deadline_date: '2026-04-01',
          archived_at: null,
        },
      ],
    });
    const response = await onRequest({
      env: { DB: db, CRON_SECRET: 'secret' },
      request: new Request('https://kk.example.com/api/cron/reminders', {
        method: 'POST',
        headers: { Authorization: 'Bearer secret' },
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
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
    // 1 pending(admin) + 1 deadline(sales+admin for o-deadline) + 1 deadline(admin only for o-no-sales) = 4
    expect(outboxInserts).toHaveLength(4);
    for (const stmt of outboxInserts) {
      expect(stmt.sql).toContain('ON CONFLICT(idempotency_key) DO NOTHING');
    }
    // 确认不会产生 salesperson_id 为空的 sales 孤儿提醒
    expect(
      outboxInserts.some((stmt) => String(stmt.params[9]).includes(':sales::'))
    ).toBe(false);

    // 确认以 mode: 'cron' 唤醒 outbox poller（非请求热路径 10 条限流）
    expect(mocks.runOutboxPoller).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'cron',
        requestUrl: 'https://kk.example.com/api/cron/reminders',
      })
    );

    const payload = await response.json();
    expect(payload).toEqual(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          skipped: false,
          processed: expect.objectContaining({
            pending: 1,
            approaching: 2,
            notificationsSent: 4,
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
    expect(payload.skipped).toBe(true);
    expect(payload.reason).toBe('lease_held');
    expect(mocks.runOutboxPoller).not.toHaveBeenCalled();
    expect(mocks.finishLease).not.toHaveBeenCalled();
  });

  it('caps pendingOrders at MAX_REMINDER_ORDERS_PER_RUN (200) and chunks idempotency checks <= 90', async () => {
    const stalePending = Array.from({ length: 260 }, (_, index) => ({
      id: `order-${index + 1}`,
      order_no: `SO-${index + 1}`,
      archived_at: null,
    }));
    const db = createDbMock({ pendingOrders: stalePending, existingKeyHitFirst: true });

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
    expect(db.keyCheckBindCalls.map((params) => params.length)).toEqual([90, 90, 20]);
    expect(Math.max(...db.keyCheckBindCalls.map((params) => params.length))).toBeLessThanOrEqual(90);
    expect(payload.data.processed.notificationsSent).toBe(197);
  });

  it('real node:sqlite: drains 300 stale pending orders across 2 runs with zero starvation via NOT EXISTS (OUT-09)', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const staleCreatedAt = Date.now() - 48 * 60 * 60 * 1000;
      const todayStr = getChinaDateStr(Date.now());

      // 插入关联销售员与 300 条超时 pending 订单（按 100 条分批插入）
      await db
        .prepare(
          `INSERT INTO salespersons (id, name, store, password_hash, access_token, created_at, updated_at)
           VALUES ('sp-starve-1', 'Sales', 'Main', 'hash-s1', 'tok-starve-1', ?, ?)`
        )
        .bind(staleCreatedAt, staleCreatedAt)
        .run();

      for (let start = 0; start < 300; start += 100) {
        const stmts = [];
        for (let i = start; i < start + 100; i += 1) {
          const id = `ord-starve-${String(i + 1).padStart(3, '0')}`;
          stmts.push(
            db
              .prepare(
                `INSERT INTO orders (id, order_no, salesperson_id, original_data, current_data, status, created_at, updated_at)
                 VALUES (?, ?, 'sp-starve-1', '{}', '{}', 'pending', ?, ?)`
              )
              .bind(id, `SO-${i + 1}`, staleCreatedAt + i, staleCreatedAt + i)
          );
        }
        await db.batch(stmts);
      }

      // 第 1 轮：处理前 200 单并标记 truncated.pending = true
      const run1Res = await onRequest({
        env: { DB: db, CRON_SECRET: 'secret' },
        request: new Request('https://kk.example.com/api/cron/reminders', {
          method: 'POST',
          headers: { Authorization: 'Bearer secret' },
        }),
      });
      expect(run1Res.status).toBe(200);
      const run1 = await run1Res.json();
      expect(run1.data.processed.pending).toBe(200);
      expect(run1.data.processed.notificationsSent).toBe(200);
      expect(run1.data.processed.truncated.pending).toBe(true);

      // 第 2 轮：NOT EXISTS 跳过已提醒的 1..200，精准排空剩余 201..300！
      const run2Res = await onRequest({
        env: { DB: db, CRON_SECRET: 'secret' },
        request: new Request('https://kk.example.com/api/cron/reminders', {
          method: 'POST',
          headers: { Authorization: 'Bearer secret' },
        }),
      });
      expect(run2Res.status).toBe(200);
      const run2 = await run2Res.json();
      expect(run2.data.processed.pending).toBe(100);
      expect(run2.data.processed.notificationsSent).toBe(100);
      expect(run2.data.processed.truncated.pending).toBe(false);

      const countRow = await db
        .prepare(
          `SELECT COUNT(*) AS total
           FROM domain_outbox
           WHERE event_type = 'order_pending_reminder_due'
             AND idempotency_key LIKE ?`
        )
        .bind(`order_pending_reminder_due:%:${todayStr}`)
        .first();
      expect(Number(countRow.total)).toBe(300);
    } finally {
      db.close();
    }
  });

  it('real node:sqlite: ignores duplicate idempotency_key conflicts without rolling back other valid reminders', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const nowTs = 1740000000000;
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
