import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandIdempotencyRepository } from '../CommandIdempotencyRepository.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';

function createPreparedStatement(sql, { firstResult = null, runResult = null } = {}) {
  const statement = {
    sql,
    params: [],
    bind: vi.fn((...params) => {
      statement.params = params;
      return statement;
    }),
    first: vi.fn(async () => firstResult),
    run: vi.fn(async () => runResult || { success: true, meta: { changes: 1 } }),
  };
  return statement;
}

function createMockDb({ existingRows = [], stealChanges = 1 } = {}) {
  const rowsByKey = new Map(
    existingRows.map((row) => [`${row.command_type}:${row.scope_key}:${row.idempotency_key}`, row])
  );
  const calls = { stealUpdates: [], inserts: [] };

  return {
    rowsByKey,
    calls,
    prepare: vi.fn((sql) => {
      if (sql.includes('INSERT OR IGNORE INTO command_idempotency')) {
        const statement = createPreparedStatement(sql);
        statement.bind = vi.fn((...params) => {
          statement.params = params;
          statement.run = vi.fn(async () => {
            const [
              id,
              commandType,
              scopeKey,
              idempotencyKey,
              commandId,
              requestFingerprint,
              responseJson,
              status,
              createdAt,
              updatedAt,
            ] = params;
            calls.inserts.push({ id, commandId, status, updatedAt });
            const key = `${commandType}:${scopeKey}:${idempotencyKey}`;
            if (rowsByKey.has(key)) {
              return { success: true, meta: { changes: 0 } };
            }

            rowsByKey.set(key, {
              id,
              command_type: commandType,
              scope_key: scopeKey,
              idempotency_key: idempotencyKey,
              command_id: commandId,
              request_fingerprint: requestFingerprint,
              response_json: responseJson,
              status,
              created_at: createdAt,
              updated_at: updatedAt,
            });
            return { success: true, meta: { changes: 1 } };
          });
          return statement;
        });
        return statement;
      }

      if (sql.includes('SELECT * FROM command_idempotency')) {
        const statement = createPreparedStatement(sql);
        statement.bind = vi.fn((...params) => {
          statement.params = params;
          const [commandType, scopeKey, idempotencyKey] = params;
          statement.first = vi.fn(
            async () => rowsByKey.get(`${commandType}:${scopeKey}:${idempotencyKey}`) || null
          );
          return statement;
        });
        return statement;
      }

      if (sql.includes('UPDATE command_idempotency') && sql.includes('AND request_fingerprint = ?')) {
        const statement = createPreparedStatement(sql);
        statement.bind = vi.fn((...params) => {
          statement.params = params;
          statement.run = vi.fn(async () => {
            calls.stealUpdates.push(params);
            const [
              nextCommandId,
              timestamp,
              commandType,
              scopeKey,
              idempotencyKey,
              staleBefore,
              requestFingerprint,
            ] = params;
            const key = `${commandType}:${scopeKey}:${idempotencyKey}`;
            const row = rowsByKey.get(key);
            if (
              stealChanges === 1 &&
              row &&
              row.status === 'in_flight' &&
              Number(row.updated_at) < Number(staleBefore) &&
              row.request_fingerprint === requestFingerprint
            ) {
              rowsByKey.set(key, {
                ...row,
                command_id: nextCommandId,
                response_json: null,
                status: 'in_flight',
                updated_at: timestamp,
              });
              return { success: true, meta: { changes: 1 } };
            }
            return { success: true, meta: { changes: 0 } };
          });
          return statement;
        });
        return statement;
      }

      return createPreparedStatement(sql);
    }),
  };
}

