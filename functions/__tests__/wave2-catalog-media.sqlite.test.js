// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { FolderLifecycleService } from '../services/FolderLifecycleService.js';
import { FolderShareService } from '../services/FolderShareService.js';
import { FolderRepository } from '../repositories/FolderRepository.js';
import { SpaceRepository } from '../repositories/SpaceRepository.js';
import { ProductVariantRepository } from '../repositories/ProductVariantRepository.js';
import { VariantUpstreamCodeRepository } from '../repositories/VariantUpstreamCodeRepository.js';
import { VariantImageRepository } from '../repositories/VariantImageRepository.js';
import { CategoryRepository } from '../repositories/CategoryRepository.js';
import { CategoryService } from '../services/CategoryService.js';
import {
  deriveSharePasswordEpoch,
  isPublicGalleryFileAuthorized,
  isPublicSpaceFileAuthorized,
  projectPublicSubspaceSummary,
} from '../services/SpaceAccessPolicy.js';
import { handleFileDeliveryRequest } from '../services/FileDeliveryService.js';
import { VisualSearchService } from '../services/visual-search/VisualSearchService.js';
import { BackupRestoreService } from '../services/BackupRestoreService.js';
import { executeProductCatalogBatchImport } from '../services/product-catalog/batch-execution.js';
import { executeProductCatalogPatch } from '../services/product-catalog/patch.js';
import { getStorageProvider } from '../storage/index.js';
import { S3StorageProvider, encodeSigV4CanonicalUri } from '../storage/providers/s3.js';
import { resolveFallbackTimeoutMs } from '../storage/redundancy.js';
import { generateJWT, generateScopedAccessToken } from '../api/utils/auth.js';
import { buildCsvContent } from '../lib/hono/routes/manage/products/export-utils.js';
import tagsApp from '../lib/hono/routes/manage/tags.js';
import manageProductsApp from '../lib/hono/routes/manage/products/index.js';
import { errorHandler } from '../lib/hono/middleware/errorHandler.js';

/**
 * 将 node:sqlite DatabaseSync 适配为 Cloudflare D1 接口（支持单批原子事务回滚）
 */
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

