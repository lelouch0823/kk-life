// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  getStorageProvider: vi.fn(),
  scheduleAuditEvent: vi.fn(),
  publishDomainEventsAndPoll: vi.fn(async () => []),
  invalidateCache: vi.fn(async () => {}),
}));

vi.mock('../../../middleware/auth.js', () => ({
  requirePermission: () => async (_c, next) => {
    await next();
  },
}));

vi.mock('../../../middleware/cache.js', () => ({
  withCache: () => async (_c, next) => {
    await next();
  },
  invalidateCache: mocks.invalidateCache,
}));

vi.mock('../../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../../_shared/audit-helpers.js');
  return {
    ...actual,
    scheduleAuditEvent: mocks.scheduleAuditEvent,
  };
});

vi.mock('../../../_shared/domain-outbox.js', () => ({
  publishDomainEventsAndPoll: mocks.publishDomainEventsAndPoll,
}));

vi.mock('../../../../../storage/index.js', () => ({
  getStorageProvider: mocks.getStorageProvider,
}));

import trashApp from '../trash.js';

/**
 * 基于真实 SQLite（开启 PRAGMA foreign_keys = ON）构建 D1 适配器，
 * 用于验证回收站并发永久删除 CAS 认领、并发 restore 防护与外键级联下的镜像清理。
 */
function createSqliteD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec(`
    CREATE TABLE folders (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      share_token TEXT UNIQUE,
      is_public INTEGER DEFAULT 0,
      password TEXT,
      share_expires_at INTEGER,
      created_by TEXT,
      is_system INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      is_deleted INTEGER DEFAULT 0,
      deleted_at INTEGER,
      FOREIGN KEY (parent_id) REFERENCES folders(id) ON DELETE CASCADE
    );
    CREATE TABLE files (
      id TEXT PRIMARY KEY,
      folder_id TEXT,
      name TEXT NOT NULL,
      original_name TEXT,
      size INTEGER DEFAULT 0,
      mime_type TEXT,
      storage_key TEXT NOT NULL,
      content_hash TEXT,
      original_hash TEXT,
      is_public INTEGER DEFAULT 0,
      status TEXT DEFAULT 'active',
      created_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER,
      is_deleted INTEGER DEFAULT 0,
      deleted_at INTEGER,
      FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE
    );
    CREATE TABLE blobs (
      content_hash TEXT PRIMARY KEY,
      size INTEGER NOT NULL,
      mime_type TEXT,
      ref_count INTEGER DEFAULT 1,
      created_at INTEGER NOT NULL,
      gc_eligible_at INTEGER,
      storage_key TEXT,
      gc_state TEXT NOT NULL DEFAULT 'active',
      gc_lease_until INTEGER,
      gc_token TEXT
    );
    CREATE TABLE storage_mirrors (
      file_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_file_id TEXT,
      status TEXT DEFAULT 'synced',
      error TEXT,
      synced_at INTEGER,
      PRIMARY KEY (file_id, provider),
      FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE
    );
    INSERT INTO folders (id, parent_id, name, created_at, updated_at, is_deleted)
    VALUES ('root', NULL, 'Root', 1000, 1000, 0);
  `);

  function runStatement(sql, params, mode) {
    const stmt = sqlite.prepare(sql);
    const trimmed = sql.trim().toUpperCase();
    const returnsRows =
      mode === 'all' ||
      mode === 'first' ||
      trimmed.startsWith('SELECT') ||
      trimmed.includes('RETURNING');

    if (mode === 'first') {
      return stmt.get(...params) || null;
    }
    if (returnsRows) {
      const results = stmt.all(...params).map((row) => ({ ...row }));
      return { success: true, results, meta: { changes: results.length } };
    }
    const info = stmt.run(...params);
    return { success: true, results: [], meta: { changes: Number(info.changes || 0) } };
  }

  function makePrepared(sql, params = []) {
    return {
      sql,
      params,
      bind(...nextParams) {
        return makePrepared(sql, nextParams);
      },
      async all() {
        return runStatement(sql, params, 'all');
      },
      async first() {
        return runStatement(sql, params, 'first');
      },
      async run() {
        return runStatement(sql, params, 'run');
      },
    };
  }

  return {
    sqlite,
    prepare(sql) {
      return makePrepared(sql);
    },
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const stmt of statements) {
          results.push(runStatement(stmt.sql, stmt.params, 'batch'));
        }
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

