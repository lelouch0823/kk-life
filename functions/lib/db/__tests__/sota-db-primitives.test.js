// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { BadRequestError, ConflictError } from '../../hono/errors.js';
import {
  buildPreviousWriteAssertionStatement,
  buildChangesAssertionStatement,
  buildBooleanAssertionStatement,
} from '../assertions.js';
import { executeAtomicBatch, executeBestEffortBatchChunks } from '../batch.js';
import {
  extractUniqueConstraintTarget,
  isPreviousWriteAssertionError,
  mapDbConstraintError,
} from '../errors.js';

function createSqliteD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('CREATE TABLE items (id TEXT PRIMARY KEY, qty INTEGER NOT NULL);');
  sqlite.exec("INSERT INTO items (id, qty) VALUES ('a', 10), ('b', 20);");

  function execStmt(sql, params) {
    const stmt = sqlite.prepare(sql);
    if (sql.trim().toUpperCase().startsWith('SELECT')) {
      return { success: true, results: stmt.all(...params) };
    }
    const info = stmt.run(...params);
    return { success: true, meta: { changes: Number(info.changes || 0) } };
  }

  return {
    sqlite,
    prepare(sql) {
      let bound = [];
      const stmt = {
        sql,
        get params() {
          return bound;
        },
        bind(...params) {
          bound = params;
          return stmt;
        },
        run: async () => execStmt(sql, bound),
        all: async () => execStmt(sql, bound),
      };
      return stmt;
    },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map((s) => execStmt(s.sql, s.params));
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

describe('functions/lib/db SOTA primitives (Wave 1A)', () => {
  describe('assertions.js (real SQLite)', () => {
    it('commits when changes() matches expectedChanges and rolls back with malformed JSON otherwise', async () => {
      const db = createSqliteD1();

      // Match 1 row -> succeeds
      await db.batch([
        db.prepare('UPDATE items SET qty = qty - 3 WHERE id = ? AND qty >= 3').bind('a'),
        buildPreviousWriteAssertionStatement(db, 1),
      ]);
      expect(db.sqlite.prepare("SELECT qty FROM items WHERE id = 'a'").get().qty).toBe(7);

      // Match 0 rows -> rolls back entire batch!
      let err = null;
      try {
        await db.batch([
          db.prepare('UPDATE items SET qty = 999 WHERE id = ?').bind('b'),
          db.prepare('UPDATE items SET qty = qty - 100 WHERE id = ? AND qty >= 100').bind('a'),
          buildChangesAssertionStatement(db, 1),
        ]);
      } catch (caught) {
        err = caught;
      }
      expect(err).not.toBeNull();
      expect(isPreviousWriteAssertionError(err)).toBe(true);
      // 'b' must have rolled back to 20
      expect(db.sqlite.prepare("SELECT qty FROM items WHERE id = 'b'").get().qty).toBe(20);
    });

    it('supports buildBooleanAssertionStatement for arbitrary SQL invariants', async () => {
      const db = createSqliteD1();

      await db.batch([
        buildBooleanAssertionStatement(db, '(SELECT SUM(qty) FROM items) >= ?', [30]),
      ]);

      await expect(
        db.batch([
          db.prepare('UPDATE items SET qty = 0 WHERE id = ?').bind('a'),
          buildBooleanAssertionStatement(db, '(SELECT SUM(qty) FROM items) >= ?', [25]),
        ])
      ).rejects.toThrow();

      // Rolled back
      expect(db.sqlite.prepare("SELECT qty FROM items WHERE id = 'a'").get().qty).toBe(10);
    });
  });

  describe('batch.js', () => {
    it('executeAtomicBatch executes <= 100 statements atomically and refuses > 100 without partial write', async () => {
      const batch = vi.fn(async (stmts) => stmts.map(() => ({ success: true })));
      const db = { batch };

      const ok = await executeAtomicBatch(db, [{ id: 1 }, { id: 2 }]);
      expect(ok).toHaveLength(2);
      expect(batch).toHaveBeenCalledTimes(1);

      batch.mockClear();
      const oversized = Array.from({ length: 101 }, (_, i) => ({ id: i }));
      await expect(executeAtomicBatch(db, oversized)).rejects.toBeInstanceOf(BadRequestError);
      expect(batch).not.toHaveBeenCalled();
    });

    it('executeBestEffortBatchChunks packs atomic groups without ever splitting a single group', async () => {
      const chunkLengths = [];
      const db = {
        batch: vi.fn(async (stmts) => {
          chunkLengths.push(stmts.length);
          return stmts.map(() => ({ success: true }));
        }),
      };

      // 3 groups of 40 statements each under chunkSize=100 -> must flush [80, 40], never [100, 20]
      const groups = [
        Array.from({ length: 40 }, (_, i) => ({ g: 1, i })),
        Array.from({ length: 40 }, (_, i) => ({ g: 2, i })),
        Array.from({ length: 40 }, (_, i) => ({ g: 3, i })),
      ];
      const results = await executeBestEffortBatchChunks(db, groups, 100);
      expect(results).toHaveLength(120);
      expect(chunkLengths).toEqual([80, 40]);

      // Single group > 100 throws without executing
      const oversizedGroup = [Array.from({ length: 101 }, (_, i) => ({ i }))];
      await expect(executeBestEffortBatchChunks(db, oversizedGroup, 100)).rejects.toBeInstanceOf(
        BadRequestError
      );
    });
  });

  describe('errors.js', () => {
    it('extracts unique constraint targets and maps SQLite errors to structured AppErrors', () => {
      const uniqueErr = new Error('UNIQUE constraint failed: users.username');
      expect(extractUniqueConstraintTarget(uniqueErr)).toBe('users.username');
      const mappedUnique = mapDbConstraintError(uniqueErr);
      expect(mappedUnique).toBeInstanceOf(ConflictError);
      expect(mappedUnique.statusCode).toBe(409);

      const assertionErr = new Error('D1_ERROR: malformed JSON');
      const mappedAssertion = mapDbConstraintError(assertionErr, {
        conflictMessage: '并发修改冲突',
      });
      expect(mappedAssertion).toBeInstanceOf(ConflictError);
      expect(mappedAssertion.message).toBe('并发修改冲突');

      const checkErr = new Error('CHECK constraint failed: status IN (...)');
      const mappedCheck = mapDbConstraintError(checkErr);
      expect(mappedCheck).toBeInstanceOf(BadRequestError);
      expect(mappedCheck.statusCode).toBe(400);

      const fkErr = new Error('FOREIGN KEY constraint failed');
      expect(mapDbConstraintError(fkErr)).toBeInstanceOf(BadRequestError);

      const nonDbErr = new Error('network timeout');
      expect(mapDbConstraintError(nonDbErr)).toBeNull();
    });
  });
});