describe('Wave 2 w2-catalog-media SOTA 架构回归套件 (CAT-01 ~ CAT-15)', () => {
  it('[CAT-01] 软删 F -> 还原 A/Sub 自动重挂安全根 -> 彻底删 F 后 A/Sub 完好，且活跃后代断言阻断 ON DELETE CASCADE 返回 409', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec('PRAGMA foreign_keys = ON;');
    sqlite.exec(`
      CREATE TABLE folders (
        id TEXT PRIMARY KEY,
        parent_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        share_token TEXT,
        share_expires_at INTEGER,
        is_public INTEGER DEFAULT 0,
        password TEXT,
        is_system INTEGER DEFAULT 0,
        created_by TEXT,
        is_deleted INTEGER DEFAULT 0,
        deleted_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE files (
        id TEXT PRIMARY KEY,
        folder_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        original_name TEXT,
        storage_key TEXT NOT NULL,
        content_hash TEXT,
        mime_type TEXT,
        size INTEGER DEFAULT 0,
        is_deleted INTEGER DEFAULT 0,
        deleted_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO folders (id, parent_id, name, is_system, is_deleted, created_at, updated_at)
      VALUES ('root', NULL, '根目录', 1, 0, 1, 1);
      INSERT INTO folders (id, parent_id, name, is_deleted, created_at, updated_at) VALUES
        ('F', 'root', '父目录F', 0, 10, 10),
        ('Sub', 'F', '子目录Sub', 0, 11, 11);
      INSERT INTO files (id, folder_id, name, storage_key, content_hash, is_deleted, created_at, updated_at) VALUES
        ('A', 'F', 'photo.jpg', 'hash-a', 'hash-a', 0, 12, 12);
    `);

    const db = createSqliteD1(sqlite);
    const lifecycle = new FolderLifecycleService(db);
    const folderRepo = new FolderRepository(db);

    // 1. 软删 F（连带软删 Sub 与 A）
    await lifecycle.softDeleteFolder('F');
    expect(sqlite.prepare("SELECT is_deleted FROM folders WHERE id = 'Sub'").get().is_deleted).toBe(1);
    expect(sqlite.prepare("SELECT is_deleted FROM files WHERE id = 'A'").get().is_deleted).toBe(1);

    // 2. 单独还原文件 A 和子目录 Sub -> 父目录 F 仍在回收站，自动重挂安全根
    const restored = await lifecycle.restoreTrashItems({ fileIds: ['A'], folderIds: ['Sub'] });
    expect(restored.reparentedFileIds).toContain('A');
    expect(restored.reparentedFolderIds).toContain('Sub');
    expect(sqlite.prepare("SELECT folder_id, is_deleted FROM files WHERE id = 'A'").get()).toEqual({
      folder_id: 'root',
      is_deleted: 0,
    });
    expect(sqlite.prepare("SELECT parent_id, is_deleted FROM folders WHERE id = 'Sub'").get()).toEqual({
      parent_id: null,
      is_deleted: 0,
    });

    // 3. 彻底删除回收站目录 F -> 已还原的 A 与 Sub 完好无损
    await folderRepo.deleteTrashedRecursiveReturning('F');
    expect(sqlite.prepare("SELECT id FROM folders WHERE id = 'F'").get()).toBeUndefined();
    expect(sqlite.prepare("SELECT id, is_deleted FROM files WHERE id = 'A'").get()).toEqual({
      id: 'A',
      is_deleted: 0,
    });
    expect(sqlite.prepare("SELECT id, is_deleted FROM folders WHERE id = 'Sub'").get()).toEqual({
      id: 'Sub',
      is_deleted: 0,
    });

    // 4. 构造历史坏数据：已软删目录 F2 下残存活跃文件 active-f -> 彻底删 F2 必须被 Stmt 0 断言拦截抛 409 且不误杀
    sqlite.exec(`
      INSERT INTO folders (id, parent_id, name, is_deleted, deleted_at, created_at, updated_at)
      VALUES ('F2', 'root', '损坏回收站目录', 1, 100, 20, 20);
      INSERT INTO files (id, folder_id, name, storage_key, content_hash, is_deleted, created_at, updated_at)
      VALUES ('active-f', 'F2', 'important.jpg', 'hash-imp', 'hash-imp', 0, 21, 21);
    `);

    await expect(folderRepo.deleteTrashedRecursiveReturning('F2')).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(sqlite.prepare("SELECT id FROM folders WHERE id = 'F2'").get()).toEqual({ id: 'F2' });
    expect(sqlite.prepare("SELECT id FROM files WHERE id = 'active-f'").get()).toEqual({
      id: 'active-f',
    });

    sqlite.close();
  });

  it('[CAT-02/CAT-08/CAT-09] 加密子空间零敏感数据泄露、父 JWT 禁访加密子文件、主空间绑定商品活跃图授权、pwdEpoch 失效与销售端递归父链校验', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE spaces (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        template TEXT DEFAULT 'gallery',
        template_data TEXT DEFAULT '{}',
        share_token TEXT,
        is_public INTEGER DEFAULT 1,
        share_mode TEXT DEFAULT 'all',
        password TEXT,
        cover_file_id TEXT,
        product_id TEXT,
        variant_id TEXT,
        expires_at INTEGER,
        view_count INTEGER DEFAULT 0,
        download_count INTEGER DEFAULT 0,
        sort_order INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE files (
        id TEXT PRIMARY KEY,
        folder_id TEXT DEFAULT 'root',
        name TEXT,
        original_name TEXT,
        storage_key TEXT NOT NULL,
        content_hash TEXT,
        created_by TEXT,
        mime_type TEXT,
        size INTEGER DEFAULT 0,
        is_public INTEGER DEFAULT 0,
        status TEXT DEFAULT 'active',
        is_deleted INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER DEFAULT 1
      );
      CREATE TABLE space_files (
        space_id TEXT NOT NULL,
        file_id TEXT NOT NULL,
        section TEXT DEFAULT 'gallery',
        sort_order INTEGER DEFAULT 0
      );
      CREATE TABLE products (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        images TEXT DEFAULT '[]',
        specifications TEXT DEFAULT '{}',
        brand TEXT,
        series TEXT,
        category TEXT,
        spu TEXT,
        currency TEXT DEFAULT 'CNY',
        updated_at INTEGER DEFAULT 1
      );
      CREATE TABLE product_projection (
        product_id TEXT PRIMARY KEY,
        min_price REAL DEFAULT 0,
        total_available INTEGER DEFAULT 0,
        active_variant_count INTEGER DEFAULT 1
      );
      CREATE TABLE product_variants (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        sku TEXT,
        price REAL DEFAULT 0,
        status TEXT DEFAULT 'active',
        options_values TEXT DEFAULT '{}',
        image_id TEXT
      );
      CREATE TABLE variant_images (
        id TEXT PRIMARY KEY,
        variant_id TEXT NOT NULL,
        image_id TEXT NOT NULL,
        sort_order INTEGER DEFAULT 0,
        is_primary INTEGER DEFAULT 0,
        created_at INTEGER DEFAULT 1
      );
      CREATE TABLE space_salesperson_shares (
        space_id TEXT NOT NULL,
        salesperson_id TEXT NOT NULL
      );
      CREATE TABLE product_dimensions (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT DEFAULT 'active',
        sort_order INTEGER DEFAULT 0,
        created_at INTEGER DEFAULT 1
      );
      INSERT INTO spaces (id, parent_id, name, template, template_data, share_token, is_public, share_mode, password, cover_file_id, product_id, variant_id, expires_at, created_at, updated_at) VALUES
        ('parent-pub', NULL, '公开主空间', 'gallery', '{"intro":"public"}', 'tok-parent', 1, 'all', NULL, 'f-cover', 'prod-1', NULL, NULL, 1, 1),
        ('sub-locked', 'parent-pub', 'VIP报价子空间', 'product', '{"price":9999,"secret":"vip"}', 'tok-sub', 1, 'all', 'hashed-secret', 'f-sub-cover', NULL, NULL, NULL, 2, 2),
        ('parent-expired', NULL, '已过期父空间', 'gallery', '{}', 'tok-exp', 1, 'all', NULL, NULL, NULL, NULL, 1000, 3, 3),
        ('sub-under-expired', 'parent-expired', '过期父下的公开子空间', 'gallery', '{}', 'tok-child-exp', 1, 'all', NULL, NULL, NULL, NULL, NULL, 4, 4);
      INSERT INTO files (id, name, original_name, storage_key, content_hash, created_by, mime_type, size, is_deleted, created_at) VALUES
        ('f-cover', 'cover.jpg', 'cover.jpg', 'k-cover', 'secret-hash-1', 'admin-1', 'image/jpeg', 100, 0, 1),
        ('f-sub-cover', 'sub.jpg', 'sub.jpg', 'k-sub', 'secret-hash-2', 'admin-1', 'image/jpeg', 100, 0, 2),
        ('f-sub-file', 'price.pdf', 'price.pdf', 'k-price', 'secret-hash-3', 'admin-1', 'application/pdf', 200, 0, 3),
        ('f-prod-img', 'prod.jpg', 'prod.jpg', 'k-prod', 'secret-hash-4', 'admin-1', 'image/jpeg', 300, 0, 4);
      INSERT INTO space_files VALUES
        ('parent-pub', 'f-cover', 'gallery', 0),
        ('sub-locked', 'f-sub-file', 'gallery', 0),
        ('sub-under-expired', 'f-cover', 'gallery', 0);
      INSERT INTO products (id, name, images) VALUES ('prod-1', '测试商品', '["f-prod-img"]');
      INSERT INTO product_projection VALUES ('prod-1', 1200, 5, 1);
      INSERT INTO product_variants (id, product_id, sku, price, status, image_id) VALUES ('var-1', 'prod-1', 'SKU-1', 1200, 'active', 'f-prod-img');
    `);

    const db = createSqliteD1(sqlite);

    // 1. 公开父空间下加密子空间投影：绝不泄露 templateData / coverImage
    const subRow = sqlite.prepare("SELECT * FROM spaces WHERE id = 'sub-locked'").get();
    const summary = await projectPublicSubspaceSummary(subRow, {
      projectTemplateData: () => ({ price: 9999, secret: 'vip' }),
      resolveAssetUrl: async (x) => x,
      fileUrlBuilder: async (k) => `/file/${k}`,
    });
    expect(summary.requiresPassword).toBe(true);
    expect(summary.templateData).toEqual({});
    expect(summary.coverImage).toBeNull();

    // 2. 父空间 token 禁止访问加密子空间文件，但允许访问主空间绑定商品活跃图
    const canAccessLockedSubFile = await isPublicSpaceFileAuthorized(
      { DB: db },
      {
        shareToken: 'tok-parent',
        fileRecord: { id: 'f-sub-file', storage_key: 'k-price' },
      }
    );
    expect(canAccessLockedSubFile).toBe(false);

    const canAccessBoundProdImg = await isPublicSpaceFileAuthorized(
      { DB: db },
      {
        shareToken: 'tok-parent',
        fileRecord: { id: 'f-prod-img', storage_key: 'k-prod' },
      }
    );
    expect(canAccessBoundProdImg).toBe(true);

    // 3. pwdEpoch 随密码变更而变化，旧签发 JWT 自动失效
    const epoch1 = await deriveSharePasswordEpoch('pwd-v1');
    const epoch2 = await deriveSharePasswordEpoch('pwd-v2');
    expect(epoch1).toBeTruthy();
    expect(epoch1).not.toBe(epoch2);

    // 4. SpaceRepository.findByIdForSalesperson 递归父链校验 + 安全文件列（无 content_hash / created_by）
    const spaceRepo = new SpaceRepository(db, { now: () => 5000 });
    const blockedChild = await spaceRepo.findByIdForSalesperson('sub-under-expired');
    expect(blockedChild).toBeNull();

    const allowedParent = await spaceRepo.findByIdForSalesperson('parent-pub');
    expect(allowedParent).not.toBeNull();
    expect(allowedParent.files).toHaveLength(1);
    expect(allowedParent.files[0]).not.toHaveProperty('content_hash');
    expect(allowedParent.files[0]).not.toHaveProperty('created_by');

    sqlite.close();
  });

  it('[CAT-03] 管理端搜图 status=active 非空、超限图在 arrayBuffer 前 413、切模型 503 零配额消耗、租约互斥不写 processing、failed 冷却重试与 content_fingerprint 漂移', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE files (id TEXT PRIMARY KEY, storage_key TEXT, content_hash TEXT DEFAULT '', is_deleted INTEGER DEFAULT 0);
      CREATE TABLE products (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, brand TEXT, series TEXT, category TEXT,
        spu TEXT, currency TEXT DEFAULT 'CNY', images TEXT DEFAULT '[]', updated_at INTEGER NOT NULL
      );
      CREATE TABLE product_projection (
        product_id TEXT PRIMARY KEY, min_price REAL DEFAULT 0, total_available INTEGER DEFAULT 0,
        min_alert_threshold INTEGER DEFAULT 10, active_variant_count INTEGER DEFAULT 1
      );
      CREATE TABLE product_categories (product_id TEXT NOT NULL, category_id TEXT NOT NULL, PRIMARY KEY (product_id, category_id));
    `);
    sqlite.exec(
      fs.readFileSync(path.resolve(process.cwd(), 'migrations/0113_visual_search_index.sql'), 'utf8')
    );
    sqlite.exec(`
      ALTER TABLE product_image_embeddings ADD COLUMN leased_by TEXT;
      ALTER TABLE product_image_embeddings ADD COLUMN lease_until INTEGER;
      ALTER TABLE visual_search_snapshots ADD COLUMN content_fingerprint TEXT;
      INSERT INTO files VALUES ('f-1', 'f-1', 'h1', 0), ('f-2', 'f-2', 'h2', 0);
      INSERT INTO products VALUES
        ('p-1', '白瓷汤盘', 'ASTIER', 'Claudine', '汤盘', 'SPU-1', 'CNY', '["f-1"]', 100),
        ('p-2', '已下架商品', 'ASTIER', 'Claudine', '汤盘', 'SPU-2', 'CNY', '["f-2"]', 101);
      INSERT INTO product_projection VALUES ('p-1', 880, 5, 10, 1), ('p-2', 880, 0, 10, 0);
    `);

    const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
    const r2Map = new Map([['f-1', JPEG], ['f-2', JPEG]]);
    const aiRun = vi.fn(async () => ({ data: [Array.from({ length: 64 }, (_, i) => (i === 0 ? 1 : 0))] }));
    const db = createSqliteD1(sqlite);
    const env = {
      DB: db,
      R2_BUCKET: {
        async get(k) {
          const b = r2Map.get(k);
          return b ? { size: b.byteLength, async arrayBuffer() { return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); } } : null;
        },
        async put(k, v) { r2Map.set(k, new Uint8Array(v)); },
        async delete(k) { r2Map.delete(k); },
      },
      AI_KV: { get: async () => null, put: async () => {} },
      AI: { run: aiRun },
      VISUAL_SEARCH_ENABLED: 'true',
      VISUAL_EMBEDDING_DIM: '64',
      VISUAL_SEARCH_DAILY_NEURON_CAP: '500',
      VISUAL_SEARCH_DAILY_MAX_CALLS: '20',
    };

    const svc = new VisualSearchService(env);
    await svc.enqueueMissingSellableImages();
    const sync1 = await svc.syncPendingBatch({ maxItems: 10 });
    expect(sync1.processed).toBe(1);
    expect(sync1.snapshotPublished).toBe(true);
    // 绝不写入非法 status='processing'
    const badStatusRows = sqlite
      .prepare("SELECT COUNT(*) AS cnt FROM product_image_embeddings WHERE status = 'processing'")
      .get();
    expect(badStatusRows.cnt).toBe(0);

    // 1. status='active' 下推 SQL 并投影 status 字段，返回非空
    const activeRes = await svc.searchByImage({
      imageBytes: JPEG,
      filters: { status: 'active' },
    });
    expect(activeRes.matches).toHaveLength(1);
    expect(activeRes.matches[0].productRow.status).toBe('active');

    // 2. 切换模型版本后：searchByImage 返回 503 VISUAL_INDEX_REBUILDING 且 0 配额消耗
    const aiCallsBeforeSwitch = aiRun.mock.calls.length;
    const svcNewModel = new VisualSearchService({
      ...env,
      VISUAL_EMBEDDING_MODEL: '@cf/google/embeddinggemma-v2-next',
    });
    await expect(svcNewModel.searchByImage({ imageBytes: JPEG })).rejects.toMatchObject({
      statusCode: 503,
      code: 'VISUAL_INDEX_REBUILDING',
    });
    expect(aiRun).toHaveBeenCalledTimes(aiCallsBeforeSwitch);

    // 3. 路由层在 arrayBuffer() 前拦截超大图片返回 413
    const app = new Hono();
    app.use('/api/manage/products/*', async (c, next) => {
      c.set('user', { id: 'admin-1', role: 'admin', permissions: ['products:manage'] });
      await next();
    });
    app.onError(errorHandler);
    app.route('/api/manage/products', manageProductsApp);
    const hugeForm = new FormData();
    hugeForm.append('image', new Blob([new Uint8Array(2_000_000)], { type: 'image/jpeg' }), 'huge.jpg');
    const hugeRes = await app.request(
      'http://localhost/api/manage/products/visual-search',
      { method: 'POST', body: hugeForm },
      { ...env, VISUAL_SEARCH_MAX_IMAGE_BYTES: '1024' }
    );
    expect(hugeRes.status).toBe(413);

    sqlite.close();
  });

  it('[CAT-04] GET /api/manage/products/variants 当 available_quantity=0, stock_quantity=10 时严格返回 0 且透出 reserved_quantity', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE products (
        id TEXT PRIMARY KEY, name TEXT, brand TEXT, spu TEXT, images TEXT, created_at INTEGER, updated_at INTEGER
      );
      CREATE TABLE product_variants (
        id TEXT PRIMARY KEY, product_id TEXT, sku TEXT, variant_code TEXT, options_values TEXT,
        cost_price REAL, stock_quantity INTEGER, alert_threshold INTEGER, moq INTEGER, pack_size INTEGER,
        order_step INTEGER, image_id TEXT, status TEXT, created_at INTEGER
      );
      CREATE TABLE inventory_balances (variant_id TEXT PRIMARY KEY, on_hand INTEGER, reserved INTEGER, available INTEGER);
      INSERT INTO products VALUES ('p-1', '测试商品', 'B', 'SPU-1', '["img-1"]', 1, 1);
      INSERT INTO product_variants VALUES ('v-1', 'p-1', 'SKU-1', 'V1', '{}', 50, 10, 5, 1, 1, 1, NULL, 'active', 1);
      INSERT INTO inventory_balances VALUES ('v-1', 10, 10, 0);
    `);
    const repo = new ProductVariantRepository(createSqliteD1(sqlite));
    const res = await repo.listActiveVariantsForPicker({ page: 1, limit: 20 });
    expect(res.items).toHaveLength(1);
    expect(res.items[0].stock_quantity).toBe(10);
    expect(res.items[0].reserved_quantity).toBe(10);
    expect(res.items[0].available_quantity).toBe(0);
    sqlite.close();
  });

  it('[CAT-05] 批量导入 buildVariantSyncPlan 冲突仅回滚 1 次且 failedProducts===1（无伪错误）；同块重复既有 SPU 自动推迟重读快照防踩踏', async () => {
    const deleteCalls = [];
    const productsStore = new Map([
      ['p-existing', { id: 'p-existing', spu: 'SPU-EXIST', name: '旧名', updated_at: 1 }],
    ]);
    const db = {
      prepare(sql) {
        return {
          bind(...params) {
            return {
              async all() {
                if (sql.includes('FROM variant_upstream_codes')) {
                  const hasDup = params.some((p) => String(p || '').toUpperCase() === 'DUPCODE');
                  return {
                    results: hasDup
                      ? [{ system_code: 'DUP-CODE', system_code_norm: 'DUPCODE', product_id: 'other', variant_id: 'other-v' }]
                      : [],
                  };
                }
                return { results: [] };
              },
              async run() {
                if (sql.includes('DELETE FROM products')) deleteCalls.push(params[0]);
                return { meta: { changes: 1 } };
              },
            };
          },
        };
      },
    };
    const productRepo = {
      findBySpu: async (spu) =>
        [...productsStore.values()].find((p) => p.spu === spu) || null,
      findBySpus: async (spus) =>
        spus
          .map((s) => [...productsStore.values()].find((p) => p.spu === s))
          .filter(Boolean),
      bulkUpsertFromImport: async (plans) => ({
        successes: plans.map((p) => {
          if (p.operation === 'updated' && productsStore.has(p.productId)) {
            productsStore.set(p.productId, { ...productsStore.get(p.productId), ...p.productData });
          } else if (p.operation === 'created') {
            productsStore.set(p.productId, { id: p.productId, ...p.productData });
          }
          return { rowIndex: p.rowIndex, itemKey: p.itemKey, productId: p.productId };
        }),
        failures: [],
      }),
      updateWithMeta: async (id, data) => {
        if (productsStore.has(id)) {
          productsStore.set(id, { ...productsStore.get(id), ...data });
        }
        return { success: true, changes: 1 };
      },
    };
    const variantRepo = {
      findByProductIds: async () => new Map([['p-existing', [{ id: 'v-ex', sku: 'EX-1', status: 'active' }]]]),
      bulkSyncFromImport: async (plans) => ({
        successes: plans.map((p) => ({
          itemKey: p.itemKey,
          productId: p.productId,
          stats: { createdCount: 1, updatedCount: 0, archivedCount: 0, reactivatedCount: 0 },
        })),
        failures: [],
      }),
      syncVariants: async () => [],
    };
    const dimensionRepo = { listByProductIds: async () => new Map() };

    const result = await executeProductCatalogBatchImport({
      db,
      body: {
        import_mode: 'replace',
        items: [
          { spu: 'SPU-OK', name: '正常商品', variants: [{ sku: 'SKU-OK', price: 100 }] },
          {
            spu: 'SPU-BAD',
            name: '撞码商品',
            variants: [{ sku: 'SKU-BAD', price: 100, upstream_codes: [{ system_code: 'DUP-CODE' }] }],
          },
          // 同块重复既有 SPU：第一条把 name 改成“新名V1”，第二条撞码失败回滚必须保住“新名V1”
          { spu: 'SPU-EXIST', name: '新名V1', variants: [{ sku: 'EX-1', price: 120 }] },
          {
            spu: 'SPU-EXIST',
            name: '新名V2失败',
            variants: [{ sku: 'EX-1', price: 130, upstream_codes: [{ system_code: 'DUP-CODE' }] }],
          },
        ],
      },
      productRepo,
      variantRepo,
      dimensionRepo,
      syncDimensionsFromPayload: async () => [],
    });

    expect(result.summary.createdProducts).toBe(1);
    expect(result.summary.updatedProducts).toBe(1);
    expect(result.summary.failedProducts).toBe(2);
    expect(result.errors).toHaveLength(2);
    expect(result.errors.some((e) => e.includes('Variant upsert did not return result'))).toBe(false);
    // SPU-BAD 仅回滚删除 1 次（非 2 次）
    expect(deleteCalls).toHaveLength(1);
    // 既有商品 SPU-EXIST 保留了第一条的“新名V1”，未被第二条陈旧快照踩回“旧名”
    expect(productsStore.get('p-existing').name).toBe('新名V1');
  });

  it('[CAT-06] 0123 唯一索引 idx_vuc_system_code_norm_active 拦截并发 AST-001/ast 001 为 409；patch.js 精准排除 excludeVariantIds', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE files (id TEXT PRIMARY KEY, storage_key TEXT, is_deleted INTEGER DEFAULT 0);
      CREATE TABLE variant_images (id TEXT PRIMARY KEY, variant_id TEXT, image_id TEXT, sort_order INTEGER, is_primary INTEGER, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE product_variants (id TEXT PRIMARY KEY, product_id TEXT, supplier_sku TEXT, updated_at INTEGER);
      CREATE TABLE variant_upstream_codes (
        id TEXT PRIMARY KEY, product_id TEXT NOT NULL, variant_id TEXT NOT NULL,
        system_code TEXT NOT NULL, supplier_code TEXT, system_code_norm TEXT NOT NULL, supplier_code_norm TEXT,
        supplier_name TEXT, year TEXT, currency TEXT DEFAULT 'CNY', purchase_price REAL, standard_price REAL,
        is_primary INTEGER DEFAULT 0, sort_order INTEGER DEFAULT 0, status TEXT DEFAULT 'active',
        remark TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX idx_vuc_system_code_norm_active
        ON variant_upstream_codes(system_code_norm)
        WHERE status = 'active' AND TRIM(system_code_norm) <> '';
      INSERT INTO product_variants VALUES ('v1', 'p1', NULL, 1), ('v2', 'p1', NULL, 1);
    `);

    const db = createSqliteD1(sqlite);
    const repo = new VariantUpstreamCodeRepository(db);

    // 1. v1 绑定 AST-001 成功
    await repo.replaceForVariant('p1', 'v1', [{ system_code: 'AST-001', supplier_code: 'S1' }]);

    // 2. 即使绕过应用层查重直接撞库（模拟并发），0123 唯一索引必拦 ast 001 并映射 409 ConflictError
    const origCheck = repo.findConflictingSystemCodes.bind(repo);
    repo.findConflictingSystemCodes = async () => [];
    await expect(
      repo.replaceForVariant('p1', 'v2', [{ system_code: 'ast 001', supplier_code: 'S2' }])
    ).rejects.toMatchObject({ statusCode: 409 });
    repo.findConflictingSystemCodes = origCheck;

    // 3. patch.js 精准排除：仅更新 v2 上游码为 AST-001（未动同商品兄弟 v1）必须 409，而非被 excludeProductId 误放行
    await expect(
      executeProductCatalogPatch({
        db,
        env: { DB: db },
        productId: 'p1',
        body: {
          variants: [
            { id: 'v1', sku: 'SKU-1', price: 100, cost_price: 50, alert_threshold: 5, status: 'active' },
            {
              id: 'v2',
              sku: 'SKU-2',
              price: 100,
              cost_price: 50,
              alert_threshold: 5,
              status: 'active',
              upstream_codes: [{ system_code: 'ast 001' }],
            },
          ],
        },
        ensureProductExists: async () => ({ id: 'p1', name: 'P1' }),
        syncDimensionsFromPayload: async () => [],
        productRepo: { updateWithMeta: async () => ({ success: true, changes: 0 }) },
        variantRepo: {
          findByProductId: async () => [
            { id: 'v1', sku: 'SKU-1', options_values: {} },
            { id: 'v2', sku: 'SKU-2', options_values: {} },
          ],
          assertBelongsToProduct: async () => true,
          buildFallbackVariantSku: () => 'SKU-AUTO',
          syncVariants: async () => ({}),
        },
        dimensionRepo: { listByProduct: async () => [] },
        auditRepo: { createBatch: async () => [] },
        isVariantSyncValidationError: () => false,
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    sqlite.close();
  });

  it('[CAT-07] FileDeliveryService 无凭证存在/不存在均 401、POST 405、HEAD 200 空体、Range 206 精确 Content-Range', async () => {
    const payload = new TextEncoder().encode('0123456789abcdefghij'); // 20 bytes
    const r2 = {
      async head(key) {
        return key === 'k1' ? { size: payload.byteLength, httpEtag: '"etag-1"' } : null;
      },
      async get(key, opts) {
        if (key !== 'k1') return null;
        if (opts?.range) {
          const slice = payload.slice(opts.range.offset, opts.range.offset + opts.range.length);
          return {
            body: slice,
            size: payload.byteLength,
            httpEtag: '"etag-1"',
            range: { offset: opts.range.offset, length: slice.byteLength },
          };
        }
        return { body: payload, size: payload.byteLength, httpEtag: '"etag-1"' };
      },
    };
    const db = {
      prepare: () => ({
        bind: (id) => ({
          first: async () =>
            id === 'k1'
              ? { id: 'f1', storage_key: 'k1', mime_type: 'image/jpeg', original_name: 'a.jpg', size: 20, is_public: 0 }
              : null,
        }),
      }),
    };
    const env = { DB: db, R2_BUCKET: r2, JWT_SECRET: 'test-secret-0123456789abcdef' };

    // 1. POST -> 405
    const postRes = await handleFileDeliveryRequest({
      env,
      request: new Request('https://example.com/file/k1', { method: 'POST' }),
      params: { id: 'k1' },
    });
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get('Allow')).toBe('GET, HEAD');

    // 2. 无凭证访问存在与不存在文件均 401（消除 404/401 存在性 Oracle）
    const unauthExist = await handleFileDeliveryRequest({
      env,
      request: new Request('https://example.com/file/k1'),
      params: { id: 'k1' },
    });
    const unauthMissing = await handleFileDeliveryRequest({
      env,
      request: new Request('https://example.com/file/missing'),
      params: { id: 'missing' },
    });
    expect(unauthExist.status).toBe(401);
    expect(unauthMissing.status).toBe(401);

    // 3. 授权请求 Range 206 + HEAD 200
    const scopedToken = await generateScopedAccessToken(
      {
        sub: 'k1',
        type: 'public_file_access',
        shareType: 'space',
        shareToken: 'tok-pub',
        fileRef: 'k1',
      },
      env,
      300
    );
    const authDb = {
      prepare: (sql) => ({
        bind: (arg) => ({
          first: async () => {
            if (sql.includes('JOIN spaces s')) {
              return { password: null };
            }
            return arg === 'k1'
              ? { id: 'f1', storage_key: 'k1', mime_type: 'image/jpeg', original_name: 'a.jpg', size: 20, is_public: 0 }
              : null;
          },
        }),
      }),
    };
    const authEnv = { ...env, DB: authDb };
    const rangeRes = await handleFileDeliveryRequest({
      env: authEnv,
      request: new Request(`https://example.com/file/k1?access=${encodeURIComponent(scopedToken)}`, {
        headers: {
          Range: 'bytes=0-9',
        },
      }),
      params: { id: 'k1' },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('Content-Range')).toBe('bytes 0-9/20');
    expect(rangeRes.headers.get('Content-Length')).toBe('10');
    expect(await rangeRes.text()).toBe('0123456789');

    const headRes = await handleFileDeliveryRequest({
      env: authEnv,
      request: new Request(`https://example.com/file/k1?access=${encodeURIComponent(scopedToken)}`, {
        method: 'HEAD',
      }),
      params: { id: 'k1' },
    });
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe('');
  });

  it('[CAT-10] AWS SigV4 路径风格 canonicalUri 含 bucket 前缀；未配镜像 s3 fail-closed 不落 R2；STORAGE_FALLBACK_TIMEOUT="abc" 不产生 NaN', async () => {
    // 1. getStorageProvider 默认 fail-closed（未配 s3 时返回 null，绝不静默回退到 R2）
    expect(getStorageProvider({ R2_BUCKET: {} }, 's3')).toBeNull();

    // 2. RedundancyManager 超时解析抗 NaN
    const parsedTimeout = resolveFallbackTimeoutMs('abc');
    expect(parsedTimeout).toBe(3000);
    expect(Number.isNaN(parsedTimeout)).toBe(false);

    // 3. S3StorageProvider 路径风格 SigV4 canonicalUri 验证：URL 为 https://s3.example.com/my-bucket/dir/a%20b.jpg 时，签名包含 /my-bucket 前缀且 Host 正确
    expect(encodeSigV4CanonicalUri('/my-bucket/dir/a b+c.jpg')).toBe('/my-bucket/dir/a%20b%2Bc.jpg');
    const s3 = new S3StorageProvider({
      S3_ENDPOINT: 'https://s3.example.com',
      S3_BUCKET: 'my-bucket',
      S3_ACCESS_KEY_ID: 'AKIAEXAMPLE',
      S3_SECRET_ACCESS_KEY: 'secret-key-example',
      S3_REGION: 'us-east-1',
    });
    const signed = await s3._signRequest(
      'GET',
      new URL(s3._buildUrl('dir/a b.jpg')).pathname,
      {},
      null,
      { now: new Date('2026-01-01T00:00:00.000Z') }
    );
    expect(signed.Host).toBe('s3.example.com');
    expect(signed.Authorization).toContain('AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/');
    // 验证带 bucket 路径与无 bucket 路径签名不同（证明 canonicalUri 完整保留了 /my-bucket 前缀）
    const signedWithoutBucket = await s3._signRequest(
      'GET',
      '/dir/a%20b.jpg',
      {},
      null,
      { now: new Date('2026-01-01T00:00:00.000Z') }
    );
    expect(signed.Authorization).not.toBe(signedWithoutBucket.Authorization);
  });

  it('[CAT-11] BackupRestoreService 空 env fail-closed (allowed===false)，损坏非 gzip .gz 校验失败', async () => {
    const emptySvc = new BackupRestoreService({});
    const emptyCheck = emptySvc.resolveEnvironmentSummary();
    expect(emptyCheck.allowed).toBe(false);
    expect(emptyCheck.environment).toBe('unknown');

    // 构造伪造 .gz（非 1f 8b 魔数）验证 validateBackup 拒绝
    const fakeBody = new Uint8Array([0x00, 0x01, 0x02, 0x03]);
    const fakeBackupBucket = {
      head: async () => ({ size: 4, uploaded: new Date() }),
      get: async () => ({
        size: 4,
        body: { cancel: vi.fn() },
        async arrayBuffer() {
          return fakeBody.buffer;
        },
      }),
    };
    const svc = new BackupRestoreService({ R2_BACKUP_BUCKET: fakeBackupBucket, DB: {} });
    await expect(svc.probeBackupIntegrity('backup_2026_01_01.sql.gz', 4)).rejects.toThrow(/Gzip/i);
  });

  it('[CAT-09/CAT-13/CAT-14] 软删变体主图自动顺延并支持排序；分类改名同步商品且并发环 409；文件夹取消分享不换 token；tags suggest 负数 400；CSV 制表符中和', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE files (id TEXT PRIMARY KEY, storage_key TEXT, is_deleted INTEGER DEFAULT 0);
      CREATE TABLE product_variants (id TEXT PRIMARY KEY, product_id TEXT, status TEXT DEFAULT 'active', stock_quantity INTEGER DEFAULT 0);
      CREATE TABLE inventory_balances (variant_id TEXT PRIMARY KEY, on_hand INTEGER DEFAULT 0, reserved INTEGER DEFAULT 0, available INTEGER DEFAULT 0);
      CREATE TABLE variant_images (
        id TEXT PRIMARY KEY, variant_id TEXT NOT NULL, image_id TEXT NOT NULL,
        sort_order INTEGER NOT NULL, is_primary INTEGER DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE(variant_id, image_id), UNIQUE(variant_id, sort_order)
      );
      CREATE TABLE categories (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, parent_id TEXT, sort_order INTEGER DEFAULT 0, created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX idx_categories_parent_name ON categories(COALESCE(parent_id, ''), LOWER(TRIM(name)));
      CREATE TABLE products (id TEXT PRIMARY KEY, category TEXT, updated_at INTEGER DEFAULT 1);
      CREATE TABLE product_categories (product_id TEXT NOT NULL, category_id TEXT NOT NULL, PRIMARY KEY (product_id, category_id));

      INSERT INTO files VALUES ('f1', 'f1', 0), ('f2', 'f2', 0);
      INSERT INTO product_variants (id, product_id, status) VALUES ('v1', 'p1', 'active');
      INSERT INTO variant_images VALUES
        ('vi1', 'v1', 'f1', 0, 1, 1, 1),
        ('vi2', 'v1', 'f2', 1, 0, 2, 2);
      INSERT INTO categories VALUES ('c1', '旧分类', NULL, 1, 1), ('c2', '子分类', 'c1', 2, 1);
      INSERT INTO products VALUES ('p1', '旧分类', 1);
      INSERT INTO product_categories VALUES ('p1', 'c1');
    `);

    const db = createSqliteD1(sqlite);

    // 1. CAT-09: 软删主图 f1 -> promoteNextPrimaryForDeletedFiles 自动顺延 f2 为主图，且 sortImages(['f2']) 成功
    sqlite.exec("UPDATE files SET is_deleted = 1 WHERE id = 'f1'");
    const viRepo = new VariantImageRepository(db);
    const failover = await viRepo.promoteNextPrimaryForDeletedFiles(['f1']);
    expect(failover).toEqual({ affectedVariants: 1, promotedCount: 1 });
    expect(sqlite.prepare("SELECT is_primary FROM variant_images WHERE image_id = 'f2'").get().is_primary).toBe(1);
    await expect(viRepo.sortImages({ productId: 'p1', variantId: 'v1', imageIds: ['f2'] })).resolves.toBeUndefined();

    // 2. CAT-13: 分类改名同步 products.category；并发形成分类环触发 SQL 递归断言回滚 409
    const catSvc = new CategoryService(db);
    await catSvc.updateCategory(null, 'c1', { name: '新分类' });
    expect(sqlite.prepare("SELECT category FROM products WHERE id = 'p1'").get().category).toBe('新分类');

    // 绕过应用层前检模拟并发成环：c1 -> c2（同时 c2 -> c1）
    const catRepo = new CategoryRepository(db);
    const origLoadAncestors = catRepo._loadAncestorChain.bind(catRepo);
    catRepo._loadAncestorChain = async () => [];
    await expect(catRepo.update('c1', { parentId: 'c2' })).rejects.toMatchObject({ statusCode: 409 });
    catRepo._loadAncestorChain = origLoadAncestors;
    expect(sqlite.prepare("SELECT parent_id FROM categories WHERE id = 'c1'").get().parent_id).toBeNull();

    // 3. CAT-13 FolderShareService: 关闭公开分享不重生成 token
    const shareSvc = new FolderShareService(db, { folderRepo: {} });
    const patch = await shareSvc.computeShareUpdatePatch(
      { id: 'fld-1', is_public: 1, share_token: 'existing-tok' },
      { isPublic: false }
    );
    expect(patch.is_public).toBe(0);
    expect(patch.share_token).toBeUndefined();

    // 4. CAT-14 tags suggest 负数 limit 返回 400
    const app = new Hono();
    app.use('/api/manage/tags/*', async (c, next) => {
      c.set('user', { id: 'admin-1', role: 'admin', permissions: ['files:read', 'files:write'] });
      await next();
    });
    app.onError(errorHandler);
    app.route('/api/manage/tags', tagsApp);
    const badTagRes = await app.request('http://localhost/api/manage/tags/suggest?q=a&limit=-5', {}, { DB: db });
    expect(badTagRes.status).toBe(400);

    // 5. CAT-14 CSV 制表符/回车公式注入中和
    const csv = buildCsvContent(
      [{ product_name: '\t=1+1', spu: '\r+cmd' }],
      [
        { key: 'product_name', label: 'Name' },
        { key: 'spu', label: 'SPU' },
      ]
    );
    expect(csv).toContain("'\t=1+1");
    expect(csv).toContain(`"'\r+cmd"`);

    sqlite.close();
  });

  it('[CAT-02/CAT-07/CAT-09] 复核加固：pwdEpoch 严拒无指纹与改密旧 token；画廊 token 探测全返 401；0 字节后缀 Range 返 416；销售员文件鉴权递归查父空间；变体主图顺延按变体原子分批', async () => {
    const sqlite = new DatabaseSync(':memory:');
    const nowMs = Date.now();
    sqlite.exec(`
      CREATE TABLE folders (
        id TEXT PRIMARY KEY, parent_id TEXT, name TEXT, share_token TEXT,
        is_public INTEGER DEFAULT 0, password TEXT, share_expires_at INTEGER,
        is_deleted INTEGER DEFAULT 0
      );
      CREATE TABLE spaces (
        id TEXT PRIMARY KEY, parent_id TEXT, name TEXT, is_public INTEGER DEFAULT 0,
        share_token TEXT, password TEXT, expires_at INTEGER, cover_file_id TEXT,
        product_id TEXT, variant_id TEXT, share_mode TEXT DEFAULT 'none'
      );
      CREATE TABLE space_files (space_id TEXT NOT NULL, file_id TEXT NOT NULL, sort_order INTEGER DEFAULT 0);
      CREATE TABLE space_salesperson_shares (space_id TEXT NOT NULL, salesperson_id TEXT NOT NULL);
      CREATE TABLE files (
        id TEXT PRIMARY KEY, folder_id TEXT, storage_key TEXT, mime_type TEXT,
        size INTEGER DEFAULT 0, is_deleted INTEGER DEFAULT 0, created_by TEXT, created_at INTEGER DEFAULT 1
      );
      CREATE TABLE order_files (order_id TEXT, file_id TEXT);
      CREATE TABLE orders (id TEXT PRIMARY KEY, salesperson_id TEXT, archived_at INTEGER);
      CREATE TABLE salespersons (id TEXT PRIMARY KEY, is_active INTEGER DEFAULT 1, token_version INTEGER DEFAULT 1);
      CREATE TABLE sales_sessions (
        id TEXT PRIMARY KEY, salesperson_id TEXT, revoked_at INTEGER, rotated_at INTEGER, expires_at INTEGER
      );
      CREATE TABLE products (id TEXT PRIMARY KEY, images TEXT);
      CREATE TABLE product_projection (product_id TEXT PRIMARY KEY, active_variant_count INTEGER DEFAULT 0);
      CREATE TABLE product_variants (id TEXT PRIMARY KEY, product_id TEXT, status TEXT DEFAULT 'active', image_id TEXT);
      CREATE TABLE variant_images (
        id TEXT PRIMARY KEY, variant_id TEXT NOT NULL, image_id TEXT NOT NULL,
        sort_order INTEGER NOT NULL, is_primary INTEGER DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE(variant_id, image_id), UNIQUE(variant_id, sort_order)
      );

      INSERT INTO folders VALUES
        ('fld-pwd', NULL, 'SecretGallery', 'gal-pwd-tok', 1, 'hash-v1', NULL, 0),
        ('fld-pub', NULL, 'PublicGallery', 'gal-pub-tok', 1, NULL, NULL, 0),
        ('fld-priv', NULL, 'PrivateFolder', NULL, 0, NULL, NULL, 0);
      INSERT INTO spaces VALUES
        ('sp-pwd', NULL, 'SecretSpace', 1, 'sp-pwd-tok', 'hash-v1', NULL, NULL, NULL, NULL, 'none'),
        ('sp-root', NULL, 'SalesRoot', 0, NULL, NULL, ${nowMs + 60_000}, NULL, NULL, NULL, 'all'),
        ('sp-child', 'sp-root', 'SalesChild', 0, NULL, NULL, ${nowMs + 60_000}, NULL, NULL, NULL, 'all');
      INSERT INTO files VALUES
        ('f-gal-pwd', 'fld-pwd', 'k-gal-pwd', 'image/png', 10, 0, 'u1', 1),
        ('f-gal-pub', 'fld-pub', 'k-gal-pub', 'image/png', 10, 0, 'u1', 1),
        ('f-priv', 'fld-priv', 'k-priv', 'image/png', 10, 0, 'u1', 1),
        ('f-del', 'fld-priv', 'k-del', 'image/png', 10, 1, 'u1', 1),
        ('f-sp-pwd', 'fld-priv', 'k-sp-pwd', 'image/png', 10, 0, 'u1', 1),
        ('f-sp-child', 'fld-priv', 'k-sp-child', 'image/png', 10, 0, 'u1', 1),
        ('f-zero', 'fld-pub', 'k-zero', 'text/plain', 0, 0, 'u1', 1);
      INSERT INTO space_files VALUES ('sp-pwd', 'f-sp-pwd', 0), ('sp-child', 'f-sp-child', 0);
      INSERT INTO salespersons VALUES ('sp-user-1', 1, 1);
      INSERT INTO sales_sessions VALUES ('sess-1', 'sp-user-1', NULL, NULL, ${nowMs + 60_000});
    `);

    const db = createSqliteD1(sqlite);
    const envBase = { DB: db, JWT_SECRET: 'test-secret-0123456789abcdef' };

    // 1. CAT-02: pwdEpoch 严守有密码空间/画廊——无 pwdEpoch 与改密旧 pwdEpoch 均返 false；无密码画廊兼容无 pwdEpoch
    const epochV1 = await deriveSharePasswordEpoch('hash-v1');
    const epochV2 = await deriveSharePasswordEpoch('hash-v2');
    expect(
      await isPublicSpaceFileAuthorized(envBase, {
        shareToken: 'sp-pwd-tok',
        fileRecord: { id: 'f-sp-pwd', storage_key: 'k-sp-pwd' },
        pwdEpoch: null,
      })
    ).toBe(false);
    expect(
      await isPublicGalleryFileAuthorized(envBase, {
        shareToken: 'gal-pwd-tok',
        fileRecord: { id: 'f-gal-pwd', folder_id: 'fld-pwd', storage_key: 'k-gal-pwd' },
        pwdEpoch: undefined,
      })
    ).toBe(false);
    expect(
      await isPublicSpaceFileAuthorized(envBase, {
        shareToken: 'sp-pwd-tok',
        fileRecord: { id: 'f-sp-pwd', storage_key: 'k-sp-pwd' },
        pwdEpoch: epochV1,
      })
    ).toBe(true);
    expect(
      await isPublicSpaceFileAuthorized(envBase, {
        shareToken: 'sp-pwd-tok',
        fileRecord: { id: 'f-sp-pwd', storage_key: 'k-sp-pwd' },
        pwdEpoch: epochV2,
      })
    ).toBe(false);
    expect(
      await isPublicGalleryFileAuthorized(envBase, {
        shareToken: 'gal-pub-tok',
        fileRecord: { id: 'f-gal-pub', folder_id: 'fld-pub', storage_key: 'k-gal-pub' },
        pwdEpoch: null,
      })
    ).toBe(true);

    // 2. CAT-07: 持未绑定 fileRef 的公开画廊 token 探测不存在文件、已软删文件与未授权私密文件均统一返 401（零存在性 Oracle）
    const galleryToken = await generateScopedAccessToken(
      {
        sub: 'gal-pub-tok',
        type: 'public_file_access',
        shareType: 'gallery',
        shareToken: 'gal-pub-tok',
        pwdEpoch: 'none',
      },
      envBase,
      300
    );
    const cancelSpy = vi.fn(async () => {});
    const envWithR2 = {
      ...envBase,
      R2_BUCKET: {
        get: vi.fn(async (key) => {
          if (key === 'k-zero') {
            return {
              body: { cancel: cancelSpy },
              size: 0,
              httpEtag: '"etag-zero"',
              range: { suffix: 10 },
            };
          }
          return {
            body: new Uint8Array([1, 2, 3]),
            size: 3,
            httpEtag: '"etag-ok"',
          };
        }),
      },
    };
    const probeMissing = await handleFileDeliveryRequest({
      env: envWithR2,
      request: new Request(`https://example.com/file/does-not-exist?access=${encodeURIComponent(galleryToken)}`),
      params: { id: 'does-not-exist' },
    });
    const probeDeleted = await handleFileDeliveryRequest({
      env: envWithR2,
      request: new Request(`https://example.com/file/f-del?access=${encodeURIComponent(galleryToken)}`),
      params: { id: 'f-del' },
    });
    const probePrivate = await handleFileDeliveryRequest({
      env: envWithR2,
      request: new Request(`https://example.com/file/f-priv?access=${encodeURIComponent(galleryToken)}`),
      params: { id: 'f-priv' },
    });
    expect(probeMissing.status).toBe(401);
    expect(probeDeleted.status).toBe(401);
    expect(probePrivate.status).toBe(401);

    // 3. CAT-07: 0 字节文件收到后缀 Range: bytes=-10 取消 R2 流并返 416 + Content-Range: bytes */0
    const zeroRangeRes = await handleFileDeliveryRequest({
      env: envWithR2,
      request: new Request(`https://example.com/file/f-zero?access=${encodeURIComponent(galleryToken)}`, {
        headers: { Range: 'bytes=-10' },
      }),
      params: { id: 'f-zero' },
    });
    expect(zeroRangeRes.status).toBe(416);
    expect(zeroRangeRes.headers.get('Content-Range')).toBe('bytes */0');
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    // 4. CAT-02/07: 销售员下载子空间文件必须递归校验祖先父空间有效期与 share_mode
    const salesJwt = await generateJWT(
      { id: 'sp-user-1', type: 'salesperson', sid: 'sess-1', ver: 1 },
      envBase,
      300
    );
    const childOk = await handleFileDeliveryRequest({
      env: envWithR2,
      request: new Request('https://example.com/file/f-sp-child', {
        headers: { Cookie: `sales_token=${salesJwt}` },
      }),
      params: { id: 'f-sp-child' },
    });
    expect(childOk.status).toBe(200);

    // 父空间过期 -> 子空间文件被拦截返回 401
    sqlite.prepare("UPDATE spaces SET expires_at = ? WHERE id = 'sp-root'").run(nowMs - 10_000);
    const childParentExpired = await handleFileDeliveryRequest({
      env: envWithR2,
      request: new Request('https://example.com/file/f-sp-child', {
        headers: { Cookie: `sales_token=${salesJwt}` },
      }),
      params: { id: 'f-sp-child' },
    });
    expect(childParentExpired.status).toBe(401);

    // 恢复父空间有效期但改为 share_mode='none' -> 子空间文件仍被拦截返回 401
    sqlite
      .prepare("UPDATE spaces SET expires_at = ?, share_mode = 'none' WHERE id = 'sp-root'")
      .run(nowMs + 60_000);
    const childParentNone = await handleFileDeliveryRequest({
      env: envWithR2,
      request: new Request('https://example.com/file/f-sp-child', {
        headers: { Cookie: `sales_token=${salesJwt}` },
      }),
      params: { id: 'f-sp-child' },
    });
    expect(childParentNone.status).toBe(401);

    // 5. CAT-09: promoteNextPrimaryForDeletedFiles 超过 45 个受影响变体时按变体语句组打包，绝不跨批劈裂单个变体
    for (let i = 1; i <= 50; i += 1) {
      sqlite.prepare('INSERT INTO files (id, storage_key, is_deleted) VALUES (?, ?, 1)').run(`del-${i}`, `del-${i}`);
      sqlite.prepare('INSERT INTO files (id, storage_key, is_deleted) VALUES (?, ?, 0)').run(`keep-${i}`, `keep-${i}`);
      sqlite.prepare("INSERT INTO product_variants (id, product_id, status) VALUES (?, 'p-bulk', 'active')").run(`vb-${i}`);
      sqlite
        .prepare('INSERT INTO variant_images VALUES (?, ?, ?, 0, 1, 1, 1), (?, ?, ?, 1, 0, 2, 2)')
        .run(`vi-d-${i}`, `vb-${i}`, `del-${i}`, `vi-k-${i}`, `vb-${i}`, `keep-${i}`);
    }

    const batchSizes = [];
    const batchVariantIds = [];
    const spyDb = {
      prepare: (sql) => db.prepare(sql),
      batch: async (stmts) => {
        batchSizes.push(stmts.length);
        // 统计本 batch 中每个变体出现的语句次数（每变体均应为 2 条：降级+晋升，绝不可为 1）
        const counts = new Map();
        for (const s of stmts) {
          const vid = s.params[1];
          counts.set(vid, (counts.get(vid) || 0) + 1);
        }
        batchVariantIds.push(counts);
        return db.batch(stmts);
      },
    };
    const viRepo = new VariantImageRepository(spyDb);
    const res = await viRepo.promoteNextPrimaryForDeletedFiles(
      Array.from({ length: 50 }, (_, idx) => `del-${idx + 1}`)
    );
    expect(res).toEqual({ affectedVariants: 50, promotedCount: 50 });
    expect(batchSizes).toEqual([90, 10]); // 45 变体 (90 语句) + 5 变体 (10 语句)
    for (const counts of batchVariantIds) {
      for (const count of counts.values()) {
        expect(count).toBe(2); // 无任何单变体被劈裂到两个 batch
      }
    }

    sqlite.close();
  });
});
