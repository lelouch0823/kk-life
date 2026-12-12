import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { app } from '../../app.js';
import { createRealSqliteD1 } from '../../../../../test/helpers/real-sqlite-d1.js';
import { StoreRepository } from '../../../../repositories/StoreRepository.js';
import { MemberService } from '../../../../services/MemberService.js';
import { OrderStatsRepository } from '../../../../repositories/OrderStatsRepository.js';
import { OrderRepository } from '../../../../repositories/OrderRepository.js';
import { CustomerRepository } from '../../../../repositories/CustomerRepository.js';
import { OrderTimelineRepository } from '../../../../repositories/OrderTimelineRepository.js';
import { executeAITool, canUseAITool } from '../../../../utils/ai-tool-executor.js';
import { createActionOrchestrator } from '../../../../ai/action-service.js';
import { generateJWT } from '../../../../api/utils/auth.js';
import { resolveDataScope } from '../../_shared/data-scope.js';
import { onRequestGet as turnstileGet } from '../../../../api/turnstile/verify.js';

function extractCookies(response) {
  const cookies = {};
  const setCookies =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean);
  for (const raw of setCookies) {
    const first = String(raw || '').split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) {
      cookies[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
    }
  }
  return cookies;
}

function cookieHeader(map) {
  return Object.entries(map)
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

describe('Cross-Module Ripple Audit Regression Contracts (real SQLite)', () => {
  let handle;
  let db;
  let env;

  beforeEach(() => {
    handle = createRealSqliteD1();
    db = handle;
    env = {
      DB: db,
      KV: createMemoryKv(),
      ENVIRONMENT: 'test',
      JWT_SECRET: 'test-jwt-secret-ripple-2026-0123456789abcdef',
      PASSWORD_PEPPER: 'test-pepper-ripple-2026-0123456789abcdef',
      BASIC_USER: 'admin',
      BASIC_PASS: 'AdminPass123!',
    };
  });

  afterEach(() => {
    handle.close();
  });

  async function loginAs(identifier, password) {
    const res = await app.request(
      'https://app.example.com/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://app.example.com' },
        body: JSON.stringify({ identifier, password }),
      },
      env
    );
    expect(res.status).toBe(200);
    return { cookies: extractCookies(res), body: await res.json() };
  }

  it('verifies sales login hardening, v1/users role sync & Last Admin guard, salespersons/customers/notifications/AI isolation, and turnstile kk_access', async () => {
    const { cookies: adminCookies, body: adminLogin } = await loginAs('admin', 'AdminPass123!');
    const adminActor = {
      id: adminLogin.data.user.id,
      role: 'admin',
      assignments: [{ role: 'admin', scope_type: 'global', scope_id: '*' }],
    };

    // 0. Turnstile verify recognizes unified kk_access cookie for non-login scope
    const turnstileRes = await turnstileGet({
      env: { ...env, TURNSTILE_SITE_KEY: 'test-site-key', TURNSTILE_SECRET_KEY: 'test-secret-key' },
      request: new Request('https://app.example.com/api/turnstile/verify', {
        headers: { Cookie: cookieHeader(adminCookies) },
      }),
    });
    const turnstileJson = await turnstileRes.json();
    expect(turnstileJson.data.isAdmin).toBe(true);
    expect(turnstileJson.data.enabled).toBe(false);

    // 1. Create two stores + store_manager(A) + sales(A) + sales(B) + second admin
    const storeRepo = new StoreRepository(db);
    const storeA = await storeRepo.create({ code: 'RIP_A', name: '上海A店', hasLocalInventory: true });
    const storeB = await storeRepo.create({ code: 'RIP_B', name: '北京B店', hasLocalInventory: true });
    const memberService = new MemberService(db, {
      passwordPepper: env.PASSWORD_PEPPER || env.JWT_SECRET,
      legacyPasswordPepper: env.JWT_SECRET,
    });

    const adminScope = resolveDataScope(adminActor);
    const mgrA = await memberService.createMember(
      {
        username: 'mgr_rip_a',
        password: 'MgrPass123!',
        name: '店长A',
        phone: '13911110001',
        primaryStoreId: storeA.id,
        mustChangePassword: false,
        assignments: [{ role: 'store_manager', scopeType: 'store', scopeId: storeA.id }],
      },
      { actor: adminActor, scope: adminScope }
    );
    const salesA = await memberService.createMember(
      {
        username: 'sales_rip_a',
        password: 'SalesPass123!',
        name: '销售A',
        phone: '13911110002',
        primaryStoreId: storeA.id,
        mustChangePassword: false,
        assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeA.id }],
      },
      { actor: adminActor, scope: adminScope }
    );
    const salesB = await memberService.createMember(
      {
        username: 'sales_rip_b',
        password: 'SalesPass123!',
        name: '销售B',
        phone: '13911110003',
        primaryStoreId: storeB.id,
        mustChangePassword: false,
        assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeB.id }],
      },
      { actor: adminActor, scope: adminScope }
    );

    // 2. R1-A1: Sales login clears legacy cookies, rejects disabled unified user with 403 (never falls back),
    // and expired-access logout still revokes user_sessions in D1
    const salesLoginRes = await app.request(
      'https://app.example.com/api/sales/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://app.example.com' },
        body: JSON.stringify({ username: 'sales_rip_a', password: 'SalesPass123!' }),
      },
      env
    );
    expect(salesLoginRes.status).toBe(200);
    const salesLoginJson = await salesLoginRes.json();
    const rawSetCookies = salesLoginRes.headers.getSetCookie().join('\n');
    expect(rawSetCookies).toContain('kk_access=');
    expect(rawSetCookies).toContain('sales_refresh=;');

    // Simulate expired kk_access JWT logout without kk_refresh cookie
    const expiredAccess = await generateJWT(
      { id: salesA.id, name: salesA.name, role: 'sales', type: 'user', sid: salesLoginJson.data.sessionId, tv: 1 },
      env,
      -60
    );
    const logoutRes = await app.request(
      'https://app.example.com/api/sales/auth/logout',
      {
        method: 'POST',
        headers: {
          Cookie: `kk_access=${expiredAccess}`,
          Origin: 'https://app.example.com',
        },
      },
      env
    );
    expect(logoutRes.status).toBe(200);
    const revokedRow = await db
      .prepare('SELECT revoked_at FROM user_sessions WHERE id = ?')
      .bind(salesLoginJson.data.sessionId)
      .first();
    expect(revokedRow.revoked_at).not.toBeNull();

    // Disable salesA via legacy PATCH /api/manage/salespersons/:id -> syncs users.is_active = 0 (R1-A3)
    const disableSpRes = await app.request(
      `https://app.example.com/api/manage/salespersons/${salesA.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader(adminCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ isActive: false }),
      },
      env
    );
    expect(disableSpRes.status).toBe(200);
    const userARow = await db
      .prepare('SELECT is_active FROM users WHERE id = ?')
      .bind(salesA.id)
      .first();
    expect(userARow.is_active).toBe(0);

    // Disabled unified account attempting /api/sales/auth/login MUST receive 403 (not 401 fallback)
    const disabledLoginRes = await app.request(
      'https://app.example.com/api/sales/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://app.example.com' },
        body: JSON.stringify({ username: 'sales_rip_a', password: 'SalesPass123!' }),
      },
      env
    );
    expect(disabledLoginRes.status).toBe(403);

    // Re-enable salesA for remaining tests
    await db.prepare('UPDATE users SET is_active = 1 WHERE id = ?').bind(salesA.id).run();
    await db.prepare('UPDATE salespersons SET is_active = 1 WHERE id = ?').bind(salesA.id).run();

    // 3. R1-A2: /api/v1/users Last Active Admin guard & role demotion assignment sync
    const demoteOnlyAdminRes = await app.request(
      `https://app.example.com/api/v1/users/${adminActor.id}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader(adminCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ role: 'viewer' }),
      },
      env
    );
    expect(demoteOnlyAdminRes.status).toBe(400);

    const secondAdmin = await memberService.createMember(
      {
        username: 'admin_second',
        password: 'AdminPass123!',
        name: '副管理员',
        mustChangePassword: false,
        assignments: [{ role: 'admin', scopeType: 'global', scopeId: '*' }],
      },
      { actor: adminActor, scope: adminScope }
    );
    const demoteSecondRes = await app.request(
      `https://app.example.com/api/v1/users/${secondAdmin.id}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader(adminCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ role: 'viewer' }),
      },
      env
    );
    expect(demoteSecondRes.status).toBe(200);
    const { results: syncedAssignments } = await db
      .prepare('SELECT role, scope_type FROM user_role_assignments WHERE user_id = ?')
      .bind(secondAdmin.id)
      .all();
    expect(syncedAssignments).toEqual([{ role: 'viewer', scope_type: 'global' }]);

    // 4. R1-A3: /api/manage/salespersons read isolation for store_manager(A)
    const { cookies: mgrACookies } = await loginAs('mgr_rip_a', 'MgrPass123!');
    const mgrSpListRes = await app.request(
      'https://app.example.com/api/manage/salespersons',
      { headers: { Cookie: cookieHeader(mgrACookies) } },
      env
    );
    expect(mgrSpListRes.status).toBe(200);
    const mgrSpListJson = await mgrSpListRes.json();
    expect(mgrSpListJson.data.map((s) => s.id)).toContain(salesA.id);
    expect(mgrSpListJson.data.map((s) => s.id)).not.toContain(salesB.id);

    const mgrSpBDetail = await app.request(
      `https://app.example.com/api/manage/salespersons/${salesB.id}`,
      { headers: { Cookie: cookieHeader(mgrACookies) } },
      env
    );
    expect(mgrSpBDetail.status).toBe(403);

    const mgrSpRanking = await app.request(
      'https://app.example.com/api/manage/salespersons/ranking',
      { headers: { Cookie: cookieHeader(mgrACookies) } },
      env
    );
    expect(mgrSpRanking.status).toBe(200);
    const mgrSpRankingJson = await mgrSpRanking.json();
    expect(mgrSpRankingJson.data.map((s) => s.id)).not.toContain(salesB.id);

    // 5. R1-B1: Customers isolation & created_by self-visibility + export 403
    const nowMs = Date.now();
    await db
      .prepare(
        `INSERT INTO customers (id, name, phone, company, tags, created_by, created_at, updated_at)
         VALUES ('cust_rip_b', '北京VIP客户', '13899990009', '北京公司', '["北京标签"]', 'admin', ?, ?)`
      )
      .bind(nowMs, nowMs)
      .run();
    await db
      .prepare(`INSERT INTO customer_tags (customer_id, tag_name, created_at) VALUES ('cust_rip_b', '北京标签', ?)`)
      .bind(nowMs)
      .run();
    await db
      .prepare(
        `INSERT INTO customer_communications (id, customer_id, type, content, created_by, created_at)
         VALUES ('comm_rip_b', 'cust_rip_b', 'call', '他店沟通记录', 'admin', ?)`
      )
      .bind(nowMs)
      .run();
    await db
      .prepare(
        `INSERT INTO orders (id, order_no, salesperson_id, customer_id, store_id, store_name_snapshot, status, current_data, original_data, created_at, updated_at)
         VALUES ('ord_rip_a', 'ORD-RIP-A', ?, NULL, ?, '上海A店', 'pending', '{"name":"A商品"}', '{"name":"A商品"}', ?, ?),
                ('ord_rip_b', 'ORD-RIP-B', ?, 'cust_rip_b', ?, '北京B店', 'pending', '{"name":"B商品"}', '{"name":"B商品"}', ?, ?)`
      )
      .bind(salesA.id, storeA.id, nowMs, nowMs, salesB.id, storeB.id, nowMs, nowMs)
      .run();

    // Store manager A creates a new customer with zero orders -> must immediately read/tag/list it!
    const createCustRes = await app.request(
      'https://app.example.com/api/manage/customers',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader(mgrACookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ name: '上海新客', phone: '13800001111' }),
      },
      env
    );
    expect(createCustRes.status).toBe(200);
    const createdCust = (await createCustRes.json()).data;

    const mgrOwnCustGet = await app.request(
      `https://app.example.com/api/manage/customers/${createdCust.id}`,
      { headers: { Cookie: cookieHeader(mgrACookies) } },
      env
    );
    expect(mgrOwnCustGet.status).toBe(200);

    const mgrCustSuggest = await app.request(
      'https://app.example.com/api/manage/customers/suggest?q=138',
      { headers: { Cookie: cookieHeader(mgrACookies) } },
      env
    );
    expect(mgrCustSuggest.status).toBe(200);
    const suggestIds = (await mgrCustSuggest.json()).data.map((c) => c.id);
    expect(suggestIds).toContain(createdCust.id);
    expect(suggestIds).not.toContain('cust_rip_b');

    const mgrDelOtherTag = await app.request(
      'https://app.example.com/api/manage/customers/cust_rip_b/tags/%E5%8C%97%E4%BA%AC%E6%A0%87%E7%AD%BE',
      {
        method: 'DELETE',
        headers: { Cookie: cookieHeader(mgrACookies), Origin: 'https://app.example.com' },
      },
      env
    );
    expect(mgrDelOtherTag.status).toBe(403);

    const mgrDelOtherComm = await app.request(
      'https://app.example.com/api/manage/customers/cust_rip_b/communications/comm_rip_b',
      {
        method: 'DELETE',
        headers: { Cookie: cookieHeader(mgrACookies), Origin: 'https://app.example.com' },
      },
      env
    );
    expect(mgrDelOtherComm.status).toBe(403);

    const mgrExportOtherStore = await app.request(
      `https://app.example.com/api/manage/customers/export?storeId=${storeB.id}`,
      { headers: { Cookie: cookieHeader(mgrACookies) } },
      env
    );
    expect(mgrExportOtherStore.status).toBe(403);

    // 6. R1-B2: Notifications isolation for store_manager(A)
    await db
      .prepare(
        `INSERT INTO notifications (id, type, title, content, order_id, receiver, is_read, created_at)
         VALUES ('ntf_a', 'order', 'A店新单', 'A店订单提醒', 'ord_rip_a', 'admin', 0, ?),
                ('ntf_b', 'order', 'B店新单', 'B店订单提醒', 'ord_rip_b', 'admin', 0, ?),
                ('ntf_po', 'system', '总部采购入库', '采购通知', NULL, 'admin', 0, ?)`
      )
      .bind(nowMs, nowMs + 1, nowMs + 2)
      .run();

    const mgrNotifList = await app.request(
      'https://app.example.com/api/manage/notifications',
      { headers: { Cookie: cookieHeader(mgrACookies) } },
      env
    );
    expect(mgrNotifList.status).toBe(200);
    const mgrNotifIds = (await mgrNotifList.json()).data.list.map((n) => n.id);
    expect(mgrNotifIds).toEqual(['ntf_a']);

    // Mark all read as store_manager(A) -> only ntf_a is marked read; ntf_b and ntf_po remain unread!
    const mgrMarkAll = await app.request(
      'https://app.example.com/api/manage/notifications/all/read',
      {
        method: 'POST',
        headers: { Cookie: cookieHeader(mgrACookies), Origin: 'https://app.example.com' },
      },
      env
    );
    expect(mgrMarkAll.status).toBe(200);
    expect((await db.prepare('SELECT is_read FROM notifications WHERE id = ?').bind('ntf_a').first()).is_read).toBe(1);
    expect((await db.prepare('SELECT is_read FROM notifications WHERE id = ?').bind('ntf_b').first()).is_read).toBe(0);
    expect((await db.prepare('SELECT is_read FROM notifications WHERE id = ?').bind('ntf_po').first()).is_read).toBe(0);

    // 7. R1-B3: AI tool executor enforces store dataScope
    const mgrUserObj = {
      id: mgrA.id,
      name: mgrA.name,
      role: 'store_manager',
      assignments: [{ role: 'store_manager', scope_type: 'store', scope_id: storeA.id }],
    };
    expect(await canUseAITool('getSalespersonStats', mgrUserObj)).toBe(false);
    expect(await canUseAITool('searchOrders', mgrUserObj)).toBe(true);

    const aiRepos = {
      orderStatsRepo: new OrderStatsRepository(db),
      orderRepo: new OrderRepository(db),
      customerRepo: new CustomerRepository(db),
      orderTimelineRepo: new OrderTimelineRepository(db),
      authzUser: mgrUserObj,
      enforcePermissions: true,
    };
    const aiOrders = await executeAITool('searchOrders', { limit: 10 }, aiRepos);
    expect(aiOrders.items.map((o) => o.id)).toEqual(['ord_rip_a']);
    const aiOtherOrderDetail = await executeAITool('getOrderDetail', { id: 'ord_rip_b' }, aiRepos);
    expect(aiOtherOrderDetail.error).toBe(true);
    const aiOtherCustDetail = await executeAITool('getCustomerDetail', { id: 'cust_rip_b' }, aiRepos);
    expect(aiOtherCustDetail.error).toBe(true);
    const aiOwnCustDetail = await executeAITool('getCustomerDetail', { id: createdCust.id }, aiRepos);
    expect(aiOwnCustDetail.id).toBe(createdCust.id);

    // 7b. R1-B3: AI write action create_salesperson delegates to MemberService and enforces store scope
    const orchestrator = createActionOrchestrator({
      c: { get: (k) => (k === 'dataScope' ? resolveDataScope(mgrUserObj) : null) },
      env,
      user: mgrUserObj,
      createManagedOrder: async () => ({ id: 'noop' }),
      createManagedProduct: async () => ({ id: 'noop' }),
    });
    const aiCreatedSales = await orchestrator.submitters.create_salesperson({
      name: 'AI新建销售',
      store: '上海A店',
      phone: '13977778888',
      password: 'AiSalesPass123!',
    });
    expect(aiCreatedSales.id).toBeTruthy();
    const aiUserRow = await db.prepare('SELECT id, primary_store_id FROM users WHERE id = ?').bind(aiCreatedSales.id).first();
    expect(aiUserRow?.primary_store_id).toBe(storeA.id);
    await expect(
      orchestrator.submitters.create_salesperson({
        name: 'AI越权销售',
        store: '北京B店',
        phone: '13977779999',
        password: 'AiSalesPass123!',
      })
    ).rejects.toThrow();

    // 8. R1-A7: audit-replay/execute uses OPA admin:full (rejects store_manager)
    const mgrReplayRes = await app.request(
      'https://app.example.com/api/manage/audit-replay/execute',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader(mgrACookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ scopeType: 'order', scopeId: 'ord_rip_a' }),
      },
      env
    );
    expect(mgrReplayRes.status).toBe(403);

    // 9. R2-H1: Multi-store salesperson (primary=storeB, secondary sales=storeA) -> storeA manager creates order -> lands in storeA (NOT storeB!)
    const multiSales = await memberService.createMember(
      {
        username: 'multi_rip_sales',
        password: 'MultiPass123!',
        name: '跨店销售M',
        phone: '13922223333',
        primaryStoreId: storeB.id,
        mustChangePassword: false,
        assignments: [
          { role: 'sales', scopeType: 'store', scopeId: storeB.id },
          { role: 'sales', scopeType: 'store', scopeId: storeA.id },
        ],
      },
      { actor: adminActor, scope: adminScope }
    );
    const mgrCreateMultiOrder = await app.request(
      'https://app.example.com/api/manage/orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader(mgrACookies),
          Origin: 'https://app.example.com',
          'Idempotency-Key': 'idem-r2-h1-multi-order',
        },
        body: JSON.stringify({
          salespersonId: multiSales.id,
          productName: 'A店跨店销售代建单',
          quantity: 1,
        }),
      },
      env
    );
    expect(mgrCreateMultiOrder.status).toBe(201);
    const createdMultiOrder = (await mgrCreateMultiOrder.json()).data;
    const multiOrderRow = await db
      .prepare('SELECT store_id, store_name_snapshot FROM orders WHERE id = ?')
      .bind(createdMultiOrder.id)
      .first();
    expect(multiOrderRow.store_id).toBe(storeA.id);
    expect(multiOrderRow.store_name_snapshot).toBe('上海A店');

    // 10. R2-H2: Same-name display collision does NOT grant cross-store customer access
    await db
      .prepare(
        `INSERT INTO customers (id, name, phone, company, tags, created_by, created_at, updated_at)
         VALUES ('cust_same_name_hq', '同名总部客户', '13855556666', '总部', '[]', ?, ?, ?)`
      )
      .bind(mgrA.name, nowMs, nowMs)
      .run();
    const mgrSameNameRes = await app.request(
      'https://app.example.com/api/manage/customers/cust_same_name_hq',
      { headers: { Cookie: cookieHeader(mgrACookies) } },
      env
    );
    expect(mgrSameNameRes.status).toBe(403);

    // 11. R2-H3: Migrated unified salesperson cannot bypass password reset via display-name legacy fallback
    await db
      .prepare('UPDATE salespersons SET password_hash = ? WHERE id = ?')
      .bind(
        (await db.prepare('SELECT password_hash FROM users WHERE id = ?').bind(salesA.id).first())
          .password_hash,
        salesA.id
      )
      .run();
    const resetViaV1 = await app.request(
      `https://app.example.com/api/v1/users/${salesA.id}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader(adminCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ password: 'NewResetPass456!' }),
      },
      env
    );
    expect(resetViaV1.status).toBe(200);
    const spAfterReset = await db
      .prepare('SELECT password_hash FROM salespersons WHERE id = ?')
      .bind(salesA.id)
      .first();
    expect(spAfterReset.password_hash).toBe('__delegated_to_users__');
    const oldPwdByNameRes = await app.request(
      'https://app.example.com/api/sales/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://app.example.com' },
        body: JSON.stringify({ username: salesA.name, password: 'SalesPass123!' }),
      },
      env
    );
    expect(oldPwdByNameRes.status).toBe(401);

    // 12. R2-M2: Phone conflict on legacy PATCH /api/manage/salespersons/:id returns 409 (no silent swallow)
    const conflictPhoneRes = await app.request(
      `https://app.example.com/api/manage/salespersons/${salesA.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookieHeader(adminCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ phone: '13911110003', isActive: false }),
      },
      env
    );
    expect(conflictPhoneRes.status).toBe(409);
    expect((await db.prepare('SELECT is_active FROM users WHERE id = ?').bind(salesA.id).first()).is_active).toBe(1);
  });
});
