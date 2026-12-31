import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import {
  BLOB_BASE64_MARKER,
  DEFAULT_INIT_SQL_PATH,
  REQUIRED_FTS5_REBUILD_TABLES,
  buildFtsRebuildSql,
  buildSchemaRestorePlanFromSql,
  generateInsertSql,
  loadSchemaRestorePlan,
  parseArgs,
  quoteSqlIdentifier,
  readGzipJson,
  runRestoreCli,
  sortSelfReferencingRows,
  toSqlValue,
} from '../restore.js';
import { performStreamingBackup } from '../../functions/api/utils/backup-utils.js';
import { createRealSqliteD1 } from '../../test/helpers/real-sqlite-d1.js';

const visibilityKey = 'inventory.cross_store_visibility_mode';

async function restoreInMemory(db, data, { clearFirst = true, schemaPlan } = {}) {
  const logImpl = vi.fn();
  const execFileSyncImpl = vi.fn((_bin, argv) => db.exec(readFileSync(argv.at(-1), 'utf8')));
  const exitCode = await runRestoreCli({
    args: ['backup.json.gz', ...(clearFirst ? ['--clear-first'] : [])],
    schemaPlan,
    existsSyncImpl: () => true,
    readGzipJsonImpl: async () => ({ metadata: { version: '1.2' }, data }),
    execFileSyncImpl,
    logImpl,
  });
  return { exitCode, logImpl, execFileSyncImpl };
}

