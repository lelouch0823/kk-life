import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { VisualSearchQuotaGuard } from '../quota-guard.js';
import { ABSOLUTE_MAX_FREE_DAILY_NEURON_CAP, resolveVisualSearchConfig } from '../config.js';

function createRealSqliteD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec('CREATE TABLE products (id TEXT PRIMARY KEY);');
  const migrationSql = fs.readFileSync(
    path.resolve(process.cwd(), 'migrations/0113_visual_search_index.sql'),
    'utf8'
  );
  sqlite.exec(migrationSql);

  const db = {
    prepare(sql) {
      const stmt = {
        sql,
        params: [],
        bind(...params) {
          stmt.params = params;
          return stmt;
        },
        async all() {
          return { results: sqlite.prepare(sql).all(...stmt.params) };
        },
        async first() {
          return sqlite.prepare(sql).get(...stmt.params) || null;
        },
        async run() {
          const res = sqlite.prepare(sql).run(...stmt.params);
          return { success: true, meta: { changes: Number(res.changes || 0) } };
        },
      };
      return stmt;
    },
    async batch(stmts) {
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) {
          const isSelect = /^\s*SELECT\b/i.test(s.sql);
          if (isSelect) {
            out.push({ results: sqlite.prepare(s.sql).all(...s.params) });
          } else {
            const res = sqlite.prepare(s.sql).run(...s.params);
            out.push({ success: true, meta: { changes: Number(res.changes || 0) } });
          }
        }
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };

  return { db, sqlite };
}

describe('VisualSearchQuotaGuard (zero-overage hard cap)', () => {
  it('clamps misconfigured dailyNeuronCap so it can never exceed the free-tier safety ceiling', () => {
    const cfg = resolveVisualSearchConfig({
      VISUAL_SEARCH_DAILY_NEURON_CAP: '999999',
      VISUAL_SEARCH_ENABLED: 'true',
    });
    expect(cfg.dailyNeuronCap).toBe(ABSOLUTE_MAX_FREE_DAILY_NEURON_CAP);
    expect(cfg.enabled).toBe(true);
  });

  it('enforces isolated online and backfill caps atomically, fires 80% warning once, and rolls back on exhaustion', async () => {
    const { db, sqlite } = createRealSqliteD1();
    let nowMs = Date.UTC(2026, 11, 12, 10, 0, 0);
    const guard = new VisualSearchQuotaGuard(
      db,
      {
        VISUAL_SEARCH_NEURONS_PER_CALL: '25',
        VISUAL_SEARCH_DAILY_NEURON_CAP: '250', // total max = 10 calls
        VISUAL_SEARCH_DAILY_MAX_CALLS: '10',
        VISUAL_SEARCH_ONLINE_SHARE: '0.7', // online max = 7 calls (175n), backfill max = 3 calls (75n)
      },
      { now: () => nowMs }
    );

    // Backfill can consume at most 3 calls and MUST NEVER steal from the online reserve
    for (let i = 0; i < 3; i += 1) {
      const res = await guard.tryConsume('backfill');
      expect(res.allowed).toBe(true);
    }
    const backfillDenied = await guard.tryConsume('backfill');
    expect(backfillDenied.allowed).toBe(false);

    // Online still has its full 7-call reserve available
    let warningCount = 0;
    for (let i = 0; i < 7; i += 1) {
      const res = await guard.tryConsume('online');
      expect(res.allowed).toBe(true);
      if (res.reached80Pct) warningCount += 1;
    }
    expect(warningCount).toBe(1);

    // 8th online call is strictly blocked (fail-closed)
    const onlineDenied = await guard.tryConsume('online');
    expect(onlineDenied.allowed).toBe(false);
    expect(onlineDenied.retryAfterSeconds).toBeGreaterThan(60);

    const status = await guard.getDailyStatus();
    expect(status.total.usedCalls).toBe(10);
    expect(status.total.usedNeuronsEst).toBe(250);
    expect(status.total.warned80Pct).toBe(true);
    expect(status.online.available).toBe(false);
    expect(status.backfill.available).toBe(false);
    expect(status.onlineRemainingRatio).toBe(0);

    // Advance past UTC midnight -> quota resets cleanly
    nowMs = Date.UTC(2026, 11, 13, 0, 1, 0);
    const nextDay = await guard.tryConsume('online');
    expect(nextDay.allowed).toBe(true);
    expect(nextDay.quotaKey).toBe('day:2026-12-13');

    sqlite.close();
  });

  it('rethrows unrelated DB errors containing the word json instead of misclassifying as quota exhaustion', async () => {
    const fakeDb = {
      prepare: () => ({ bind: () => ({}) }),
      batch: async () => {
        throw new Error('D1 transport error: invalid json payload from upstream proxy');
      },
    };
    const guard = new VisualSearchQuotaGuard(fakeDb, {});
    await expect(guard.tryConsume('online')).rejects.toThrow(/invalid json payload/);
  });
});
