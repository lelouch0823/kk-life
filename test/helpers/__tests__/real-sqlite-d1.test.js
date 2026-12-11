import { describe, expect, it } from 'vitest';
import {
  createRealSqliteD1,
  hasForbiddenDoubleQuotedEmptyString,
} from '../real-sqlite-d1.js';
import { isPreviousWriteAssertionError } from '../../../functions/lib/db/errors.js';

describe('real-sqlite-d1 harness', () => {
  it('replays all migrations cleanly with foreign_keys = ON and verifies new 0114..0117 schema artifacts', async () => {
    const db = createRealSqliteD1({ applyMigrations: true });
    try {
      const fkRow = await db.prepare('PRAGMA foreign_keys').first();
      expect(fkRow).toEqual({ foreign_keys: 1 });

      // 验证 0114 新增列与 0115 新增表均已落地
      const oauthCols = (await db.prepare('PRAGMA table_info(oauth_tokens)').all()).results.map(
        (c) => c.name
      );
      expect(oauthCols).toContain('revoked_at');

      const blobCols = (await db.prepare('PRAGMA table_info(blobs)').all()).results.map(
        (c) => c.name
      );
      expect(blobCols).toContain('gc_eligible_at');

      const emailTable = await db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'email_delivery_logs'")
        .first();
      expect(emailTable).toEqual({ name: 'email_delivery_logs' });

      // 验证外键强约束生效
      await expect(
        db
          .prepare(
            `INSERT INTO order_lines (id, order_id, snapshot_name, ordered_qty, created_at, updated_at)
             VALUES ('ol-orphan', 'non-existent-order', 'Item', 1, 1000, 1000)`
          )
          .run()
      ).rejects.toThrow(/FOREIGN KEY constraint failed/i);
    } finally {
      db.close();
    }
  });

  it('supports D1 prepare/bind immutability, first/all/run/raw, RETURNING, and meta.changes/last_row_id', async () => {
    const db = createRealSqliteD1({ applyMigrations: false });
    try {
      await db.exec(`
        CREATE TABLE items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          code TEXT NOT NULL UNIQUE,
          active INTEGER NOT NULL DEFAULT 1,
          payload BLOB
        );
      `);

      // bind() 必须返回独立不可变语句实例
      const insertTpl = db.prepare(
        'INSERT INTO items (code, active, payload) VALUES (?, ?, ?) RETURNING id, code, active'
      );
      const s1 = insertTpl.bind('A1', true, new Uint8Array([1, 2, 3]));
      const s2 = insertTpl.bind('B2', false, null);

      const r1 = await s1.first();
      const r2 = await s2.all();
      expect(r1).toEqual({ id: 1, code: 'A1', active: 1 });
      expect(r2.success).toBe(true);
      expect(r2.results).toEqual([{ id: 2, code: 'B2', active: 0 }]);
      expect(r2.meta.changes).toBe(1);
      expect(r2.meta.last_row_id).toBe(2);

      const firstCode = await db.prepare('SELECT code FROM items ORDER BY id ASC').first('code');
      expect(firstCode).toBe('A1');

      const rawNoCols = await db.prepare('SELECT id, code FROM items ORDER BY id ASC').raw();
      expect(rawNoCols).toEqual([
        [1, 'A1'],
        [2, 'B2'],
      ]);

      const rawWithCols = await db
        .prepare('SELECT id, code FROM items ORDER BY id ASC')
        .raw({ columnNames: true });
      expect(rawWithCols).toEqual([
        ['id', 'code'],
        [1, 'A1'],
        [2, 'B2'],
      ]);

      const upd = await db.prepare('UPDATE items SET active = 1 WHERE code = ?').bind('B2').run();
      expect(upd.success).toBe(true);
      expect(upd.meta.changes).toBe(1);
    } finally {
      db.close();
    }
  });

  it('rolls back entire db.batch() atomically when json_extract changes() assertion throws malformed JSON', async () => {
    const db = createRealSqliteD1({ applyMigrations: false });
    try {
      await db.exec(`
        CREATE TABLE accounts (id TEXT PRIMARY KEY, balance INTEGER NOT NULL, version INTEGER NOT NULL);
        CREATE TABLE ledger (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, delta INTEGER NOT NULL);
        INSERT INTO accounts VALUES ('acc-1', 100, 1);
      `);

      const assertionSql =
        "SELECT json_extract(CASE WHEN changes() = 1 THEN '{}' ELSE 'not-json' END, '$') AS guard_ok";

      // 1) 版本匹配：全批原子提交
      const okResults = await db.batch([
        db.prepare('INSERT INTO ledger VALUES (?, ?, ?)').bind('led-1', 'acc-1', -20),
        db
          .prepare('UPDATE accounts SET balance = balance - 20, version = version + 1 WHERE id = ? AND version = ?')
          .bind('acc-1', 1),
        db.prepare(assertionSql),
      ]);
      expect(okResults).toHaveLength(3);
      expect(okResults[1].meta.changes).toBe(1);
      expect(await db.prepare('SELECT balance, version FROM accounts WHERE id = ?').bind('acc-1').first()).toEqual({
        balance: 80,
        version: 2,
      });

      // 2) 陈旧版本：断言抛 malformed JSON，先执行的 INSERT INTO ledger 也必须整批回滚
      let caughtError = null;
      try {
        await db.batch([
          db.prepare('INSERT INTO ledger VALUES (?, ?, ?)').bind('led-2', 'acc-1', -30),
          db
            .prepare(
              'UPDATE accounts SET balance = balance - 30, version = version + 1 WHERE id = ? AND version = ?'
            )
            .bind('acc-1', 1),
          db.prepare(assertionSql),
        ]);
      } catch (err) {
        caughtError = err;
      }

      expect(caughtError).toBeTruthy();
      expect(isPreviousWriteAssertionError(caughtError)).toBe(true);
      expect(await db.prepare('SELECT COUNT(*) AS cnt FROM ledger').first('cnt')).toBe(1);
      expect(await db.prepare('SELECT balance, version FROM accounts WHERE id = ?').bind('acc-1').first()).toEqual({
        balance: 80,
        version: 2,
      });
    } finally {
      db.close();
    }
  });

  it('enforces D1 hard limits (100 bind params, 100 batch statements) and rejects strict SQL violations', async () => {
    const db = createRealSqliteD1({ applyMigrations: false });
    try {
      await db.exec('CREATE TABLE t (id TEXT PRIMARY KEY);');

      // 拒绝双引号空串 ""
      expect(hasForbiddenDoubleQuotedEmptyString('SELECT * FROM t WHERE id != ""')).toBe(true);
      expect(hasForbiddenDoubleQuotedEmptyString("SELECT * FROM t WHERE id != ''")).toBe(false);
      expect(hasForbiddenDoubleQuotedEmptyString("SELECT '\"\"' FROM t -- \"\"")).toBe(false);
      expect(() => db.prepare('SELECT * FROM t WHERE id != ""')).toThrow(/double-quoted/i);

      // 拒绝 undefined / NaN 绑定
      expect(() => db.prepare('SELECT ?').bind(undefined)).toThrow(/undefined/i);
      expect(() => db.prepare('SELECT ?').bind(Number.NaN)).toThrow(/Non-finite/i);

      // 拦截 > 100 绑定参数
      const over100Params = Array.from({ length: 101 }, (_, i) => i);
      expect(() => db.prepare('SELECT 1').bind(...over100Params)).toThrow(/too many SQL variables/i);

      // 拦截 > 100 batch 语句
      const over100Stmts = Array.from({ length: 101 }, (_, i) =>
        db.prepare('INSERT INTO t VALUES (?)').bind(`id-${i}`)
      );
      await expect(db.batch(over100Stmts)).rejects.toThrow(/too many statements in batch/i);
    } finally {
      db.close();
    }
  });

  it('verifies 0115/0116/0117 triggers, views, and FTS rebuild work end-to-end on real SQLite', async () => {
    const db = createRealSqliteD1({ applyMigrations: true });
    try {
      // 准备基础外键数据
      await db.exec(`
        INSERT INTO salespersons (id, name, access_token, password_hash, created_at, updated_at)
        VALUES ('sp-1', 'Sales', 'tok-1', 'hash-1', 1000, 1000);
        INSERT INTO customers (id, name, created_at, updated_at)
        VALUES ('c-active', 'Active Customer', 1000, 1000),
               ('c-archived-only', 'Archived Only Customer', 1000, 1000);
        INSERT INTO products (id, name, created_at, updated_at)
        VALUES ('p-1', 'Prod 1', 1000, 1000), ('p-2', 'Prod 2', 1000, 1000);
        INSERT INTO product_variants (id, product_id, sku, created_at, updated_at)
        VALUES ('v-1', 'p-1', 'SKU-1', 1000, 1000), ('v-2', 'p-2', 'SKU-2', 1000, 1000);
        INSERT INTO files (id, name, storage_key, created_at)
        VALUES ('file-1', 'photo-one.jpg', 'key-1', 1000),
               ('file-2', 'photo-two.jpg', 'key-2', 1000);
      `);

      // 1) 0116 重建的 orders 变体归属触发器拦截跨商品绑定
      await expect(
        db
          .prepare(
            `INSERT INTO orders (id, order_no, salesperson_id, product_id, variant_id, original_data, current_data, created_at, updated_at)
             VALUES ('ord-bad', 'ORD-BAD', 'sp-1', 'p-1', 'v-2', '{}', '{}', 1000, 1000)`
          )
          .run()
      ).rejects.toThrow(/orders\.variant_id must belong to product_id/);

      // 合法订单 + 归档订单
      await db.exec(`
        INSERT INTO orders (id, order_no, salesperson_id, customer_id, product_id, variant_id, original_data, current_data, created_at, updated_at, archived_at)
        VALUES
          ('ord-1', 'ORD-1', 'sp-1', 'c-active', 'p-1', 'v-1', '{}', '{}', 1000, 1000, NULL),
          ('ord-2', 'ORD-2', 'sp-1', 'c-active', 'p-1', 'v-1', '{}', '{}', 2000, 2000, 9999),
          ('ord-3', 'ORD-3', 'sp-1', 'c-archived-only', 'p-1', 'v-1', '{}', '{}', 3000, 3000, 9999);
      `);

      // 2) 0115 customer_order_stats 视图过滤归档订单且保留仅含归档订单的客户行
      const stats = (
        await db.prepare('SELECT customer_id, order_count FROM customer_order_stats ORDER BY customer_id').all()
      ).results;
      expect(stats).toEqual([
        { customer_id: 'c-active', order_count: 1 },
        { customer_id: 'c-archived-only', order_count: 0 },
      ]);

      // 3) 0116 variant_images 触发器使用毫秒级时间戳（> 1_000_000_000_000）且主图切换不冲突
      await db.exec(`
        INSERT INTO variant_images (id, variant_id, image_id, sort_order, is_primary, created_at, updated_at)
        VALUES ('vi-1', 'v-1', 'file-1', 0, 1, 1700000000000, 1700000000000);
        INSERT INTO variant_images (id, variant_id, image_id, sort_order, is_primary, created_at, updated_at)
        VALUES ('vi-2', 'v-1', 'file-2', 1, 1, 1700000000000, 1700000000000);
      `);
      const demoted = await db
        .prepare('SELECT is_primary, updated_at FROM variant_images WHERE id = ?')
        .bind('vi-1')
        .first();
      expect(demoted.is_primary).toBe(0);
      expect(demoted.updated_at).toBeGreaterThan(1_000_000_000_000);

      // UPDATE 切换回 vi-1 为主图应干净降级 vi-2 且不触发唯一冲突
      await db.prepare("UPDATE variant_images SET is_primary = 1 WHERE id = 'vi-1'").run();
      const switchedRows = (
        await db.prepare('SELECT id, is_primary, updated_at FROM variant_images ORDER BY id').all()
      ).results;
      expect(switchedRows.map((r) => [r.id, r.is_primary])).toEqual([
        ['vi-1', 1],
        ['vi-2', 0],
      ]);
      expect(switchedRows[1].updated_at).toBeGreaterThan(1_000_000_000_000);

      // 删除主图 vi-1 应自动修复 vi-2 为主图（毫秒时间戳）
      await db.prepare("DELETE FROM variant_images WHERE id = 'vi-1'").run();
      const promoted = await db
        .prepare("SELECT is_primary, updated_at FROM variant_images WHERE id = 'vi-2'")
        .first();
      expect(promoted.is_primary).toBe(1);
      expect(promoted.updated_at).toBeGreaterThan(1_000_000_000_000);

      // 8) files_fts 全文索引正常检索（验证 0117 rebuild 生效）
      const ftsHits = (
        await db
          .prepare('SELECT f.id FROM files f JOIN files_fts ON f.rowid = files_fts.rowid WHERE files_fts MATCH ?')
          .bind('"photo"*')
          .all()
      ).results;
      expect(ftsHits.map((r) => r.id).sort()).toEqual(['file-1', 'file-2']);

      // 4) 0116 order_summary_projection 触发器：更新未读标记不重算，更新行数量即时刷新投影
      await db.exec(`
        INSERT INTO order_lines (id, order_id, product_id, variant_id, snapshot_name, ordered_qty, shipped_qty, created_at, updated_at)
        VALUES ('ol-1', 'ord-1', 'p-1', 'v-1', 'Classic Lamp', 4, 0, 1000, 1000);
      `);
      await db.prepare('UPDATE order_summary_projection SET updated_at = 42 WHERE order_id = ?').bind('ord-1').run();
      // 更新非投影列 unread_by_admin：不应触发 orders_au 重算
      await db.prepare('UPDATE orders SET unread_by_admin = 0 WHERE id = ?').bind('ord-1').run();
      expect(
        await db.prepare('SELECT updated_at FROM order_summary_projection WHERE order_id = ?').bind('ord-1').first('updated_at')
      ).toBe(42);
      // 更新投影列 shipped_qty：应通过 ON CONFLICT DO UPDATE 实时更新
      await db.prepare('UPDATE order_lines SET shipped_qty = 4 WHERE id = ?').bind('ol-1').run();
      expect(
        await db
          .prepare('SELECT display_status, shipped_qty, effective_delivery_status FROM order_summary_projection WHERE order_id = ?')
          .bind('ord-1')
          .first()
      ).toEqual({
        display_status: 'completed',
        shipped_qty: 4,
        effective_delivery_status: 'not_shipped',
      });
      // 更新 orders.delivery_status（在 OF 列清单内）：应触发 orders_au 同步更新 effective_delivery_status
      await db.prepare("UPDATE orders SET delivery_status = 'in_transit' WHERE id = ?").bind('ord-1').run();
      expect(
        await db
          .prepare('SELECT effective_delivery_status FROM order_summary_projection WHERE order_id = ?')
          .bind('ord-1')
          .first('effective_delivery_status')
      ).toBe('in_transit');

      // 5) 0116 payments 正负号触发器 & visual_search_quota.scope 触发器
      await expect(
        db
          .prepare("INSERT INTO payments (id, order_id, amount, type, method) VALUES ('pay-bad-1', 'ord-1', 100, 'refund', 'cash')")
          .run()
      ).rejects.toThrow(/payments\.amount sign must match payments\.type/);
      await expect(
        db
          .prepare("INSERT INTO payments (id, order_id, amount, type, method) VALUES ('pay-bad-2', 'ord-1', -50, 'payment', 'cash')")
          .run()
      ).rejects.toThrow(/payments\.amount sign must match payments\.type/);
      await db
        .prepare("INSERT INTO payments (id, order_id, amount, type, method) VALUES ('pay-ok', 'ord-1', 100, 'payment', 'cash')")
        .run();
      await db
        .prepare("INSERT INTO payments (id, order_id, amount, type, method) VALUES ('ref-ok', 'ord-1', -40, 'refund', 'cash')")
        .run();

      await expect(
        db
          .prepare("INSERT INTO visual_search_quota (quota_key, scope, updated_at) VALUES ('2026-12-12', 'invalid', 1000)")
          .run()
      ).rejects.toThrow(/visual_search_quota\.scope/);
      await db
        .prepare("INSERT INTO visual_search_quota (quota_key, scope, updated_at) VALUES ('2026-12-12', 'online', 1000)")
        .run();

      // 6) 0115 visual_search_snapshots 单激活部分唯一索引
      await db.exec(`
        INSERT INTO visual_search_snapshots (snapshot_id, r2_key, model_id, dimensions, is_active, created_at)
        VALUES ('snap-1', 'r2/1', 'm', 512, 1, 1000);
      `);
      await expect(
        db
          .prepare(
            `INSERT INTO visual_search_snapshots (snapshot_id, r2_key, model_id, dimensions, is_active, created_at)
             VALUES ('snap-2', 'r2/2', 'm', 512, 1, 2000)`
          )
          .run()
      ).rejects.toThrow(/UNIQUE constraint failed/i);

      // 7) 0115 folders 部分唯一索引允许回收站同名与活跃目录共存
      await db.exec(`
        INSERT INTO folders (id, parent_id, name, is_deleted, created_at, updated_at)
        VALUES ('dir-del', 'root', 'ArchiveMe', 1, 1000, 1000),
               ('dir-act', 'root', 'ArchiveMe', 0, 2000, 2000);
      `);
      await expect(
        db
          .prepare(
            `INSERT INTO folders (id, parent_id, name, is_deleted, created_at, updated_at)
             VALUES ('dir-dup', 'root', 'ArchiveMe', 0, 3000, 3000)`
          )
          .run()
      ).rejects.toThrow(/UNIQUE constraint failed/i);
    } finally {
      db.close();
    }
  });
});
