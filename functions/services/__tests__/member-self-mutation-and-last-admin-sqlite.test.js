import { afterEach, describe, expect, it } from 'vitest';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { app } from '../../lib/hono/app.js';
import { MemberService } from '../MemberService.js';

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

describe('Member self-mutation lock & atomic Last Active Admin guard (real SQLite)', () => {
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
      JWT_SECRET: 'test-jwt-secret-self-lock-32bytes-minimum!!',
      PASSWORD_PEPPER: 'test-pepper-self-lock-32bytes-minimum!!',
      BASIC_USER: 'rootadmin',
      BASIC_PASS: 'RootPass#123',
      ENVIRONMENT: 'test',
    };
  }

  async function loginAs(env, identifier, password) {
    const res = await app.request(
      'https://app.example.com/api/v1/auth/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://app.example.com',
          'User-Agent': 'Mozilla/5.0 (Macintosh) Chrome/126.0',
        },
        body: JSON.stringify({ identifier, password }),
      },
      env
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    return {
      user: body.data.user,
      cookies: extractCookies(res),
    };
  }

  async function createStore(env, cookies, code = 'HZ-01', name = '杭州天目里') {
    const res = await app.request(
      'https://app.example.com/api/manage/stores',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(cookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ code, name }),
      },
      env
    );
    expect(res.status).toBe(201);
    return (await res.json()).data;
  }

  it('blocks super admin self-demotion, self-permission-change, and self-disable on /api/manage/members even when another super admin exists, while allowing profile-only self edits and two-person handover', async () => {
    const env = setupEnv();
    const { user: adminA, cookies: adminACookies } = await loginAs(env, 'rootadmin', 'RootPass#123');
    const storeA = await createStore(env, adminACookies);

    // 先由超管 A 创建第二位超管 B，验证多超管场景仍严格禁止自我降权/停用
    const createBRes = await app.request(
      'https://app.example.com/api/manage/members',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminACookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          username: 'admin_b',
          name: '接任超管',
          password: 'AdminBPass#123',
          mustChangePassword: false,
          assignments: [{ role: 'admin', scopeType: 'global', scopeId: '*' }],
        }),
      },
      env
    );
    expect(createBRes.status).toBe(201);
    const adminB = (await createBRes.json()).data;

    // 1. 超管 A 尝试把自己改成普通销售 -> 400
    const selfDemoteRes = await app.request(
      `https://app.example.com/api/manage/members/${adminA.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminACookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          primaryStoreId: storeA.id,
          assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeA.id }],
        }),
      },
      env
    );
    expect(selfDemoteRes.status).toBe(400);
    expect((await selfDemoteRes.json()).error).toContain('不能修改当前登录账户的角色授权');

    // 2. 超管 A 尝试给自己叠加其他角色（admin + sales）-> 400
    const selfAddRoleRes = await app.request(
      `https://app.example.com/api/manage/members/${adminA.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminACookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          primaryStoreId: storeA.id,
          assignments: [
            { role: 'admin', scopeType: 'global', scopeId: '*' },
            { role: 'sales', scopeType: 'store', scopeId: storeA.id },
          ],
        }),
      },
      env
    );
    expect(selfAddRoleRes.status).toBe(400);

    // 3. 超管 A 尝试修改自己的直授权限 -> 400
    const selfPermRes = await app.request(
      `https://app.example.com/api/manage/members/${adminA.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminACookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          permissions: ['files:read'],
        }),
      },
      env
    );
    expect(selfPermRes.status).toBe(400);
    expect((await selfPermRes.json()).error).toContain('直授权限');

    // 4. 超管 A 尝试停用自己 -> 400
    const selfDisableRes = await app.request(
      `https://app.example.com/api/manage/members/${adminA.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminACookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          isActive: false,
        }),
      },
      env
    );
    expect(selfDisableRes.status).toBe(400);
    expect((await selfDisableRes.json()).error).toContain('不能停用当前正在登录的本人账户');

    // 5. 超管 A 仅更新自己的基础资料（含携带未变更的同值角色/启用态）-> 200 且会话不失效
    const selfProfileRes = await app.request(
      `https://app.example.com/api/manage/members/${adminA.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminACookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          name: '创始超管',
          phone: '13900009999',
          assignments: [{ role: 'admin', scopeType: 'global', scopeId: '*' }],
          isActive: true,
        }),
      },
      env
    );
    expect(selfProfileRes.status).toBe(200);
    expect((await selfProfileRes.json()).data.name).toBe('创始超管');

    const meStillAlive = await app.request(
      'https://app.example.com/api/v1/auth/me',
      { headers: { Cookie: buildCookieHeader(adminACookies) } },
      env
    );
    expect(meStillAlive.status).toBe(200);

    // 6. 方案 1 交接流程：未移交主理人前，普通超管 B 试图降级主理人 A -> 403；
    //    主理人 A 显式移交主理人给 B 后，新主理人 B 再将原主理人 A 降级为普通销售 -> 200 且 A 旧会话失效
    const { cookies: adminBCookies } = await loginAs(env, 'admin_b', 'AdminBPass#123');
    const blockedBeforeTransfer = await app.request(
      `https://app.example.com/api/manage/members/${adminA.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminBCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          primaryStoreId: storeA.id,
          assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeA.id }],
        }),
      },
      env
    );
    expect(blockedBeforeTransfer.status).toBe(403);

    const transferRes = await app.request(
      `https://app.example.com/api/manage/members/${adminB.id}/transfer-ownership`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminACookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ currentPassword: 'RootPass#123' }),
      },
      env
    );
    expect(transferRes.status).toBe(200);

    const handoverRes = await app.request(
      `https://app.example.com/api/manage/members/${adminA.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminBCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          primaryStoreId: storeA.id,
          assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeA.id }],
        }),
      },
      env
    );
    expect(handoverRes.status).toBe(200);
    expect((await handoverRes.json()).data.roles).toEqual(['sales']);

    const adminAOldSession = await app.request(
      'https://app.example.com/api/v1/auth/me',
      { headers: { Cookie: buildCookieHeader(adminACookies) } },
      env
    );
    expect(adminAOldSession.status).toBe(401);
  });

  it('enforces self-mutation lock and atomic Last Active Admin rollback on /api/v1/users', async () => {
    const env = setupEnv();
    const { user: adminA, cookies: adminACookies } = await loginAs(env, 'rootadmin', 'RootPass#123');

    const createBRes = await app.request(
      'https://app.example.com/api/v1/users',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminACookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          username: 'v1_admin_b',
          password: 'AdminBPass#123',
          name: '副超管',
          role: 'admin',
        }),
      },
      env
    );
    expect(createBRes.status).toBe(201);
    const adminB = (await createBRes.json()).data;

    // 1. 双超管下，超管 A 调 PUT /api/v1/users/:selfId 试图改自己角色或直授权限 -> 400
    const selfRoleRes = await app.request(
      `https://app.example.com/api/v1/users/${adminA.id}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminACookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ role: 'viewer' }),
      },
      env
    );
    expect(selfRoleRes.status).toBe(400);

    const selfPermRes = await app.request(
      `https://app.example.com/api/v1/users/${adminA.id}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminACookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ permissions: ['users:read'] }),
      },
      env
    );
    expect(selfPermRes.status).toBe(400);

    // 2. 仅更新自己基础资料（含同值 role）-> 200 且会话存活
    const selfNameRes = await app.request(
      `https://app.example.com/api/v1/users/${adminA.id}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminACookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ name: '根管理员', role: 'admin' }),
      },
      env
    );
    expect(selfNameRes.status).toBe(200);
    const meOk = await app.request(
      'https://app.example.com/api/v1/auth/me',
      { headers: { Cookie: buildCookieHeader(adminACookies) } },
      env
    );
    expect(meOk.status).toBe(200);

    // 3. 模拟 TOCTOU 并发竞态：A 准备通过 /api/v1/users 降权 B，但在 batch 提交瞬间 A 已被并发停用 -> 批内原子断言触发回滚并返回 409
    const realBatch = env.DB.batch.bind(env.DB);
    let injectedRace = false;
    const racingEnv = {
      ...env,
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === 'batch') {
            return async (stmts) => {
              if (!injectedRace) {
                injectedRace = true;
                await target
                  .prepare('UPDATE users SET is_active = 0 WHERE id = ?')
                  .bind(adminA.id)
                  .run();
              }
              return realBatch(stmts);
            };
          }
          const val = target[prop];
          return typeof val === 'function' ? val.bind(target) : val;
        },
      }),
    };

    const raceDemoteRes = await app.request(
      `https://app.example.com/api/v1/users/${adminB.id}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminACookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ role: 'viewer' }),
      },
      racingEnv
    );
    expect(raceDemoteRes.status).toBe(409);

    // 确认 B 的角色与授权整批回滚，全库依然保留至少 1 位启用中的全局超管
    const bRoleRow = await env.DB.prepare('SELECT role FROM users WHERE id = ?')
      .bind(adminB.id)
      .first();
    const bAssignRow = await env.DB.prepare(
      "SELECT role FROM user_role_assignments WHERE user_id = ? AND scope_type = 'global'"
    )
      .bind(adminB.id)
      .first();
    expect(bRoleRow.role).toBe('admin');
    expect(bAssignRow.role).toBe('admin');
  });

  it('prevents TOCTOU zero-admin race atomically in MemberService.updateMember and deleteMember', async () => {
    const env = setupEnv();
    const { user: adminA, cookies: adminACookies } = await loginAs(env, 'rootadmin', 'RootPass#123');
    const storeA = await createStore(env, adminACookies);

    const baseService = new MemberService(env.DB, {
      passwordPepper: env.PASSWORD_PEPPER,
      legacyPasswordPepper: env.JWT_SECRET,
    });
    const adminActor = {
      id: adminA.id,
      role: 'admin',
      assignments: [{ role: 'admin', scope_type: 'global', scope_id: '*' }],
    };
    const globalScope = { mode: 'global', storeIds: null, isGlobalAdmin: true };

    const adminB = await baseService.createMember(
      {
        username: 'race_admin_b',
        name: '并发超管B',
        password: 'AdminBPass#123',
        mustChangePassword: false,
        assignments: [{ role: 'admin', scopeType: 'global', scopeId: '*' }],
      },
      { actor: adminActor, scope: globalScope }
    );

    // 包装 db.batch：在 updateMember 批提交前先停用 adminA，模拟并发互降竞态
    const realBatch = env.DB.batch.bind(env.DB);
    let raceArmed = true;
    const racingDb = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === 'batch') {
          return async (stmts) => {
            if (raceArmed) {
              raceArmed = false;
              await target
                .prepare('UPDATE users SET is_active = 0 WHERE id = ?')
                .bind(adminA.id)
                .run();
            }
            return realBatch(stmts);
          };
        }
        const val = target[prop];
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });

    const racingService = new MemberService(racingDb, {
      passwordPepper: env.PASSWORD_PEPPER,
      legacyPasswordPepper: env.JWT_SECRET,
    });

    await expect(
      racingService.updateMember(
        adminB.id,
        {
          primaryStoreId: storeA.id,
          assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeA.id }],
        },
        { actor: adminActor, scope: globalScope }
      )
    ).rejects.toMatchObject({ statusCode: 409 });

    // 验证 adminB 仍完好保留活跃全局 admin 角色
    const bAfterUpdateRace = await env.DB.prepare(
      `SELECT u.role, u.is_active, ura.role AS ura_role
       FROM users u
       JOIN user_role_assignments ura ON ura.user_id = u.id
       WHERE u.id = ?`
    )
      .bind(adminB.id)
      .first();
    expect(bAfterUpdateRace).toEqual({ role: 'admin', is_active: 1, ura_role: 'admin' });

    // 恢复 adminA 启用态，再验证 deleteMember 同样受批内原子不变量保护
    await env.DB.prepare('UPDATE users SET is_active = 1 WHERE id = ?').bind(adminA.id).run();
    raceArmed = true;

    await expect(
      racingService.deleteMember(adminB.id, { actor: adminActor, scope: globalScope })
    ).rejects.toMatchObject({ statusCode: 409 });

    const bStillExists = await env.DB.prepare('SELECT id, is_active FROM users WHERE id = ?')
      .bind(adminB.id)
      .first();
    expect(bStillExists).toEqual({ id: adminB.id, is_active: 1 });
  });

  it('blocks self-disable/self-delete and enforces atomic Last Admin guard on legacy /api/manage/salespersons/:id', async () => {
    const env = setupEnv();
    const { cookies: adminACookies } = await loginAs(env, 'rootadmin', 'RootPass#123');
    const storeA = await createStore(env, adminACookies);

    // 创建一个同时具备 admin + sales 双角色的超管 B（会同步写入 salespersons 锚点）
    const createDualRes = await app.request(
      'https://app.example.com/api/manage/members',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminACookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({
          username: 'dual_admin_sales',
          name: '超管兼销售',
          password: 'DualPass#123',
          mustChangePassword: false,
          primaryStoreId: storeA.id,
          assignments: [
            { role: 'admin', scopeType: 'global', scopeId: '*' },
            { role: 'sales', scopeType: 'store', scopeId: storeA.id },
          ],
        }),
      },
      env
    );
    expect(createDualRes.status).toBe(201);
    const dualAdmin = (await createDualRes.json()).data;

    const { cookies: dualCookies } = await loginAs(env, 'dual_admin_sales', 'DualPass#123');

    // 1. 双角色超管本人经旧兼容接口 PATCH /api/manage/salespersons/:selfId { isActive: false } -> 400
    const selfDisableSpRes = await app.request(
      `https://app.example.com/api/manage/salespersons/${dualAdmin.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(dualCookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ isActive: false }),
      },
      env
    );
    expect(selfDisableSpRes.status).toBe(400);

    // 2. 双角色超管本人经旧兼容接口 DELETE /api/manage/salespersons/:selfId -> 400
    const selfDeleteSpRes = await app.request(
      `https://app.example.com/api/manage/salespersons/${dualAdmin.id}`,
      {
        method: 'DELETE',
        headers: {
          Cookie: buildCookieHeader(dualCookies),
          Origin: 'https://app.example.com',
        },
      },
      env
    );
    expect(selfDeleteSpRes.status).toBe(400);

    // 3. 模拟竞态：A 通过 PATCH /api/manage/salespersons/:dualId { isActive: false } 停用 B，但在 batch 提交前 A 已被停用 -> 409 且整批回滚
    const realBatch = env.DB.batch.bind(env.DB);
    let injectedSpRace = false;
    const racingEnv = {
      ...env,
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === 'batch') {
            return async (stmts) => {
              if (!injectedSpRace) {
                injectedSpRace = true;
                await target
                  .prepare("UPDATE users SET is_active = 0 WHERE username = 'rootadmin'")
                  .run();
              }
              return realBatch(stmts);
            };
          }
          const val = target[prop];
          return typeof val === 'function' ? val.bind(target) : val;
        },
      }),
    };

    const raceDisableSpRes = await app.request(
      `https://app.example.com/api/manage/salespersons/${dualAdmin.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: buildCookieHeader(adminACookies),
          Origin: 'https://app.example.com',
        },
        body: JSON.stringify({ isActive: false }),
      },
      racingEnv
    );
    expect(raceDisableSpRes.status).toBe(409);
    expect(
      (await env.DB.prepare('SELECT is_active FROM users WHERE id = ?').bind(dualAdmin.id).first())
        .is_active
    ).toBe(1);

    // 4. 恢复 rootadmin 后模拟 DELETE /api/manage/salespersons/:dualId 并发竞态 -> 409（绝不误报 404）且整批回滚
    await env.DB.prepare("UPDATE users SET is_active = 1 WHERE username = 'rootadmin'").run();
    injectedSpRace = false;

    const raceDeleteSpRes = await app.request(
      `https://app.example.com/api/manage/salespersons/${dualAdmin.id}`,
      {
        method: 'DELETE',
        headers: {
          Cookie: buildCookieHeader(adminACookies),
          Origin: 'https://app.example.com',
        },
      },
      racingEnv
    );
    expect(raceDeleteSpRes.status).toBe(409);

    const dualStillActive = await env.DB.prepare('SELECT is_active FROM users WHERE id = ?')
      .bind(dualAdmin.id)
      .first();
    const spStillExists = await env.DB.prepare('SELECT id FROM salespersons WHERE id = ?')
      .bind(dualAdmin.id)
      .first();
    expect(dualStillActive.is_active).toBe(1);
    expect(spStillExists.id).toBe(dualAdmin.id);

    // 5. 恢复 rootadmin 后验证删除不存在的销售员依然返回 404
    await env.DB.prepare("UPDATE users SET is_active = 1 WHERE username = 'rootadmin'").run();
    const missingSpRes = await app.request(
      'https://app.example.com/api/manage/salespersons/sp_does_not_exist',
      {
        method: 'DELETE',
        headers: {
          Cookie: buildCookieHeader(adminACookies),
          Origin: 'https://app.example.com',
        },
      },
      env
    );
    expect(missingSpRes.status).toBe(404);
  });
});
