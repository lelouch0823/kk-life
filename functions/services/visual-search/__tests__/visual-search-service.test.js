import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { VisualSearchService } from '../VisualSearchService.js';
import { markVisualIndexDirty } from '../../consumers/visual-index-consumer.js';

const FAKE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
const FAKE_JPEG_ALT = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 1, 2]);
const FAKE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function makeBasisVec(dim, hotIdx, mixIdx = -1, mixVal = 0) {
  const arr = new Array(dim).fill(0);
  arr[hotIdx] = 1;
  if (mixIdx >= 0) arr[mixIdx] = mixVal;
  return arr;
}

function createTestEnv() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec(`
    CREATE TABLE files (
      id TEXT PRIMARY KEY,
      storage_key TEXT,
      content_hash TEXT DEFAULT '',
      is_deleted INTEGER DEFAULT 0
    );
    CREATE TABLE products (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      brand TEXT,
      series TEXT,
      category TEXT,
      spu TEXT,
      currency TEXT DEFAULT 'CNY',
      images TEXT DEFAULT '[]',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE product_projection (
      product_id TEXT PRIMARY KEY,
      min_price REAL DEFAULT 0,
      total_available INTEGER DEFAULT 0,
      min_alert_threshold INTEGER DEFAULT 10,
      active_variant_count INTEGER DEFAULT 1
    );
    CREATE TABLE product_categories (
      product_id TEXT NOT NULL,
      category_id TEXT NOT NULL,
      PRIMARY KEY (product_id, category_id)
    );
  `);
  sqlite.exec(
    fs.readFileSync(path.resolve(process.cwd(), 'migrations/0113_visual_search_index.sql'), 'utf8')
  );
  sqlite.exec(`
    ALTER TABLE product_image_embeddings ADD COLUMN leased_by TEXT;
    ALTER TABLE product_image_embeddings ADD COLUMN lease_until INTEGER;
    ALTER TABLE visual_search_snapshots ADD COLUMN content_fingerprint TEXT;
  `);

  // 种子：2 个在售商品（1 个有现货，1 个无现货）+ 1 个专柜试用装非卖品
  sqlite.exec(`
    INSERT INTO files (id, storage_key) VALUES
      ('img-plate', 'img-plate'),
      ('img-vase', 'img-vase'),
      ('img-tester', 'img-tester');
    INSERT INTO products (id, name, brand, series, category, spu, images, updated_at) VALUES
      ('p-plate', '大号克劳丁汤盘', 'ASTIER DE VILLATTE', 'Claudine', '汤盘', 'ASCCLD1', '["img-plate"]', 100),
      ('p-vase', '阿德莱德花瓶', 'ASTIER DE VILLATTE', 'Adélaïde', '花瓶', 'VSEADL1', '["img-vase"]', 101),
      ('p-tester', '香水试用装', 'ASTIER DE VILLATTE', 'Tanger', '香水与香氛试用装', 'EDPTNG100T', '["img-tester"]', 102);
    INSERT INTO product_projection (product_id, min_price, total_available, active_variant_count) VALUES
      ('p-plate', 1100, 3, 1),
      ('p-vase', 2600, 0, 1),
      ('p-tester', 0, 5, 1);
  `);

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
          if (/^\s*SELECT\b/i.test(s.sql)) {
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

  const r2Map = new Map([
    ['img-plate', FAKE_JPEG],
    ['img-vase', FAKE_PNG],
    ['img-tester', FAKE_JPEG],
  ]);
  const r2 = {
    async get(key) {
      const bytes = r2Map.get(key);
      if (!bytes) return null;
      return {
        size: bytes.byteLength,
        async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
      };
    },
    async put(key, value) {
      const u8 = value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value);
      r2Map.set(key, u8);
    },
    async delete(key) {
      r2Map.delete(key);
    },
  };

  const kvMap = new Map();
  const kv = {
    async get(k) {
      return kvMap.get(k) ?? null;
    },
    async put(k, v) {
      kvMap.set(k, v);
    },
  };

  // Mock Workers AI (64-dim): JPEG -> e0, PNG -> e1, ALT JPEG -> 0.9*e0 + 0.4*e1
  const aiRun = vi.fn(async (_model, input) => {
    const uri = input?.messages?.[0]?.content?.[0]?.image || '';
    if (uri.startsWith('data:image/png')) return { data: [makeBasisVec(64, 1)] };
    if (uri.includes(btoa(String.fromCharCode(...FAKE_JPEG_ALT)))) {
      return { data: [makeBasisVec(64, 0, 1, 0.45)] };
    }
    return { data: [makeBasisVec(64, 0)] };
  });

  const env = {
    DB: db,
    R2_BUCKET: r2,
    AI_KV: kv,
    AI: { run: aiRun },
    VISUAL_SEARCH_ENABLED: 'true',
    VISUAL_EMBEDDING_DIM: '64',
    VISUAL_SEARCH_NEURONS_PER_CALL: '25',
    VISUAL_SEARCH_DAILY_NEURON_CAP: '125', // total = 5 calls, online = 3, backfill = 2
    VISUAL_SEARCH_DAILY_MAX_CALLS: '10',
    VISUAL_SEARCH_ONLINE_SHARE: '0.6',
  };

  return { env, sqlite, aiRun, kvMap, r2Map };
}

