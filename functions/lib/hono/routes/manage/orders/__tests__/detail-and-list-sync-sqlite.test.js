// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createRealSqliteD1 } from '../../../../../../../test/helpers/real-sqlite-d1.js';
import { OrderRepository } from '../../../../../../repositories/OrderRepository.js';
import {
  _resetFtsCache,
  loadVariantAvailableStockMap,
} from '../../../../../../repositories/order/queries.js';
import detailRoutes from '../detail/index.js';
import { errorHandler } from '../../../../middleware/errorHandler.js';

function createAdminDetailApp() {
  const app = new Hono();
  app.onError(errorHandler);
  app.use('/api/manage/orders/*', async (c, next) => {
    c.set('user', { id: 'admin-1', name: 'Admin', type: 'admin', role: 'admin', permissions: ['*'] });
    c.set('dataScope', {
      mode: 'global',
      storeIds: null,
      canViewCost: true,
    });
    await next();
  });
  app.route('/api/manage/orders', detailRoutes);
  return app;
}

describe('manage orders detail & list sync contracts (real SQLite)', () => {
  let db;

  beforeEach(() => {
    _resetFtsCache();
    db = createRealSqliteD1();
  });

  afterEach(() => {
    _resetFtsCache();
    db?.close();
  });

  it('B-P1-3: GET /api/manage/orders/:id returns 5-field paymentSummary (paid/refunded) and exact lines[].availableStock (0 vs fallback vs null)', async () => {
    const ts = 1_700_000_000_000;

    await db
      .prepare(
        `INSERT INTO salespersons (id, name, store, access_token, password_hash, is_active, created_at, updated_at)
         VALUES ('sp-1', 'Alice', 'Flagship', 'tok-sp-1', 'hash-sp-1', 1, ?, ?)`
      )
      .bind(ts, ts)
      .run();

    await db
      .prepare(
        `INSERT INTO customers (id, name, company, phone, created_at, updated_at)
         VALUES ('cust-1', '星河家居旗舰店', '星河设计', '13800138000', ?, ?)`
      )
      .bind(ts, ts)
      .run();

    await db
      .prepare(
        `INSERT INTO products (id, name, spu, brand, category, created_at, updated_at)
         VALUES ('prod-1', '手工陶瓷花瓶', 'SPU-VASE', 'KK', '花瓶', ?, ?)`
      )
      .bind(ts, ts)
      .run();

    // 1. v-zero: product_variants.stock_quantity = 10，但 inventory_balances.available = 0（必须精准返回 0，绝不退回 10 或 null）
    // 2. v-positive: inventory_balances.available = 8
    // 3. v-fallback: 无 inventory_balances 行，回退 product_variants.stock_quantity = 5
    await db
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, status, created_at, updated_at)
         VALUES
           ('v-zero', 'prod-1', 'SKU-ZERO', 300, 100, 10, 'active', ?, ?),
           ('v-positive', 'prod-1', 'SKU-POS', 400, 150, 12, 'active', ?, ?),
           ('v-fallback', 'prod-1', 'SKU-FB', 200, 80, 5, 'active', ?, ?)`
      )
      .bind(ts, ts, ts, ts, ts, ts)
      .run();

    await db
      .prepare(
        `INSERT INTO inventory_balances (variant_id, on_hand, reserved, available, updated_at)
         VALUES
           ('v-zero', 10, 10, 0, ?),
           ('v-positive', 12, 4, 8, ?)`
      )
      .bind(ts, ts)
      .run();

    await db
      .prepare(
        `INSERT INTO orders (
           id, order_no, salesperson_id, customer_id, status, procurement_status,
           original_data, current_data, unread_by_admin, unread_by_sales, created_at, updated_at
         ) VALUES (
           'ord-1', 'SO-2026-001', 'sp-1', 'cust-1', 'confirmed', 'none',
           '{}', '{}', 0, 0, ?, ?
         )`
      )
      .bind(ts, ts)
      .run();

    // 应收净额：2*300 + 1*400 + 1*200 + 1*100 = 1300
    await db
      .prepare(
        `INSERT INTO order_lines (
           id, order_id, product_id, variant_id, snapshot_name, ordered_qty, unit_price, display_status, created_at, updated_at
         ) VALUES
           ('line-zero', 'ord-1', 'prod-1', 'v-zero', '零可用变体行', 2, 300, 'unprocured', ?, ?),
           ('line-positive', 'ord-1', 'prod-1', 'v-positive', '有货变体行', 1, 400, 'unprocured', ?, ?),
           ('line-fallback', 'ord-1', 'prod-1', 'v-fallback', '无余额表回退行', 1, 200, 'unprocured', ?, ?),
           ('line-manual', 'ord-1', NULL, NULL, '手工未绑定行', 1, 100, 'unprocured', ?, ?)`
      )
      .bind(ts, ts, ts + 1, ts + 1, ts + 2, ts + 2, ts + 3, ts + 3)
      .run();

    // 资金流水：收款 600 + 收款 300 - 退款 150 => paid=900, refunded=150, totalPaid=750, outstanding=550
    await db
      .prepare(
        `INSERT INTO payments (id, order_id, amount, type, method, received_at, created_by)
         VALUES
           ('pay-1', 'ord-1', 600, 'payment', 'bank', ?, 'admin-1'),
           ('pay-2', 'ord-1', 300, 'payment', 'wechat', ?, 'admin-1'),
           ('pay-3', 'ord-1', -150, 'refund', 'wechat', ?, 'admin-1')`
      )
      .bind(ts, ts + 10, ts + 20)
      .run();

    const app = createAdminDetailApp();
    const res = await app.request(
      'http://localhost/api/manage/orders/ord-1',
      { method: 'GET' },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);

    // 完整 5 字段收款拆解
    expect(body.data.paymentSummary).toEqual({
      orderAmount: 1300,
      totalPaid: 750,
      paid: 900,
      refunded: 150,
      outstanding: 550,
    });

    // 每条行级可用库存校验：严格区分 0、正数、回退值与 null
    const lineById = new Map(body.data.lines.map((line) => [line.id, line]));
    expect(lineById.get('line-zero')?.availableStock).toBe(0);
    expect(lineById.get('line-zero')?.currentAvailableStock).toBe(0);
    expect(lineById.get('line-positive')?.availableStock).toBe(8);
    expect(lineById.get('line-positive')?.currentAvailableStock).toBe(8);
    expect(lineById.get('line-fallback')?.availableStock).toBe(5);
    expect(lineById.get('line-fallback')?.currentAvailableStock).toBe(5);
    expect(lineById.get('line-manual')?.availableStock).toBeNull();
    expect(lineById.get('line-manual')?.currentAvailableStock).toBeNull();

    // 验证 json_each(?) 批量查询在 >100 变体 ID 规模下严守 D1 100 绑定参数硬上限
    const manyIds = Array.from({ length: 120 }, (_, i) => (i === 0 ? 'v-zero' : `v-missing-${i}`));
    const stockMap = await loadVariantAvailableStockMap(db, manyIds);
    expect(stockMap.get('v-zero')).toBe(0);
    expect(stockMap.has('v-missing-1')).toBe(false);
  });

  it('B-P1-4: listForAdmin exposes customerName and searches by customer name under both FTS5 and LIKE fallback with escaping', async () => {
    const ts = 1_700_000_000_000;

    await db
      .prepare(
        `INSERT INTO salespersons (id, name, store, access_token, password_hash, is_active, created_at, updated_at)
         VALUES ('sp-1', 'Alice', 'Flagship', 'tok-sp-1', 'hash-sp-1', 1, ?, ?)`
      )
      .bind(ts, ts)
      .run();

    await db
      .prepare(
        `INSERT INTO customers (id, name, company, phone, created_at, updated_at)
         VALUES
           ('cust-a', '星河家居旗舰店', '星河', '13800000001', ?, ?),
           ('cust-b', '100%_设计工作室', '百分百', '13800000002', ?, ?)`
      )
      .bind(ts, ts, ts, ts)
      .run();

    await db
      .prepare(
        `INSERT INTO orders (
           id, order_no, salesperson_id, customer_id, summary_name, summary_brand, summary_sku,
           status, procurement_status, original_data, current_data,
           unread_by_admin, unread_by_sales, created_at, updated_at
         ) VALUES
           ('ord-a', 'SO-A-001', 'sp-1', 'cust-a', '白釉花瓶', 'KK', 'SKU-A', 'confirmed', 'none', '{}', '{}', 0, 0, ?, ?),
           ('ord-b', 'SO-B-002', 'sp-1', 'cust-b', '青瓷茶壶', 'KK', 'SKU-B', 'confirmed', 'none', '{}', '{}', 0, 0, ?, ?),
           ('ord-c', 'SO-C-003', 'sp-1', NULL, '手工香炉', 'KK', 'SKU-C', 'confirmed', 'none', '{}', '{}', 0, 0, ?, ?)`
      )
      .bind(ts, ts, ts + 1, ts + 1, ts + 2, ts + 2)
      .run();

    const repo = new OrderRepository(db);

    // 1. 全量列表返回 customerName（无客户订单返回 null）
    const allRes = await repo.listForAdmin({ page: 1, limit: 20 });
    expect(allRes.total).toBe(3);
    const byId = new Map(allRes.items.map((item) => [item.id, item]));
    expect(byId.get('ord-a')?.customerName).toBe('星河家居旗舰店');
    expect(byId.get('ord-b')?.customerName).toBe('100%_设计工作室');
    expect(byId.get('ord-c')?.customerName).toBeNull();

    // 2. 存在 orders_fts 时，按客户名检索依然命中目标订单且 total 精确
    const ftsCustomerRes = await repo.listForAdmin({ search: '星河家居', page: 1, limit: 20 });
    expect(ftsCustomerRes.total).toBe(1);
    expect(ftsCustomerRes.items.map((item) => item.id)).toEqual(['ord-a']);
    expect(ftsCustomerRes.items[0].customerName).toBe('星河家居旗舰店');

    // 3. 通配符 % 和 _ 经转义后按字面量匹配，不误匹配其他客户
    const escapedRes = await repo.listForAdmin({ search: '100%_', page: 1, limit: 20 });
    expect(escapedRes.total).toBe(1);
    expect(escapedRes.items.map((item) => item.id)).toEqual(['ord-b']);

    // 4. FTS5 表缺失降级至 LIKE 分支时，仍可通过客户名检索并返回精确 total
    await db.exec('DROP TABLE orders_fts');
    _resetFtsCache();
    const fallbackRes = await repo.listForAdmin({ search: '旗舰店', page: 1, limit: 20 });
    expect(fallbackRes.total).toBe(1);
    expect(fallbackRes.items.map((item) => item.id)).toEqual(['ord-a']);
    expect(fallbackRes.items[0].customerName).toBe('星河家居旗舰店');
  });
});