describe('CommandIdempotencyRepository', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('creates or loads a scoped receipt command idempotency record', async () => {
    const existingRow = {
      id: 'cmd-row-existing',
      command_type: 'purchase_receipt_record',
      scope_key: 'po-1',
      idempotency_key: 'idem-1',
      command_id: 'cmd-existing',
      request_fingerprint: 'fp-1',
      response_json: '{"ok":true}',
      status: 'committed',
      created_at: 1700000000000,
      updated_at: 1700000000001,
    };
    const db = createMockDb({ existingRows: [existingRow] });
    const repo = new CommandIdempotencyRepository(db, {
      now: () => 1710000000000,
      uuid: vi
        .fn()
        .mockReturnValueOnce('cmd-row-existing-attempt')
        .mockReturnValueOnce('cmd-existing-attempt')
        .mockReturnValueOnce('cmd-row-new')
        .mockReturnValueOnce('cmd-new'),
    });

    const loaded = await repo.reserveReceiptCommand('po-1', 'idem-1', 'fp-1');
    expect(loaded).toEqual({
      existing: true,
      record: existingRow,
      insertStatement: null,
      ownsReservation: false,
    });

    const created = await repo.reserveReceiptCommand('po-2', 'idem-2', 'fp-2');
    expect(created.existing).toBe(false);
    expect(created.ownsReservation).toBe(true);
    expect(created.record).toEqual(
      expect.objectContaining({
        id: 'cmd-row-new',
        command_type: 'purchase_receipt_record',
        scope_key: 'po-2',
        idempotency_key: 'idem-2',
        command_id: 'cmd-new',
        request_fingerprint: 'fp-2',
        status: 'in_flight',
        created_at: 1710000000000,
        updated_at: 1710000000000,
      })
    );
    expect(created.insertStatement).toBeNull();
  });

  it('buildFinalizeStatement supports persisting failed command states', () => {
    const db = createMockDb();
    const repo = new CommandIdempotencyRepository(db, {
      now: () => 1710000000000,
    });

    const statement = repo.buildFinalizeStatement('cmd-1', { ok: false }, 'failed');

    expect(statement.params).toEqual([
      JSON.stringify({ ok: false }),
      'failed',
      1710000000000,
      'cmd-1',
    ]);
  });

  it('P0: claimFailedCommandForResume atomically transitions failed -> in_flight so finalize converges to committed', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE command_idempotency (
        id TEXT PRIMARY KEY,
        command_type TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        command_id TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        response_json TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(command_type, scope_key, idempotency_key)
      );
    `);
    const realDb = {
      prepare(sql) {
        const stmt = {
          params: [],
          bind(...params) {
            stmt.params = params;
            return stmt;
          },
          async first() {
            return sqlite.prepare(sql).get(...stmt.params) ?? null;
          },
          async run() {
            const info = sqlite.prepare(sql).run(...stmt.params);
            return { meta: { changes: Number(info.changes || 0) } };
          },
        };
        return stmt;
      },
    };
    const repo = new CommandIdempotencyRepository(realDb, { now: () => 1710000000000 });
    const reserved = await repo.reserveCommand('order_create', 'scope-1', 'key-1', 'fp-1');
    const cmdId = reserved.record.command_id;

    // Simulate partial success marked failed
    const failRes = await repo.buildFinalizeStatement(cmdId, { id: 'o-1' }, 'failed').run();
    expect(failRes.meta.changes).toBe(1);

    // First resume claims failed -> in_flight; concurrent second claim fails
    expect(await repo.claimFailedCommandForResume(cmdId)).toBe(true);
    expect(await repo.claimFailedCommandForResume(cmdId)).toBe(false);

    // Now buildFinalizeStatement converges cleanly to committed (changes === 1)
    const commitRes = await repo.buildFinalizeStatement(cmdId, { id: 'o-1' }, 'committed').run();
    expect(commitRes.meta.changes).toBe(1);

    const finalRow = await repo.findByCommandId(cmdId);
    expect(finalRow.status).toBe('committed');
    sqlite.close();
  });

  it('takes over a stale in_flight record so the same key can re-execute after a crash', async () => {
    // Worker 在 reserve 之后、finalize 之前被杀：记录停留 in_flight，
    // 超过 stale 窗口后同键重试应原子接管（DELETE 谓词 + 重新预留）并重新执行
    const staleRow = {
      id: 'cmd-row-stale',
      command_type: 'order_line_ship',
      scope_key: 'order_line_ship:admin-1',
      idempotency_key: 'idem-stale',
      command_id: 'cmd-dead',
      request_fingerprint: 'fp-1',
      response_json: null,
      status: 'in_flight',
      created_at: 1709990000000,
      updated_at: 1709990000000, // 远早于 staleBefore
    };
    const db = createMockDb({ existingRows: [staleRow] });
    const repo = new CommandIdempotencyRepository(db, {
      now: () => 1710000000000,
      uuid: vi
        .fn()
        .mockReturnValueOnce('cmd-row-new')
        .mockReturnValueOnce('cmd-new'),
    });

    const result = await repo.reserveCommand(
      'order_line_ship',
      'order_line_ship:admin-1',
      'idem-stale',
      'fp-1'
    );

    expect(db.calls.stealUpdates).toHaveLength(1);
    // 原子 UPDATE 带时间戳与指纹谓词（status='in_flight' AND updated_at < staleBefore AND request_fingerprint = ?）
    expect(db.calls.stealUpdates[0][5]).toBe(1710000000000 - 10 * 60 * 1000);
    expect(db.calls.stealUpdates[0][6]).toBe('fp-1');
    expect(result.existing).toBe(false);
    expect(result.ownsReservation).toBe(true);
    expect(result.record).toEqual(
      expect.objectContaining({ command_id: 'cmd-new', status: 'in_flight' })
    );
    expect(db.rowsByKey.size).toBe(1);
  });

  it('refuses to take over a stale in_flight record when request_fingerprint differs', async () => {
    const staleRow = {
      id: 'cmd-row-stale-mismatch',
      command_type: 'order_line_ship',
      scope_key: 'order_line_ship:admin-1',
      idempotency_key: 'idem-stale-mismatch',
      command_id: 'cmd-dead',
      request_fingerprint: 'fp-original',
      response_json: null,
      status: 'in_flight',
      created_at: 1709990000000,
      updated_at: 1709990000000,
    };
    const db = createMockDb({ existingRows: [staleRow] });
    const repo = new CommandIdempotencyRepository(db, {
      now: () => 1710000000000,
    });

    const result = await repo.reserveCommand(
      'order_line_ship',
      'order_line_ship:admin-1',
      'idem-stale-mismatch',
      'fp-different'
    );

    expect(db.calls.stealUpdates).toHaveLength(0);
    expect(result.existing).toBe(true);
    expect(result.ownsReservation).toBe(false);
    expect(result.record?.request_fingerprint).toBe('fp-original');
  });

  it('does not take over a fresh in_flight record and keeps reporting it as existing', async () => {
    const freshRow = {
      id: 'cmd-row-fresh',
      command_type: 'order_line_ship',
      scope_key: 'order_line_ship:admin-1',
      idempotency_key: 'idem-fresh',
      command_id: 'cmd-live',
      request_fingerprint: 'fp-1',
      response_json: null,
      status: 'in_flight',
      created_at: 1710000000000,
      updated_at: 1710000000000, // 刚刚更新，未超 stale 窗口
    };
    const db = createMockDb({ existingRows: [freshRow] });
    const repo = new CommandIdempotencyRepository(db, {
      now: () => 1710000000000,
    });

    const result = await repo.reserveCommand(
      'order_line_ship',
      'order_line_ship:admin-1',
      'idem-fresh',
      'fp-1'
    );

    expect(result.existing).toBe(true);
    expect(result.ownsReservation).toBe(false);
    expect(result.record?.command_id).toBe('cmd-live');
    // 未超窗口：不发起接管
    expect(db.calls.stealUpdates).toHaveLength(0);
  });

  it('falls back to the existing reservation when the stale steal loses a concurrent race', async () => {
    // 接管 DELETE 输给并发接管者（changes=0）：回退为 existing 记录，不双预留
    const staleRow = {
      id: 'cmd-row-stale-race',
      command_type: 'order_line_ship',
      scope_key: 'order_line_ship:admin-1',
      idempotency_key: 'idem-race',
      command_id: 'cmd-dead-race',
      request_fingerprint: 'fp-1',
      response_json: null,
      status: 'in_flight',
      created_at: 1709990000000,
      updated_at: 1709990000000,
    };
    const db = createMockDb({ existingRows: [staleRow], stealChanges: 0 });
    const repo = new CommandIdempotencyRepository(db, {
      now: () => 1710000000000,
    });

    const result = await repo.reserveCommand(
      'order_line_ship',
      'order_line_ship:admin-1',
      'idem-race',
      'fp-1'
    );

    expect(db.calls.stealUpdates).toHaveLength(1);
    expect(result.existing).toBe(true);
    expect(result.ownsReservation).toBe(false);
  });

  it('does not take over committed records even when they are old', async () => {
    const committedRow = {
      id: 'cmd-row-committed',
      command_type: 'order_line_ship',
      scope_key: 'order_line_ship:admin-1',
      idempotency_key: 'idem-committed',
      command_id: 'cmd-done',
      request_fingerprint: 'fp-1',
      response_json: '{"ok":true}',
      status: 'committed',
      created_at: 1709990000000,
      updated_at: 1709990000000,
    };
    const db = createMockDb({ existingRows: [committedRow] });
    const repo = new CommandIdempotencyRepository(db, {
      now: () => 1710000000000,
    });

    const result = await repo.reserveCommand(
      'order_line_ship',
      'order_line_ship:admin-1',
      'idem-committed',
      'fp-1'
    );

    expect(result.existing).toBe(true);
    expect(result.record?.status).toBe('committed');
    expect(db.calls.stealUpdates).toHaveLength(0);
  });

  it('migration 0055 command idempotency status check includes failed', () => {
    const migrationPath = path.resolve(
      process.cwd(),
      'migrations/0055_command_idempotency_and_outbox.sql'
    );
    const sql = readFileSync(migrationPath, 'utf8');
    const commandIdempotencyTable =
      sql.match(
        /CREATE TABLE IF NOT EXISTS command_idempotency[\s\S]*?\);\n\nCREATE UNIQUE INDEX/
      )?.[0] || '';

    expect(commandIdempotencyTable).toContain("'failed'");
  });
});
