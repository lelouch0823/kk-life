import { afterEach, describe, expect, it } from 'vitest';
import { createRealSqliteD1 } from '../../../../../test/helpers/real-sqlite-d1.js';
import { OrderRepository } from '../../../../repositories/OrderRepository.js';
import { app } from '../../app.js';

function extractCookies(response) {
  const raw =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean);
  const jar = {};
  for (const line of raw) {
    const first = String(line || '').split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) {
      jar[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
    }
  }
  return jar;
}

function cookieHeader(jar) {
  return Object.entries(jar)
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function createMemoryKv() {
  const map = new Map();
  return {
    async get(k) {
      return map.has(k) ? map.get(k) : null;
    },
    async put(k, v) {
      map.set(k, String(v));
    },
    async delete(k) {
      map.delete(k);
    },
  };
}

describe('Wave 5: Multi-Store Row-Level Isolation, Order Store Snapshot & Cost Stripping (real SQLite)', () => {
  const closers = [];
  afterEach(() => {
    while (closers.length > 0) {
      try {
        closers.pop()();
      } catch {
        // ignore
      }
    }
  });

  it('enforces store-level order/customer/stats isolation, immutable store_name_snapshot, and cost stripping for store_manager', async () => {
    const db = createRealSqliteD1();
    closers.push(() => db.close());

    const env = {
      DB: db,
      KV: createMemoryKv(),
      JWT_SECRET: 'test-jwt-secret-wave5-32bytes-minimum!!!',
      PASSWORD_PEPPER: 'test-pepper-wave5-32bytes-minimum!!!',
      BASIC_USER: 'rootadmin',
      BASIC_PASS: 'RootPass#123',
      ENVIRONMENT: 'test',
    };

    // 1. Bootstrap 超管登录
    const adminLogin = await app.request(
      'https://app.example.com/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://app.example.com' },
        body: JSON.stringify({ username: 'rootadmin', password: 'RootPass#123' }),
      },
      env
    );
    expect(adminLogin.status).toBe(200);
    const adminCookies = extractCookies(adminLogin);

    // 2. 创建两家门店
    const createStore = async (code, name) => {
      const res = await app.request(
        'https://app.example.com/api/manage/stores',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookieHeader(adminCookies),
            Origin: 'https://app.example.com',
          },
          body: JSON.stringify({ code, name }),
        },
        env
      );
      expect(res.status).toBe(201);
      return (await res.json()).data;
    };

    const storeA = await createStore('HZ-TML', '杭州天目里');
    const storeB = await createStore('SH-JA', '上海静安');

    // 3. 创建门店 A 店长、门店 A 销售、门店 B 销售
    const createMember = async (payload) => {
      const res = await app.request(
        'https://app.example.com/api/manage/members',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookieHeader(adminCookies),
            Origin: 'https://app.example.com',
          },
          body: JSON.stringify(payload),
        },
        env
      );
      expect(res.status).toBe(201);
      return (await res.json()).data;
    };

    await createMember({
      username: 'mgr_a',
      name: '杭州店长',
      password: 'Password123',
      primaryStoreId: storeA.id,
      assignments: [{ role: 'store_manager', scopeType: 'store', scopeId: storeA.id }],
    });
    const salesA = await createMember({
      username: 'sales_a',
      name: '杭州销售',
      password: 'Password123',
      primaryStoreId: storeA.id,
      assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeA.id }],
    });
    const salesB = await createMember({
      username: 'sales_b',
      name: '上海销售',
      password: 'Password123',
      primaryStoreId: storeB.id,
      assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeB.id }],
    });

    // 4. 创建两位客户并分别在门店 A 与门店 B 下单
    const nowMs = Date.now();
    await db
      .prepare(
        `INSERT INTO customers (id, name, phone, created_by, created_at, updated_at) VALUES (?, ?, ?, 'admin', ?, ?)`
      )
      .bind('cust_a', '杭州客户A', '13900000001', nowMs, nowMs)
      .run();
    await db
      .prepare(
        `INSERT INTO customers (id, name, phone, created_by, created_at, updated_at) VALUES (?, ?, ?, 'admin', ?, ?)`
      )
      .bind('cust_b', '上海客户B', '13900000002', nowMs, nowMs)
      .run();

    const orderRepo = new OrderRepository(db);
    await orderRepo.create({
      id: 'ord_a',
      orderNo: 'ORD-A-001',
      salespersonId: salesA.id,
      customerId: 'cust_a',
      data: { name: '手工陶瓷碗', quantity: 2, unitPrice: 500 },
      quantity: 2,
    });
    await orderRepo.create({
      id: 'ord_b',
      orderNo: 'ORD-B-001',
      salespersonId: salesB.id,
      customerId: 'cust_b',
      data: { name: '限定咖啡杯', quantity: 1, unitPrice: 300 },
      quantity: 1,
    });

    // 验证下单自动固化不可变 store_id + store_name_snapshot，且门店改名不影响历史订单快照
    const beforeRename = await orderRepo.findActiveById('ord_a');
    expect(beforeRename.storeId).toBe(storeA.id);
    expect(beforeRename.storeNameSnapshot).toBe('杭州天目里');

    await app.request(
      `https://app.example.com/api/manage/stores/${storeA.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader(adminCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ name: '杭州天目里旗舰店' }),
      },
      env
    );
    const afterRename = await orderRepo.findActiveById('ord_a');
    expect(afterRename.storeNameSnapshot).toBe('杭州天目里');

    // 5. 门店 A 店长登录并验证全面行级隔离与成本脱敏
    const mgrLogin = await app.request(
      'https://app.example.com/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://app.example.com' },
        body: JSON.stringify({ username: 'mgr_a', password: 'Password123' }),
      },
      env
    );
    expect(mgrLogin.status).toBe(200);
    const mgrCookies = extractCookies(mgrLogin);

    // 5.1 订单列表只见门店 A
    const mgrOrdersRes = await app.request(
      'https://app.example.com/api/manage/orders',
      { headers: { Cookie: cookieHeader(mgrCookies) } },
      env
    );
    expect(mgrOrdersRes.status).toBe(200);
    const mgrOrdersBody = await mgrOrdersRes.json();
    expect(mgrOrdersBody.data.map((o) => o.id)).toEqual(['ord_a']);

    // 5.2 尝试传 storeId=storeB 越权筛选 -> 403
    const crossStoreFilterRes = await app.request(
      `https://app.example.com/api/manage/orders?storeId=${storeB.id}`,
      { headers: { Cookie: cookieHeader(mgrCookies) } },
      env
    );
    expect(crossStoreFilterRes.status).toBe(403);

    // 5.3 查看本店订单详情 -> 200 且 profit 被后端强脱敏为 null
    const mgrOrderDetailA = await app.request(
      'https://app.example.com/api/manage/orders/ord_a',
      { headers: { Cookie: cookieHeader(mgrCookies) } },
      env
    );
    expect(mgrOrderDetailA.status).toBe(200);
    const detailABody = await mgrOrderDetailA.json();
    expect(detailABody.data.id).toBe('ord_a');
    expect(detailABody.data.profit).toBeNull();

    // 5.4 查看他店订单详情 -> 403
    const mgrOrderDetailB = await app.request(
      'https://app.example.com/api/manage/orders/ord_b',
      { headers: { Cookie: cookieHeader(mgrCookies) } },
      env
    );
    expect(mgrOrderDetailB.status).toBe(403);

    // 5.5 订单统计仅含本店（1 笔而非 2 笔）
    const mgrStatsRes = await app.request(
      'https://app.example.com/api/manage/orders/stats',
      { headers: { Cookie: cookieHeader(mgrCookies) } },
      env
    );
    expect(mgrStatsRes.status).toBe(200);
    const mgrStatsBody = await mgrStatsRes.json();
    expect(mgrStatsBody.data.todayCount).toBe(1);

    // 5.6 客户列表仅含本店有单客户
    const mgrCustomersRes = await app.request(
      'https://app.example.com/api/manage/customers',
      { headers: { Cookie: cookieHeader(mgrCookies) } },
      env
    );
    expect(mgrCustomersRes.status).toBe(200);
    const mgrCustomersBody = await mgrCustomersRes.json();
    expect(mgrCustomersBody.data.map((c) => c.id)).toEqual(['cust_a']);

    // 6. 超管对照：看全量 2 笔订单 + 订单详情含 profit 对象
    const adminOrdersRes = await app.request(
      'https://app.example.com/api/manage/orders',
      { headers: { Cookie: cookieHeader(adminCookies) } },
      env
    );
    expect((await adminOrdersRes.json()).data.length).toBe(2);

    const adminDetailA = await app.request(
      'https://app.example.com/api/manage/orders/ord_a',
      { headers: { Cookie: cookieHeader(adminCookies) } },
      env
    );
    const adminDetailABody = await adminDetailA.json();
    expect(adminDetailABody.data.profit).not.toBeNull();

    // 7. 批次 B 安全回归：店长访问他店订单子路由、他店客户详情、全网统计/利润、AI 全局报告与旧 salespersons 写接口均被拦截
    const mgrPatchOrderB = await app.request(
      'https://app.example.com/api/manage/orders/ord_b',
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader(mgrCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ updates: { remark: '越权篡改' } }),
      },
      env
    );
    expect(mgrPatchOrderB.status).toBe(403);

    const mgrCommentOrderB = await app.request(
      'https://app.example.com/api/manage/orders/ord_b/comment',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader(mgrCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ comment: '跨店留言' }),
      },
      env
    );
    expect(mgrCommentOrderB.status).toBe(403);

    const mgrBatchWithOrderB = await app.request(
      'https://app.example.com/api/manage/orders/batch',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader(mgrCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ ids: ['ord_a', 'ord_b'], action: 'status', value: 'confirmed' }),
      },
      env
    );
    expect(mgrBatchWithOrderB.status).toBe(403);

    const mgrCustomerDetailB = await app.request(
      'https://app.example.com/api/manage/customers/cust_b',
      { headers: { Cookie: cookieHeader(mgrCookies) } },
      env
    );
    expect(mgrCustomerDetailB.status).toBe(403);

    const mgrDashboardRes = await app.request(
      'https://app.example.com/api/manage/dashboard/overview',
      { headers: { Cookie: cookieHeader(mgrCookies) } },
      env
    );
    expect(mgrDashboardRes.status).toBe(200);
    const mgrDashboardBody = await mgrDashboardRes.json();
    expect(mgrDashboardBody.data.profit).toBeUndefined();
    expect(mgrDashboardBody.data.scopedStores).toEqual([storeA.id]);

    const mgrLegacySalespersonWrite = await app.request(
      `https://app.example.com/api/manage/salespersons/${salesB.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader(mgrCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ name: '被跨店篡改' }),
      },
      env
    );
    expect(mgrLegacySalespersonWrite.status).toBe(403);

    const mgrAiReport = await app.request(
      'https://app.example.com/api/manage/ai/report',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader(mgrCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({}),
      },
      env
    );
    expect(mgrAiReport.status).toBe(403);

    const mgrPeersRes = await app.request(
      'https://app.example.com/api/manage/stores/transfer-peers',
      { headers: { Cookie: cookieHeader(mgrCookies) } },
      env
    );
    expect(mgrPeersRes.status).toBe(200);

    const mgrVarSearchRes = await app.request(
      'https://app.example.com/api/manage/stores/variants/search?search=SKU',
      { headers: { Cookie: cookieHeader(mgrCookies) } },
      env
    );
    expect(mgrVarSearchRes.status).toBe(200);
  });
});
