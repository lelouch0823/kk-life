import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  repoFindAll: vi.fn(),
  repoFindById: vi.fn(),
  repoGetTree: vi.fn(),
  repoGetProductCounts: vi.fn(),
  repoCreate: vi.fn(),
  repoUpdate: vi.fn(),
  repoDelete: vi.fn(),
  scheduleCacheScopeInvalidation: vi.fn(),
}));

vi.mock('../../../../../repositories/CategoryRepository.js', () => ({
  CategoryRepository: vi.fn(() => ({
    findAll: mocks.repoFindAll,
    findById: mocks.repoFindById,
    getTree: mocks.repoGetTree,
    getProductCounts: mocks.repoGetProductCounts,
    create: mocks.repoCreate,
    update: mocks.repoUpdate,
    delete: mocks.repoDelete,
  })),
}));

vi.mock('../../../middleware/auth.js', () => ({
  requirePermission: () => async (_c, next) => next(),
}));

vi.mock('../../../middleware/cache.js', () => ({
  withCache: () => async (_c, next) => await next(),
  scheduleCacheScopeInvalidation: mocks.scheduleCacheScopeInvalidation,
}));

vi.mock('../../../../../_shared/utils.js', async () => {
  const actual = await vi.importActual('../../../../../_shared/utils.js');
  return {
    ...actual,
    generateId: vi.fn(() => 'cat-new'),
    now: vi.fn(() => 1700000000000),
  };
});

import categoriesApp from '../categories.js';

function createApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.route('/api/manage/categories', categoriesApp);
  return app;
}

const ENV = { DB: {} };
const CTX = { waitUntil: vi.fn() };