describe('restore script helpers & dynamic topology', () => {
  let tempDir = null;

  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it('parses backup file and restore flags from argv', () => {
    expect(
      parseArgs([
        'backup_2026.json.gz',
        '--database',
        'prod-db',
        '--env',
        'production',
        '--remote',
        '--dry-run',
        '--clear-first',
        '--init-sql',
        'custom/init.sql',
      ])
    ).toEqual({
      backupFile: 'backup_2026.json.gz',
      database: 'prod-db',
      env: 'production',
      remote: true,
      dryRun: true,
      clearFirst: true,
      initSql: 'custom/init.sql',
    });
  });

  it('converts javascript values into safe SQLite literals including BLOBs and filters NaN/Infinity', () => {
    expect(toSqlValue(null)).toBe('NULL');
    expect(toSqlValue(undefined)).toBe('NULL');
    expect(toSqlValue(42)).toBe('42');
    expect(toSqlValue(Number.NaN)).toBe('NULL');
    expect(toSqlValue(Number.POSITIVE_INFINITY)).toBe('NULL');
    expect(toSqlValue(Number.NEGATIVE_INFINITY)).toBe('NULL');
    expect(toSqlValue(true)).toBe('1');
    expect(toSqlValue(false)).toBe('0');
    expect(toSqlValue(9007199254740993n)).toBe('9007199254740993');
    expect(toSqlValue("O'Hara")).toBe("'O''Hara'");

    const bytes = new Uint8Array([0x00, 0x0a, 0x7f, 0x80, 0xff]);
    expect(toSqlValue(bytes)).toBe("X'000a7f80ff'");
    expect(
      toSqlValue({ [BLOB_BASE64_MARKER]: Buffer.from(bytes).toString('base64') })
    ).toBe("X'000a7f80ff'");
    expect(toSqlValue({ nested: "a'b" })).toBe('\'{"nested":"a\'\'b"}\'');
  });

  it('escapes double quotes in table and column identifiers', () => {
    expect(quoteSqlIdentifier('weird"table')).toBe('"weird""table"');
    expect(
      generateInsertSql('cust"table', {
        id: 'cust-1',
        'nick"name': "O'Hara",
        active: true,
        score: Number.NaN,
        raw: new Uint8Array([1, 2, 255]),
      })
    ).toBe(
      `INSERT OR IGNORE INTO "cust""table" ("id", "nick""name", "active", "score", "raw") VALUES ('cust-1', 'O''Hara', 1, NULL, X'0102ff');`
    );
  });

  it('dynamically derives full business-table topological order from init-database.sql', () => {
    const plan = loadSchemaRestorePlan(DEFAULT_INIT_SQL_PATH);

    // 覆盖全量业务表（远超旧版硬编码的 18 表），且排除 FTS5 虚表/影子表与 d1_migrations
    expect(plan.tables.length).toBeGreaterThanOrEqual(70);
    expect(plan.tables).toContain('products');
    expect(plan.tables).toContain('product_variants');
    expect(plan.tables).toContain('order_lines');
    expect(plan.tables).toContain('purchase_orders');
    expect(plan.tables).toContain('product_image_embeddings');
    expect(plan.tables).not.toContain('files_fts');
    expect(plan.tables).not.toContain('files_fts_data');
    expect(plan.tables).not.toContain('d1_migrations');

    // 验证关键外键父先子后顺序
    expect(plan.tables.indexOf('folders')).toBeLessThan(plan.tables.indexOf('files'));
    expect(plan.tables.indexOf('files')).toBeLessThan(plan.tables.indexOf('albums'));
    expect(plan.tables.indexOf('products')).toBeLessThan(plan.tables.indexOf('product_variants'));
    expect(plan.tables.indexOf('product_variants')).toBeLessThan(plan.tables.indexOf('orders'));
    expect(plan.tables.indexOf('orders')).toBeLessThan(plan.tables.indexOf('order_lines'));
    expect(plan.tables.indexOf('products')).toBeLessThan(
      plan.tables.indexOf('product_image_embeddings')
    );

    // 验证自引用表元信息与 4 张核心 FTS5 表
    expect(plan.selfForeignKeys.has('folders')).toBe(true);
    expect(plan.selfForeignKeys.has('spaces')).toBe(true);
    expect(plan.selfForeignKeys.has('categories')).toBe(true);
    for (const ftsTable of REQUIRED_FTS5_REBUILD_TABLES) {
      expect(plan.ftsTables).toContain(ftsTable);
    }
  });

  it('sorts self-referencing table rows parent-before-child and throws on cycles', () => {
    const sorted = sortSelfReferencingRows(
      'folders',
      [
        { id: 'grandchild', parent_id: 'child' },
        { id: 'child', parent_id: 'parent' },
        { id: 'parent', parent_id: 'root' },
        { id: 'root', parent_id: null },
      ],
      [{ from: 'parent_id', to: 'id' }]
    );

    expect(sorted.map((r) => r.id)).toEqual(['root', 'parent', 'child', 'grandchild']);

    expect(() =>
      sortSelfReferencingRows(
        'folders',
        [
          { id: 'a', parent_id: 'b' },
          { id: 'b', parent_id: 'a' },
        ],
        [{ from: 'parent_id', to: 'id' }]
      )
    ).toThrow(/循环依赖/);
  });

  it('reads gzipped backup json payloads', async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'restore-script-'));
    const backupPath = path.join(tempDir, 'backup.json.gz');
    const payload = {
      metadata: { createdAt: '2026-04-18T00:00:00.000Z', version: '1.2' },
      data: { folders: { rows: [{ id: 'folder-1' }] } },
    };

    writeFileSync(backupPath, gzipSync(Buffer.from(JSON.stringify(payload))));

    await expect(readGzipJson(backupPath)).resolves.toEqual(payload);
  });

  it('returns usage or missing-file failures before reading backups', async () => {
    const printLine = vi.fn();
    const logImpl = vi.fn();

    await expect(runRestoreCli({ args: [], printLine, logImpl })).resolves.toBe(1);
    expect(printLine).toHaveBeenCalled();

    await expect(
      runRestoreCli({
        args: ['missing.json.gz'],
        existsSyncImpl: vi.fn(() => false),
        printLine: vi.fn(),
        logImpl,
      })
    ).resolves.toBe(1);
    expect(logImpl).toHaveBeenCalledWith('备份文件不存在: missing.json.gz', 'error');
  });

  it('handles invalid backup payloads and dry-run planning across full dynamic schema', async () => {
    const printLine = vi.fn();
    const logImpl = vi.fn();

    await expect(
      runRestoreCli({
        args: ['backup.json.gz'],
        existsSyncImpl: vi.fn(() => true),
        readGzipJsonImpl: vi.fn(async () => ({ nope: true })),
        printLine,
        logImpl,
      })
    ).resolves.toBe(1);
    expect(logImpl).toHaveBeenCalledWith('备份文件格式无效 (缺少 metadata 或 data)', 'error');

    const dryRunExitCode = await runRestoreCli({
      args: ['backup.json.gz', '--dry-run'],
      existsSyncImpl: vi.fn(() => true),
      readGzipJsonImpl: vi.fn(async () => ({
        metadata: { createdAt: '2026-04-18T00:00:00.000Z', version: '1.2' },
        data: {
          blobs: { rows: [{ content_hash: 'h1' }] },
          product_variants: { rows: [{ id: 'v1' }] },
          d1_migrations: { rows: [{ name: '0001_init.sql' }] },
          unknown_table: { rows: [{ id: 'x1' }] },
        },
      })),
      printLine,
      logImpl,
    });

    expect(dryRunExitCode).toBe(0);
    expect(printLine).toHaveBeenCalledWith('  blobs: 1 条');
    expect(printLine).toHaveBeenCalledWith('  product_variants: 1 条');
    expect(logImpl).toHaveBeenCalledWith('内部/FTS 表 "d1_migrations" 将自动跳过', 'info');
    expect(logImpl).toHaveBeenCalledWith('未知表 "unknown_table" 不在当前 Schema 中，将被跳过', 'warn');
  });

  it('uses pnpm argv arrays, rebuilds empty schema and aborts on the second failed data batch', async () => {
    const logImpl = vi.fn();
    const writtenFiles = new Map();
    const writeFileSyncImpl = vi.fn((filePath, content) => {
      writtenFiles.set(filePath, content);
    });
    const batches = [];
    const execFileSyncImpl = vi.fn((_bin, argv) => {
      const file = argv.at(-1);
      if (file.endsWith('/restore_batch.sql')) {
        batches.push(writtenFiles.get(file));
        if (batches.length === 2) throw new Error('batch2 failed');
      }
    });

    const hostileDbName = 'kk-life-db; rm -rf /';
    const exitCode = await runRestoreCli({
      parsedOptions: {
        backupFile: 'backup.json.gz',
        database: hostileDbName,
        env: 'preview',
        remote: true,
        dryRun: false,
        clearFirst: true,
        initSql: null,
      },
      existsSyncImpl: vi.fn(() => true),
      readGzipJsonImpl: vi.fn(async () => ({
        metadata: { createdAt: '2026-04-18T00:00:00.000Z', version: '1.2' },
        data: {
          blobs: {
            rows: Array.from({ length: 101 }, (_, index) => ({ content_hash: `b-${index}` })),
          },
        },
      })),
      writeFileSyncImpl,
      mkdtempSyncImpl: vi.fn(() => '/tmp/restore-test-dir'),
      rmSyncImpl: vi.fn(),
      execFileSyncImpl,
      pnpmBin: 'pnpm',
      sleepImpl: vi.fn(async () => {}),
      printLine: vi.fn(),
      logImpl,
    });

    // 任一批次失败必须立即中止返回非 0，绝不吞错报告成功
    expect(exitCode).toBe(1);
    expect(batches).toHaveLength(2);
    expect(batches[0].match(/INSERT INTO "blobs"/g)).toHaveLength(100);
    expect(execFileSyncImpl.mock.calls.at(-1)[1].at(-1)).toMatch(/restore_batch.sql$/);

    // 确认使用 execFileSync('pnpm', ['wrangler', ...]) 参数数组传递，恶意库名作为单参数无 shell 注入
    expect(execFileSyncImpl).toHaveBeenNthCalledWith(
      1,
      'pnpm',
      ['wrangler', 'd1', 'execute', hostileDbName, '--env', 'preview', '--remote', '--file', '/tmp/restore-test-dir/restore_drop.sql'],
      { stdio: 'pipe', encoding: 'utf8' }
    );
    // --clear-first 不能直接重放包含种子的初始化文件
    expect(execFileSyncImpl).toHaveBeenNthCalledWith(
      2,
      'pnpm',
      ['wrangler', 'd1', 'execute', hostileDbName, '--env', 'preview', '--remote', '--file', '/tmp/restore-test-dir/restore_schema.sql'],
      { stdio: 'pipe', encoding: 'utf8' }
    );
    expect(logImpl).toHaveBeenCalledWith(
      expect.stringContaining('表 blobs 批次 2 执行失败，已中止恢复'),
      'error'
    );
    expect(logImpl).not.toHaveBeenCalledWith('🎉 数据库恢复完成!', 'success');
  });

  it('rebuilds all 4 FTS5 virtual tables at end of successful restore', async () => {
    const writtenFiles = new Map();
    const execFileSyncImpl = vi.fn(() => 'ok');

    const exitCode = await runRestoreCli({
      parsedOptions: {
        backupFile: 'backup.json.gz',
        database: 'kk-life-db',
        env: null,
        remote: false,
        dryRun: false,
        clearFirst: false,
        initSql: null,
      },
      existsSyncImpl: vi.fn(() => true),
      readGzipJsonImpl: vi.fn(async () => ({
        metadata: { createdAt: '2026-04-18T00:00:00.000Z', version: '1.2' },
        data: {
          blobs: { rows: [{ content_hash: 'h1', size: 12, created_at: 1700000000000 }] },
        },
      })),
      writeFileSyncImpl: vi.fn((p, content) => writtenFiles.set(p, content)),
      mkdtempSyncImpl: vi.fn(() => '/tmp/restore-fts-dir'),
      rmSyncImpl: vi.fn(),
      execFileSyncImpl,
      pnpmBin: 'pnpm',
      printLine: vi.fn(),
      logImpl: vi.fn(),
    });

    expect(exitCode).toBe(0);
    const ftsSql = writtenFiles.get('/tmp/restore-fts-dir/restore_fts_rebuild.sql');
    expect(ftsSql).toContain(`INSERT INTO "files_fts"("files_fts") VALUES('rebuild');`);
    expect(ftsSql).toContain(`INSERT INTO "customers_fts"("customers_fts") VALUES('rebuild');`);
    expect(ftsSql).toContain(`INSERT INTO "products_fts"("products_fts") VALUES('rebuild');`);
    expect(ftsSql).toContain(`INSERT INTO "orders_fts"("orders_fts") VALUES('rebuild');`);
    expect(buildFtsRebuildSql()).toContain('products_fts');
  });
});

