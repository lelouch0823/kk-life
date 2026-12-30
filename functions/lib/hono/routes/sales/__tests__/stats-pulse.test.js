/**
 * S3 后端验证：GET /api/sales/stats 状态分布与快捷行动订单扩展 + 列表分组状态筛选端到端
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  authenticateSalesperson: vi.fn(),
}));

vi.mock('../../../../../api/utils/salesperson-auth.js', () => ({
  authenticateSalesperson: mocks.authenticateSalesperson,
}));

import { createRealSqliteD1 } from '../../../../../../test/helpers/real-sqlite-d1.js';
import salesRouter from '../../sales.js';
import {
  expandOrderStatusFilter,
  normalizeOrderStatusFilterToken,
} from '../../../../../api/utils/constants.js';

let openDbs = [];
beforeEach(() => {
  openDbs = [];
});
afterEach(() => {
  while (openDbs.length) {
    try {
      openDbs.pop().close();
    } catch {
      // ignore
    }
  }
  vi.clearAllMocks();
});

async function seedWorld() {
  const db = createRealSqliteD1();
  openDbs.push(db);
  const now = Date.now();

  await db
    .prepare(
      `INSERT INTO salespersons (id, name, access_token, password_hash, created_at, updated_at)
       VALUES ('sp-A', '销售A', 'at-a', 'h', ?, ?), ('sp-B', '销售B', 'at-b', 'h', ?, ?)`
    )
    .bind(now, now, now, now)
    .run();

  const addOrder = async ({
    id,
    orderNo,
    spId,
    status,
    summary,
    archivedAt = null,
    updatedOffset = 0,
  }) => {
    await db
      .prepare(
        `INSERT INTO orders (id, order_no, salesperson_id, original_data, current_data, status, summary_name, quantity, archived_at, created_at, updated_at)
         VALUES (?, ?, ?, '{}', '{}', ?, ?, 1, ?, ?, ?)`
      )
      .bind(
        id,
        orderNo,
        spId,
        status,
        summary,
        archivedAt,
        now + updatedOffset,
        now + updatedOffset
      )
      .run();
  };

  // sp-A 未归档订单：pending×2, confirmed×1, production×1, shipping×2, arrived×1, fulfilled×1, delivered×1, rejected×1（共 10 单）
  const rows = [
    ['a-p1', 'pending', 1000],
    ['a-p2', 'pending', 2000],
    ['a-c1', 'confirmed', 3000],
    ['a-pr1', 'production', 4000],
    ['a-s1', 'shipping', 5000],
    ['a-s2', 'shipping', 6000],
    ['a-arr', 'arrived', 9000], // arrived 优先于 pending 最新单（pending 最新在 8000）
    ['a-f1', 'fulfilled', 7000],
    ['a-d1', 'delivered', 8500],
    ['a-r1', 'rejected', 11000],
  ];
  let idx = 0;
  for (const [id, st, off] of rows) {
    await addOrder({
      id,
      orderNo: `ORD-A-${String(++idx).padStart(3, '0')}`,
      spId: 'sp-A',
      status: st,
      summary: st === 'arrived' ? '羊绒大衣 黑色 M' : `商品 ${id}`,
      updatedOffset: off - 10000,
    });
  }
  // 调整个别 updated_at 使 arrived 与 pending 同时存在，验证“优先 arrived”排序
  await db
    .prepare('UPDATE orders SET updated_at = ? WHERE id = ?')
    .bind(now + 5000, 'a-p2')
    .run();

  // 归档订单与 sp-B 订单绝不能计入 sp-A 统计
  await addOrder({
    id: 'a-arch',
    orderNo: 'ORD-A-ARCH',
    spId: 'sp-A',
    status: 'arrived',
    summary: '归档单',
    archivedAt: now - 10,
  });
  await addOrder({
    id: 'b-p1',
    orderNo: 'ORD-B-001',
    spId: 'sp-B',
    status: 'pending',
    summary: '他人单',
  });

  return db;
}

function createAppForUser(spId) {
  mocks.authenticateSalesperson.mockResolvedValue({
    id: spId,
    name: spId === 'sp-A' ? '销售A' : '销售B',
    is_active: 1,
  });
  const app = new Hono();
  app.onError((err, c) =>
    c.json({ success: false, error: err?.message || 'Error' }, Number(err?.statusCode || 500))
  );
  app.route('/api/sales', salesRouter);
  return app;
}

describe('S3 GET /api/sales/stats 扩展与状态筛选', () => {
  it('expandOrderStatusFilter 支持分组别名并保持原有单状态展开不变', () => {
    expect(expandOrderStatusFilter('in_progress')).toEqual(['confirmed', 'production', 'shipping']);
    expect(expandOrderStatusFilter('completed')).toEqual(['fulfilled', 'delivered']);
    expect(expandOrderStatusFilter('fulfilled')).toEqual(['fulfilled', 'delivered']);
    expect(expandOrderStatusFilter('pending')).toEqual(['pending']);
    expect(normalizeOrderStatusFilterToken('in_progress')).toBe('in_progress');
    expect(normalizeOrderStatusFilterToken('pending')).toBe('pending');
    expect(normalizeOrderStatusFilterToken('not-a-status')).toBeNull();
  });

  it('/api/sales/stats 向后兼容旧字段并精确返回本人 statusBreakdown 与优先 arrived 的 latestActionableOrder', async () => {
    const db = await seedWorld();
    const app = createAppForUser('sp-A');
    const res = await app.request(
      'http://localhost/api/sales/stats',
      { headers: { Authorization: 'Bearer sales-jwt' } },
      { DB: db, JWT_SECRET: 'test-secret' }
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    const d = body.data;

    // 既有字段完全保留
    expect(d.totalOrders).toBe(10);
    expect(d.pendingOrders).toBe(2);
    expect(d.completedOrders).toBe(2); // fulfilled + delivered（排除归档与 B 的单）
    expect(Array.isArray(d.monthlyTrend)).toBe(true);
    expect(d.monthlyTrend).toHaveLength(30);

    // 新增字段严格按个人未归档数据计算
    expect(d.statusBreakdown).toEqual({
      pending: 2,
      inProgress: 4, // confirmed 1 + production 1 + shipping 2
      arrived: 1,
      completed: 2, // fulfilled + delivered
      rejected: 1,
    });
    expect(d.latestActionableOrder).toEqual(
      expect.objectContaining({
        id: 'a-arr',
        orderNo: 'ORD-A-007',
        status: 'arrived',
        summaryName: '羊绒大衣 黑色 M',
      })
    );
    expect(Object.keys(d.latestActionableOrder).sort()).toEqual(
      ['id', 'orderNo', 'status', 'summaryName', 'updatedAt'].sort()
    );
  });

  it('零订单销售返回全 0 breakdown 且 latestActionableOrder 为 null', async () => {
    const db = await seedWorld();
    await db.prepare('DELETE FROM orders').run();
    const app = createAppForUser('sp-B');
    const res = await app.request('http://localhost/api/sales/stats', {}, { DB: db });
    expect(res.status).toBe(200);
    const d = (await res.json()).data;
    expect(d.totalOrders).toBe(0);
    expect(d.statusBreakdown).toEqual({
      pending: 0,
      inProgress: 0,
      arrived: 0,
      completed: 0,
      rejected: 0,
    });
    expect(d.latestActionableOrder).toBeNull();
  });

  it('/api/sales/orders?status=in_progress 与 status=completed 服务端真实按状态集合过滤', async () => {
    const db = await seedWorld();
    const app = createAppForUser('sp-A');

    const inProgress = await app.request(
      'http://localhost/api/sales/orders?status=in_progress&limit=50',
      { headers: { Authorization: 'Bearer sales-jwt' } },
      { DB: db }
    );
    expect(inProgress.status).toBe(200);
    const ipData = await inProgress.json();
    const ipItems = ipData.data || ipData.orders || [];
    expect(ipItems.length).toBe(4); // confirmed 1 + production 1 + shipping 2
    expect(ipItems.every((o) => ['confirmed', 'production', 'shipping'].includes(o.status))).toBe(
      true
    );

    const completed = await app.request(
      'http://localhost/api/sales/orders?status=completed&limit=50',
      { headers: { Authorization: 'Bearer sales-jwt' } },
      { DB: db }
    );
    expect(completed.status).toBe(200);
    const cData = await completed.json();
    const cItems = cData.data || cData.orders || [];
    expect(cItems.length).toBe(2); // fulfilled + delivered
    expect(cItems.every((o) => ['fulfilled', 'delivered'].includes(o.status))).toBe(true);

    const pending = await app.request(
      'http://localhost/api/sales/orders?status=pending&limit=50',
      { headers: { Authorization: 'Bearer sales-jwt' } },
      { DB: db }
    );
    const pItems = (await pending.json()).data || [];
    expect(pItems.length).toBe(2);
    expect(pItems.every((o) => o.status === 'pending')).toBe(true);
  });
});
