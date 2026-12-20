import { afterEach, describe, expect, it } from 'vitest';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { StoreRepository } from '../../repositories/StoreRepository.js';
import { MemberService } from '../MemberService.js';
import { AuthSessionService } from '../AuthSessionService.js';
import { resolveDataScope } from '../../lib/hono/_shared/data-scope.js';

const BASE_ENV = {
  ENVIRONMENT: 'development',
  BASIC_USER: 'rootadmin',
  BASIC_PASS: 'Bootstrap#2026',
  JWT_SECRET: 'test-jwt-secret-key-32-chars-minimum',
  PASSWORD_PEPPER: 'test-pepper-key-32-chars-minimum',
};

describe('Wave 2A unified identity, multi-store scoped RBAC & session services (real SQLite)', () => {
  const openDbs = [];

  function openDb() {
    const db = createRealSqliteD1();
    openDbs.push(db);
    return db;
  }

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop().close();
    }
  });

  it('bootstraps first admin from env once, then permanently disables env backdoor once DB admin exists', async () => {
    const db = openDb();
    const env = { ...BASE_ENV, DB: db };
    const authService = new AuthSessionService(env);

    // 1. 库中无任何 admin 时，允许 BASIC_USER/BASIC_PASS 首次引导并自动落库
    const bootstrapped = await authService.authenticateByPassword('rootadmin', 'Bootstrap#2026');
    expect(bootstrapped).not.toBeNull();
    expect(bootstrapped.roles).toEqual(['admin']);
    expect(bootstrapped.capabilities.canAccessAdmin).toBe(true);
    expect(bootstrapped.defaultHome).toBe('/admin/dashboard');

    // 2. 签发 2 台设备会话，测试本人自助改密：保当前设备、踢其余设备
    const s1 = await authService.issueSession(bootstrapped, { deviceLabel: 'Mac · Chrome' });
    const s2 = await authService.issueSession(bootstrapped, { deviceLabel: 'iPhone · Safari' });

    const memberService = new MemberService(db, { passwordPepper: env.PASSWORD_PEPPER });
    await memberService.changeOwnPassword(bootstrapped.id, {
      currentPassword: 'Bootstrap#2026',
      newPassword: 'RealPassword#999',
      currentSessionId: s1.session.id,
    });

    // 当前设备 s1 已同步新 token_version，依然活跃；另一台设备 s2 已被吊销
    const s1Check = await authService.verifyActiveSession({
      id: bootstrapped.id,
      sid: s1.session.id,
      tv: 2,
    });
    expect(s1Check.active).toBe(true);

    const s2Check = await authService.verifyActiveSession({
      id: bootstrapped.id,
      sid: s2.session.id,
      tv: 1,
    });
    expect(s2Check.active).toBe(false);

    // 3. 旧环境变量密码彻底失效（无常驻后门，统一抛 401 UnauthorizedError）
    await expect(
      authService.authenticateByPassword('rootadmin', 'Bootstrap#2026')
    ).rejects.toMatchObject({ statusCode: 401 });

    // 4. 新 DB 密码正常登录
    const authedWithNewPwd = await authService.authenticateByPassword(
      'rootadmin',
      'RealPassword#999'
    );
    expect(authedWithNewPwd?.id).toBe(bootstrapped.id);
  });

  it('enforces store CRUD, store_manager delegated sales-only boundary, cross-store isolation, and last-admin guard', async () => {
    const db = openDb();
    const env = { ...BASE_ENV, DB: db };
    const authService = new AuthSessionService(env);
    const storeRepo = new StoreRepository(db);
    const memberService = new MemberService(db, { passwordPepper: env.PASSWORD_PEPPER });

    // 初始化超管与两家门店
    const admin = await authService.authenticateByPassword('rootadmin', 'Bootstrap#2026');
    const adminScope = resolveDataScope(admin);

    const hzStore = await storeRepo.create({ code: 'hz-tml', name: '杭州天目里', region: '华东' });
    const shStore = await storeRepo.create({ code: 'sh-afl', name: '上海安福路', region: '华东' });
    expect(hzStore.code).toBe('HZ-TML');

    // 超管创建：杭州店长（兼销售）+ 上海纯销售
    const hzManager = await memberService.createMember(
      {
        name: '林思羽',
        username: 'lin.siyu',
        phone: '13918203356',
        password: 'Password#123',
        primaryStoreId: hzStore.id,
        assignments: [
          { role: 'store_manager', scopeType: 'store', scopeId: hzStore.id },
          { role: 'sales', scopeType: 'store', scopeId: hzStore.id },
        ],
      },
      { actor: admin, scope: adminScope }
    );
    expect(hzManager.roles.sort()).toEqual(['sales', 'store_manager']);
    expect(hzManager.capabilities.canAccessAdmin).toBe(true);
    expect(hzManager.capabilities.canAccessSales).toBe(true);
    expect(hzManager.capabilities.canViewCost).toBe(false);

    const shSales = await memberService.createMember(
      {
        name: '上海导购',
        username: 'sh.sales',
        phone: '13800008888',
        password: 'Password#123',
        primaryStoreId: shStore.id,
        assignments: [{ role: 'sales', scopeType: 'store', scopeId: shStore.id }],
      },
      { actor: admin, scope: adminScope }
    );

    // 验证杭州店长作用域
    const hzManagerScope = resolveDataScope(hzManager);
    expect(hzManagerScope).toMatchObject({
      mode: 'stores',
      storeIds: [hzStore.id],
      canViewCost: false,
    });

    // 杭州店长可在杭州店创建纯 sales 成员（含首登强制改密）
    const hzSales = await memberService.createMember(
      {
        name: 'Dadou',
        username: 'dadou',
        phone: '13867124098',
        password: 'InitPassword#1',
        mustChangePassword: true,
        primaryStoreId: hzStore.id,
        assignments: [{ role: 'sales', scopeType: 'store', scopeId: hzStore.id }],
      },
      { actor: hzManager, scope: hzManagerScope }
    );
    expect(hzSales.mustChangePassword).toBe(true);
    expect(hzSales.capabilities.canAccessAdmin).toBe(false);
    expect(hzSales.capabilities.canAccessSales).toBe(true);

    // 杭州店长查成员列表：仅见杭州店成员，绝对看不到上海导购或总部超管
    const hzVisible = await memberService.listMembers({ scope: hzManagerScope });
    const hzVisibleIds = hzVisible.results.map((m) => m.id);
    expect(hzVisibleIds).toContain(hzSales.id);
    expect(hzVisibleIds).toContain(hzManager.id);
    expect(hzVisibleIds).not.toContain(shSales.id);
    expect(hzVisibleIds).not.toContain(admin.id);

    // 越权防护 1：杭州店长试图给成员授 store_manager 或 admin → 403
    await expect(
      memberService.createMember(
        {
          name: '越权账号',
          username: 'escalate',
          password: 'Password#123',
          assignments: [{ role: 'store_manager', scopeType: 'store', scopeId: hzStore.id }],
        },
        { actor: hzManager, scope: hzManagerScope }
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    // 越权防护 2：杭州店长试图修改上海店销售 → 403
    await expect(
      memberService.updateMember(
        shSales.id,
        { name: '非法篡改' },
        { actor: hzManager, scope: hzManagerScope }
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    // 越权防护 3：杭州店长试图筛选上海门店 → 403
    await expect(
      memberService.listMembers({ scope: hzManagerScope, storeId: shStore.id })
    ).rejects.toMatchObject({ statusCode: 403 });

    // 防锁死守卫：超管试图禁用自己（系统唯一活跃超管）→ 409
    await expect(
      memberService.updateMember(
        admin.id,
        { isActive: false },
        { actor: admin, scope: adminScope }
      )
    ).rejects.toMatchObject({ statusCode: 409 });

    // 门店依赖防护：有成员关联的门店禁止物理删除 → 409
    await expect(storeRepo.delete(hzStore.id)).rejects.toMatchObject({ statusCode: 409 });

    // 门店改名自动经 0119 触发器同步展示名
    await storeRepo.update(hzStore.id, { name: '杭州天目里 B1OCK' });
    const refreshedHzSales = await memberService.getMemberById(hzSales.id, { scope: adminScope });
    expect(refreshedHzSales.store).toBe('杭州天目里 B1OCK');
  });

  it('rotates dual-token sessions atomically and revokes entire session family on refresh replay', async () => {
    const db = openDb();
    const env = { ...BASE_ENV, DB: db };
    const authService = new AuthSessionService(env);

    const admin = await authService.authenticateByPassword('rootadmin', 'Bootstrap#2026');
    const issued = await authService.issueSession(admin, { deviceLabel: 'Chrome' });

    // 第 1 次正常轮换
    const rotated = await authService.rotateSession(issued.refreshToken, { deviceLabel: 'Chrome' });
    expect(rotated.ok).toBe(true);
    expect(rotated.session.familyId).toBe(issued.session.familyId);
    expect(rotated.session.id).not.toBe(issued.session.id);

    // 重放已轮换的旧 Refresh Token → 立即整家族熔断
    const replayed = await authService.rotateSession(issued.refreshToken, { deviceLabel: 'Attacker' });
    expect(replayed.ok).toBe(false);
    expect(replayed.reason).toBe('reuse_detected');

    // 熔断后，连合法的新会话也立即失效
    const afterBreach = await authService.verifyActiveSession({
      id: admin.id,
      sid: rotated.session.id,
      tv: 1,
    });
    expect(afterBreach.active).toBe(false);
  });

  it('auto-rebinds primaryStoreId on store reassignment, detects legacy salesperson orders, and guards changeOwnPassword against concurrent token_version drift', async () => {
    const db = openDb();
    const env = { ...BASE_ENV, DB: db };
    const authService = new AuthSessionService(env);
    const storeRepo = new StoreRepository(db);
    const memberService = new MemberService(db, { passwordPepper: env.PASSWORD_PEPPER });

    const admin = await authService.authenticateByPassword('rootadmin', 'Bootstrap#2026');
    const adminScope = resolveDataScope(admin);
    const storeA = await storeRepo.create({ code: 'st-a', name: '门店A' });
    const storeB = await storeRepo.create({ code: 'st-b', name: '门店B' });

    const member = await memberService.createMember(
      {
        name: '导购甲',
        username: 'sales.a',
        password: 'Password#123',
        primaryStoreId: storeA.id,
        assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeA.id }],
      },
      { actor: admin, scope: adminScope }
    );
    expect(member.primaryStoreId).toBe(storeA.id);

    // 1. [H1] 调整门店授权但未显式传 primaryStoreId -> 自动改绑为新门店 storeB
    const reassigned = await memberService.updateMember(
      member.id,
      {
        assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeB.id }],
      },
      { actor: admin, scope: adminScope }
    );
    expect(reassigned.primaryStoreId).toBe(storeB.id);
    expect(reassigned.store).toBe('门店B');

    // 改为全局角色（无门店授权）且未传 primaryStoreId -> 自动清空为 null
    const promoted = await memberService.updateMember(
      member.id,
      {
        assignments: [{ role: 'viewer', scopeType: 'global', scopeId: '*' }],
      },
      { actor: admin, scope: adminScope }
    );
    expect(promoted.primaryStoreId).toBeNull();
    expect(promoted.store).toBeNull();

    // 2. [M13] 兼容历史独立 salespersons.id（user_id = member.id 且 id != user_id）的订单统计与删除拦截
    const nowTs = Date.now();
    await db.prepare('DELETE FROM salespersons WHERE user_id = ?').bind(member.id).run();
    await db
      .prepare(
        `INSERT INTO salespersons (id, name, store, access_token, password_hash, is_active, user_id, store_id, created_at, updated_at)
         VALUES ('sp_legacy_1', '旧导购锚点', '门店B', 'tok_legacy_1', 'hash', 1, ?, ?, ?, ?)`
      )
      .bind(member.id, storeB.id, nowTs, nowTs)
      .run();
    await db
      .prepare(
        `INSERT INTO orders (id, order_no, salesperson_id, store_id, status, original_data, current_data, created_at, updated_at)
         VALUES ('ord_legacy_1', 'ORD-LEG-1', 'sp_legacy_1', ?, 'pending', '{}', '{}', ?, ?)`
      )
      .bind(storeB.id, nowTs, nowTs)
      .run();

    const orderCounts = await memberService._loadOrderCountsByUserIds([member.id]);
    expect(orderCounts.get(member.id)).toBe(1);

    await expect(
      memberService.deleteMember(member.id, { actor: admin, scope: adminScope })
    ).rejects.toMatchObject({ statusCode: 400 });

    // 3. [L10] changeOwnPassword 在 token_version 并发变更时通过 changes()=1 断言返回 409
    const originalBatch = db.batch.bind(db);
    db.batch = async (stmts) => {
      await db
        .prepare('UPDATE users SET token_version = COALESCE(token_version, 1) + 1 WHERE id = ?')
        .bind(member.id)
        .run();
      return originalBatch(stmts);
    };

    await expect(
      memberService.changeOwnPassword(member.id, {
        currentPassword: 'Password#123',
        newPassword: 'Password#456',
      })
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});