function createFakeR2(initialKeys = []) {
  const objects = new Set(initialKeys);
  return {
    objects,
    delete: vi.fn(async (key) => {
      objects.delete(key);
    }),
  };
}

function createApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.route('/api/manage/trash', trashApp);
  return app;
}

describe('trash permanent delete CAS concurrency & restore safety (real SQLite)', () => {
  let db;
  let r2;
  let env;
  let executionCtx;

  beforeEach(() => {
    vi.clearAllMocks();
    db = createSqliteD1();
    r2 = createFakeR2();
    env = { DB: db, R2_BUCKET: r2 };
    executionCtx = { waitUntil: vi.fn() };
    mocks.getStorageProvider.mockReturnValue(null);
  });

  it('decrements shared CAS blob ref_count only once under dual concurrent file permanent deletes', async () => {
    const hash = 'a'.repeat(64);
    r2.objects.add(hash);
    db.sqlite
      .prepare(
        'INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at) VALUES (?, 123, ?, 2, 1000)'
      )
      .run(hash, 'image/png');
    db.sqlite
      .prepare(
        'INSERT INTO files (id, folder_id, name, storage_key, content_hash, created_at, is_deleted, deleted_at) VALUES (?, ?, ?, ?, ?, 1000, ?, ?)'
      )
      .run('file-active', 'root', 'live.png', hash, hash, 0, null);
    db.sqlite
      .prepare(
        'INSERT INTO files (id, folder_id, name, storage_key, content_hash, created_at, is_deleted, deleted_at) VALUES (?, ?, ?, ?, ?, 1000, ?, ?)'
      )
      .run('file-trashed', 'root', 'trash.png', hash, hash, 1, 2000);

    const app = createApp();
    const makeDeleteReq = () =>
      app.request(
        'http://localhost/api/manage/trash/delete',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fileIds: ['file-trashed'], folderIds: [] }),
        },
        env,
        executionCtx
      );

    // 模拟双并发删除同一个共享 blob 的回收站文件
    const [res1, res2] = await Promise.all([makeDeleteReq(), makeDeleteReq()]);

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);

    // 回收站文件已删除，活跃文件完好
    expect(db.sqlite.prepare('SELECT id FROM files WHERE id = ?').get('file-trashed')).toBeUndefined();
    expect(db.sqlite.prepare('SELECT id FROM files WHERE id = ?').get('file-active')).toEqual({
      id: 'file-active',
    });

    // 共享 CAS blob 仅被实删胜出者扣减一次（2 -> 1），不归零、不删 R2
    const blobRow = db.sqlite
      .prepare('SELECT ref_count FROM blobs WHERE content_hash = ?')
      .get(hash);
    expect(blobRow?.ref_count).toBe(1);
    expect(r2.delete).not.toHaveBeenCalled();
    expect(r2.objects.has(hash)).toBe(true);
  });

  it('never deletes a file that was concurrently restored before permanent delete executes', async () => {
    const hash = 'b'.repeat(64);
    r2.objects.add(hash);
    const s3DeleteFile = vi.fn(async () => true);
    mocks.getStorageProvider.mockImplementation((_env, name) =>
      name === 's3' ? { name: 's3', deleteFile: s3DeleteFile } : null
    );

    db.sqlite
      .prepare(
        'INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at) VALUES (?, 256, ?, 1, 1000)'
      )
      .run(hash, 'image/png');
    db.sqlite
      .prepare(
        'INSERT INTO files (id, folder_id, name, storage_key, content_hash, created_at, is_deleted, deleted_at) VALUES (?, ?, ?, ?, ?, 1000, 1, 2000)'
      )
      .run('file-race', 'root', 'important.png', hash, hash);
    db.sqlite
      .prepare('INSERT INTO storage_mirrors VALUES (?, ?, ?, ?, NULL, 1000)')
      .run('file-race', 's3', 's3-keep-me', 'synced');

    const app = createApp();

    // 模拟并发 restore 先将文件恢复为活跃态，紧接着 delete 请求抵达
    const restoreRes = await app.request(
      'http://localhost/api/manage/trash/restore',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileIds: ['file-race'], folderIds: [] }),
      },
      env,
      executionCtx
    );
    expect(restoreRes.status).toBe(200);

    const deleteRes = await app.request(
      'http://localhost/api/manage/trash/delete',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileIds: ['file-race'], folderIds: [] }),
      },
      env,
      executionCtx
    );
    expect(deleteRes.status).toBe(200);

    // 刚还原的文件、blob 引用、R2 对象和镜像全部完好
    const fileRow = db.sqlite
      .prepare('SELECT id, is_deleted, deleted_at FROM files WHERE id = ?')
      .get('file-race');
    expect(fileRow).toEqual({ id: 'file-race', is_deleted: 0, deleted_at: null });
    expect(
      db.sqlite.prepare('SELECT ref_count FROM blobs WHERE content_hash = ?').get(hash)?.ref_count
    ).toBe(1);
    expect(r2.delete).not.toHaveBeenCalled();
    expect(r2.objects.has(hash)).toBe(true);
    expect(s3DeleteFile).not.toHaveBeenCalled();
    expect(
      db.sqlite.prepare('SELECT provider_file_id FROM storage_mirrors WHERE file_id = ?').all('file-race')
    ).toHaveLength(1);
  });

  it('claims trashed folder tree files atomically under concurrent delete and protects restored folders', async () => {
    const hash = 'c'.repeat(64);
    r2.objects.add(hash);
    db.sqlite
      .prepare(
        'INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at) VALUES (?, 512, ?, 3, 1000)'
      )
      .run(hash, 'image/jpeg');

    db.sqlite
      .prepare(
        'INSERT INTO folders (id, parent_id, name, created_at, updated_at, is_deleted, deleted_at) VALUES (?, ?, ?, 1000, 1000, ?, ?)'
      )
      .run('folder-live', 'root', 'Live', 0, null);
    db.sqlite
      .prepare(
        'INSERT INTO folders (id, parent_id, name, created_at, updated_at, is_deleted, deleted_at) VALUES (?, ?, ?, 1000, 1000, ?, ?)'
      )
      .run('folder-trash', 'root', 'TrashParent', 1, 2000);
    db.sqlite
      .prepare(
        'INSERT INTO folders (id, parent_id, name, created_at, updated_at, is_deleted, deleted_at) VALUES (?, ?, ?, 1000, 1000, ?, ?)'
      )
      .run('folder-sub', 'folder-trash', 'Child', 1, 2000);

    // 活跃目录 1 份引用 + 回收站目录树内 2 份引用 = ref_count 3
    db.sqlite
      .prepare(
        'INSERT INTO files (id, folder_id, name, storage_key, content_hash, created_at, is_deleted, deleted_at) VALUES (?, ?, ?, ?, ?, 1000, ?, ?)'
      )
      .run('f-live', 'folder-live', 'live.jpg', hash, hash, 0, null);
    db.sqlite
      .prepare(
        'INSERT INTO files (id, folder_id, name, storage_key, content_hash, created_at, is_deleted, deleted_at) VALUES (?, ?, ?, ?, ?, 1000, ?, ?)'
      )
      .run('f-parent', 'folder-trash', 'p.jpg', hash, hash, 1, 2000);
    db.sqlite
      .prepare(
        'INSERT INTO files (id, folder_id, name, storage_key, content_hash, created_at, is_deleted, deleted_at) VALUES (?, ?, ?, ?, ?, 1000, ?, ?)'
      )
      .run('f-child', 'folder-sub', 'c.jpg', hash, hash, 1, 1900);

    const app = createApp();
    const makeFolderDelete = () =>
      app.request(
        'http://localhost/api/manage/trash/delete',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fileIds: [], folderIds: ['folder-trash'] }),
        },
        env,
        executionCtx
      );

    // 双并发递归永久删除同一回收站文件夹
    const [res1, res2] = await Promise.all([makeFolderDelete(), makeFolderDelete()]);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);

    // 回收站子树已清空，活跃目录及共享 R2 完好
    expect(db.sqlite.prepare('SELECT id FROM folders WHERE id = ?').get('folder-trash')).toBeUndefined();
    expect(db.sqlite.prepare('SELECT id FROM folders WHERE id = ?').get('folder-sub')).toBeUndefined();
    expect(db.sqlite.prepare('SELECT id FROM files WHERE id = ?').get('f-live')).toEqual({
      id: 'f-live',
    });
    expect(
      db.sqlite.prepare('SELECT ref_count FROM blobs WHERE content_hash = ?').get(hash)?.ref_count
    ).toBe(1);
    expect(r2.delete).not.toHaveBeenCalled();
    expect(r2.objects.has(hash)).toBe(true);

    // 尝试删除活跃文件夹 folder-live 必须零副作用
    const activeRes = await app.request(
      'http://localhost/api/manage/trash/delete',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileIds: [], folderIds: ['folder-live'] }),
      },
      env,
      executionCtx
    );
    expect(activeRes.status).toBe(200);
    expect(db.sqlite.prepare('SELECT id FROM folders WHERE id = ?').get('folder-live')).toEqual({
      id: 'folder-live',
    });
    expect(db.sqlite.prepare('SELECT id FROM files WHERE id = ?').get('f-live')).toEqual({
      id: 'f-live',
    });
    expect(
      db.sqlite.prepare('SELECT ref_count FROM blobs WHERE content_hash = ?').get(hash)?.ref_count
    ).toBe(1);
  });

  it('purges remote storage mirrors via provider.deleteFile even with FK ON DELETE CASCADE enabled', async () => {
    const hash1 = 'd'.repeat(64);
    const hash2 = 'e'.repeat(64);
    r2.objects.add(hash1);
    r2.objects.add(hash2);
    const s3DeleteFile = vi.fn(async () => true);
    mocks.getStorageProvider.mockImplementation((_env, name) =>
      name === 's3' ? { name: 's3', deleteFile: s3DeleteFile } : null
    );

    db.sqlite
      .prepare(
        'INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at) VALUES (?, 100, ?, 1, 1000)'
      )
      .run(hash1, 'image/png');
    db.sqlite
      .prepare(
        'INSERT INTO blobs (content_hash, size, mime_type, ref_count, created_at) VALUES (?, 200, ?, 1, 1000)'
      )
      .run(hash2, 'image/png');
    db.sqlite
      .prepare(
        'INSERT INTO folders (id, parent_id, name, created_at, updated_at, is_deleted, deleted_at) VALUES (?, ?, ?, 1000, 1000, 1, 2000)'
      )
      .run('folder-mirrored', 'root', 'MirroredFolder');
    db.sqlite
      .prepare(
        'INSERT INTO files (id, folder_id, name, storage_key, content_hash, created_at, is_deleted, deleted_at) VALUES (?, ?, ?, ?, ?, 1000, 1, 2000)'
      )
      .run('file-mirrored', 'root', 'm1.png', hash1, hash1);
    db.sqlite
      .prepare(
        'INSERT INTO files (id, folder_id, name, storage_key, content_hash, created_at, is_deleted, deleted_at) VALUES (?, ?, ?, ?, ?, 1000, 1, 2000)'
      )
      .run('folder-file-mirrored', 'folder-mirrored', 'm2.png', hash2, hash2);
    db.sqlite
      .prepare('INSERT INTO storage_mirrors VALUES (?, ?, ?, ?, NULL, 1000)')
      .run('file-mirrored', 's3', 's3-obj-file', 'synced');
    db.sqlite
      .prepare('INSERT INTO storage_mirrors VALUES (?, ?, ?, ?, NULL, 1000)')
      .run('folder-file-mirrored', 's3', 's3-obj-folder-file', 'synced');

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/trash/empty',
      { method: 'DELETE' },
      env,
      executionCtx
    );

    expect(res.status).toBe(200);
    expect(s3DeleteFile).toHaveBeenCalledTimes(2);
    expect(s3DeleteFile).toHaveBeenCalledWith('s3-obj-file');
    expect(s3DeleteFile).toHaveBeenCalledWith('s3-obj-folder-file');
    // P1-17 CAS 延迟 GC 契约：归零 CAS blob 仅标记 gc_eligible_at，不内联删除 R2 对象，由 cron 宽限期后统一回收
    expect(r2.delete).not.toHaveBeenCalled();
    const blob1 = db.sqlite
      .prepare('SELECT ref_count, gc_eligible_at FROM blobs WHERE content_hash = ?')
      .get(hash1);
    const blob2 = db.sqlite
      .prepare('SELECT ref_count, gc_eligible_at FROM blobs WHERE content_hash = ?')
      .get(hash2);
    expect(blob1?.ref_count).toBe(0);
    expect(blob1?.gc_eligible_at).toEqual(expect.any(Number));
    expect(blob2?.ref_count).toBe(0);
    expect(blob2?.gc_eligible_at).toEqual(expect.any(Number));
    expect(db.sqlite.prepare('SELECT * FROM storage_mirrors').all()).toEqual([]);
  });
});
