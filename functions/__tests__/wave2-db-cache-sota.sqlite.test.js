// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  bumpCacheGeneration,
  CACHE_SCOPE_SET,
  CACHE_SCOPES,
  getCacheGeneration,
  getCacheGenerationWithMeta,
  resetCacheGenerationMemo,
  scopeFromUrl,
} from '../lib/hono/_shared/cache-generation.js';
import {
  createCacheRequest,
  getActorDigest,
  withCache,
} from '../lib/hono/middleware/cache.js';
import {
  createDbScopedMemoryCache,
  createVersionedKvCache,
} from '../lib/cache/kv-cache.js';
import { AIConfigManager, invalidateAIConfigCache } from '../ai/config-manager.js';
import { scheduleCategoryCacheInvalidation } from '../services/_shared/cache-invalidation.js';
import {
  getSnapshotImageRefs,
  resetSalesCatalogSnapshotCache,
  SalesCatalogSnapshotService,
} from '../services/SalesCatalogSnapshotService.js';
import {
  buildTier3SpaceAuthSql,
  handleFileDeliveryRequest,
} from '../services/FileDeliveryService.js';
import {
  fileRateLimitMiddleware,
  resetFileRateLimitState,
} from '../file/_middleware.js';
import { ProductProjectionRepository } from '../repositories/ProductProjectionRepository.js';
import { SearchRepository } from '../repositories/SearchRepository.js';
import { SpaceRepository } from '../repositories/SpaceRepository.js';
import { FolderLifecycleService } from '../services/FolderLifecycleService.js';
import { FolderRepository } from '../repositories/FolderRepository.js';
import { DomainOutboxDispatchService } from '../services/DomainOutboxDispatchService.js';
import { VisualSearchService } from '../services/visual-search/VisualSearchService.js';
import {
  clearSchemaProbeCache,
  hasColumns,
  hasTable,
} from '../lib/db/schema-probe.js';
import { generateJWT } from '../api/utils/auth.js';

const ROOT = process.cwd();
const MIGRATIONS_DIR = path.resolve(ROOT, 'migrations');
const TEST_JWT_SECRET = 'wave2-db-cache-sota-test-secret-0123456789abcdef';

function buildMigratedDatabase() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    try {
      sqlite.exec(sql);
    } catch (error) {
      throw new Error(`Migration ${file} failed in SQLite: ${error.message}`);
    }
  }
  return sqlite;
}

