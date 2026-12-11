import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearFtsCache } from '../../api/utils/fts.js';
import { SearchRepository } from '../SearchRepository.js';

describe('SearchRepository', () => {
  beforeEach(() => {
    clearFtsCache();
  });

  it('excludes archived orders from FTS order search', async () => {
    const ftsCheckStmt = {
      bind: vi.fn(() => ftsCheckStmt),
      first: vi.fn(async () => ({ name: 'orders_fts' })),
    };
    const searchStmt = {
      bind: vi.fn(() => searchStmt),
      all: vi.fn(async () => ({ results: [] })),
    };
    const db = {
      prepare: vi.fn().mockReturnValueOnce(ftsCheckStmt).mockReturnValueOnce(searchStmt),
    };

    await new SearchRepository(db).searchOrders('SO-1');

    expect(db.prepare.mock.calls[1][0]).toContain('o.archived_at IS NULL');
  });

  it('excludes archived orders from fallback LIKE order search', async () => {
    const ftsCheckStmt = {
      bind: vi.fn(() => ftsCheckStmt),
      first: vi.fn(async () => null),
    };
    const searchStmt = {
      bind: vi.fn(() => searchStmt),
      all: vi.fn(async () => ({ results: [] })),
    };
    const db = {
      prepare: vi.fn().mockReturnValueOnce(ftsCheckStmt).mockReturnValueOnce(searchStmt),
    };

    await new SearchRepository(db).searchOrders('SO-1');

    expect(db.prepare.mock.calls[1][0]).toContain('o.archived_at IS NULL');
  });

  it('recalls CJK non-prefix substrings (e.g. 迷宫 -> 小号迷宫碟) in searchProducts even when products_fts is active', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE products (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        spu TEXT,
        brand TEXT,
        series TEXT,
        description TEXT DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE products_fts USING fts5(
        name, spu, description, series,
        content='products', content_rowid='rowid'
      );
      INSERT INTO products (id, name, spu, brand, series, created_at) VALUES
        ('m1', '迷宫碟', 'ASCMZ1', 'ADV', 'Labyrinthe', 1),
        ('m2', '小号迷宫碟', 'ASCMZ2', 'ADV', 'Labyrinthe', 2);
      INSERT INTO products_fts(products_fts) VALUES('rebuild');
    `);
    const db = {
      prepare(sql) {
        const stmt = {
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
        };
        return stmt;
      },
    };

    const hits = await new SearchRepository(db).searchProducts('迷宫', { limit: 10 });
    expect(hits.map((row) => row.id).sort()).toEqual(['m1', 'm2']);
    sqlite.close();
  });
});