describe('manage categories routes', () => {
  let app;

  beforeEach(() => {
    vi.clearAllMocks();
    app = createApp();
    mocks.repoFindAll.mockResolvedValue([
      { id: 'cat-1', name: '服装', parent_id: null, sort_order: 0, created_at: 1 },
    ]);
    mocks.repoFindById.mockResolvedValue({
      id: 'cat-1',
      name: '服装',
      parent_id: null,
      sort_order: 0,
      created_at: 1,
    });
    mocks.repoGetTree.mockResolvedValue([{ id: 'cat-1', name: '服装', children: [] }]);
    mocks.repoGetProductCounts.mockResolvedValue(new Map([['cat-1', 5]]));
    mocks.repoCreate.mockResolvedValue({
      id: 'cat-new',
      name: '新品',
      parent_id: null,
      sort_order: 0,
    });
    mocks.repoUpdate.mockResolvedValue(undefined);
    mocks.repoDelete.mockResolvedValue(undefined);
  });

  describe('GET /', () => {
    it('返回分类列表及商品数量', async () => {
      const res = await app.request('/api/manage/categories', undefined, ENV, CTX);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      expect(json.data).toHaveLength(1);
      expect(json.data[0].product_count).toBe(5);
    });

    it('mode=tree 时返回树结构', async () => {
      const res = await app.request('/api/manage/categories?mode=tree', undefined, ENV, CTX);
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      expect(json.data[0].children).toBeDefined();
      expect(mocks.repoGetTree).toHaveBeenCalled();
    });
  });

  describe('POST /', () => {
    it('创建分类成功', async () => {
      const res = await app.request(
        '/api/manage/categories',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: '新品' }),
        },
        ENV,
        CTX
      );
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      expect(json.data.id).toBe('cat-new');
      expect(mocks.repoCreate).toHaveBeenCalledWith(
        expect.objectContaining({ name: '新品', id: 'cat-new' })
      );
      expect(mocks.scheduleCacheScopeInvalidation).toHaveBeenCalledWith(expect.anything(), [
        'http://localhost/api/manage/categories',
        'api:manage:categories',
        'api:sales:products',
      ]);
    });

    it('父分类不存在时返回 404', async () => {
      mocks.repoFindById.mockResolvedValueOnce(null);

      const res = await app.request(
        '/api/manage/categories',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: '子分类', parent_id: 'nonexistent' }),
        },
        ENV,
        CTX
      );

      expect(res.status).toBe(404);
    });

    it('缺少 name 时返回 400', async () => {
      const res = await app.request(
        '/api/manage/categories',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
        ENV,
        CTX
      );

      expect(res.status).toBe(400);
    });
  });

  describe('PATCH /:id', () => {
    it('更新分类成功', async () => {
      mocks.repoFindById
        .mockResolvedValueOnce({ id: 'cat-1', name: '服装' })
        .mockResolvedValueOnce({ id: 'cat-1', name: '服饰' });

      const res = await app.request(
        '/api/manage/categories/cat-1',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: '服饰' }),
        },
        ENV,
        CTX
      );
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      expect(mocks.repoUpdate).toHaveBeenCalledWith(
        'cat-1',
        expect.objectContaining({ name: '服饰' })
      );
    });

    it('分类不存在时返回 404', async () => {
      mocks.repoFindById.mockResolvedValueOnce(null);

      const res = await app.request(
        '/api/manage/categories/nonexistent',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: '新名' }),
        },
        ENV,
        CTX
      );

      expect(res.status).toBe(404);
    });
  });

  describe('DELETE /:id', () => {
    it('删除分类成功', async () => {
      const res = await app.request(
        '/api/manage/categories/cat-1',
        {
          method: 'DELETE',
        },
        ENV,
        CTX
      );
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      expect(mocks.repoDelete).toHaveBeenCalledWith('cat-1');
    });

    it('分类不存在时返回 404', async () => {
      mocks.repoFindById.mockResolvedValueOnce(null);

      const res = await app.request(
        '/api/manage/categories/nonexistent',
        {
          method: 'DELETE',
        },
        ENV,
        CTX
      );

      expect(res.status).toBe(404);
    });
  });

  describe('CategoryRepository real SQLite behaviors (chunking, cycle guard, tree deduplicated counts)', () => {
    it('chunks >100 setProducts statements, blocks ancestor cycles, and deduplicates dual-mounted products in getTreeWithCounts', async () => {
      const { CategoryRepository: RealCategoryRepository } = await vi.importActual(
        '../../../../../repositories/CategoryRepository.js'
      );
      const { DatabaseSync } = await import('node:sqlite');
      const sqlite = new DatabaseSync(':memory:');
      sqlite.exec(`
        CREATE TABLE categories (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          parent_id TEXT,
          sort_order INTEGER DEFAULT 0,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE products (
          id TEXT PRIMARY KEY,
          category TEXT
        );
        CREATE TABLE product_categories (
          product_id TEXT NOT NULL,
          category_id TEXT NOT NULL,
          PRIMARY KEY (product_id, category_id)
        );
      `);

      const batchSizes = [];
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
              const r = sqlite.prepare(sql).run(...stmt.params);
              return { meta: { changes: Number(r.changes || 0) } };
            },
          };
          return stmt;
        },
        async batch(statements = []) {
          batchSizes.push(statements.length);
          sqlite.exec('BEGIN IMMEDIATE');
          try {
            for (const s of statements) {
              sqlite.prepare(s.sql).run(...s.params);
            }
            sqlite.exec('COMMIT');
          } catch (err) {
            sqlite.exec('ROLLBACK');
            throw err;
          }
          return statements.map(() => ({ meta: { changes: 1 } }));
        },
      };

      const realRepo = new RealCategoryRepository(db);
      await realRepo.create({ id: 'cat-root', name: '餐瓷大类', parentId: null, sortOrder: 10, createdAt: 1 });
      await realRepo.create({ id: 'cat-c1', name: '平盘', parentId: 'cat-root', sortOrder: 110, createdAt: 1 });
      await realRepo.create({ id: 'cat-c2', name: '托盘', parentId: 'cat-root', sortOrder: 120, createdAt: 1 });

      // 1. 祖先环拦截：cat-root -> cat-c1 -> cat-root 必须拒绝
      await expect(realRepo.update('cat-root', { parentId: 'cat-c1' })).rejects.toThrow(
        /不能将分类设为自身子孙节点的子分类/
      );

      // 2. >100 商品关联按 <=80 分块写入，绝不突破 D1 100 语句硬上限
      const manyIds = Array.from({ length: 175 }, (_, i) => `p-${i + 1}`);
      await realRepo.setProducts('cat-c1', manyIds);
      expect(batchSizes).toEqual([80, 80, 15]);

      // 3. p-1 同时双挂在 cat-c1 与 cat-c2 下，父大类 cat-root 的 product_count 必须按并集去重 (=175 而非 176)
      await realRepo.setProducts('cat-c2', ['p-1']);
      const tree = await realRepo.getTreeWithCounts();
      expect(tree).toHaveLength(1);
      expect(tree[0].id).toBe('cat-root');
      expect(tree[0].product_count).toBe(175);
      sqlite.close();
    });
  });
});