function createSqliteD1(sqlite) {
  return {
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
    async batch(statements = []) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const s of statements) {
          if (/^\s*(SELECT|WITH)\b/i.test(s.sql) || /\bRETURNING\b/i.test(s.sql)) {
            const rows = sqlite.prepare(s.sql).all(...s.params);
            results.push({ success: true, results: rows, meta: { changes: rows.length } });
          } else {
            const res = sqlite.prepare(s.sql).run(...s.params);
            results.push({ success: true, meta: { changes: Number(res.changes || 0) } });
          }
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

function explainPlan(sqlite, sql, params = []) {
  return sqlite
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params)
    .map((row) => String(row.detail || ''));
}

function createMockKv() {
  const store = new Map();
  return {
    store,
    get: vi.fn(async (key, type) => {
      const raw = store.get(key);
      if (raw === undefined) return null;
      return type === 'json' ? JSON.parse(raw) : raw;
    }),
    put: vi.fn(async (key, value) => {
      store.set(key, String(value));
    }),
    delete: vi.fn(async (key) => {
      store.delete(key);
    }),
  };
}

describe('Wave 2A SOTA 架构根治验证（DB 索引 / EXPLAIN / 缓存原语 / FileDelivery / CTE）', () => {
  beforeEach(() => {
    resetCacheGenerationMemo();
    resetSalesCatalogSnapshotCache();
    resetFileRateLimitState();
    clearSchemaProbeCache();
  });

  // ─── Task 2 契约测试：全站所有挂载 withCache 的路由 Scope 必已登记在 CACHE_SCOPES ───

  it('[Task 2 Contract] every route mounting withCache(...) across app.js & sales.js resolves to a registered CACHE_SCOPES constant', () => {
    const appSource = fs.readFileSync(
      path.resolve(ROOT, 'functions/lib/hono/app.js'),
      'utf8'
    );
    const salesSource = fs.readFileSync(
      path.resolve(ROOT, 'functions/lib/hono/routes/sales.js'),
      'utf8'
    );

    // 1. 解析 app.js 中的模块导入与 app.route('/api/...', handler) 挂载表
    const importMap = new Map();
    for (const match of appSource.matchAll(/import\s+(\w+)\s+from\s+'([^']+)'/g)) {
      importMap.set(match[1], path.resolve(ROOT, 'functions/lib/hono', match[2]));
    }

    const mountByFile = new Map();
    for (const match of appSource.matchAll(/app\.route\(\s*'(\/api\/[^']+)'\s*,\s*(\w+)\s*\)/g)) {
      const prefix = match[1];
      const varName = match[2];
      const resolvedFile = importMap.get(varName);
      if (resolvedFile) {
        mountByFile.set(resolvedFile, prefix);
      }
    }

    // 2. 解析 sales.js 下的子路由挂载点（含 /api/sales/orders 等受保护子前缀与根挂载的 profile.js）
    const salesImportMap = new Map();
    for (const match of salesSource.matchAll(/import\s+(\w+)\s+from\s+'([^']+)'/g)) {
      salesImportMap.set(match[1], path.resolve(ROOT, 'functions/lib/hono/routes', match[2]));
    }
    const salesSubMountByVar = new Map();
    for (const match of salesSource.matchAll(/(\w+)\.route\(\s*'\/'\s*,\s*(\w+)\s*\)/g)) {
      const hostVar = match[1];
      const routeVar = match[2];
      if (hostVar === 'app') {
        const file = salesImportMap.get(routeVar);
        if (file) mountByFile.set(file, '/api/sales');
      } else {
        salesSubMountByVar.set(hostVar, salesImportMap.get(routeVar));
      }
    }
    for (const match of salesSource.matchAll(/app\.route\(\s*'(\/[^']+)'\s*,\s*(\w+)\s*\)/g)) {
      const subPrefix = match[1];
      const hostVar = match[2];
      const file = salesSubMountByVar.get(hostVar) || salesImportMap.get(hostVar);
      if (file) {
        mountByFile.set(file, `/api/sales${subPrefix}`);
      }
    }

    // 3. 递归扫描 routes/ 下全部使用 withCache( 的生产路由文件，推导真实挂载路径并校验 CACHE_SCOPE_SET
    const routesRoot = path.resolve(ROOT, 'functions/lib/hono/routes');
    const cachedRouteFiles = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '__tests__') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith('.js')) {
          const content = fs.readFileSync(full, 'utf8');
          if (/\bwithCache\s*\(/.test(content)) {
            cachedRouteFiles.push({ full, content });
          }
        }
      }
    };
    walk(routesRoot);
    expect(cachedRouteFiles.length).toBeGreaterThanOrEqual(20);

    const discoveredScopes = new Set();
    for (const { full, content } of cachedRouteFiles) {
      // 解析当前文件所在资源根挂载前缀（子路由文件如 manage/orders/list.js 继承父目录 index.js 的挂载前缀）
      let mountPrefix = mountByFile.get(full);
      if (!mountPrefix) {
        const parentIndex = path.join(path.dirname(full), 'index.js');
        mountPrefix = mountByFile.get(parentIndex);
      }
      expect(mountPrefix, `Missing mount prefix for ${path.relative(ROOT, full)}`).toBeTruthy();

      for (const match of content.matchAll(/\.get\(\s*'([^']*)'[\s\S]{0,160}?withCache\s*\(/g)) {
        const routePath = match[1] || '/';
        const joined = `${mountPrefix}${routePath === '/' ? '' : routePath}`;
        const scope = scopeFromUrl(`https://example.com${joined}`);
        discoveredScopes.add(scope);
        expect(
          CACHE_SCOPE_SET.has(scope),
          `Scope "${scope}" (from ${path.relative(ROOT, full)} -> ${joined}) MUST be registered in CACHE_SCOPES`
        ).toBe(true);
      }
    }

    // 确认新补齐的 7 个活跃 scope 均已纳管且被真实路由命中
    for (const expectedScope of [
      CACHE_SCOPES.MANAGE_DASHBOARD,
      CACHE_SCOPES.MANAGE_ALBUMS,
      CACHE_SCOPES.MANAGE_SHARES,
      CACHE_SCOPES.MANAGE_TRASH,
      CACHE_SCOPES.MANAGE_SALESPERSONS,
      CACHE_SCOPES.SALES_SPACES,
      CACHE_SCOPES.SALES_STATS,
    ]) {
      expect(discoveredScopes.has(expectedScope)).toBe(true);
    }
  });

  // ─── Task 1 & Task 3: Workers-safe 缓存原语 + cache-generation + withCache 加固 ───

  it('[Task 1] createVersionedKvCache & AIConfigManager never share cross-request Promises, enforce epoch invalidation, and never cache transient errors', async () => {
    const kv = createMockKv();
    const waitUntilCalls = [];
    const executionCtx = { waitUntil: vi.fn((p) => waitUntilCalls.push(p)) };

    const versioned = createVersionedKvCache({
      keyPrefix: 'test:snap:v1:g:',
      scopes: [CACHE_SCOPES.MANAGE_PRODUCTS],
      memoryTtlMs: 10_000,
      kvTtlSeconds: 120,
      kvPutLeaseMs: 5_000,
    });

    let buildCount = 0;
    const [a, b] = await Promise.all([
      versioned.get({
        env: { KV: kv },
        executionCtx,
        build: async ({ generation }) => {
          buildCount += 1;
          await new Promise((r) => setTimeout(r, 10));
          return { generation, payload: 'ok' };
        },
      }),
      versioned.get({
        env: { KV: kv },
        executionCtx,
        build: async ({ generation }) => {
          buildCount += 1;
          await new Promise((r) => setTimeout(r, 10));
          return { generation, payload: 'ok' };
        },
      }),
    ]);

    // 并发冷请求各构建各的（不跨请求共享 Promise），数值租约抑止重复 KV 写，仅 1 次 kv.put 经 waitUntil 调度
    expect(buildCount).toBe(2);
    expect(a.payload).toBe('ok');
    expect(b.payload).toBe('ok');
    expect(kv.put).toHaveBeenCalledTimes(1);
    expect(executionCtx.waitUntil).toHaveBeenCalledTimes(1);
    await Promise.all(waitUntilCalls);

    // 后续热命中纯内存，不触发 build
    const c = await versioned.get({
      env: { KV: kv },
      executionCtx,
      build: async () => {
        buildCount += 1;
        return { payload: 'should-not-run' };
      },
    });
    expect(buildCount).toBe(2);
    expect(c.payload).toBe('ok');

    // AIConfigManager: epoch 版本防并发写失效覆盖 + 绝不缓存瞬态错
    const dbObj = { id: 'db-ai-1' };
    const dbCache = createDbScopedMemoryCache({ defaultTtlMs: 30_000 });
    expect(dbCache.get(dbObj).hit).toBe(false);
    const v0 = dbCache.get(dbObj).version;
    dbCache.invalidate(dbObj); // 写入期间发生失效
    expect(dbCache.setIfVersion(dbObj, v0, { AI_MODEL: 'stale' })).toBe(false);
    expect(dbCache.get(dbObj).hit).toBe(false);

    // 验证 AIConfigManager 在标准 DB 路径不共享 inflight Promise 且瞬态错后可立即自愈
    let calls = 0;
    const fakeDb = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          all: vi.fn(async () => {
            calls += 1;
            if (calls === 1) throw new Error('D1_TRANSIENT_FAILURE');
            return { results: [{ key: 'AI_MAX_TOOL_ROUNDS', value: '9' }] };
          }),
        })),
      })),
    };
    const mgr1 = new AIConfigManager(fakeDb, { AI_MAX_TOOL_ROUNDS: '4' });
    expect(await mgr1.get('AI_MAX_TOOL_ROUNDS')).toBe(4); // 瞬态错回退 env，但不缓存失败
    const mgr2 = new AIConfigManager(fakeDb, { AI_MAX_TOOL_ROUNDS: '4' });
    expect(await mgr2.get('AI_MAX_TOOL_ROUNDS')).toBe(9); // 下次立即从 DB 恢复
    invalidateAIConfigCache(fakeDb);
  });

  it('[Task 3] cache-generation distinguishes KV errors (bypass without memo poisoning), uses collision-free tokens & concurrent puts; withCache hardens actorDigest, strips __ca/__cg, and skips Set-Cookie', async () => {
    // 1. KV 瞬态异常绝不写 generationMemo，且返回 bypass: true；恢复后立即命中真实值
    let failKvGet = true;
    const kv = {
      get: vi.fn(async () => {
        if (failKvGet) throw new Error('KV_OUTAGE');
        return 'gen-healthy-99';
      }),
      put: vi.fn(async () => undefined),
    };

    const brokenMeta = await getCacheGenerationWithMeta({ KV: kv }, CACHE_SCOPES.MANAGE_ORDERS);
    expect(brokenMeta).toEqual({ generation: null, bypass: true });
    expect(await getCacheGeneration({ KV: kv }, CACHE_SCOPES.MANAGE_ORDERS)).toBeNull();

    failKvGet = false;
    const recoveredMeta = await getCacheGenerationWithMeta({ KV: kv }, CACHE_SCOPES.MANAGE_ORDERS);
    expect(recoveredMeta).toEqual({ generation: 'gen-healthy-99', bypass: false });

    // 2. 防冻钟碰撞代际号 + Promise.allSettled 并发写
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const activeWrites = [];
    let maxConcurrent = 0;
    const concurrentKv = {
      get: vi.fn(async () => null),
      put: vi.fn(async (key) => {
        activeWrites.push(key);
        maxConcurrent = Math.max(maxConcurrent, activeWrites.length);
        await new Promise((r) => setTimeout(r, 10));
        activeWrites.splice(activeWrites.indexOf(key), 1);
      }),
    };
    const gen1 = await bumpCacheGeneration(
      { KV: concurrentKv },
      [CACHE_SCOPES.MANAGE_PRODUCTS, CACHE_SCOPES.SALES_PRODUCTS, CACHE_SCOPES.MANAGE_CATEGORIES]
    );
    const gen2 = await bumpCacheGeneration({ KV: concurrentKv }, [CACHE_SCOPES.MANAGE_PRODUCTS]);
    nowSpy.mockRestore();

    expect(maxConcurrent).toBeGreaterThanOrEqual(2);
    expect(gen1).toMatch(/^1700000000000-[0-9a-f-]{8}$/i);
    expect(gen2).not.toBe(gen1);

    // 3. scheduleCategoryCacheInvalidation 必须同时失效 MANAGE_CATEGORIES、MANAGE_PRODUCTS、SALES_PRODUCTS
    const catKv = createMockKv();
    await scheduleCategoryCacheInvalidation({
      req: { url: 'https://example.com/api/manage/categories' },
      env: { KV: catKv },
    });
    expect(catKv.store.has(`cache:gen:${CACHE_SCOPES.MANAGE_CATEGORIES}`)).toBe(true);
    expect(catKv.store.has(`cache:gen:${CACHE_SCOPES.MANAGE_PRODUCTS}`)).toBe(true);
    expect(catKv.store.has(`cache:gen:${CACHE_SCOPES.SALES_PRODUCTS}`)).toBe(true);

    // 4. getActorDigest 区分 salesperson.token_version、user.isOwner 与规范排序后的 assignments
    const makeCtx = (user, salesperson, dataScope = null) => ({
      get: (k) => (k === 'user' ? user : k === 'salesperson' ? salesperson : dataScope),
    });
    const dSalesV1 = await getActorDigest(makeCtx(null, { id: 'sp-1', token_version: 1 }));
    const dSalesV2 = await getActorDigest(makeCtx(null, { id: 'sp-1', token_version: 2 }));
    expect(dSalesV1).not.toBe(dSalesV2);

    const dNonOwner = await getActorDigest(
      makeCtx({ id: 'u-1', role: 'admin', isOwner: false, assignments: [{ role: 'admin', scope_type: 'global', scope_id: '*' }] }, null)
    );
    const dOwner = await getActorDigest(
      makeCtx({ id: 'u-1', role: 'admin', isOwner: true, assignments: [{ role: 'admin', scope_type: 'global', scope_id: '*' }] }, null)
    );
    expect(dNonOwner).not.toBe(dOwner);

    const dAssignOrderA = await getActorDigest(
      makeCtx({
        id: 'u-2',
        role: 'store_manager',
        assignments: [
          { role: 'store_manager', scope_type: 'store', scope_id: 's-2' },
          { role: 'sales', scope_type: 'store', scope_id: 's-1' },
        ],
      }, null)
    );
    const dAssignOrderB = await getActorDigest(
      makeCtx({
        id: 'u-2',
        role: 'store_manager',
        assignments: [
          { role: 'sales', scope_type: 'store', scope_id: 's-1' },
          { role: 'store_manager', scope_type: 'store', scope_id: 's-2' },
        ],
      }, null)
    );
    const dAssignDiff = await getActorDigest(
      makeCtx({
        id: 'u-2',
        role: 'store_manager',
        assignments: [{ role: 'store_manager', scope_type: 'store', scope_id: 's-2' }],
      }, null)
    );
    expect(dAssignOrderA).toBe(dAssignOrderB);
    expect(dAssignOrderA).not.toBe(dAssignDiff);

    // 5. createCacheRequest 在 actorDigest/generation 为空时主动删除伪造 __ca/__cg
    const strippedReq = createCacheRequest('https://example.com/api/manage/stats?__ca=evil&__cg=999&x=1', 'application/json', {
      generation: null,
      actorDigest: null,
    });
    const strippedUrl = new URL(strippedReq.url);
    expect(strippedUrl.searchParams.has('__ca')).toBe(false);
    expect(strippedUrl.searchParams.has('__cg')).toBe(false);
    expect(strippedUrl.searchParams.get('x')).toBe('1');

    // 6. withCache: KV 异常直接 BYPASS；响应含 Set-Cookie 时跳过 caches.default.put
    const matchMock = vi.fn(async () => null);
    const putMock = vi.fn(async () => undefined);
    globalThis.caches = {
      default: { match: matchMock, put: putMock, delete: vi.fn() },
    };

    const app = new Hono();
    app.get('/api/manage/stats', withCache(60), (c) => c.json({ ok: true }));
    app.get('/api/manage/tags', withCache(60), (c) => {
      c.header('Set-Cookie', 'session=secret; HttpOnly; Path=/');
      return c.json({ ok: true });
    });

    const bypassRes = await app.request(
      'https://example.com/api/manage/stats',
      undefined,
      { KV: { get: vi.fn(async () => { throw new Error('KV_DOWN'); }) } },
      { waitUntil: vi.fn(), passThroughOnException: vi.fn() }
    );
    expect(bypassRes.status).toBe(200);
    expect(bypassRes.headers.get('X-Cache')).toBe('BYPASS');
    expect(matchMock).not.toHaveBeenCalled();
    expect(putMock).not.toHaveBeenCalled();

    const cookieRes = await app.request(
      'https://example.com/api/manage/tags',
      undefined,
      { KV: createMockKv() },
      { waitUntil: vi.fn(), passThroughOnException: vi.fn() }
    );
    expect(cookieRes.status).toBe(200);
    expect(cookieRes.headers.get('X-Cache')).toBe('BYPASS');
    expect(putMock).not.toHaveBeenCalled();
  });

  // ─── Task 4, 5, 6, 7 真实全量迁移 SQLite + EXPLAIN QUERY PLAN 验证 ───

  it('[Task 4/5/6/7] real migrated SQLite (0001..0130): EXPLAIN QUERY PLAN indexes, soft-delete triggers, FileDelivery auth & rate limit, atomic ProductProjection CTE, SearchRepository >50 stores & FTS5', async () => {
    const sqlite = buildMigratedDatabase();
    const db = createSqliteD1(sqlite);
    const nowMs = Date.now();

    // 1. 验证迁移 0130 索引与触发器已准确落地
    const indexNames = new Set(
      sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all()
        .map((r) => r.name)
    );
    expect(indexNames.has('idx_files_is_deleted')).toBe(false);
    expect(indexNames.has('idx_spaces_parent')).toBe(false);
    expect(indexNames.has('idx_files_active_created')).toBe(true);
    expect(indexNames.has('idx_pie_pending_priority')).toBe(true);
    expect(indexNames.has('idx_outbox_consumer_jobs_claim')).toBe(true);
    expect(indexNames.has('idx_outbox_consumer_jobs_processing_lease')).toBe(true);

    // 验证 BEFORE INSERT/UPDATE 触发器拒绝 files.is_deleted IS NULL & folders.is_deleted IS NULL
    expect(() =>
      sqlite
        .prepare(
          `INSERT INTO folders (id, parent_id, name, is_deleted, created_at, updated_at)
           VALUES ('fld-null', NULL, 'NullTest', NULL, ?, ?)`
        )
        .run(nowMs, nowMs)
    ).toThrow(/folders\.is_deleted cannot be NULL/);
    expect(() =>
      sqlite
        .prepare(
          `INSERT INTO files (id, folder_id, name, storage_key, size, is_deleted, created_at, updated_at)
           VALUES ('file-null', 'root', 'null.jpg', 'key-null', 10, NULL, ?, ?)`
        )
        .run(nowMs, nowMs)
    ).toThrow(/files\.is_deleted cannot be NULL/);

    sqlite
      .prepare(
        `INSERT INTO folders (id, parent_id, name, is_deleted, created_at, updated_at)
         VALUES ('fld-ok', NULL, 'ValidFolder', 0, ?, ?)`
      )
      .run(nowMs, nowMs);
    expect(() =>
      sqlite.prepare("UPDATE folders SET is_deleted = NULL WHERE id = 'fld-ok'").run()
    ).toThrow(/folders\.is_deleted cannot be NULL/);

    // 2. 灌入真实规模样本数据并执行 ANALYZE，使 SQLite 查询优化器基于真实统计量选择索引
    sqlite.exec('BEGIN IMMEDIATE');
    for (let i = 1; i <= 120; i += 1) {
      const fid = `f-${i}`;
      sqlite
        .prepare(
          `INSERT INTO files (id, folder_id, name, original_name, storage_key, mime_type, size, is_deleted, created_at, updated_at)
           VALUES (?, 'root', ?, ?, ?, 'image/jpeg', 1024, 0, ?, ?)`
        )
        .run(fid, `photo-${i}.jpg`, `photo-${i}.jpg`, `sk-${i}`, nowMs + i, nowMs + i);
    }

    // 灌入 60 个空间与 60 条 space_files 关联用于验证 Tier 3 索引定位（绝不 SCAN spaces / TEMP B-TREE）
    for (let i = 1; i <= 60; i += 1) {
      sqlite
        .prepare(
          `INSERT INTO spaces (id, parent_id, name, is_public, share_mode, cover_file_id, created_at, updated_at)
           VALUES (?, NULL, ?, 1, 'all', ?, ?, ?)`
        )
        .run(`sp-${i}`, `Space ${i}`, i === 1 ? 'f-10' : `f-${i + 20}`, nowMs, nowMs);
      sqlite
        .prepare('INSERT INTO space_files (space_id, file_id, section, sort_order, added_at) VALUES (?, ?, ?, 0, ?)')
        .run(`sp-${i}`, i === 2 ? 'f-11' : `f-${i + 20}`, 'gallery', nowMs);
    }

    // 灌入 120+ 商品（含餐桌器皿、家居陈设、文具出版、专柜非卖品多级子类、无主类目走 product_categories、下架商品）
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO categories (id, name, parent_id, sort_order, created_at)
         VALUES ('cat_vm_custom_child', '自定义亚克力陈列架', 'cat_boutique_vm', 750, ?)`
      )
      .run(nowMs);

    for (let i = 1; i <= 110; i += 1) {
      const pid = `prod-${i}`;
      const isVm = i === 101 || i === 102;
      const isArchived = i === 103;
      const category =
        i === 101
          ? '自定义亚克力陈列架'
          : i === 102
            ? '餐盘' // 通过 product_categories 绑定非卖品子分类
            : i === 104
              ? null // 主类目为空，靠 product_categories 继承家居陈设权重 80
              : i % 3 === 0
                ? '艺术画册'
                : '餐盘';
      const images =
        i === 1
          ? JSON.stringify(['f-1', '/file/f-2'])
          : i === 101
            ? JSON.stringify(['f-101'])
            : i === 103
              ? JSON.stringify(['f-103'])
              : '[]';
      sqlite
        .prepare(
          `INSERT INTO products (id, name, spu, brand, series, category, images, created_at, updated_at)
           VALUES (?, ?, ?, 'ADV', 'Classic', ?, ?, ?, ?)`
        )
        .run(
          pid,
          i === 1 ? '迷宫白瓷汤盘' : i === 2 ? '小号迷宫碟' : `精选商品 ${i}`,
          `SPU-${i}`,
          category,
          images,
          nowMs + i,
          nowMs + i
        );

      const vid = `var-${i}`;
      sqlite
        .prepare(
          `INSERT INTO product_variants (id, product_id, sku, price, status, image_id, created_at, updated_at)
           VALUES (?, ?, ?, 500, ?, ?, ?, ?)`
        )
        .run(
          vid,
          pid,
          `SKU-${i}`,
          isArchived ? 'archived' : 'active',
          i === 1 ? 'f-3' : isVm ? 'f-102' : isArchived ? 'f-104' : null,
          nowMs,
          nowMs
        );
      if (i === 1) {
        sqlite
          .prepare(
            `INSERT INTO variant_images (id, variant_id, image_id, sort_order, is_primary, created_at, updated_at)
             VALUES ('vi-1', 'var-1', 'f-4', 0, 1, ?, ?)`
          )
          .run(nowMs, nowMs);
      }
      if (i === 101) {
        sqlite
          .prepare(
            `INSERT INTO variant_images (id, variant_id, image_id, sort_order, is_primary, created_at, updated_at)
             VALUES ('vi-vm', 'var-101', 'f-105', 0, 1, ?, ?)`
          )
          .run(nowMs, nowMs);
      }
      if (i === 102) {
        sqlite
          .prepare('INSERT INTO product_categories (product_id, category_id) VALUES (?, ?)')
          .run(pid, 'cat_vm_custom_child');
      }
      if (i === 104) {
        sqlite
          .prepare('INSERT INTO product_categories (product_id, category_id) VALUES (?, ?)')
          .run(pid, 'cat_hd_vase');
      }
    }

    // 重建 products_fts
    sqlite.exec("INSERT INTO products_fts(products_fts) VALUES('rebuild');");

    // 灌入视觉检索队列（100 行）
    for (let i = 1; i <= 100; i += 1) {
      sqlite
        .prepare(
          `INSERT INTO product_image_embeddings (file_id, product_id, is_primary, content_hash, model_id, dimensions, status, retry_count, updated_at)
           VALUES (?, 'prod-1', ?, '', 'm1', 128, ?, 0, ?)`
        )
        .run(`f-${i}`, i % 2, i <= 30 ? 'pending' : i <= 50 ? 'failed' : 'ready', nowMs + i);
    }

    // 灌入 Outbox 任务（100 行覆盖 pending/failed/processing/published）
    for (let i = 1; i <= 100; i += 1) {
      const evtId = `evt-${i}`;
      sqlite
        .prepare(
          `INSERT INTO domain_outbox (id, command_id, sequence_in_command, event_type, event_version, aggregate_type, aggregate_id, correlation_id, idempotency_key, payload_json, occurred_at, created_at)
           VALUES (?, 'cmd-1', ?, 'product_updated', 1, 'product', 'prod-1', 'corr-1', ?, '{}', ?, ?)`
        )
        .run(evtId, i, `idem-${i}`, nowMs + i, nowMs + i);
      const status = i <= 25 ? 'pending' : i <= 50 ? 'failed' : i <= 75 ? 'processing' : 'published';
      sqlite
        .prepare(
          `INSERT INTO outbox_consumer_jobs (id, consumer_name, event_id, status, attempt_count, available_at, leased_until, created_at, updated_at)
           VALUES (?, 'cache', ?, ?, 0, ?, ?, ?, ?)`
        )
        .run(
          `job-${i}`,
          evtId,
          status,
          nowMs - 1000 + i,
          status === 'processing' ? (i === 51 ? null : nowMs - 500 + i) : null,
          nowMs + i,
          nowMs + i
        );
    }

    // 灌入 80 个门店及订单/客户（测试 >50 门店零截断）
    sqlite
      .prepare(
        `INSERT INTO salespersons (id, name, access_token, password_hash, is_active, token_version, created_at, updated_at)
         VALUES ('sp-sales-1', 'Sales 1', 'secret-tok', 'hash-pw', 1, 1, ?, ?)`
      )
      .run(nowMs, nowMs);
    sqlite
      .prepare(
        `INSERT INTO sales_sessions (id, family_id, salesperson_id, refresh_token_hash, token_version, expires_at, last_used_at, created_at)
         VALUES ('ss-1', 'fam-1', 'sp-sales-1', 'hash-ss-1', 1, ?, ?, ?)`
      )
      .run(nowMs + 3_600_000, nowMs, nowMs);
    for (let i = 1; i <= 80; i += 1) {
      sqlite
        .prepare(
          `INSERT INTO stores (id, code, name, is_active, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?)`
        )
        .run(`store-${i}`, `ST-${String(i).padStart(3, '0')}`, `Store ${i}`, nowMs, nowMs);
    }
    sqlite
      .prepare(
        `INSERT INTO customers (id, name, phone, created_at, updated_at)
         VALUES ('cust-75', '七十五号店贵宾', '13800000075', ?, ?)`
      )
      .run(nowMs, nowMs);
    sqlite
      .prepare(
        `INSERT INTO orders (id, order_no, customer_id, salesperson_id, store_id, status, original_data, current_data, created_at, updated_at)
         VALUES ('ord-75', 'SO-STORE-75', 'cust-75', 'sp-sales-1', 'store-75', 'confirmed', '{}', '{}', ?, ?)`
      )
      .run(nowMs, nowMs);
    sqlite.exec("INSERT INTO orders_fts(orders_fts) VALUES('rebuild');");
    sqlite.exec("INSERT INTO customers_fts(customers_fts) VALUES('rebuild');");
    sqlite.exec('COMMIT');

    // ─── [Task 5] ProductProjectionRepository.refreshAll 单批 2 语句原子纯 SQL CTE ───
    const batchCalls = [];
    const spyingDb = {
      prepare: (sql) => db.prepare(sql),
      batch: async (stmts) => {
        batchCalls.push(stmts.length);
        return db.batch(stmts);
      },
    };
    const projRepo = new ProductProjectionRepository(spyingDb);
    await projRepo.refreshAll();
    expect(batchCalls).toEqual([2]); // 110 个商品恒为单次 2 语句 [DELETE, INSERT] 原子提交

    const proj1 = sqlite.prepare("SELECT * FROM product_projection WHERE product_id = 'prod-1'").get();
    const proj101 = sqlite.prepare("SELECT * FROM product_projection WHERE product_id = 'prod-101'").get();
    const proj102 = sqlite.prepare("SELECT * FROM product_projection WHERE product_id = 'prod-102'").get();
    const proj103 = sqlite.prepare("SELECT * FROM product_projection WHERE product_id = 'prod-103'").get();
    const proj104 = sqlite.prepare("SELECT * FROM product_projection WHERE product_id = 'prod-104'").get();
    const proj3 = sqlite.prepare("SELECT * FROM product_projection WHERE product_id = 'prod-3'").get();

    expect(proj1.is_boutique_vm).toBe(0);
    expect(proj1.recommended_weight).toBe(100);
    expect(proj101.is_boutique_vm).toBe(1); // 多级子类自动继承非卖品标记
    expect(proj102.is_boutique_vm).toBe(1); // product_categories 关联非卖品子类
    expect(proj103.active_variant_count).toBe(0); // 已下架商品
    expect(proj104.recommended_weight).toBe(80); // 主类目为空，继承 product_categories 家居陈设权重 80
    expect(proj3.recommended_weight).toBe(10); // 文具出版权重 10

    // ANALYZE 统计表分布，验证全部 EXPLAIN QUERY PLAN
    sqlite.exec('ANALYZE;');

    // ─── [EXPLAIN 1] FileDeliveryService Tier 3 命中 idx_spaces_cover / idx_space_files_file，零 SCAN spaces ───
    const tier3IdPlan = explainPlan(sqlite, buildTier3SpaceAuthSql('id'), [
      'f-10',
      'f-10',
      nowMs,
      'sp-sales-1',
      nowMs,
      'sp-sales-1',
    ]);
    expect(tier3IdPlan.some((d) => d.includes('idx_spaces_cover'))).toBe(true);
    expect(tier3IdPlan.some((d) => d.includes('idx_space_files_file'))).toBe(true);
    expect(tier3IdPlan.some((d) => /\bSCAN\s+(?:spaces|s)\b/i.test(d))).toBe(false);

    const tier3KeyPlan = explainPlan(sqlite, buildTier3SpaceAuthSql('storage_key'), [
      'sk-11',
      nowMs,
      'sp-sales-1',
      nowMs,
      'sp-sales-1',
    ]);
    expect(tier3KeyPlan.some((d) => d.includes('idx_spaces_cover'))).toBe(true);
    expect(tier3KeyPlan.some((d) => d.includes('idx_space_files_file'))).toBe(true);
    expect(tier3KeyPlan.some((d) => /\bSCAN\s+(?:spaces|s)\b/i.test(d))).toBe(false);

    // ─── [EXPLAIN 2] idx_pie_pending_priority 命中目标部分索引且零 TEMP B-TREE ───
    const pieSql = `SELECT pie.file_id, pie.product_id, pie.is_primary, pie.content_hash,
                           pie.status, pie.retry_count, f.storage_key AS file_storage_key
                    FROM product_image_embeddings pie
                    LEFT JOIN files f ON f.id = pie.file_id AND f.is_deleted = 0
                    WHERE pie.status IN ('pending', 'failed')
                      AND (
                        pie.status = 'pending'
                        OR (pie.status = 'failed' AND pie.retry_count < 3 AND pie.updated_at <= ?)
                      )
                      AND pie.retry_count < 3
                      AND (pie.lease_until IS NULL OR pie.lease_until <= ?)
                    ORDER BY pie.is_primary DESC, pie.updated_at ASC
                    LIMIT ?`;
    const piePlan = explainPlan(sqlite, pieSql, [nowMs, nowMs, 10]);
    expect(piePlan.some((d) => d.includes('idx_pie_pending_priority'))).toBe(true);
    expect(piePlan.some((d) => d.includes('USE TEMP B-TREE FOR ORDER BY'))).toBe(false);

    // 验证 VisualSearchService._claimPendingBatch 行为正常
    const vsSvc = new VisualSearchService({ DB: db }, { now: () => nowMs + 10_000 });
    const claimRes = await vsSvc._claimPendingBatch({
      safeLimit: 5,
      workerId: 'w-1',
      leaseMs: 30_000,
      failedRetryCooldownMs: 0,
    });
    expect(claimRes.claimedRows).toHaveLength(5);

    // ─── [EXPLAIN 3] Outbox claimJobs 4 个候选子分支全部走索引零 TEMP B-TREE ───
    const outboxSubqueries = [
      {
        sql: `SELECT id, available_at, created_at FROM outbox_consumer_jobs
              WHERE consumer_name = ? AND status = 'pending' AND available_at <= ?
              ORDER BY available_at ASC, created_at ASC LIMIT ?`,
        params: ['cache', nowMs + 10_000, 10],
        expectedIdx: 'idx_outbox_consumer_jobs_claim',
      },
      {
        sql: `SELECT id, available_at, created_at FROM outbox_consumer_jobs
              WHERE consumer_name = ? AND status = 'failed' AND available_at <= ? AND attempt_count < 20
              ORDER BY available_at ASC, created_at ASC LIMIT ?`,
        params: ['cache', nowMs + 10_000, 10],
        expectedIdx: 'idx_outbox_consumer_jobs_claim',
      },
      {
        sql: `SELECT id, available_at, created_at FROM outbox_consumer_jobs
              WHERE consumer_name = ? AND status = 'processing' AND leased_until IS NULL
              ORDER BY created_at ASC LIMIT ?`,
        params: ['cache', 10],
        expectedIdx: 'idx_outbox_consumer_jobs_processing_lease',
      },
      {
        sql: `SELECT id, available_at, created_at FROM outbox_consumer_jobs
              WHERE consumer_name = ? AND status = 'processing' AND leased_until < ?
              ORDER BY leased_until ASC, created_at ASC LIMIT ?`,
        params: ['cache', nowMs + 10_000, 10],
        expectedIdx: 'idx_outbox_consumer_jobs_processing_lease',
      },
    ];
    for (const branch of outboxSubqueries) {
      const plan = explainPlan(sqlite, branch.sql, branch.params);
      expect(plan.some((d) => d.includes(branch.expectedIdx))).toBe(true);
      expect(plan.some((d) => d.includes('USE TEMP B-TREE FOR ORDER BY'))).toBe(false);
    }

    // 确认 DomainOutboxDispatchService.claimJobs 真实认领包含 pending/failed/processing(NULL & expired)
    const dispatch = new DomainOutboxDispatchService(db, { now: () => nowMs + 10_000 });
    const claimedJobs = await dispatch.claimJobs('cache', 'worker-ex', nowMs + 10_000, 10);
    expect(claimedJobs).toHaveLength(10);

    // ─── [EXPLAIN 4] idx_files_active_created 覆盖活跃文件分页零 TEMP B-TREE ───
    const filesPagePlan = explainPlan(
      sqlite,
      'SELECT id, name FROM files WHERE is_deleted = 0 ORDER BY created_at DESC, id DESC LIMIT 20'
    );
    expect(filesPagePlan.some((d) => d.includes('idx_files_active_created'))).toBe(true);
    expect(filesPagePlan.some((d) => d.includes('USE TEMP B-TREE FOR ORDER BY'))).toBe(false);

    // ─── [EXPLAIN 5 & Task 6] SearchRepository 两阶段 FTS5 召回 + >50 门店作用域零截断 ───
    const searchFtsPlan = explainPlan(
      sqlite,
      `SELECT p.id, p.name, p.spu, p.created_at, 'product' AS result_type
       FROM products_fts
       JOIN products p ON p.rowid = products_fts.rowid
       JOIN product_projection pp ON pp.product_id = p.id
       WHERE products_fts MATCH ? AND pp.active_variant_count > 0
       ORDER BY products_fts.rank
       LIMIT ?`,
      ['"迷宫"*', 10]
    );
    expect(searchFtsPlan.some((d) => d.includes('products_fts VIRTUAL TABLE INDEX'))).toBe(true);
    expect(searchFtsPlan.some((d) => /\bSCAN\s+(?:products|p|product_projection|pp)\b/i.test(d))).toBe(false);

    const searchRepo = new SearchRepository(db);
    // 中文非前缀子串（迷宫 -> 迷宫白瓷汤盘 + 小号迷宫碟）两阶段召回完整命中
    const prodHits = await searchRepo.searchProducts('迷宫', { limit: 10 });
    expect(prodHits.map((r) => r.id).sort()).toEqual(['prod-1', 'prod-2']);

    // >50 门店（80 个门店，目标在第 75 号门店）：订单与客户搜索均零截断命中
    const all80Stores = Array.from({ length: 80 }, (_, idx) => `store-${idx + 1}`);
    const orderHits = await searchRepo.searchOrders('SO-STORE-75', { storeIds: all80Stores });
    expect(orderHits.map((r) => r.id)).toEqual(['ord-75']);
    const customerHits = await searchRepo.searchCustomers('七十五号店', { storeIds: all80Stores });
    expect(customerHits.map((r) => r.id)).toEqual(['cust-75']);
    // 空门店集合 Fail-Closed
    expect(await searchRepo.searchOrders('SO-STORE-75', { storeIds: [] })).toEqual([]);
    expect(await searchRepo.searchCustomers('七十五号店', { storeIds: [] })).toEqual([]);

    // ─── [Task 4] FileDeliveryService: 伪造 sales_token 零 D1 查询 + 非卖品/下架拦截 + Tier 1 扩面 + 边缘限流 ───
    let queryCounter = 0;
    const countingDb = {
      prepare(sql) {
        queryCounter += 1;
        return db.prepare(sql);
      },
      batch: (stmts) => db.batch(stmts),
    };
    const r2Mock = {
      get: vi.fn(async () => ({
        body: new Uint8Array([1, 2, 3]),
        size: 3,
        httpEtag: '"etag-1"',
      })),
    };
    const kv = createMockKv();
    const waitUntilSpies = [];
    const envWithKv = {
      DB: countingDb,
      KV: kv,
      R2_BUCKET: r2Mock,
      JWT_SECRET: TEST_JWT_SECRET,
    };

    // 4a. 伪造 sales_token 必须在 loadFileRecord 查库前直接返 401（0 次 D1 查询！）
    queryCounter = 0;
    const forgedRes = await handleFileDeliveryRequest({
      env: envWithKv,
      request: new Request('https://example.com/file/f-1', {
        headers: { Cookie: 'sales_token=forged.invalid.jwt' },
      }),
      params: { id: 'f-1' },
      waitUntil: (p) => waitUntilSpies.push(p),
    });
    expect(forgedRes.status).toBe(401);
    expect(queryCounter).toBe(0);

    // 4b. 合法销售员 JWT：在售商品主图(f-1)、副图(f-2)、变体主图(f-3)、variant_images(f-4) 全部放行 200；
    //     非卖品图(f-101/f-102/f-105) 与 已下架商品图(f-103/f-104) 全部拦截 401！
    const validSalesJwt = await generateJWT(
      { id: 'sp-sales-1', type: 'salesperson', sid: 'ss-1', ver: 1 },
      envWithKv,
      300
    );
    const reqFile = (id, envOverride = envWithKv) =>
      handleFileDeliveryRequest({
        env: envOverride,
        request: new Request(`https://example.com/file/${id}`, {
          headers: { Cookie: `sales_token=${validSalesJwt}` },
        }),
        params: { id },
        waitUntil: (p) => waitUntilSpies.push(p),
      });

    // 无 KV 时走 Tier 2/Tier 4 DB 路径验证 SalesCatalogPolicy 真源强拦截
    const envNoKv = { ...envWithKv, KV: null };
    expect((await reqFile('f-1', envNoKv)).status).toBe(200); // 在售商品主图 (Tier 4)
    expect((await reqFile('f-3', envNoKv)).status).toBe(200); // 在售变体 image_id (Tier 2)
    expect((await reqFile('f-4', envNoKv)).status).toBe(200); // 在售 variant_images (Tier 2)
    expect((await reqFile('f-10', envNoKv)).status).toBe(200); // 空间 cover_file_id (Tier 3)
    expect((await reqFile('f-11', envNoKv)).status).toBe(200); // space_files (Tier 3)
    expect((await reqFile('f-101', envNoKv)).status).toBe(401); // 非卖品商品图拦截 (Tier 4)
    expect((await reqFile('f-102', envNoKv)).status).toBe(401); // 非卖品变体图拦截 (Tier 2)
    expect((await reqFile('f-105', envNoKv)).status).toBe(401); // 非卖品 variant_images 拦截 (Tier 2)
    expect((await reqFile('f-103', envNoKv)).status).toBe(401); // 已下架商品图拦截 (Tier 4)
    expect((await reqFile('f-104', envNoKv)).status).toBe(401); // 已下架变体图拦截 (Tier 2)

    // 冷 KV 态下 /file/:id 图片请求绝不触发目录快照冷建（allowBuild: false），避免多图并发冷建风暴
    const kvPutCountBeforeFile = envWithKv.KV.put.mock.calls.length;
    expect((await reqFile('f-1', envWithKv)).status).toBe(200);
    expect(envWithKv.KV.put.mock.calls.length).toBe(kvPutCountBeforeFile);

    // 目录接口预热快照后：Tier 1 零额外读取覆盖商品主图(f-1)与副图(f-2)，变体图(f-3/f-4)走 Tier 2 单点索引查
    const snapBefore = await new SalesCatalogSnapshotService().getSnapshot({
      env: envWithKv,
      executionCtx: { waitUntil: (p) => waitUntilSpies.push(p) },
    });
    const snapRefs = getSnapshotImageRefs(snapBefore);
    expect(snapRefs?.has('f-1')).toBe(true);
    expect(snapRefs?.has('f-2')).toBe(true); // 非主图副图命中 Tier 1（0 额外 D1 读）
    expect(snapRefs?.has('f-101')).toBe(false); // 非卖品绝不进入 Tier 1
    expect(snapRefs?.has('f-103')).toBe(false); // 已下架绝不进入 Tier 1
    expect(waitUntilSpies.length).toBeGreaterThanOrEqual(1);
    await Promise.all(waitUntilSpies);

    expect((await reqFile('f-2', envWithKv)).status).toBe(200);
    expect((await reqFile('f-3', envWithKv)).status).toBe(200); // 变体 image_id 经 Tier 2 单点索引放行
    expect((await reqFile('f-4', envWithKv)).status).toBe(200); // variant_images 经 Tier 2 单点索引放行

    // 模拟商品 prod-1 下架 + 同步 bump SALES_PRODUCTS 代际 -> 零滞后立即撤权 401
    sqlite.prepare("UPDATE product_variants SET status = 'archived' WHERE product_id = 'prod-1'").run();
    await projRepo.refreshByProductId('prod-1');
    await bumpCacheGeneration(envWithKv, [CACHE_SCOPES.SALES_PRODUCTS]);
    expect((await reqFile('f-2', envWithKv)).status).toBe(401);
    expect((await reqFile('f-4', envWithKv)).status).toBe(401);

    // 4c. /file/* 轻量边缘限流中间件验证 429 + Retry-After + 安全响应头
    const rlReq = () =>
      fileRateLimitMiddleware(
        {
          request: new Request('https://example.com/file/f-1', {
            headers: { 'CF-Connecting-IP': '203.0.113.9' },
          }),
          env: {},
          next: async () => new Response('Unauthorized', { status: 401 }),
        },
        { maxRequests: 10, maxUnauth: 3 }
      );
    expect((await rlReq()).status).toBe(401);
    expect((await rlReq()).status).toBe(401);
    expect((await rlReq()).status).toBe(401);
    const blocked = await rlReq();
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    expect(blocked.headers.get('X-Content-Type-Options')).toBe('nosniff');

    // ─── [Task 7] SpaceRepository space-product-projection + 文件夹环路保护 + schema-probe 隔离 ───
    const spaceRepo = new SpaceRepository(db);
    const spacesList = await spaceRepo.findAll({ limit: 5 });
    expect(spacesList).toHaveLength(5);

    // 构造异常环路文件夹，验证 FolderLifecycleService.softDeleteFolder 与 FolderRepository 均在有限步内安全终止
    sqlite.exec('PRAGMA foreign_keys = OFF;');
    sqlite
      .prepare(
        `INSERT INTO folders (id, parent_id, name, is_deleted, created_at, updated_at)
         VALUES ('cyc-a', 'cyc-b', 'CycleA', 0, ?, ?), ('cyc-b', 'cyc-a', 'CycleB', 0, ?, ?)`
      )
      .run(nowMs, nowMs, nowMs, nowMs);
    sqlite.exec('PRAGMA foreign_keys = ON;');
    const folderRepo = new FolderRepository(db);
    const folderLifecycle = new FolderLifecycleService(db, { folderRepo });
    expect(await folderRepo.isDescendantOrSelf('cyc-a', 'cyc-b')).toBe(true);
    await expect(folderLifecycle.softDeleteFolder('cyc-a')).resolves.toMatchObject({ id: 'cyc-a' });

    // 验证 schema-probe 按 DB 实例 WeakMap 隔离且瞬态错不缓存 false
    let failProbe = true;
    const flakyDb = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => {
            if (failProbe) throw new Error('D1_TEMP_ERR');
            return { name: 'products_fts' };
          }),
        })),
        all: vi.fn(async () => {
          if (failProbe) throw new Error('D1_TEMP_ERR');
          return { results: [] };
        }),
      })),
    };
    expect(await hasTable(flakyDb, 'products_fts')).toBe(false);
    expect(await hasColumns(flakyDb, 'product_projection', ['is_boutique_vm'])).toBe(false);
    failProbe = false;
    expect(await hasTable(flakyDb, 'products_fts')).toBe(true);
    expect(await hasColumns(flakyDb, 'product_projection', ['is_boutique_vm'])).toBe(true);

    sqlite.close();
  });
});
