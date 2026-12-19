import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { FOLDER_PATHS_CTE, resolveFolderPathsByIds } from '../trash-paths-cte.js';

function createFoldersDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE folders (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      name TEXT NOT NULL,
      is_deleted INTEGER DEFAULT 0,
      deleted_at INTEGER
    );
    CREATE TABLE files (
      id TEXT PRIMARY KEY,
      folder_id TEXT,
      name TEXT NOT NULL,
      is_deleted INTEGER DEFAULT 0,
      deleted_at INTEGER
    );
    INSERT INTO folders (id, parent_id, name, is_deleted) VALUES
      ('root', NULL, '根目录', 0),
      ('sys_root', NULL, '_System', 0),
      ('sys_products', 'sys_root', 'Products', 0),
      ('f1', 'root', 'Albums', 0),
      ('f2', 'f1', 'Summer', 1),
      ('f3', 'f2', 'Beach', 1);
    INSERT INTO files (id, folder_id, name, is_deleted, deleted_at) VALUES
      ('file-root', 'root', 'top.jpg', 1, 100),
      ('file-1', 'f1', 'a.jpg', 1, 200),
      ('file-2', 'f2', 'b.jpg', 1, 300),
      ('file-sys', 'sys_products', 'p.jpg', 1, 400);
  `);
  return db;
}

describe('FOLDER_PATHS_CTE', () => {
  it('excludes root seed row from CTE so trash queries never return duplicated rows', () => {
    const db = createFoldersDb();

    const trashedFiles = db
      .prepare(
        `
        ${FOLDER_PATHS_CTE}
        SELECT f.id,
          CASE
            WHEN f.folder_id = 'root' OR f.folder_id IS NULL THEN '/'
            ELSE COALESCE('/' || fp.path, '/')
          END AS original_path
        FROM files f
        LEFT JOIN folder_paths fp ON f.folder_id = fp.id
        WHERE f.is_deleted = 1
        ORDER BY f.id ASC
      `
      )
      .all()
      .map((row) => ({ id: row.id, original_path: row.original_path }));

    expect(trashedFiles).toEqual([
      { id: 'file-1', original_path: '/Albums' },
      { id: 'file-2', original_path: '/Albums/Summer' },
      { id: 'file-root', original_path: '/' },
      { id: 'file-sys', original_path: '/_System/Products' },
    ]);

    const trashedFolders = db
      .prepare(
        `
        ${FOLDER_PATHS_CTE}
        SELECT f.id,
          CASE
            WHEN f.parent_id = 'root' OR f.parent_id IS NULL THEN '/'
            ELSE COALESCE('/' || fp.path, '/')
          END AS original_path
        FROM folders f
        LEFT JOIN folder_paths fp ON f.parent_id = fp.id
        WHERE f.is_deleted = 1
        ORDER BY f.id ASC
      `
      )
      .all()
      .map((row) => ({ id: row.id, original_path: row.original_path }));

    expect(trashedFolders).toEqual([
      { id: 'f2', original_path: '/Albums' },
      { id: 'f3', original_path: '/Albums/Summer' },
    ]);

    db.close();
  });

  it('caps recursion depth at 64 to guard against deep chains or malformed cycles', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE folders (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        name TEXT NOT NULL
      );
      INSERT INTO folders (id, parent_id, name) VALUES ('root', NULL, '根目录');
    `);
    let parentId = 'root';
    for (let i = 1; i <= 80; i += 1) {
      const id = `n${i}`;
      db.prepare('INSERT INTO folders (id, parent_id, name) VALUES (?, ?, ?)').run(
        id,
        parentId,
        `L${i}`
      );
      parentId = id;
    }

    const rows = db.prepare(`${FOLDER_PATHS_CTE} SELECT id, depth FROM folder_paths`).all();
    expect(rows).toHaveLength(64);
    expect(Math.max(...rows.map((r) => Number(r.depth)))).toBe(64);
    db.close();
  });

  it('resolveFolderPathsByIds resolves nested paths, root, missing parent, and cycles safely', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE folders (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        name TEXT NOT NULL
      );
      INSERT INTO folders (id, parent_id, name) VALUES
        ('root', NULL, '根目录'),
        ('a', 'root', 'Albums'),
        ('b', 'a', '2026'),
        ('orphan', 'missing-parent', 'Orphan'),
        ('c1', 'c2', 'Loop1'),
        ('c2', 'c1', 'Loop2');
    `);
    const fakeD1 = {
      prepare(sql) {
        let params = [];
        return {
          bind(...args) {
            params = args;
            return this;
          },
          async all() {
            return { results: sqlite.prepare(sql).all(...params) };
          },
        };
      },
    };

    const map = await resolveFolderPathsByIds(fakeD1, ['b', 'root', null, 'orphan', 'c1']);
    expect(map.get('b')).toBe('/Albums/2026');
    expect(map.get('orphan')).toBe('/Orphan');
    expect(map.has('root')).toBe(false);
    expect(typeof map.get('c1')).toBe('string');
    expect(map.get('c1').startsWith('/')).toBe(true);
    sqlite.close();
  });
});