describe('real node:sqlite end-to-end backup -> restore roundtrip (BLOB + self-referencing + FTS5)', () => {
  let tempDir = null;

  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it('兼容旧备份缺表，补默认父目录与缺失设置，由原触发器生成订阅，不复活已清空的品类', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const { exitCode } = await restoreInMemory(db, {
        SystemSettings: { rows: [{ key: 'other', value: 'custom' }] },
        categories: { rows: [] },
        files: { rows: [{ id: 'f1', folder_id: 'root', name: 'sample', storage_key: 'k', created_at: 1 }] },
        files_fts_data: { rows: [{ id: 1 }] },
        webhooks: { rows: [{ id: 'w1', url: 'https://example.com', events: '["order.created"]', created_at: 1 }] },
      });
      expect(exitCode).toBe(0);
      expect(db.prepare('SELECT value FROM SystemSettings WHERE key = ?').get(visibilityKey).value).toBe('off');
      expect(db.prepare('SELECT id FROM categories').all()).toEqual([]);
      expect(db.prepare('SELECT event_type FROM webhook_event_subscriptions').all()).toEqual([
        { event_type: 'order.created' },
      ]);
      expect(db.prepare("SELECT name FROM files_fts WHERE files_fts MATCH 'sample'").get().name).toBe('sample');
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('旧备份只含部分目录时，先补缺失的保留父目录再恢复子目录和文件', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON');
      const { exitCode } = await restoreInMemory(db, {
        folders: { rows: [
          { id: 'child', parent_id: 'root', name: '子目录', created_at: 1, updated_at: 1 },
          { id: 'sys_root', name: '自定义', created_at: 1, updated_at: 1 },
        ] },
        files: { rows: [{ id: 'f1', folder_id: 'sys_products', name: 'sample', storage_key: 'k', created_at: 1 }] },
      });
      expect(exitCode).toBe(0);
      expect(db.prepare("SELECT name FROM folders WHERE id = 'sys_root'").get().name).toBe('自定义');
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('增量模式保留已有值，插入新键且不把冲突行统计为恢复成功', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(readFileSync(DEFAULT_INIT_SQL_PATH, 'utf8'));
      const { exitCode, logImpl } = await restoreInMemory(db, {
        SystemSettings: { rows: [{ key: visibilityKey, value: 'exact_quantity' }, { key: 'new', value: 'v' }] },
      }, { clearFirst: false });
      expect(exitCode).toBe(0);
      expect(db.prepare('SELECT key, value FROM SystemSettings ORDER BY key').all()).toEqual([
        { key: visibilityKey, value: 'off' }, { key: 'new', value: 'v' },
      ]);
      expect(logImpl).not.toHaveBeenCalledWith(expect.stringContaining('2/2'), 'success');
    } finally {
      db.close();
    }
  });

  it('全量预检拒绝无效备份，清库前即中止', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      for (const data of [
        {}, { categories: {} }, { categories: { rows: [null] } },
        { SystemSettings: { rows: [{ key: visibilityKey, typo: 'off' }] } },
      ]) {
        const { exitCode, execFileSyncImpl } = await restoreInMemory(db, data);
        expect(exitCode).toBe(1);
        expect(execFileSyncImpl).not.toHaveBeenCalled();
      }
    } finally {
      db.close();
    }
  });

  it('全量数据的唯一约束冲突不能被忽略', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const { exitCode, logImpl } = await restoreInMemory(db, {
        SystemSettings: { rows: [{ key: visibilityKey, value: 'off' }, { key: visibilityKey, value: 'exact_quantity' }] },
      });
      expect(exitCode).toBe(1);
      expect(logImpl).toHaveBeenCalledWith(expect.stringContaining('UNIQUE'), 'error');
      expect(logImpl).not.toHaveBeenCalledWith('🎉 数据库恢复完成!', 'success');
    } finally {
      db.close();
    }
  });

  it('全量导入被触发器静默忽略时，实际行数核验失败，不能靠补种子蒙混过关', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const schemaPlan = buildSchemaRestorePlanFromSql(`
        CREATE TABLE SystemSettings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO SystemSettings VALUES ('mode', 'off');
        CREATE TRIGGER skip_setting BEFORE INSERT ON SystemSettings
        WHEN NEW.value = 'custom' BEGIN SELECT RAISE(IGNORE); END;
      `);
      const { exitCode, logImpl } = await restoreInMemory(db, {
        SystemSettings: { rows: [{ key: 'other', value: 'custom' }] },
      }, { schemaPlan });
      expect(exitCode).toBe(1);
      expect(logImpl).toHaveBeenCalledWith(expect.stringContaining('核验'), 'error');
      expect(db.prepare('SELECT * FROM SystemSettings').all()).toEqual([]);
      expect(logImpl).not.toHaveBeenCalledWith('🎉 数据库恢复完成!', 'success');
    } finally {
      db.close();
    }
  });

  it('真实备份往返保留自定义配置、改名品类、关联行、BLOB、自引用层次和 FTS5', async () => {
    const sourceD1 = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    const targetDb = new DatabaseSync(':memory:');
    targetDb.exec('PRAGMA foreign_keys = ON;');

    try {
      const nowMs = 1735689600000;
      const vectorBytes = new Uint8Array([0x00, 0x01, 0x7f, 0x80, 0xaa, 0xfe, 0xff, 0x10]);

      // 1. 在源库写入多层级自引用表、核心业务表与 BLOB 向量表
      await sourceD1.batch([
        sourceD1
          .prepare(`UPDATE SystemSettings SET value = 'exact_quantity', updatedAt = ? WHERE key = ?`)
          .bind(nowMs, visibilityKey),
        sourceD1.prepare(`UPDATE categories SET name = '店铺餐具', sort_order = 999 WHERE id = 'cat_tableware'`),
        sourceD1.prepare(`DELETE FROM categories WHERE id = 'cat_tw_tray'`),
        sourceD1.prepare(`UPDATE folders SET name = '店铺目录' WHERE id = 'root'`),
        sourceD1.prepare(`INSERT INTO webhooks (id, url, events, created_at)
          VALUES ('w1', 'https://example.com', '["order.created"]', 1)`),
        sourceD1.prepare(`UPDATE webhook_event_subscriptions SET created_at = 123 WHERE webhook_id = 'w1'`),
        sourceD1
          .prepare(
            `INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at)
             VALUES (?, ?, ?, ?, ?)`
          )
          .bind('hash-img-1', 2048, 'image/webp', 1, nowMs),
        sourceD1
          .prepare(
            `INSERT INTO folders (id, parent_id, name, created_at, updated_at, is_deleted)
             VALUES (?, ?, ?, ?, ?, 0)`
          )
          .bind('folder-parent', 'root', 'Catalog', nowMs, nowMs),
        sourceD1
          .prepare(
            `INSERT INTO folders (id, parent_id, name, created_at, updated_at, is_deleted)
             VALUES (?, ?, ?, ?, ?, 0)`
          )
          .bind('folder-child', 'folder-parent', 'Ceramics', nowMs, nowMs),
        sourceD1
          .prepare(
            `INSERT INTO files (id, folder_id, name, original_name, size, mime_type, storage_key, content_hash, created_at, updated_at, is_deleted)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
          )
          .bind(
            'file-1',
            'folder-child',
            'alexandre-cup.webp',
            'alexandre-cup.webp',
            2048,
            'image/webp',
            'hash-img-1',
            'hash-img-1',
            nowMs,
            nowMs
          ),
        sourceD1
          .prepare(
            `INSERT INTO categories (id, name, parent_id, sort_order, created_at)
             VALUES (?, ?, ?, 1, ?)`
          )
          .bind('cat-parent', 'Tableware-Test', null, nowMs),
        sourceD1
          .prepare(
            `INSERT INTO categories (id, name, parent_id, sort_order, created_at)
             VALUES (?, ?, ?, 2, ?)`
          )
          .bind('cat-child', 'Cups-Test', 'cat-parent', nowMs),
        sourceD1
          .prepare(
            `INSERT INTO products (id, name, spu, product_code, category, brand, series, description, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            'prod-1',
            'Alexandre Porcelain Cup',
            'TSCALX2',
            'TSCALX2',
            'Cups-Test',
            'Astier',
            'Alexandre',
            'Handmade cup',
            nowMs,
            nowMs
          ),
        sourceD1
          .prepare(
            `INSERT INTO product_variants (id, product_id, sku, price, stock_quantity, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`
          )
          .bind('var-1', 'prod-1', 'SKU-ALX-1', 680, 12, nowMs, nowMs),
        sourceD1
          .prepare(
            `INSERT INTO variant_images (id, variant_id, image_id, sort_order, is_primary, created_at, updated_at)
             VALUES (?, ?, ?, 0, 1, ?, ?)`
          )
          .bind('vi-1', 'var-1', 'file-1', nowMs, nowMs),
        sourceD1
          .prepare(
            `INSERT INTO product_image_embeddings (file_id, product_id, is_primary, content_hash, model_id, dimensions, vector_int8, status, updated_at)
             VALUES (?, ?, 1, ?, 'siglip-v1', 8, ?, 'ready', ?)`
          )
          .bind('file-1', 'prod-1', 'hash-img-1', vectorBytes, nowMs),
        sourceD1
          .prepare(
            `INSERT INTO customers (id, name, phone, company, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .bind('cust-1', 'Alice Chen', '13800138000', 'Atelier Paris', nowMs, nowMs),
        sourceD1
          .prepare(
            `INSERT INTO salespersons (id, name, store, phone, access_token, password_hash, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'hash-placeholder', ?, ?)`
          )
          .bind('sp-1', 'Bob Sales', 'Shanghai', '13900139000', 'tok-sp-1', nowMs, nowMs),
        sourceD1
          .prepare(
            `INSERT INTO spaces (id, name, parent_id, product_id, variant_id, cover_file_id, created_at, updated_at)
             VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`
          )
          .bind('space-parent', 'Showroom', 'prod-1', 'var-1', 'file-1', nowMs, nowMs),
        sourceD1
          .prepare(
            `INSERT INTO spaces (id, name, parent_id, product_id, variant_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .bind('space-child', 'Showroom Sub', 'space-parent', 'prod-1', 'var-1', nowMs, nowMs),
        sourceD1
          .prepare(
            `INSERT INTO orders (id, order_no, salesperson_id, customer_id, product_id, variant_id, main_image_id, status, original_data, current_data, summary_name, summary_sku, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'confirmed', '{}', '{}', 'Alexandre Porcelain Cup', 'SKU-ALX-1', ?, ?)`
          )
          .bind('ord-1', 'SO-2026-0001', 'sp-1', 'cust-1', 'prod-1', 'var-1', 'file-1', nowMs, nowMs),
        sourceD1
          .prepare(
            `INSERT INTO order_lines (id, order_id, product_id, variant_id, snapshot_name, snapshot_sku, ordered_qty, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 2, ?, ?)`
          )
          .bind('ol-1', 'ord-1', 'prod-1', 'var-1', 'Alexandre Porcelain Cup', 'SKU-ALX-1', nowMs, nowMs),
        sourceD1.prepare(`UPDATE order_summary_projection SET updated_at = 456 WHERE order_id = 'ord-1'`),
      ]);

      // 2. 使用真实 backup-utils.js 执行 gzip 流式备份
      let uploadedGzip = null;
      const backupResult = await performStreamingBackup({
        DB: sourceD1,
        R2_BACKUP_BUCKET: {
          put: async (_key, body) => {
            uploadedGzip = new Uint8Array(body);
          },
        },
      });
      expect(backupResult.tables).toBeGreaterThanOrEqual(70);
      expect(uploadedGzip).toBeInstanceOf(Uint8Array);

      // 3. 写入备份文件，刻意将自引用表行序打乱（子行排在父行前）以验证恢复脚本自引用拓扑排序
      tempDir = mkdtempSync(path.join(os.tmpdir(), 'restore-roundtrip-'));
      const backupFile = path.join(tempDir, 'backup.json.gz');
      writeFileSync(backupFile, uploadedGzip);
      const parsedBackup = await readGzipJson(backupFile);
      expect(parsedBackup.data.d1_migrations).toBeUndefined();
      expect(parsedBackup.data.product_image_embeddings.rows[0].vector_int8).toEqual({
        [BLOB_BASE64_MARKER]: Buffer.from(vectorBytes).toString('base64'),
      });
      parsedBackup.data.folders.rows.reverse();
      parsedBackup.data.categories.rows.reverse();
      parsedBackup.data.spaces.rows.reverse();
      writeFileSync(backupFile, gzipSync(Buffer.from(JSON.stringify(parsedBackup))));

      // 在目标库先建一个旧表以验证 --clear-first 清空 + init-database.sql 重建闭环
      targetDb.exec(readFileSync(DEFAULT_INIT_SQL_PATH, 'utf8'));

      // 4. 用真实 targetDb 执行 restore.js 全流程
      const execFileSyncImpl = vi.fn((bin, argv) => {
        expect(bin).toBe('pnpm');
        const fileFlagIdx = argv.indexOf('--file');
        expect(fileFlagIdx).toBeGreaterThan(-1);
        const sqlFilePath = argv[fileFlagIdx + 1];
        const sqlText = readFileSync(sqlFilePath, 'utf8');
        targetDb.exec(sqlText);
        return 'ok';
      });

      const exitCode = await runRestoreCli({
        args: [backupFile, '--database', 'kk-life-db', '--clear-first'],
        execFileSyncImpl,
        pnpmBin: 'pnpm',
        printLine: vi.fn(),
        logImpl: vi.fn(),
      });

      expect(exitCode).toBe(0);

      // 5. 逐项核验外键完整性、BLOB 字节级一致、自引用层次、多表记录与 4 张 FTS5 搜索
      expect(targetDb.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(targetDb.prepare('SELECT value, updatedAt FROM SystemSettings WHERE key = ?').get(visibilityKey))
        .toEqual({ value: 'exact_quantity', updatedAt: nowMs });
      expect(targetDb.prepare("SELECT name, sort_order FROM categories WHERE id = 'cat_tableware'").get())
        .toEqual({ name: '店铺餐具', sort_order: 999 });
      expect(targetDb.prepare("SELECT 1 FROM categories WHERE id = 'cat_tw_tray'").get()).toBeUndefined();
      expect(targetDb.prepare("SELECT name FROM folders WHERE id = 'root'").get().name).toBe('店铺目录');
      expect(targetDb.prepare("SELECT updated_at FROM order_summary_projection WHERE order_id = 'ord-1'").get().updated_at).toBe(456);
      expect(targetDb.prepare('SELECT created_at FROM webhook_event_subscriptions').get().created_at).toBe(123);
      // 延后创建的触发器在恢复完成后仍须正常工作。
      targetDb.exec(`UPDATE webhooks SET events = '["order.updated"]' WHERE id = 'w1'`);
      expect(targetDb.prepare('SELECT event_type FROM webhook_event_subscriptions').all()).toEqual([
        { event_type: 'order.updated' },
      ]);

      const restoredEmbedding = targetDb
        .prepare('SELECT vector_int8 FROM product_image_embeddings WHERE file_id = ?')
        .get('file-1');
      expect(Buffer.from(restoredEmbedding.vector_int8)).toEqual(Buffer.from(vectorBytes));

      expect(targetDb.prepare('SELECT parent_id FROM folders WHERE id = ?').get('folder-child')).toEqual({
        parent_id: 'folder-parent',
      });
      expect(targetDb.prepare('SELECT parent_id FROM categories WHERE id = ?').get('cat-child')).toEqual({
        parent_id: 'cat-parent',
      });
      expect(targetDb.prepare('SELECT parent_id FROM spaces WHERE id = ?').get('space-child')).toEqual({
        parent_id: 'space-parent',
      });
      expect(targetDb.prepare('SELECT ordered_qty FROM order_lines WHERE id = ?').get('ol-1')).toEqual({
        ordered_qty: 2,
      });

      // FTS5 4 张虚表均可检索
      expect(
        targetDb.prepare(`SELECT COUNT(*) AS n FROM files_fts WHERE files_fts MATCH 'alexandre'`).get().n
      ).toBe(1);
      expect(
        targetDb.prepare(`SELECT COUNT(*) AS n FROM customers_fts WHERE customers_fts MATCH 'Alice'`).get().n
      ).toBe(1);
      expect(
        targetDb.prepare(`SELECT COUNT(*) AS n FROM products_fts WHERE products_fts MATCH 'Porcelain'`).get().n
      ).toBe(1);
      expect(
        targetDb.prepare(`SELECT COUNT(*) AS n FROM orders_fts WHERE orders_fts MATCH 'SO'`).get().n
      ).toBe(1);
    } finally {
      sourceD1.close();
      targetDb.close();
    }
  });
});
