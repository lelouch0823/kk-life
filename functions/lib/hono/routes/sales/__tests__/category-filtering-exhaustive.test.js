import { describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';

vi.mock('../../../middleware/cache.js', () => ({
  withCache: () => async (_c, next) => next(),
}));

import productsApp from '../products.js';
import {
  AUTHORITATIVE_CATEGORY_TREE,
  NON_SELLABLE_CATEGORY_IDS,
  NON_SELLABLE_CATEGORY_NAMES,
  SELLABLE_CATEGORY_TREE,
} from '../../../../../../shared/utils/category-taxonomy.js';

function wrapSqliteAsD1(sqlite, { onPrepare, onBind } = {}) {
  return {
    prepare(sql) {
      if (onPrepare) onPrepare(sql);
      const stmt = {
        params: [],
        bind(...params) {
          stmt.params = params;
          if (onBind) onBind(sql, params);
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
  };
}

function createApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json({ success: false, error: err?.message || 'Error' }, Number(err?.statusCode || 500))
  );
  app.route('/api/sales/products', productsApp);
  return app;
}

function createCoreSchema(sqlite) {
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
      name TEXT NOT NULL,
      spu TEXT,
      product_code TEXT,
      slug TEXT,
      category TEXT,
      brand TEXT,
      series TEXT,
      description TEXT,
      images TEXT DEFAULT '[]',
      specifications TEXT DEFAULT '{}',
      options TEXT DEFAULT '[]',
      currency TEXT DEFAULT 'CNY',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE product_projection (
      product_id TEXT PRIMARY KEY,
      min_price REAL DEFAULT 0,
      min_cost_price REAL DEFAULT 0,
      total_stock INTEGER DEFAULT 0,
      total_available INTEGER DEFAULT 0,
      min_alert_threshold INTEGER DEFAULT 10,
      active_variant_count INTEGER DEFAULT 1
    );
    CREATE TABLE product_categories (
      product_id TEXT NOT NULL,
      category_id TEXT NOT NULL,
      PRIMARY KEY (product_id, category_id)
    );
    CREATE TABLE product_variants (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL,
      sku TEXT,
      variant_code TEXT,
      supplier_sku TEXT,
      price REAL DEFAULT 100,
      cost_price REAL DEFAULT 50,
      stock_quantity INTEGER DEFAULT 0,
      options_values TEXT DEFAULT '{}',
      image_id TEXT,
      status TEXT DEFAULT 'active'
    );
    CREATE TABLE inventory_balances (
      variant_id TEXT PRIMARY KEY,
      on_hand INTEGER DEFAULT 0,
      reserved INTEGER DEFAULT 0,
      available INTEGER DEFAULT 0
    );
    CREATE TABLE product_dimensions (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL,
      name TEXT NOT NULL,
      status TEXT DEFAULT 'active'
    );
    CREATE TABLE variant_upstream_codes (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL,
      variant_id TEXT,
      system_code TEXT,
      system_code_norm TEXT,
      supplier_code TEXT,
      supplier_code_norm TEXT,
      status TEXT DEFAULT 'active'
    );
    CREATE TABLE variant_images (
      id TEXT PRIMARY KEY,
      variant_id TEXT NOT NULL,
      image_id TEXT,
      is_primary INTEGER DEFAULT 0,
      sort_order INTEGER DEFAULT 0,
      created_at INTEGER DEFAULT 1
    );
    CREATE TABLE purchase_orders (
      id TEXT PRIMARY KEY,
      status TEXT DEFAULT 'draft'
    );
    CREATE TABLE purchase_order_items (
      id TEXT PRIMARY KEY,
      po_id TEXT NOT NULL,
      variant_id TEXT NOT NULL,
      quantity INTEGER DEFAULT 0,
      received_qty INTEGER DEFAULT 0,
      cancelled_qty INTEGER DEFAULT 0
    );
  `);
}

function seedFullAuthoritativeCatalog(sqlite) {
  createCoreSchema(sqlite);

  const insertCat = sqlite.prepare(
    'INSERT INTO categories (id, name, parent_id, sort_order, created_at) VALUES (?, ?, ?, ?, 1)'
  );
  const insertProduct = sqlite.prepare(
    `INSERT INTO products (id, name, spu, product_code, category, brand, series, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const insertProj = sqlite.prepare(
    `INSERT INTO product_projection (product_id, min_price, total_stock, total_available, min_alert_threshold, active_variant_count)
     VALUES (?, 500, ?, ?, 10, ?)`
  );
  const insertVar = sqlite.prepare(
    `INSERT INTO product_variants (id, product_id, sku, price, stock_quantity, status)
     VALUES (?, ?, ?, 500, ?, ?)`
  );
  const insertInv = sqlite.prepare(
    `INSERT INTO inventory_balances (variant_id, on_hand, reserved, available)
     VALUES (?, ?, 0, ?)`
  );
  const insertPc = sqlite.prepare(
    'INSERT OR IGNORE INTO product_categories (product_id, category_id) VALUES (?, ?)'
  );

  // 1. 写入全部 8 个一级大类 + 35 个二级细类（6 可售大类/30 可售细类 + 2 非卖大类/5 非卖细类）
  for (const group of AUTHORITATIVE_CATEGORY_TREE) {
    insertCat.run(group.id, group.name, null, group.sortOrder);
    for (const child of group.children) {
      insertCat.run(child.id, child.name, group.id, child.sortOrder);
    }
  }

  let seq = 1;
  const addProduct = ({
    id,
    name,
    category,
    categoryIds = [],
    brand = 'ASTIER DE VILLATTE',
    series = 'CORE',
    available = 15,
    activeVariantCount = 1,
  }) => {
    seq += 1;
    insertProduct.run(id, name, `SPU-${seq}`, `P${seq}`, category, brand, series, seq, seq);
    insertProj.run(id, available, available, activeVariantCount);
    insertVar.run(
      `var-${id}`,
      id,
      `SKU-${seq}`,
      available,
      activeVariantCount > 0 ? 'active' : 'archived'
    );
    insertInv.run(`var-${id}`, available, available);
    for (const cid of categoryIds) {
      insertPc.run(id, cid);
    }
  };

  // 2. 为全部 30 个可售二级细类各造 3 款商品：现货(15)、低库存(3)、无现货(0)
  const expectedByMinor = new Map();
  const expectedByMajor = new Map();
  const registerExpected = (majorId, minorId, id, stockBucket) => {
    if (minorId) {
      if (!expectedByMinor.has(minorId)) {
        expectedByMinor.set(minorId, { all: new Set(), in_stock: new Set(), low_stock: new Set(), out_of_stock: new Set() });
      }
      const m = expectedByMinor.get(minorId);
      m.all.add(id);
      if (stockBucket === 'in_stock') m.in_stock.add(id);
      if (stockBucket === 'low_stock') {
        m.in_stock.add(id);
        m.low_stock.add(id);
      }
      if (stockBucket === 'out_of_stock') m.out_of_stock.add(id);
    }
    if (majorId) {
      if (!expectedByMajor.has(majorId)) {
        expectedByMajor.set(majorId, { all: new Set(), in_stock: new Set(), low_stock: new Set(), out_of_stock: new Set() });
      }
      const g = expectedByMajor.get(majorId);
      g.all.add(id);
      if (stockBucket === 'in_stock') g.in_stock.add(id);
      if (stockBucket === 'low_stock') {
        g.in_stock.add(id);
        g.low_stock.add(id);
      }
      if (stockBucket === 'out_of_stock') g.out_of_stock.add(id);
    }
  };

  for (const group of SELLABLE_CATEGORY_TREE) {
    for (const child of group.children) {
      const brand = group.id === 'cat_fragrance' ? 'TRUDON' : 'ASTIER DE VILLATTE';
      const series = group.id === 'cat_tableware' ? 'JOHN DERIAN' : 'SIGNATURE';

      const idIn = `p-in-${child.id}`;
      addProduct({
        id: idIn,
        name: `现货测试款 ${child.id}`,
        category: child.name,
        categoryIds: [child.id],
        brand,
        series,
        available: 15,
      });
      registerExpected(group.id, child.id, idIn, 'in_stock');

      const idLow = `p-low-${child.id}`;
      addProduct({
        id: idLow,
        name: `低库测试款 ${child.id}`,
        category: child.name,
        categoryIds: [child.id],
        brand,
        series,
        available: 3,
      });
      registerExpected(group.id, child.id, idLow, 'low_stock');

      const idOos = `p-oos-${child.id}`;
      addProduct({
        id: idOos,
        name: `预订测试款 ${child.id}`,
        category: child.name,
        categoryIds: [child.id],
        brand,
        series,
        available: 0,
      });
      registerExpected(group.id, child.id, idOos, 'out_of_stock');
    }
  }

  // 3. 特殊边界商品：
  // 3a. 跨大类多品类双挂商品（主类金缮艺术孤品，副类深盘与汤盘）
  addProduct({
    id: 'p-multi-kintsugi-soup',
    name: '金缮作品-阿德莱德高定款',
    category: '金缮艺术孤品',
    categoryIds: ['cat_hd_kintsugi', 'cat_tw_deep_plates'],
    brand: 'ASTIER DE VILLATTE',
    series: 'KINTSUGI',
    available: 2,
  });
  registerExpected('cat_homedecor', 'cat_hd_kintsugi', 'p-multi-kintsugi-soup', 'low_stock');
  registerExpected('cat_tableware', 'cat_tw_deep_plates', 'p-multi-kintsugi-soup', 'low_stock');

  // 3b. 跨大类多品类双挂商品（主类托盘，副类书写工具与桌面文具）
  addProduct({
    id: 'p-multi-tray-stationery',
    name: '凯撒工艺收纳底座',
    category: '托盘与大号服务盘',
    categoryIds: ['cat_tw_platters', 'cat_st_writing'],
    brand: 'ASTIER DE VILLATTE',
    series: 'DESK',
    available: 12,
  });
  registerExpected('cat_tableware', 'cat_tw_platters', 'p-multi-tray-stationery', 'in_stock');
  registerExpected('cat_stationery', 'cat_st_writing', 'p-multi-tray-stationery', 'in_stock');

  // 3c. 同大类双挂商品（主类平盘，副类杯碟）—— 验证大类 COUNT(DISTINCT) 不重复计数
  addProduct({
    id: 'p-multi-same-major',
    name: '组合餐瓷双用款',
    category: '平盘与甜品盘',
    categoryIds: ['cat_tw_flat_plates', 'cat_tw_saucers'],
    brand: 'ASTIER DE VILLATTE',
    series: 'JOHN DERIAN',
    available: 20,
  });
  registerExpected('cat_tableware', 'cat_tw_flat_plates', 'p-multi-same-major', 'in_stock');
  registerExpected('cat_tableware', 'cat_tw_saucers', 'p-multi-same-major', 'in_stock');

  // 3d. 直接归属一级大类的商品（无二级子细类）
  addProduct({
    id: 'p-direct-major',
    name: '餐桌礼盒总成',
    category: '餐瓷与餐桌器皿',
    categoryIds: ['cat_tableware'],
    brand: 'ASTIER DE VILLATTE',
    series: 'GIFT',
    available: 15,
  });
  registerExpected('cat_tableware', null, 'p-direct-major', 'in_stock');

  // 3e. 自定义未入树在售品类
  addProduct({
    id: 'p-custom-collab',
    name: '巴黎限定联名艺术盒',
    category: '限定联名',
    categoryIds: [],
    brand: 'B1OCK COLLAB',
    series: 'LIMITED',
    available: 15,
  });

  // 3f. 已归档商品（active_variant_count = 0）—— 严禁出现在销售端任何结果中
  addProduct({
    id: 'p-archived-plate',
    name: '已停售平盘',
    category: '平盘与甜品盘',
    categoryIds: ['cat_tw_flat_plates'],
    available: 10,
    activeVariantCount: 0,
  });

  // 3g. 全部 2 个非卖大类 + 5 个非卖细类商品，以及一条误双挂到可售细类的试用装（均必须 100% 隔离！）
  const nonSellableGroups = AUTHORITATIVE_CATEGORY_TREE.filter((g) => !g.sellable);
  for (const ng of nonSellableGroups) {
    addProduct({
      id: `p-vm-${ng.id}`,
      name: `非卖大类 ${ng.name}`,
      category: ng.name,
      categoryIds: [ng.id],
      available: 5,
    });
    for (const nc of ng.children) {
      addProduct({
        id: `p-vm-${nc.id}`,
        name: `非卖细类 ${nc.name}`,
        category: nc.name,
        categoryIds: [nc.id],
        available: 5,
      });
    }
  }
  addProduct({
    id: 'p-vm-double-linked',
    name: '双挂试用装隔离验证',
    category: '平盘与甜品盘',
    categoryIds: ['cat_tw_flat_plates', 'cat_vm_testers'],
    available: 5,
  });

  return { expectedByMajor, expectedByMinor };
}

describe('Sales category filtering 100% exhaustive real-SQLite matrix', () => {
  it('filters ALL 6 sellable major categories accurately by name, id, and facetsOnly=1 with exact badge counts', async () => {
    const sqlite = new DatabaseSync(':memory:');
    const { expectedByMajor } = seedFullAuthoritativeCatalog(sqlite);
    const DB = wrapSqliteAsD1(sqlite);
    const app = createApp();

    const baseRes = await app.request(
      'http://localhost/api/sales/products?stockState=all&includeFilters=1&limit=100',
      {},
      { DB }
    );
    expect(baseRes.status).toBe(200);
    const baseBody = await baseRes.json();
    const groups = baseBody.filters.categoryGroups;
    expect(groups).toHaveLength(6);

    for (const group of SELLABLE_CATEGORY_TREE) {
      const expectedIds = [...expectedByMajor.get(group.id).all].sort();
      const groupMeta = groups.find((g) => g.id === group.id);
      expect(groupMeta, `Missing categoryGroup for ${group.name}`).toBeDefined();
      expect(groupMeta.count).toBe(expectedIds.length);

      const byNameRes = await app.request(
        `http://localhost/api/sales/products?stockState=all&limit=100&category=${encodeURIComponent(group.name)}`,
        {},
        { DB }
      );
      const byNameBody = await byNameRes.json();
      expect(byNameBody.pagination.total).toBe(expectedIds.length);
      expect(byNameBody.data.map((p) => p.id).sort()).toEqual(expectedIds);

      const byIdRes = await app.request(
        `http://localhost/api/sales/products?stockState=all&limit=100&category=${encodeURIComponent(group.id)}`,
        {},
        { DB }
      );
      const byIdBody = await byIdRes.json();
      expect(byIdBody.pagination.total).toBe(expectedIds.length);
      expect(byIdBody.data.map((p) => p.id).sort()).toEqual(expectedIds);

      const previewRes = await app.request(
        `http://localhost/api/sales/products?stockState=all&facetsOnly=1&category=${encodeURIComponent(group.name)}`,
        {},
        { DB }
      );
      const previewBody = await previewRes.json();
      expect(previewBody.data).toEqual([]);
      expect(previewBody.pagination.total).toBe(expectedIds.length);
    }

    sqlite.close();
  });

  it('filters ALL 30 sellable minor categories accurately by name, id, and facetsOnly=1 with zero cross-category leakage', async () => {
    const sqlite = new DatabaseSync(':memory:');
    const { expectedByMinor } = seedFullAuthoritativeCatalog(sqlite);
    const DB = wrapSqliteAsD1(sqlite);
    const app = createApp();

    const baseRes = await app.request(
      'http://localhost/api/sales/products?stockState=all&includeFilters=1&limit=1',
      {},
      { DB }
    );
    const baseBody = await baseRes.json();
    const groups = baseBody.filters.categoryGroups;
    const totalMinorCount = groups.reduce((acc, g) => acc + g.children.length, 0);
    expect(totalMinorCount).toBe(30);

    for (const group of SELLABLE_CATEGORY_TREE) {
      const groupMeta = groups.find((g) => g.id === group.id);
      for (const child of group.children) {
        const expectedIds = [...expectedByMinor.get(child.id).all].sort();
        const childMeta = groupMeta.children.find((c) => c.id === child.id);
        expect(childMeta, `Missing minor child meta for ${child.name}`).toBeDefined();
        expect(childMeta.count).toBe(expectedIds.length);

        const byNameRes = await app.request(
          `http://localhost/api/sales/products?stockState=all&limit=100&category=${encodeURIComponent(child.name)}`,
          {},
          { DB }
        );
        const byNameBody = await byNameRes.json();
        expect(byNameBody.pagination.total).toBe(expectedIds.length);
        expect(byNameBody.data.map((p) => p.id).sort()).toEqual(expectedIds);

        const byIdRes = await app.request(
          `http://localhost/api/sales/products?stockState=all&limit=100&category=${encodeURIComponent(child.id)}`,
          {},
          { DB }
        );
        const byIdBody = await byIdRes.json();
        expect(byIdBody.pagination.total).toBe(expectedIds.length);
        expect(byIdBody.data.map((p) => p.id).sort()).toEqual(expectedIds);

        const previewRes = await app.request(
          `http://localhost/api/sales/products?stockState=all&facetsOnly=1&category=${encodeURIComponent(child.name)}`,
          {},
          { DB }
        );
        const previewBody = await previewRes.json();
        expect(previewBody.pagination.total).toBe(expectedIds.length);
      }
    }

    sqlite.close();
  });

  it('strictly blocks ALL non-sellable categories (boutique VM + dev seed + double-linked) in list, facets, and detail', async () => {
    const sqlite = new DatabaseSync(':memory:');
    seedFullAuthoritativeCatalog(sqlite);
    const DB = wrapSqliteAsD1(sqlite);
    const app = createApp();

    const baseRes = await app.request(
      'http://localhost/api/sales/products?stockState=all&includeFilters=1&limit=100',
      {},
      { DB }
    );
    const baseBody = await baseRes.json();

    // 1. 过滤选项中绝不泄露任何非卖品名称或 ID
    for (const forbidden of NON_SELLABLE_CATEGORY_NAMES) {
      expect(baseBody.filters.categories).not.toContain(forbidden);
    }
    for (const g of baseBody.filters.categoryGroups) {
      expect(NON_SELLABLE_CATEGORY_IDS).not.toContain(g.id);
      for (const c of g.children) {
        expect(NON_SELLABLE_CATEGORY_IDS).not.toContain(c.id);
      }
    }

    // 2. 显式按每一个非卖品名称或 ID 请求，必须恒返回 0
    for (const token of [...NON_SELLABLE_CATEGORY_NAMES, ...NON_SELLABLE_CATEGORY_IDS]) {
      const r = await app.request(
        `http://localhost/api/sales/products?stockState=all&category=${encodeURIComponent(token)}`,
        {},
        { DB }
      );
      const b = await r.json();
      expect(b.pagination.total, `Forbidden token leaked: ${token}`).toBe(0);
      expect(b.data).toEqual([]);
    }

    // 3. 详情接口必须对直接非卖品与双挂非卖品均返回 404
    const detailRes = await app.request(
      'http://localhost/api/sales/products/p-vm-cat_vm_testers',
      {},
      { DB }
    );
    expect(detailRes.status).toBe(404);

    const doubleLinkedDetailRes = await app.request(
      'http://localhost/api/sales/products/p-vm-double-linked',
      {},
      { DB }
    );
    expect(doubleLinkedDetailRes.status).toBe(404);

    sqlite.close();
  });

  it('keeps categoryGroups counts 100% consistent across all 4 stockState modes (all / in_stock / low_stock / out_of_stock)', async () => {
    const sqlite = new DatabaseSync(':memory:');
    const { expectedByMajor, expectedByMinor } = seedFullAuthoritativeCatalog(sqlite);
    const DB = wrapSqliteAsD1(sqlite);
    const app = createApp();

    for (const stockState of ['all', 'in_stock', 'low_stock', 'out_of_stock']) {
      const res = await app.request(
        `http://localhost/api/sales/products?stockState=${stockState}&facetsOnly=1`,
        {},
        { DB }
      );
      const body = await res.json();
      const groups = body.filters.categoryGroups;

      for (const group of SELLABLE_CATEGORY_TREE) {
        const expectedMajorCount = expectedByMajor.get(group.id)[stockState].size;
        const gMeta = groups.find((g) => g.id === group.id);
        expect(gMeta?.count ?? 0, `${stockState} major ${group.name}`).toBe(expectedMajorCount);

        const qMajor = await (
          await app.request(
            `http://localhost/api/sales/products?stockState=${stockState}&facetsOnly=1&category=${encodeURIComponent(group.name)}`,
            {},
            { DB }
          )
        ).json();
        expect(qMajor.pagination.total).toBe(expectedMajorCount);

        for (const child of group.children) {
          const expectedMinorCount = expectedByMinor.get(child.id)[stockState].size;
          const cMeta = gMeta?.children?.find((c) => c.id === child.id);
          expect(cMeta?.count ?? 0, `${stockState} minor ${child.name}`).toBe(expectedMinorCount);
        }
      }
    }

    sqlite.close();
  });

  it('supports multi-select unions, custom unmapped categories, brand/series intersections, and stays well under D1 100-bind ceiling', async () => {
    const sqlite = new DatabaseSync(':memory:');
    const { expectedByMajor, expectedByMinor } = seedFullAuthoritativeCatalog(sqlite);
    let maxBindParams = 0;
    const DB = wrapSqliteAsD1(sqlite, {
      onBind: (_sql, params) => {
        if (params.length > maxBindParams) maxBindParams = params.length;
      },
    });
    const app = createApp();

    // 1. 同大类双选细类（平盘与甜品盘 + 杯碟与小碟，注意 p-multi-same-major 去重）
    const unionSameMajor = new Set([
      ...expectedByMinor.get('cat_tw_flat_plates').all,
      ...expectedByMinor.get('cat_tw_saucers').all,
    ]);
    const r1 = await (
      await app.request(
        `http://localhost/api/sales/products?stockState=all&limit=100&category=${encodeURIComponent('平盘与甜品盘,杯碟与小碟')}`,
        {},
        { DB }
      )
    ).json();
    expect(r1.pagination.total).toBe(unionSameMajor.size);
    expect(r1.data.map((p) => p.id).sort()).toEqual([...unionSameMajor].sort());

    // 2. 跨大类多选 + 自定义未入树品类（深盘与汤盘 + 香氛蜡烛与补充装 + 限定联名）
    const unionCross = new Set([
      ...expectedByMinor.get('cat_tw_deep_plates').all,
      ...expectedByMinor.get('cat_fr_candles').all,
      'p-custom-collab',
    ]);
    const r2 = await (
      await app.request(
        `http://localhost/api/sales/products?stockState=all&limit=100&category=${encodeURIComponent('深盘与汤盘,香氛蜡烛与补充装,限定联名')}`,
        {},
        { DB }
      )
    ).json();
    expect(r2.pagination.total).toBe(unionCross.size);
    expect(r2.data.map((p) => p.id).sort()).toEqual([...unionCross].sort());

    // 3. 单独筛选自定义未入树品类
    const rCustom = await (
      await app.request(
        `http://localhost/api/sales/products?stockState=all&limit=100&category=${encodeURIComponent('限定联名')}`,
        {},
        { DB }
      )
    ).json();
    expect(rCustom.data.map((p) => p.id)).toEqual(['p-custom-collab']);

    // 4. 品牌 + 品类 + 库存交叉筛选（TRUDON 仅在香氛大类下有货）
    const rInter = await (
      await app.request(
        `http://localhost/api/sales/products?stockState=in_stock&brand=TRUDON&category=${encodeURIComponent('家居香氛与香器')}&limit=100`,
        {},
        { DB }
      )
    ).json();
    expect(rInter.pagination.total).toBe(expectedByMajor.get('cat_fragrance').in_stock.size);

    // 5. 极端全选 6 大类 + 品牌 + 系列 + 关键词：绑定参数远低于 D1 100 上限
    const allSix = SELLABLE_CATEGORY_TREE.map((g) => g.name).join(',');
    const rExtreme = await app.request(
      `http://localhost/api/sales/products?stockState=in_stock&category=${encodeURIComponent(allSix)}&brand=ASTIER%20DE%20VILLATTE,TRUDON&series=JOHN%20DERIAN,SIGNATURE&search=${encodeURIComponent('餐瓷')}&includeFilters=1`,
      {},
      { DB }
    );
    expect(rExtreme.status).toBe(200);
    expect(maxBindParams).toBeLessThanOrEqual(40);

    sqlite.close();
  });

  it('recalls primary AND multi-category secondary products via semantic category keywords and skips list SQL on facetsOnly=1', async () => {
    const sqlite = new DatabaseSync(':memory:');
    seedFullAuthoritativeCatalog(sqlite);
    const preparedSqls = [];
    const DB = wrapSqliteAsD1(sqlite, {
      onPrepare: (sql) => preparedSqls.push(sql),
    });
    const app = createApp();

    // 1. 搜“汤盘”必须同时召回副类双挂在 cat_tw_deep_plates 的金缮作品（名称里不含“汤盘”）
    const soupRes = await (
      await app.request(
        `http://localhost/api/sales/products?stockState=all&limit=100&search=${encodeURIComponent('汤盘')}`,
        {},
        { DB }
      )
    ).json();
    const soupIds = soupRes.data.map((p) => p.id);
    expect(soupIds).toContain('p-multi-kintsugi-soup');
    expect(soupIds).toContain('p-in-cat_tw_deep_plates');

    // 2. 搜“桌面文具”必须同时召回副类双挂在 cat_st_writing 的凯撒工艺收纳底座（名称与主类均不含“桌面文具”）
    const deskRes = await (
      await app.request(
        `http://localhost/api/sales/products?stockState=all&limit=100&search=${encodeURIComponent('桌面文具')}`,
        {},
        { DB }
      )
    ).json();
    const deskIds = deskRes.data.map((p) => p.id);
    expect(deskIds).toContain('p-multi-tray-stationery');
    expect(deskIds).toContain('p-in-cat_st_writing');

    // 3. 搜大类关键词“香氛”召回 3 个香氛细类 + 家居香氛清洁（跨大类同名子细类），且不泄露试用装
    const fragRes = await (
      await app.request(
        `http://localhost/api/sales/products?stockState=all&limit=100&search=${encodeURIComponent('香氛')}`,
        {},
        { DB }
      )
    ).json();
    const fragIds = fragRes.data.map((p) => p.id);
    expect(fragIds).toContain('p-in-cat_fr_candles');
    expect(fragIds).toContain('p-in-cat_pc_home_clean');
    expect(fragIds).not.toContain('p-vm-cat_vm_testers');

    // 4. facetsOnly=1 必须跳过商品明细 SELECT p.* 查询
    preparedSqls.length = 0;
    const previewRes = await (
      await app.request(
        `http://localhost/api/sales/products?stockState=all&facetsOnly=1&category=${encodeURIComponent('餐瓷与餐桌器皿')}`,
        {},
        { DB }
      )
    ).json();
    expect(previewRes.data).toEqual([]);
    expect(previewRes.pagination.total).toBeGreaterThan(30);
    expect(preparedSqls.some((sql) => sql.includes('SELECT\n                p.*'))).toBe(false);

    sqlite.close();
  });

  it('handles legacy flat DBs (empty categories table), direct major-only categories, and partial categories tables cleanly', async () => {
    // 场景 A：空 categories 表 + 扁平旧品类（含斜杠 "餐具/周边"）
    const legacySqlite = new DatabaseSync(':memory:');
    createCoreSchema(legacySqlite);
    legacySqlite.exec(`
      INSERT INTO products (id, name, category, created_at, updated_at) VALUES
        ('l1', '旧款餐盘', '餐具/周边', 1, 1),
        ('l2', '旧款香薰', '生活家居', 2, 2);
      INSERT INTO product_projection (product_id, active_variant_count, total_available) VALUES
        ('l1', 1, 5), ('l2', 1, 5);
    `);
    const legacyDb = wrapSqliteAsD1(legacySqlite);
    const app = createApp();

    const lRes = await (
      await app.request(
        `http://localhost/api/sales/products?stockState=all&includeFilters=1&category=${encodeURIComponent('餐具/周边')}`,
        {},
        { DB: legacyDb }
      )
    ).json();
    expect(lRes.data.map((p) => p.id)).toEqual(['l1']);
    expect([...lRes.filters.categories].sort()).toEqual(['生活家居', '餐具/周边'].sort());
    legacySqlite.close();

    // 场景 B：空 categories 表 + 仅含直接归属一级大类的商品（无子细类）
    const majorOnlySqlite = new DatabaseSync(':memory:');
    createCoreSchema(majorOnlySqlite);
    majorOnlySqlite.exec(`
      INSERT INTO products (id, name, category, created_at, updated_at) VALUES
        ('m1', '大类直挂餐具', '餐瓷与餐桌器皿', 1, 1);
      INSERT INTO product_projection (product_id, active_variant_count, total_available) VALUES
        ('m1', 1, 5);
    `);
    const majorOnlyDb = wrapSqliteAsD1(majorOnlySqlite);
    const mRes = await (
      await app.request(
        'http://localhost/api/sales/products?stockState=all&includeFilters=1',
        {},
        { DB: majorOnlyDb }
      )
    ).json();
    expect(mRes.filters.categoryGroups).toEqual([
      expect.objectContaining({ id: 'cat_tableware', name: '餐瓷与餐桌器皿', count: 1 }),
    ]);
    majorOnlySqlite.close();

    // 场景 C：categories 表仅有自定义行（缺失权威树子行），仍可通过静态展开精准查到权威细类商品
    const partialSqlite = new DatabaseSync(':memory:');
    createCoreSchema(partialSqlite);
    partialSqlite.exec(`
      INSERT INTO categories (id, name, parent_id, sort_order, created_at) VALUES
        ('cat_custom_only', '自定义分组', NULL, 1, 1);
      INSERT INTO products (id, name, category, created_at, updated_at) VALUES
        ('p1', '汤盘1', '深盘与汤盘', 1, 1),
        ('p2', '平盘1', '平盘与甜品盘', 2, 2);
      INSERT INTO product_projection (product_id, active_variant_count, total_available) VALUES
        ('p1', 1, 5), ('p2', 1, 5);
    `);
    const partialDb = wrapSqliteAsD1(partialSqlite);
    const pRes = await (
      await app.request(
        `http://localhost/api/sales/products?stockState=all&category=${encodeURIComponent('餐瓷与餐桌器皿')}`,
        {},
        { DB: partialDb }
      )
    ).json();
    expect(pRes.data.map((p) => p.id).sort()).toEqual(['p1', 'p2']);
    partialSqlite.close();
  });
});
