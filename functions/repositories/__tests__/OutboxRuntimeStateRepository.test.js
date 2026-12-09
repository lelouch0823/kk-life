import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_OUTBOX_RUNTIME_LEASE_MS,
  OutboxRuntimeStateRepository,
} from '../OutboxRuntimeStateRepository.js';

function createRuntimeStateDb(changes = 1) {
  const statements = [];
  return {
    statements,
    prepare: vi.fn((sql) => {
      const statement = {
        sql,
        params: [],
        bind: vi.fn((...params) => {
          statement.params = params;
          return statement;
        }),
        run: vi.fn(async () => ({ success: true, meta: { changes } })),
      };
      statements.push(statement);
      return statement;
    }),
  };
}

describe('OutboxRuntimeStateRepository', () => {
  it('uses an extended default lease duration suitable for multi-round deliveries', async () => {
    const db = createRuntimeStateDb(1);
    const nowTs = 1710000000000;
    const repo = new OutboxRuntimeStateRepository(db, { now: () => nowTs });

    expect(DEFAULT_OUTBOX_RUNTIME_LEASE_MS).toBeGreaterThanOrEqual(60_000);
    expect(DEFAULT_OUTBOX_RUNTIME_LEASE_MS).toBeLessThanOrEqual(120_000);
    expect(repo.leaseMs).toBe(DEFAULT_OUTBOX_RUNTIME_LEASE_MS);

    const lease = await repo.tryAcquire({ workerId: 'cron:1', nowTs });
    expect(lease).toEqual({
      scope: 'default',
      leaseToken: `cron:1:${nowTs}`,
      workerId: 'cron:1',
      leaseUntil: nowTs + DEFAULT_OUTBOX_RUNTIME_LEASE_MS,
    });
    expect(db.statements[0].params[3]).toBe(nowTs + DEFAULT_OUTBOX_RUNTIME_LEASE_MS);
  });

  it('returns null when lease acquisition loses contention and releases by lease_token', async () => {
    const busyDb = createRuntimeStateDb(0);
    const busyRepo = new OutboxRuntimeStateRepository(busyDb, { now: () => 1710000000000 });
    await expect(busyRepo.tryAcquire({ workerId: 'cron:2' })).resolves.toBeNull();

    const finishDb = createRuntimeStateDb(1);
    const finishRepo = new OutboxRuntimeStateRepository(finishDb, { now: () => 1710000050000 });
    await finishRepo.finishLease({
      leaseToken: 'cron:1:1710000000000',
      nowTs: 1710000050000,
      claimed: 5,
      published: 4,
      failed: 1,
      backlog: 2,
      rounds: 2,
    });
    expect(finishDb.statements[0].sql).toContain('WHERE scope = ?');
    expect(finishDb.statements[0].sql).toContain('AND lease_token = ?');
    expect(finishDb.statements[0].params).toEqual([
      1710000050000,
      5,
      4,
      1,
      2,
      2,
      1710000050000,
      'default',
      'cron:1:1710000000000',
    ]);
  });
});