describe('VisualSearchService end-to-end (R2 exact Int8 + KV cache + D1 quota)', () => {
  it('blocks searches before snapshot exists without consuming any AI quota and rejects invalid/oversized images', async () => {
    const { env, sqlite, aiRun } = createTestEnv();
    const svc = new VisualSearchService(env);

    await expect(
      svc.searchByImage({ imageBytes: new TextEncoder().encode('<svg></svg>') })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_IMAGE' });

    await expect(
      svc.searchByImage({ imageBytes: new Uint8Array(2_000_000) })
    ).rejects.toMatchObject({ statusCode: 413, code: 'IMAGE_TOO_LARGE' });

    await expect(svc.searchByImage({ imageBytes: FAKE_JPEG })).rejects.toMatchObject({
      statusCode: 503,
      code: 'VISUAL_SEARCH_INDEX_NOT_READY',
    });
    expect(aiRun).not.toHaveBeenCalled();

    sqlite.close();
  });

  it('backfills sellable images, publishes R2 snapshot, caches SHA-256 vectors, enforces filters & 429 hard cap', async () => {
    const { env, sqlite, aiRun } = createTestEnv();
    const svc = new VisualSearchService(env);

    // 1. Enqueue & backfill (tester non-sellable item is strictly skipped)
    const enq = await svc.enqueueMissingSellableImages();
    expect(enq.enqueued).toBe(2);

    const syncRes = await svc.syncPendingBatch({ maxItems: 10 });
    expect(syncRes.processed).toBe(2);
    expect(syncRes.snapshotPublished).toBe(true);
    expect(syncRes.snapshot.vectorCount).toBe(2);
    expect(aiRun).toHaveBeenCalledTimes(2);

    // 2. First visual search (cache miss -> consumes 1 online call)
    const r1 = await svc.searchByImage({ imageBytes: FAKE_JPEG });
    expect(r1.meta.cacheHit).toBe(false);
    expect(r1.matches.map((m) => m.productRow.id)).toEqual(['p-plate', 'p-vase']);
    expect(r1.matches[0].visualMatch.tier).toBe('high');
    expect(r1.matches[0].visualMatch.similarity).toBeCloseTo(1, 2);
    expect(aiRun).toHaveBeenCalledTimes(3);

    // 3. Second visual search with SAME image + secondary stockState=in_stock filter -> KV cache HIT (0 AI calls!)
    const r2 = await svc.searchByImage({
      imageBytes: FAKE_JPEG,
      filters: { stockState: 'in_stock', maxPrice: 1500 },
    });
    expect(r2.meta.cacheHit).toBe(true);
    expect(r2.matches.map((m) => m.productRow.id)).toEqual(['p-plate']);
    expect(aiRun).toHaveBeenCalledTimes(3);

    // 4. Exhaust remaining online cap (2 more distinct images -> 4th must fail-closed with 429)
    await svc.searchByImage({ imageBytes: FAKE_JPEG_ALT });
    await svc.searchByImage({ imageBytes: FAKE_PNG });
    expect(aiRun).toHaveBeenCalledTimes(5);

    const extraImg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 42, 42, 42, 42, 42, 42, 42, 42]);
    await expect(svc.searchByImage({ imageBytes: extraImg })).rejects.toMatchObject({
      statusCode: 429,
      code: 'VISUAL_SEARCH_QUOTA_EXCEEDED',
    });
    expect(aiRun).toHaveBeenCalledTimes(5);

    const pubStatus = await svc.getPublicStatus();
    expect(pubStatus.available).toBe(false);
    expect(pubStatus.reason).toBe('DAILY_QUOTA_EXCEEDED');

    sqlite.close();
  });

  it('expands shared file_ids to all referencing products, reuses CAS content_hash at 0 AI cost, skips external URLs, and reconciles offline SQL upgrades', async () => {
    const { env, sqlite, aiRun, r2Map } = createTestEnv();
    // 放宽配额以便覆盖本用例完整离线对账流程
    env.VISUAL_SEARCH_DAILY_NEURON_CAP = '500';
    env.VISUAL_SEARCH_DAILY_MAX_CALLS = '20';

    const SHARED_WEBP = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 1, 2, 3, 4,
    ]);
    const NEW_HD_WEBP = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 9, 9, 9, 9,
    ]);
    r2Map.set('cas-shared-key', SHARED_WEBP);
    r2Map.set('cas-new-hd-key', NEW_HD_WEBP);

    sqlite.exec(`
      INSERT INTO files (id, storage_key, content_hash, is_deleted) VALUES
        ('img-shared', 'cas-shared-key', 'hash-shared', 0),
        ('img-cas-dup', 'cas-shared-key', 'hash-shared', 0),
        ('img-new-hd', 'cas-new-hd-key', 'hash-new-hd', 0),
        ('img-ext', 'https://images.unsplash.com/photo-demo', '', 0);
      INSERT INTO products (id, name, brand, series, category, spu, images, updated_at) VALUES
        ('p-mug-1', '格蕾丝马克杯 01', 'ASTIER DE VILLATTE', 'Grace', '马克杯', 'TSSGRC01', '["img-shared","https://images.unsplash.com/photo-inline","img-ext"]', 200),
        ('p-mug-2', '格蕾丝马克杯 02', 'ASTIER DE VILLATTE', 'Grace', '马克杯', 'TSSGRC02', '["img-shared"]', 201),
        ('p-mug-dup', '格蕾丝同图不同文件ID', 'ASTIER DE VILLATTE', 'Grace', '马克杯', 'TSSGRC03', '["img-cas-dup"]', 202);
      INSERT INTO product_projection (product_id, min_price, total_available, active_variant_count) VALUES
        ('p-mug-1', 1200, 2, 1),
        ('p-mug-2', 1200, 2, 1),
        ('p-mug-dup', 1200, 2, 1);
    `);

    const svc = new VisualSearchService(env);

    // 1. Enqueue 仅入队有效站内 R2 图（img-plate, img-vase, img-shared, img-cas-dup），外链全部跳过
    const enq1 = await svc.enqueueMissingSellableImages({ limit: 3000 });
    expect(enq1.enqueued).toBe(4);
    expect(enq1.pruned).toBe(0);

    // 2. Sync：img-cas-dup 与 img-shared 字节完全一致，自动 CAS 复用，AI 只调用 3 次（非 4 次）！
    // 且快照实时展开为 5 条映射（p-plate, p-vase, p-mug-1, p-mug-2, p-mug-dup）
    const sync1 = await svc.syncPendingBatch({ maxItems: 20 });
    expect(sync1.processed).toBe(4);
    expect(sync1.reused).toBe(1);
    expect(sync1.failed).toBe(0);
    expect(aiRun).toHaveBeenCalledTimes(3);
    expect(sync1.snapshotPublished).toBe(true);
    expect(sync1.snapshot.vectorCount).toBe(5);

    // 3. 拍照搜 SHARED_WEBP -> 共用 img-shared 的 p-mug-1 / p-mug-2 与同哈希的 p-mug-dup 全部召回
    const searchRes = await svc.searchByImage({ imageBytes: SHARED_WEBP });
    const recalledIds = searchRes.matches.map((m) => m.productRow.id);
    expect(recalledIds).toEqual(expect.arrayContaining(['p-mug-1', 'p-mug-2', 'p-mug-dup']));

    // 4. 模拟离线 SQL 直接升级：替换 p-plate 旧图为 img-new-hd，并新增 p-mug-4 共享已有 img-shared
    const aiCallsBeforeSqlUpgrade = aiRun.mock.calls.length;
    sqlite.exec(`
      UPDATE products SET images = '["img-new-hd"]' WHERE id = 'p-plate';
      INSERT INTO products (id, name, brand, series, category, spu, images, updated_at)
        VALUES ('p-mug-4', '格蕾丝马克杯 04', 'ASTIER DE VILLATTE', 'Grace', '马克杯', 'TSSGRC04', '["img-shared"]', 300);
      INSERT INTO product_projection (product_id, min_price, total_available, active_variant_count)
        VALUES ('p-mug-4', 1200, 1, 1);
    `);

    const enq2 = await svc.enqueueMissingSellableImages({ limit: 3000 });
    expect(enq2.pruned).toBe(1); // img-plate 不再被任何商品引用，自动标 deleted
    expect(enq2.enqueued).toBe(1); // 仅 img-new-hd 待编码（img-shared 已 ready）

    const sync2 = await svc.syncPendingBatch({ maxItems: 20 });
    expect(sync2.processed).toBe(1);
    expect(sync2.deletedCleaned).toBe(1);
    expect(aiRun).toHaveBeenCalledTimes(aiCallsBeforeSqlUpgrade + 1); // 仅新图调 1 次 AI
    expect(sync2.snapshotPublished).toBe(true);
    expect(sync2.snapshot.vectorCount).toBe(6); // p-plate(new), p-vase, p-mug-1, p-mug-2, p-mug-dup, p-mug-4

    // 5. 纯共享关联漂移（新增 p-mug-5 指向已 ready 的 img-shared，无新图）-> 0 AI 消耗仍自动重打快照
    const aiCallsBeforeDrift = aiRun.mock.calls.length;
    sqlite.exec(`
      INSERT INTO products (id, name, brand, series, category, spu, images, updated_at)
        VALUES ('p-mug-5', '格蕾丝马克杯 05', 'ASTIER DE VILLATTE', 'Grace', '马克杯', 'TSSGRC05', '["img-shared"]', 301);
      INSERT INTO product_projection (product_id, min_price, total_available, active_variant_count)
        VALUES ('p-mug-5', 1200, 1, 1);
    `);

    const enq3 = await svc.enqueueMissingSellableImages({ limit: 3000 });
    expect(enq3.enqueued).toBe(0);
    const sync3 = await svc.syncPendingBatch({ maxItems: 20 });
    expect(sync3.processed).toBe(0);
    expect(sync3.snapshotPublished).toBe(true);
    expect(sync3.snapshot.vectorCount).toBe(7);
    expect(aiRun).toHaveBeenCalledTimes(aiCallsBeforeDrift);

    // 6. 原地替换 files.content_hash（合法 64 位 SHA-256 变更）-> 自动重置为 pending 并重编码
    const replacedBytes = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 7, 7, 7, 7,
    ]);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', replacedBytes));
    const replacedSha256 = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
    r2Map.set('cas-new-hd-key', replacedBytes);
    sqlite
      .prepare('UPDATE files SET content_hash = ? WHERE id = ?')
      .run(replacedSha256, 'img-new-hd');

    const enq4 = await svc.enqueueMissingSellableImages({ limit: 3000 });
    expect(enq4.invalidated).toBe(1);
    const sync4 = await svc.syncPendingBatch({ maxItems: 20 });
    expect(sync4.processed).toBe(1);
    expect(aiRun).toHaveBeenCalledTimes(aiCallsBeforeDrift + 1);

    sqlite.close();
  });

  it('migrates shared file_id ownership instead of deleting, skips external/deleted files, and deactivates active snapshot when all publishable vectors are removed', async () => {
    const { env, sqlite, r2Map } = createTestEnv();
    const svc = new VisualSearchService(env);

    // 种子：共享图片 img-shared、软删图片 img-soft-del、外链图片 img-ext-file
    r2Map.set('img-shared', FAKE_JPEG);
    sqlite.exec(`
      INSERT INTO files (id, storage_key, is_deleted) VALUES
        ('img-shared', 'img-shared', 0),
        ('img-soft-del', 'img-soft-del', 1),
        ('img-ext-file', 'https://cdn.example.com/ext.jpg', 0);
      INSERT INTO products (id, name, brand, series, category, spu, images, updated_at) VALUES
        ('p-share-a', '共享杯 A', 'ASTIER', 'Grace', '马克杯', 'SH-A', '["img-shared"]', 200),
        ('p-share-b', '共享杯 B', 'ASTIER', 'Grace', '马克杯', 'SH-B', '["img-shared","img-soft-del","img-ext-file","https://external.example/direct.jpg"]', 201);
      INSERT INTO product_projection (product_id, min_price, total_available, active_variant_count) VALUES
        ('p-share-a', 1000, 1, 1),
        ('p-share-b', 1000, 1, 1);
      INSERT INTO product_image_embeddings (file_id, product_id, is_primary, content_hash, model_id, dimensions, status, updated_at)
        VALUES ('img-shared', 'p-share-a', 1, 'hash-shared', '@cf/google/embeddinggemma-300m', 64, 'ready', 200);
    `);

    // 1. [H5] p-share-a 下架时，img-shared 仍被在售 p-share-b 引用 -> 迁移归属到 p-share-b，不标 deleted
    sqlite.exec("UPDATE product_projection SET active_variant_count = 0 WHERE product_id = 'p-share-a'");
    const dirtyRes1 = await markVisualIndexDirty({
      db: env.DB,
      env,
      event: { aggregate_type: 'product', aggregate_id: 'p-share-a', payload_json: '{}' },
    });
    expect(dirtyRes1.markedDeleted).toBe(0);
    expect(dirtyRes1.migratedOwners).toBe(1);
    const sharedRow = sqlite
      .prepare("SELECT product_id, status FROM product_image_embeddings WHERE file_id = 'img-shared'")
      .get();
    expect(sharedRow).toEqual({ product_id: 'p-share-b', status: 'ready' });

    // 2. [H5] p-share-b 更新事件：软删图、外链 storage_key 与直接 http URL 均不入队 pending
    const dirtyRes2 = await markVisualIndexDirty({
      db: env.DB,
      env,
      event: { aggregate_type: 'product', aggregate_id: 'p-share-b', payload_json: '{}' },
    });
    expect(dirtyRes2.markedPending).toBe(0);
    const allEmbIds = sqlite
      .prepare('SELECT file_id FROM product_image_embeddings ORDER BY file_id')
      .all()
      .map((r) => r.file_id);
    expect(allEmbIds).toEqual(['img-shared']);

    // 3. [L6] 发布有效快照后，将全部在售商品下架并清理 -> 旧活跃快照显式置 is_active = 0
    await svc.enqueueMissingSellableImages();
    const syncInitial = await svc.syncPendingBatch({ maxItems: 10 });
    expect(syncInitial.snapshotPublished).toBe(true);
    expect(await svc.indexStore.getActiveSnapshotMeta()).not.toBeNull();

    sqlite.exec('UPDATE product_projection SET active_variant_count = 0');
    await markVisualIndexDirty({
      db: env.DB,
      env,
      event: {
        aggregate_type: 'product',
        aggregate_id: 'p-plate',
        payload_json: JSON.stringify({ productIds: ['p-plate', 'p-vase', 'p-share-b'] }),
      },
    });
    const syncEmpty = await svc.syncPendingBatch({ maxItems: 10 });
    expect(syncEmpty.snapshotPublished).toBe(false);
    expect(syncEmpty.deletedCleaned).toBeGreaterThan(0);
    expect(await svc.indexStore.getActiveSnapshotMeta()).toBeNull();

    sqlite.close();
  });
});
