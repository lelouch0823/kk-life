import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createRealSqliteD1 } from '../../../../../../test/helpers/real-sqlite-d1.js';
import { StoreRepository } from '../../../../../repositories/StoreRepository.js';
import { AuthSessionService } from '../../../../../services/AuthSessionService.js';
import { MemberService } from '../../../../../services/MemberService.js';
import { ProductProjectionRefreshService } from '../../../../../services/ProductProjectionRefreshService.js';
import { getAuditScheduler } from '../../../_shared/audit-helpers.js';
import { resolveDataScope } from '../../../_shared/data-scope.js';
import { salesAuthMiddleware } from '../../../middleware/sales-auth.js';
import manageSalespersonsApp from '../salespersons.js';
import manageStoresApp from '../stores.js';
import salesOrdersApp from '../../sales/orders.js';

const BASE_ENV = {
  ENVIRONMENT: 'development',
  BASIC_USER: 'rootadmin',
  BASIC_PASS: 'Bootstrap#2026',
  JWT_SECRET: 'test-jwt-secret-key-32-chars-minimum',
  PASSWORD_PEPPER: 'test-pepper-key-32-chars-minimum',
};

describe('backend-domain audit regression fixes (real SQLite)', () => {
  const openDbs = [];
  const pendingWaitUntils = [];

  function createCtx() {
    return {
      waitUntil(promise) {
        pendingWaitUntils.push(Promise.resolve(promise).catch(() => {}));
      },
    };
  }

  function openDb() {
    const db = createRealSqliteD1();
    openDbs.push(db);
    return db;
  }

  afterEach(async () => {
    await Promise.allSettled(pendingWaitUntils.splice(0));
    vi.restoreAllMocks();
    while (openDbs.length > 0) {
      openDbs.pop().close();
    }
  });

  it('[L1] GET /api/manage/stores defaults to active stores when includeInactive is omitted', async () => {
    const db = openDb();
    const storeRepo = new StoreRepository(db);
    await storeRepo.create({ code: 'ST-ON', name: '启用门店', isActive: true });
    await storeRepo.create({ code: 'ST-OFF', name: '停用门店', isActive: false });

    const app = new Hono();
    app.onError((err, c) =>
      c.json({ success: false, error: err?.message || 'err' }, Number(err?.statusCode || 500))
    );
    app.use('/api/manage/stores*', async (c, next) => {
      c.set('user', { id: 'admin-1', role: 'admin', roles: ['admin'], type: 'admin' });
      c.set('dataScope', { mode: 'global', storeIds: [] });
      await next();
    });
    app.route('/api/manage/stores', manageStoresApp);

    const activeOnlyRes = await app.request(
      'http://localhost/api/manage/stores',
      {},
      { ...BASE_ENV, DB: db },
      createCtx()
    );
    expect(activeOnlyRes.status).toBe(200);
    const activeBody = await activeOnlyRes.json();
    expect(activeBody.data.map((s) => s.code)).toEqual(['ST-ON']);

    const includeInactiveRes = await app.request(
      'http://localhost/api/manage/stores?includeInactive=true',
      {},
      { ...BASE_ENV, DB: db },
      createCtx()
    );
    expect(includeInactiveRes.status).toBe(200);
    const allBody = await includeInactiveRes.json();
    expect(allBody.data.map((s) => s.code).sort()).toEqual(['ST-OFF', 'ST-ON']);
  });

  it('[H1] sales POST /orders validates default storeId against allowedStoreIds and active store state', async () => {
    const db = openDb();
    const storeRepo = new StoreRepository(db);
    const storeA = await storeRepo.create({ code: 'ST-A', name: '门店A', isActive: true });
    const storeDisabled = await storeRepo.create({ code: 'ST-DIS', name: '停用店', isActive: false });

    const buildApp = (salesperson) => {
      const app = new Hono();
      app.onError((err, c) =>
        c.json({ success: false, error: err?.message || 'err' }, Number(err?.statusCode || 500))
      );
      app.use('/api/sales/orders*', async (c, next) => {
        c.set('salesperson', salesperson);
        await next();
      });
      app.route('/api/sales/orders', salesOrdersApp);
      return app;
    };

    const validOrderBody = JSON.stringify({
      name: '测试商品',
      brand: 'ASTIER',
      size: 'M',
      color: 'White',
      material: 'Ceramic',
      quantity: 1,
      customerName: '张三',
    });

    // 1a. 显式传入未授权门店 storeId -> 403（保留调岗后省略 storeId 自动落至授权门店的 UX）
    const unauthorizedApp = buildApp({
      id: 'sp-1',
      name: 'Sales 1',
      store: '门店A',
      storeId: storeA.id,
      salesStoreIds: [storeA.id],
      isUnifiedUser: true,
      isGlobalSales: false,
      is_active: 1,
    });
    const res403 = await unauthorizedApp.request(
      'http://localhost/api/sales/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...JSON.parse(validOrderBody),
          storeId: storeDisabled.id,
        }),
      },
      { ...BASE_ENV, DB: db },
      createCtx()
    );
    expect(res403.status).toBe(403);

    // 1b. 统一认证销售 salesStoreIds 为空（已撤权/未绑定门店）时缺省建单 -> 严格 403
    const noStoreApp = buildApp({
      id: 'sp-1-revoked',
      name: 'Sales Revoked',
      store: '门店A',
      storeId: storeA.id,
      salesStoreIds: [],
      isUnifiedUser: true,
      isGlobalSales: false,
      is_active: 1,
    });
    const resNoStore403 = await noStoreApp.request(
      'http://localhost/api/sales/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: validOrderBody,
      },
      { ...BASE_ENV, DB: db },
      createCtx()
    );
    expect(resNoStore403.status).toBe(403);

    // 2. 默认 storeId 对应门店已停用 -> 400
    const inactiveStoreApp = buildApp({
      id: 'sp-2',
      name: 'Sales 2',
      store: '停用店',
      storeId: storeDisabled.id,
      salesStoreIds: [storeDisabled.id],
      isGlobalSales: false,
      is_active: 1,
    });
    const res400 = await inactiveStoreApp.request(
      'http://localhost/api/sales/orders',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: validOrderBody,
      },
      { ...BASE_ENV, DB: db },
      createCtx()
    );
    expect(res400.status).toBe(400);
  });

  it('[H3] salesAuthMiddleware creates salesperson anchor with user_id = NULL for env Root Admin not present in users table', async () => {
    const db = openDb();
    const env = { ...BASE_ENV, DB: db };

    const app = new Hono();
    app.onError((err, c) =>
      c.json({ success: false, error: err?.message || 'err' }, Number(err?.statusCode || 500))
    );
    app.use('/api/sales/*', async (c, next) => {
      c.set('user', {
        id: 'admin',
        name: 'rootadmin',
        role: 'admin',
        roles: ['admin'],
        type: 'admin',
      });
      await next();
    });
    app.use('/api/sales/*', salesAuthMiddleware);
    app.get('/api/sales/me', (c) => c.json({ success: true, sp: c.get('salesperson') }));

    const res = await app.request('http://localhost/api/sales/me', {}, env, createCtx());
    expect(res.status).toBe(200);

    const anchor = await db
      .prepare('SELECT id, user_id, is_active FROM salespersons WHERE id = ?')
      .bind('admin')
      .first();
    expect(anchor).toEqual({ id: 'admin', user_id: null, is_active: 1 });
  });

  it('[M6] DELETE /api/manage/salespersons/:id revokes linked unified user sessions and blocks deleting last active global admin', async () => {
    const db = openDb();
    const env = { ...BASE_ENV, DB: db };
    const authService = new AuthSessionService(env);
    const storeRepo = new StoreRepository(db);
    const memberService = new MemberService(db, { passwordPepper: env.PASSWORD_PEPPER });

    const admin = await authService.authenticateByPassword('rootadmin', 'Bootstrap#2026');
    const adminScope = resolveDataScope(admin);
    const store = await storeRepo.create({ code: 'ST-DEL', name: '测试店' });

    const salesMember = await memberService.createMember(
      {
        name: '待删除销售',
        username: 'sales.del',
        password: 'Password#123',
        primaryStoreId: store.id,
        assignments: [{ role: 'sales', scopeType: 'store', scopeId: store.id }],
      },
      { actor: admin, scope: adminScope }
    );
    const issued = await authService.issueSession(salesMember, { deviceLabel: 'iPhone' });

    const app = new Hono();
    app.onError((err, c) =>
      c.json({ success: false, error: err?.message || 'err' }, Number(err?.statusCode || 500))
    );
    app.use('/api/manage/salespersons*', async (c, next) => {
      c.set('user', { id: admin.id, role: 'admin', roles: ['admin'], type: 'admin' });
      await next();
    });
    app.route('/api/manage/salespersons', manageSalespersonsApp);

    const delRes = await app.request(
      `http://localhost/api/manage/salespersons/${salesMember.id}`,
      { method: 'DELETE' },
      env,
      createCtx()
    );
    expect(delRes.status).toBe(200);

    // 关联 users 已禁用、token_version 递增且会话被吊销
    const userRow = await db
      .prepare('SELECT is_active, token_version FROM users WHERE id = ?')
      .bind(salesMember.id)
      .first();
    expect(userRow).toEqual({ is_active: 0, token_version: 2 });

    const sessionCheck = await authService.verifyActiveSession({
      id: salesMember.id,
      sid: issued.session.id,
      tv: 1,
    });
    expect(sessionCheck.active).toBe(false);

    // 若唯一超管也挂有 salespersons 锚点，删除该锚点必须被 Last Active Admin 守卫拒绝 -> 409
    const nowTs = Date.now();
    await db
      .prepare(
        `INSERT INTO salespersons (id, name, store, access_token, password_hash, is_active, user_id, created_at, updated_at)
         VALUES (?, ?, NULL, ?, 'hash', 1, ?, ?, ?)`
      )
      .bind(admin.id, 'rootadmin', admin.id, admin.id, nowTs, nowTs)
      .run();

    const blockedRes = await app.request(
      `http://localhost/api/manage/salespersons/${admin.id}`,
      { method: 'DELETE' },
      env,
      createCtx()
    );
    expect(blockedRes.status).toBe(409);
  });

  it('[M9] handles throwing waitUntil cleanly in ProductProjectionRefreshService and getAuditScheduler', async () => {
    const throwingCtx = {
      waitUntil() {
        throw new Error('No ExecutionContext in this environment');
      },
    };

    const refreshService = new ProductProjectionRefreshService({});
    refreshService.repo = { refreshByProductId: vi.fn(async () => {}) };
    await expect(
      refreshService.refreshByProductId('prod-1', throwingCtx, { strict: false })
    ).resolves.toBeUndefined();

    const scheduler = getAuditScheduler({ executionCtx: throwingCtx });
    await expect(scheduler(Promise.resolve('ok'))).resolves.toBe('ok');
  });
});
