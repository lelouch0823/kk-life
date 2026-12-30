/**
 * M1 工具真实 SQLite 集成验证：
 * - getStoreInventory 跨店库存可见性策略（off / availability_only / exact_quantity）零越权泄露
 * - 空间密码 SQL 层不查出库 + 网关双重脱敏
 * - 文件/相册 is_deleted = 0 过滤与真实分页 SQL
 * - searchVariants / getGoodsOverviewList 分页 SQL 语法与翻页正确性
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createRealSqliteD1 } from '../../../../test/helpers/real-sqlite-d1.js';
import { executeAITool } from '../../../utils/ai-tool-executor.js';
import { StoreRepository } from '../../../repositories/StoreRepository.js';
import { StoreInventoryService } from '../../../services/StoreInventoryService.js';
import { SpaceRepository } from '../../../repositories/SpaceRepository.js';
import { FileRepository } from '../../../repositories/FileRepository.js';
import { AlbumRepository } from '../../../repositories/AlbumRepository.js';
import { ProductVariantRepository } from '../../../repositories/ProductVariantRepository.js';
import { ProductRepository } from '../../../repositories/ProductRepository.js';
import { GoodsOverviewRepository } from '../../../repositories/GoodsOverviewRepository.js';

const openDbs = [];
function makeDb() {
  const db = createRealSqliteD1();
  openDbs.push(db);
  return db;
}

afterEach(() => {
  while (openDbs.length) {
    try {
      openDbs.pop().close();
    } catch {
      // ignore
    }
  }
});

async function seedStoreEnv(db) {
  const ts = 1710000000000;
  await db
    .prepare(
      `INSERT INTO products (id, name, spu, created_at, updated_at) VALUES ('prod-m1', '测试花瓶', 'SPU-M1', ?, ?)`
    )
    .bind(ts, ts)
    .run();
  await db
    .prepare(
      `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, status, created_at, updated_at)
       VALUES ('var-m1', 'prod-m1', 'SKU-M1', 199, 80, 50, 'active', ?, ?)`
    )
    .bind(ts, ts)
    .run();

  const storeRepo = new StoreRepository(db);
  const storeA = await storeRepo.create({
    code: 'ST-M1-A',
    name: '本店A',
    isActive: true,
    hasLocalInventory: true,
    allowCrossStoreInventoryView: true,
    shareInventoryToPeers: true,
  });
  const storeB = await storeRepo.create({
    code: 'ST-M1-B',
    name: '他店B',
    isActive: true,
    hasLocalInventory: true,
    shareInventoryToPeers: true,
  });

  const seedService = new StoreInventoryService(db);
  await seedService.adjustStoreInventory(
    storeA.id,
    'var-m1',
    { mode: 'set', quantity: 6 },
    { scope: { mode: 'global' }, actor: { id: 'admin' } }
  );
  await seedService.adjustStoreInventory(
    storeB.id,
    'var-m1',
    { mode: 'set', quantity: 17 },
    { scope: { mode: 'global' }, actor: { id: 'admin' } }
  );

  const smUser = {
    id: 'sm-m1',
    role: 'store_manager',
    assignments: [{ role: 'store_manager', scope_type: 'store', scope_id: storeA.id }],
  };
  return { storeA, storeB, smUser };
}

describe('M1 真实 SQLite 工具安全验证', () => {
  it('getStoreInventory 在 off / availability_only / exact_quantity 下严格按策略裁剪他店精确数量', async () => {
    const db = makeDb();
    const { storeA, storeB, smUser } = await seedStoreEnv(db);

    for (const mode of ['off', 'availability_only', 'exact_quantity']) {
      const service = new StoreInventoryService(db);
      await service.setGlobalVisibilityMode(mode);
      // 每次新建实例避免 SettingsRepository 缓存干扰
      const freshService = new StoreInventoryService(db);

      const res = await executeAITool(
        'getStoreInventory',
        { variantIds: ['var-m1'] },
        { storeInventoryService: freshService, authzUser: smUser }
      );
      expect(res.error).toBeUndefined();
      const vis = res.visibility['var-m1'];
      // 本店永远可见精确现货
      expect(vis.ownStores.find((s) => s.storeId === storeA.id)?.onHand).toBe(6);

      const peerB = vis.peerStores.find((s) => s.storeId === storeB.id);
      if (mode === 'off' || mode === 'availability_only') {
        // 系统策略：锚点门店开启跨店查看时，全局 off 降级为 availability_only；
        // 两种模式下他店均绝不暴露 onHand 精确库存数量
        expect(vis.peerStores.every((s) => !('onHand' in s))).toBe(true);
        if (peerB) {
          expect(peerB.inStock).toBe(true);
          expect('onHand' in peerB).toBe(false);
        }
      } else {
        expect(peerB).toBeDefined();
        expect(peerB.onHand).toBe(17);
      }
    }

    // 锚点门店关闭跨店查看（allow_cross_store_inventory_view = 0）时强制 Fail-Closed 为 off，他店列表为空
    const storeRepo = new StoreRepository(db);
    await storeRepo.update(storeA.id, { allowCrossStoreInventoryView: false });
    const restrictedService = new StoreInventoryService(db);
    await restrictedService.setGlobalVisibilityMode('exact_quantity');
    const failClosedRes = await executeAITool(
      'getStoreInventory',
      { variantIds: ['var-m1'] },
      { storeInventoryService: new StoreInventoryService(db), authzUser: smUser }
    );
    expect(failClosedRes.visibility['var-m1'].visibilityMode).toBe('off');
    expect(failClosedRes.visibility['var-m1'].peerStores).toEqual([]);
    await storeRepo.update(storeA.id, { allowCrossStoreInventoryView: true });

    // store_manager 查他店现货列表（storeId 模式）直接拒绝
    const freshService = new StoreInventoryService(db);
    const crossList = await executeAITool(
      'getStoreInventory',
      { storeId: storeB.id },
      { storeInventoryService: freshService, authzUser: smUser }
    );
    expect(crossList.error).toBe(true);

    const ownList = await executeAITool(
      'getStoreInventory',
      { storeId: storeA.id },
      { storeInventoryService: freshService, authzUser: smUser }
    );
    expect(ownList.error).toBeUndefined();
    expect(ownList.items).toHaveLength(1);
    expect(ownList.items[0].onHand).toBe(6);
  });

  it('searchSpaces SQL 层不读取 password 列，返回 hasPassword 且零明文泄露', async () => {
    const db = makeDb();
    await db
      .prepare(
        `INSERT INTO spaces (id, name, description, is_public, password, created_at, updated_at)
         VALUES ('sp-pwd-1', 'VIP加密相册空间', '测试描述', 0, 'top-secret-space-pwd-999', 1000, 1000)`
      )
      .run();
    await db
      .prepare(
        `INSERT INTO spaces (id, name, description, is_public, password, created_at, updated_at)
         VALUES ('sp-open-2', '公开新品空间', '公开描述', 1, NULL, 2000, 2000)`
      )
      .run();

    const spaceRepo = new SpaceRepository(db);
    const viewerUser = {
      id: 'v-sp',
      role: 'viewer',
      assignments: [{ role: 'viewer', scope_type: 'global', scope_id: '*' }],
    };
    const page1 = await executeAITool(
      'searchSpaces',
      { limit: 1, page: 1 },
      { spaceRepo, authzUser: viewerUser }
    );
    expect(page1.total).toBe(2);
    expect(page1.items).toHaveLength(1);
    expect(page1.hasMore).toBe(true);

    const page2 = await executeAITool(
      'searchSpaces',
      { limit: 1, page: 2 },
      { spaceRepo, authzUser: viewerUser }
    );
    expect(page2.items).toHaveLength(1);

    const byKeyword = await executeAITool(
      'searchSpaces',
      { search: 'VIP加密' },
      { spaceRepo, authzUser: viewerUser }
    );
    expect(byKeyword.total).toBe(1);
    expect(byKeyword.items[0].hasPassword).toBe(true);
    expect(byKeyword.items[0].password).toBeUndefined();
    expect(JSON.stringify(byKeyword)).not.toContain('top-secret-space-pwd-999');
  });

  it('searchFiles / listAlbums 强制过滤 is_deleted = 0 并支持真实分页', async () => {
    const db = makeDb();
    const now = Date.now();
    await db
      .prepare(
        `INSERT INTO files (id, folder_id, name, original_name, size, mime_type, storage_key, is_deleted, created_at, updated_at)
         VALUES ('f-alive', 'root', '产品白底图.png', 'white.png', 1024, 'image/png', 'k1', 0, ?, ?),
                ('f-dead', 'root', '已删除产品图.png', 'dead.png', 1024, 'image/png', 'k2', 1, ?, ?)`
      )
      .bind(now, now, now, now)
      .run();

    const fileRepo = new FileRepository(db);
    const viewerUser = { id: 'v-f', role: 'viewer', permissions: ['files:read'] };
    const res = await executeAITool(
      'searchFiles',
      { search: '产品' },
      { fileRepo, authzUser: viewerUser }
    );
    expect(res.total).toBe(1);
    expect(res.items[0].id).toBe('f-alive');

    await db
      .prepare(
        `INSERT INTO albums (id, name, description, created_at, updated_at)
         VALUES ('alb-1', '夏季新品图集', '夏季', ?, ?)`
      )
      .bind(now, now)
      .run();
    const albumRepo = new AlbumRepository(db);
    const albRes = await executeAITool('listAlbums', {}, { albumRepo, authzUser: viewerUser });
    expect(albRes.total).toBe(1);
    expect(albRes.items[0].name).toBe('夏季新品图集');
    expect(albRes.items[0].fileCount).toBe(0);
  });

  it('M2 listAlbums：先分页再按页内相册聚合 file_count（排除软删文件，翻页不重不漏）', async () => {
    const db = makeDb();
    const baseTs = 1710000000000;
    // 25 个相册，每个相册关联 2 个正常文件 + 1 个软删文件
    for (let i = 1; i <= 25; i += 1) {
      const id = `alb-pg-${String(i).padStart(2, '0')}`;
      await db
        .prepare(
          `INSERT INTO albums (id, name, description, created_at, updated_at)
           VALUES (?, ?, '春季画册', ?, ?)`
        )
        .bind(id, `画册-${String(i).padStart(2, '0')}`, baseTs, baseTs + i * 1000)
        .run();
      for (let j = 1; j <= 3; j += 1) {
        const fileId = `f-${id}-${j}`;
        await db
          .prepare(
            `INSERT INTO files (id, folder_id, name, original_name, size, mime_type, storage_key, is_deleted, created_at, updated_at)
             VALUES (?, 'root', ?, 'a.png', 128, 'image/png', ?, ?, ?, ?)`
          )
          .bind(fileId, `img-${j}.png`, `key-${id}-${j}`, j === 3 ? 1 : 0, baseTs, baseTs)
          .run();
        await db
          .prepare(`INSERT INTO album_files (album_id, file_id, sort_order) VALUES (?, ?, ?)`)
          .bind(id, fileId, j)
          .run();
      }
    }

    const albumRepo = new AlbumRepository(db);
    const page1 = await albumRepo.searchForAI({ search: '画册', page: 1, limit: 10 });
    const page2 = await albumRepo.searchForAI({ search: '画册', page: 2, limit: 10 });
    const page3 = await albumRepo.searchForAI({ search: '画册', page: 3, limit: 10 });

    expect(page1.total).toBe(25);
    expect(page1.items).toHaveLength(10);
    expect(page2.items).toHaveLength(10);
    expect(page3.items).toHaveLength(5);

    // 按 updated_at DESC 排列：首项为最新第 25 号相册，软删文件不计入 fileCount
    expect(page1.items[0].id).toBe('alb-pg-25');
    expect(page1.items.every((a) => a.fileCount === 2)).toBe(true);
    expect(page2.items.every((a) => a.fileCount === 2)).toBe(true);
    expect(page3.items.every((a) => a.fileCount === 2)).toBe(true);

    const allIds = [...page1.items, ...page2.items, ...page3.items].map((a) => a.id);
    expect(new Set(allIds).size).toBe(25);
    // 验证 EXPLAIN 命中主键索引扫描页内 album_id 子查询（保证 SQL 可执行且语义正确）
    const planRows = (
      await db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT COUNT(*) FROM album_files af
           INNER JOIN files f ON f.id = af.file_id AND f.is_deleted = 0
           WHERE af.album_id = ?`
        )
        .bind('alb-pg-25')
        .all()
    ).results;
    expect(JSON.stringify(planRows)).toContain('sqlite_autoindex_album_files_1');
  });

  it('searchVariants 与 getGoodsOverviewList 分页 SQL 在真实迁移库执行正常', async () => {
    const db = makeDb();
    const ts = 1710000000000;
    await db
      .prepare(
        `INSERT INTO products (id, name, spu, category, created_at, updated_at) VALUES ('p-pg', '分页商品', 'SPU-PG', '餐具', ?, ?)`
      )
      .bind(ts, ts)
      .run();
    for (let i = 1; i <= 5; i += 1) {
      await db
        .prepare(
          `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, status, created_at, updated_at)
           VALUES (?, 'p-pg', ?, 100, 40, 10, 'active', ?, ?)`
        )
        .bind(`v-pg-${i}`, `SKU-PG-${i}`, ts + i * 1000, ts + i * 1000)
        .run();
    }

    const variantRepo = new ProductVariantRepository(db);
    const productRepo = new ProductRepository(db);
    const viewerUser = { id: 'v-pg', role: 'viewer', permissions: ['products:read'] };
    const pg1 = await executeAITool(
      'searchVariants',
      { search: 'SKU-PG', limit: 2, page: 1 },
      { variantRepo, productRepo, authzUser: viewerUser }
    );
    expect(pg1.total).toBe(5);
    expect(pg1.items).toHaveLength(2);
    expect(pg1.hasMore).toBe(true);

    const pg2 = await executeAITool(
      'searchVariants',
      { search: 'SKU-PG', limit: 2, page: 2 },
      { variantRepo, productRepo, authzUser: viewerUser }
    );
    expect(pg2.page).toBe(2);
    expect(pg2.items).toHaveLength(2);
    const pg1Ids = new Set(pg1.items.map((v) => v.id));
    expect(pg2.items.some((v) => pg1Ids.has(v.id))).toBe(false);

    // GoodsOverviewRepository.getList 分页模式执行 SQL COUNT + LIMIT/OFFSET（验证 WITH 子查询包装语法）
    const overviewRepo = new GoodsOverviewRepository(db);
    const pagedOverview = await overviewRepo.getList({ limit: 2, page: 1, sort: 'shortage' });
    expect(Array.isArray(pagedOverview.items)).toBe(true);
    expect(typeof pagedOverview.total).toBe('number');

    const legacyOverview = await overviewRepo.getList({ sort: 'shortage' });
    expect(Array.isArray(legacyOverview)).toBe(true);
  });
});
