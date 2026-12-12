import { afterEach, describe, expect, it } from 'vitest';
import { createRealSqliteD1 } from '../../../../../test/helpers/real-sqlite-d1.js';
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
      const key = first.slice(0, eq).trim();
      const val = first.slice(eq + 1).trim();
      jar[key] = val;
    }
  }
  return jar;
}

function buildCookieHeader(jar) {
  return Object.entries(jar)
    .filter(([, val]) => val !== '')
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

describe('Wave 2B: Unified Auth, Stores, Members, CSRF & Scoped RBAC Routes (real SQLite)', () => {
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

  function setupEnv() {
    const db = createRealSqliteD1();
    closers.push(() => db.close());
    return {
      DB: db,
      KV: createMemoryKv(),
      JWT_SECRET: 'test-jwt-secret-wave2b-32bytes-minimum!!',
      PASSWORD_PEPPER: 'test-pepper-wave2b-32bytes-minimum!!',
      BASIC_USER: 'rootadmin',
      BASIC_PASS: 'RootPass#123',
      ENVIRONMENT: 'test',
    };
  }

  it('runs full lifecycle: bootstrap login, stores CRUD, delegated store_manager isolation, mustChangePassword, unified sales portal, CSRF, and refresh replay revocation', async () => {
    const env = setupEnv();

    // 1. First-Boot Bootstrap 统一登录
    const loginRes = await app.request(
      'https://app.example.com/api/v1/auth/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://app.example.com',
          'User-Agent': 'Mozilla/5.0 (Macintosh) Chrome/120.0',
        },
        body: JSON.stringify({
          identifier: 'rootadmin',
          password: 'RootPass#123',
        }),
      },
      env
    );
    expect(loginRes.status).toBe(200);
    const loginBody = await loginRes.json();
    expect(loginBody.success).toBe(true);
    expect(loginBody.data.defaultHome).toBe('/admin/dashboard');
    expect(loginBody.data.capabilities.isGlobalAdmin).toBe(true);

    const adminCookies = extractCookies(loginRes);
    expect(adminCookies.kk_access).toBeTruthy();
    expect(adminCookies.kk_refresh).toBeTruthy();

    // 2. 全站 CSRF 守卫拦截跨源 Cookie 写请求
    const csrfBlocked = await app.request(
      'https://app.example.com/api/manage/stores',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminCookies),
          Origin: 'https://evil.attacker.com',
        },
        body: JSON.stringify({ code: 'EVIL', name: 'Evil Store' }),
      },
      env
    );
    expect(csrfBlocked.status).toBe(403);

    // 3. 超管创建两家门店（杭州天目里 / 上海静安）
    const storeARes = await app.request(
      'https://app.example.com/api/manage/stores',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          code: 'HZ-TML',
          name: '杭州天目里',
          hasLocalInventory: true,
        }),
      },
      env
    );
    expect(storeARes.status).toBe(201);
    const storeA = (await storeARes.json()).data;

    const storeBRes = await app.request(
      'https://app.example.com/api/manage/stores',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ code: 'SH-JA', name: '上海静安' }),
      },
      env
    );
    expect(storeBRes.status).toBe(201);
    const storeB = (await storeBRes.json()).data;

    // 4. 超管创建：门店 A 店长 + 门店 A 销售（强制首次改密）+ 门店 B 销售
    const createManagerRes = await app.request(
      'https://app.example.com/api/manage/members',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          username: 'mgr_hz',
          name: '杭州店长',
          phone: '13800001001',
          password: 'Password123',
          primaryStoreId: storeA.id,
          assignments: [{ role: 'store_manager', scopeType: 'store', scopeId: storeA.id }],
        }),
      },
      env
    );
    expect(createManagerRes.status).toBe(201);

    const createSalesARes = await app.request(
      'https://app.example.com/api/manage/members',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          username: 'sales_hz',
          name: '小豆',
          phone: '13800001002',
          password: 'InitPass123',
          primaryStoreId: storeA.id,
          mustChangePassword: true,
          assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeA.id }],
        }),
      },
      env
    );
    expect(createSalesARes.status).toBe(201);

    const createSalesBRes = await app.request(
      'https://app.example.com/api/manage/members',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          username: 'sales_sh',
          name: '上海销售',
          phone: '13800001003',
          password: 'Password123',
          primaryStoreId: storeB.id,
          assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeB.id }],
        }),
      },
      env
    );
    expect(createSalesBRes.status).toBe(201);
    const salesB = (await createSalesBRes.json()).data;

    // 5. 纯销售登录（用手机号）-> 验证 defaultHome=/sales、强制改密阻断、改密后畅通销售端且禁止访问管理端
    const salesLoginRes = await app.request(
      'https://app.example.com/api/v1/auth/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          identifier: '13800001002',
          password: 'InitPass123',
        }),
      },
      env
    );
    expect(salesLoginRes.status).toBe(200);
    const salesLoginBody = await salesLoginRes.json();
    expect(salesLoginBody.data.defaultHome).toBe('/sales');
    expect(salesLoginBody.data.mustChangePassword).toBe(true);
    let salesCookies = extractCookies(salesLoginRes);

    // 处于 mustChangePassword 状态时，访问销售业务接口被强制 403 PASSWORD_CHANGE_REQUIRED
    const blockedBeforeChange = await app.request(
      'https://app.example.com/api/sales/auth/me',
      {
        headers: { Cookie: buildCookieHeader(salesCookies) },
      },
      env
    );
    expect(blockedBeforeChange.status).toBe(403);
    expect((await blockedBeforeChange.json()).code).toBe('PASSWORD_CHANGE_REQUIRED');

    // 自助改密 -> 刷新 kk_access 并自动清除 mustChangePassword
    const changePwRes = await app.request(
      'https://app.example.com/api/v1/auth/change-password',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(salesCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          currentPassword: 'InitPass123',
          newPassword: 'NewSalesPass#99',
        }),
      },
      env
    );
    expect(changePwRes.status).toBe(200);
    salesCookies = { ...salesCookies, ...extractCookies(changePwRes) };

    // 改密后，销售端 /api/sales/auth/me 通行（无需历史 sales_token！）
    const salesMeRes = await app.request(
      'https://app.example.com/api/sales/auth/me',
      {
        headers: { Cookie: buildCookieHeader(salesCookies) },
      },
      env
    );
    expect(salesMeRes.status).toBe(200);

    // 但纯销售访问管理端 /api/manage/members 仍被 OPA portal:admin 严格 403 阻断
    const salesTryManage = await app.request(
      'https://app.example.com/api/manage/members',
      {
        headers: { Cookie: buildCookieHeader(salesCookies) },
      },
      env
    );
    expect(salesTryManage.status).toBe(403);

    // 6. 门店 A 店长登录：只能看门店 A 门店与成员，可建门店 A 销售，不能碰门店 B 成员，不能提权
    const mgrLoginRes = await app.request(
      'https://app.example.com/api/v1/auth/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          identifier: 'mgr_hz',
          password: 'Password123',
        }),
      },
      env
    );
    expect(mgrLoginRes.status).toBe(200);
    const mgrCookies = extractCookies(mgrLoginRes);

    const mgrStoresRes = await app.request(
      'https://app.example.com/api/manage/stores',
      { headers: { Cookie: buildCookieHeader(mgrCookies) } },
      env
    );
    expect(mgrStoresRes.status).toBe(200);
    const mgrStores = (await mgrStoresRes.json()).data;
    expect(mgrStores.map((s) => s.id)).toEqual([storeA.id]);

    // 店长越权修改门店 B 销售 -> 403
    const crossStorePatch = await app.request(
      `https://app.example.com/api/manage/members/${salesB.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(mgrCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ name: '偷改名字' }),
      },
      env
    );
    expect(crossStorePatch.status).toBe(403);

    // 店长尝试创建 store_manager（提权）-> 403
    const escalateRes = await app.request(
      'https://app.example.com/api/manage/members',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(mgrCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          username: 'rogue_mgr',
          name: '非法店长',
          password: 'Password123',
          primaryStoreId: storeA.id,
          assignments: [{ role: 'store_manager', scopeType: 'store', scopeId: storeA.id }],
        }),
      },
      env
    );
    expect(escalateRes.status).toBe(403);

    // 店长合法创建本店销售 -> 201
    const legitCreateRes = await app.request(
      'https://app.example.com/api/manage/members',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(mgrCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          username: 'sales_hz_2',
          name: '杭州新销售',
          password: 'Password123',
          primaryStoreId: storeA.id,
          assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeA.id }],
        }),
      },
      env
    );
    expect(legitCreateRes.status).toBe(201);

    // 店长尝试给本店销售注入直授 permissions（垂直提权）-> 403
    const permEscalateRes = await app.request(
      'https://app.example.com/api/manage/members',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(mgrCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          username: 'rogue_perm_sales',
          name: '直授提权销售',
          password: 'Password123',
          primaryStoreId: storeA.id,
          assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeA.id }],
          permissions: ['admin:full', 'portal:admin'],
        }),
      },
      env
    );
    expect(permEscalateRes.status).toBe(403);

    // 店长尝试把新建成员 primaryStoreId 指向他店 -> 403
    const primarySpoofRes = await app.request(
      'https://app.example.com/api/manage/members',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(mgrCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          username: 'rogue_primary_sales',
          name: '主店越界销售',
          password: 'Password123',
          primaryStoreId: storeB.id,
          assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeA.id }],
        }),
      },
      env
    );
    expect(primarySpoofRes.status).toBe(403);

    // 活跃设备列表接口应完整返回非空设备字段（camelCase 映射正确）
    const sessionsRes = await app.request(
      'https://app.example.com/api/v1/auth/sessions',
      {
        headers: { Cookie: buildCookieHeader(mgrCookies) },
      },
      env
    );
    expect(sessionsRes.status).toBe(200);
    const sessionsBody = await sessionsRes.json();
    expect(sessionsBody.data.length).toBeGreaterThanOrEqual(1);
    expect(sessionsBody.data[0].clientSurface).toBe('web');
    expect(sessionsBody.data[0].createdAt).toBeTruthy();

    // Access 缺失/过期时调用 /api/v1/auth/logout，仍须通过 kk_refresh 吊销 D1 会话
    const expiredLogoutRes = await app.request(
      'https://app.example.com/api/v1/auth/logout',
      {
        method: 'POST',
        headers: {
          Cookie: `kk_refresh=${mgrCookies.kk_refresh}`,
          Origin: 'https://app.example.com',
        },
      },
      env
    );
    expect(expiredLogoutRes.status).toBe(200);
    const refreshAfterExpiredLogout = await app.request(
      'https://app.example.com/api/v1/auth/refresh',
      {
        method: 'POST',
        headers: {
          Cookie: `kk_refresh=${mgrCookies.kk_refresh}`,
          Origin: 'https://app.example.com',
        },
      },
      env
    );
    expect(refreshAfterExpiredLogout.status).toBe(401);

    // 7. Refresh Token 原子轮换 + 重放攻击家族熔断
    const firstRefresh = adminCookies.kk_refresh;
    const rotatedRes = await app.request(
      'https://app.example.com/api/v1/auth/refresh',
      {
        method: 'POST',
        headers: {
          Cookie: `kk_refresh=${firstRefresh}`,
          Origin: 'https://app.example.com',
        },
      },
      env
    );
    expect(rotatedRes.status).toBe(200);
    const rotatedCookies = extractCookies(rotatedRes);
    expect(rotatedCookies.kk_refresh).toBeTruthy();
    expect(rotatedCookies.kk_refresh).not.toBe(firstRefresh);

    // 攻击者重放已轮换的旧 Refresh Token -> 401 且整个会话家族熔断
    const replayRes = await app.request(
      'https://app.example.com/api/v1/auth/refresh',
      {
        method: 'POST',
        headers: {
          Cookie: `kk_refresh=${firstRefresh}`,
          Origin: 'https://app.example.com',
        },
      },
      env
    );
    expect(replayRes.status).toBe(401);

    // 家族熔断后，合法用户刚拿到的新 Access Token 也立即失效（401）
    const afterRevokeMe = await app.request(
      'https://app.example.com/api/v1/auth/me',
      {
        headers: { Cookie: buildCookieHeader(rotatedCookies) },
      },
      env
    );
    expect(afterRevokeMe.status).toBe(401);
  });
});
