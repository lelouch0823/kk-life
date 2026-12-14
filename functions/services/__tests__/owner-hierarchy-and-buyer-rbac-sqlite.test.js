import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { app } from '../../lib/hono/app.js';
import { deriveUserCapabilities, resolveActionScope } from '../../lib/hono/_shared/data-scope.js';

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

describe('Owner hierarchy, Brand Buyer role, and Scoped Custom Permissions (real SQLite)', () => {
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

  function setupEnv(extra = {}) {
    const db = createRealSqliteD1();
    closers.push(() => db.close());
    return {
      DB: db,
      KV: createMemoryKv(),
      JWT_SECRET: 'test-jwt-secret-owner-hierarchy-32bytes-minimum!!',
      PASSWORD_PEPPER: 'test-pepper-owner-hierarchy-32bytes-minimum!!',
      BASIC_USER: 'rootowner',
      BASIC_PASS: 'OwnerPass#123',
      ENVIRONMENT: 'test',
      CF_PAGES_BRANCH: 'preview',
      R2_BACKUP_BUCKET: {
        list: vi.fn(async () => ({ objects: [], truncated: false })),
        head: vi.fn(async (key) => ({
          key,
          size: 2048,
          uploaded: new Date('2026-04-20T08:00:00.000Z'),
          httpEtag: 'etag-backup-1',
        })),
        delete: vi.fn(async () => {}),
      },
      ...extra,
    };
  }

  let loginIpSeq = 1;

  async function loginAs(env, identifier, password) {
    const clientIp = `198.51.100.${(loginIpSeq++ % 250) + 1}`;
    const res = await app.request(
      'https://app.example.com/api/v1/auth/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://app.example.com',
          'CF-Connecting-IP': clientIp,
          'User-Agent': 'Mozilla/5.0 (Macintosh) Chrome/126.0',
        },
        body: JSON.stringify({ identifier, password }),
      },
      env
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    return {
      data: body.data,
      user: body.data.user,
      cookies: extractCookies(res),
    };
  }

  async function authedJson(env, cookies, method, path, payload) {
    const headers = {
      Cookie: buildCookieHeader(cookies),
      Origin: 'https://app.example.com',
    };
    const init = { method, headers };
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(payload);
    }
    const res = await app.request(`https://app.example.com${path}`, init, env, {
      waitUntil: () => {},
    });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  }

  async function createStore(env, cookies, code, name) {
    const { status, body } = await authedJson(env, cookies, 'POST', '/api/manage/stores', {
      code,
      name,
    });
    expect(status).toBe(201);
    return body.data;
  }

  it('enforces all 4 Owner-only boundaries against ordinary super admins across members, users, salespersons, and backups', async () => {
    const env = setupEnv();
    const { user: owner, cookies: ownerCookies } = await loginAs(env, 'rootowner', 'OwnerPass#123');
    expect(owner.isOwner).toBe(true);
    const storeA = await createStore(env, ownerCookies, 'HZ-01', '杭州天目里');

    // 主理人创建两位普通超级管理员 adminB（兼销售）与 adminC
    const bRes = await authedJson(env, ownerCookies, 'POST', '/api/manage/members', {
      username: 'admin_b',
      name: '普通超管B',
      password: 'AdminBPass#123',
      mustChangePassword: false,
      primaryStoreId: storeA.id,
      assignments: [
        { role: 'admin', scopeType: 'global', scopeId: '*' },
        { role: 'sales', scopeType: 'store', scopeId: storeA.id },
      ],
    });
    expect(bRes.status).toBe(201);
    expect(bRes.body.data.isOwner).toBe(false);
    const adminB = bRes.body.data;

    const cRes = await authedJson(env, ownerCookies, 'POST', '/api/manage/members', {
      username: 'admin_c',
      name: '普通超管C',
      password: 'AdminCPass#123',
      mustChangePassword: false,
      primaryStoreId: storeA.id,
      assignments: [
        { role: 'admin', scopeType: 'global', scopeId: '*' },
        { role: 'sales', scopeType: 'store', scopeId: storeA.id },
      ],
    });
    expect(cRes.status).toBe(201);
    const adminC = cRes.body.data;

    const { user: loggedB, cookies: adminBCookies } = await loginAs(env, 'admin_b', 'AdminBPass#123');
    expect(loggedB.isOwner).toBe(false);

    // 1. 普通超管 B 不可创建新的 admin 成员（/api/manage/members & /api/v1/users）
    expect(
      (
        await authedJson(env, adminBCookies, 'POST', '/api/manage/members', {
          username: 'rogue_admin',
          name: '越权超管',
          password: 'RoguePass#123',
          assignments: [{ role: 'admin', scopeType: 'global', scopeId: '*' }],
        })
      ).status
    ).toBe(403);

    expect(
      (
        await authedJson(env, adminBCookies, 'POST', '/api/v1/users', {
          username: 'rogue_v1_admin',
          name: '越权V1超管',
          password: 'RoguePass#123',
          role: 'admin',
        })
      ).status
    ).toBe(403);

    // 2. 普通超管 B 不可授予 admin:full 或 users:write 直授权限
    expect(
      (
        await authedJson(env, adminBCookies, 'POST', '/api/manage/members', {
          username: 'shadow_admin',
          name: '影子超管',
          password: 'ShadowPass#123',
          assignments: [{ role: 'buyer', scopeType: 'global', scopeId: '*' }],
          permissions: ['admin:full'],
        })
      ).status
    ).toBe(403);

    expect(
      (
        await authedJson(env, adminBCookies, 'POST', '/api/manage/members', {
          username: 'shadow_user_mgr',
          name: '直授用户管理',
          password: 'ShadowPass#123',
          assignments: [{ role: 'buyer', scopeType: 'global', scopeId: '*' }],
          permissions: ['users:write'],
        })
      ).status
    ).toBe(403);

    // 3. 普通超管 B 不可修改、踢下线、查看设备或删除主理人或其他普通超管 C（三大入口一致拦截）
    for (const targetId of [owner.id, adminC.id]) {
      expect(
        (
          await authedJson(env, adminBCookies, 'PATCH', `/api/manage/members/${targetId}`, {
            name: '篡改姓名',
          })
        ).status
      ).toBe(403);
      expect(
        (await authedJson(env, adminBCookies, 'DELETE', `/api/manage/members/${targetId}`)).status
      ).toBe(403);
      expect(
        (await authedJson(env, adminBCookies, 'GET', `/api/manage/members/${targetId}/sessions`))
          .status
      ).toBe(403);
      expect(
        (
          await authedJson(
            env,
            adminBCookies,
            'POST',
            `/api/manage/members/${targetId}/force-logout`
          )
        ).status
      ).toBe(403);
      expect(
        (
          await authedJson(env, adminBCookies, 'PUT', `/api/v1/users/${targetId}`, {
            name: 'V1篡改',
          })
        ).status
      ).toBe(403);
      expect(
        (await authedJson(env, adminBCookies, 'DELETE', `/api/v1/users/${targetId}`)).status
      ).toBe(403);
    }

    // 兼容旧销售员接口 /api/manage/salespersons 也必须拦截普通超管 B 操作同行双角色超管 C
    expect(
      (
        await authedJson(env, adminBCookies, 'PATCH', `/api/manage/salespersons/${adminC.id}`, {
          isActive: false,
        })
      ).status
    ).toBe(403);
    expect(
      (await authedJson(env, adminBCookies, 'DELETE', `/api/manage/salespersons/${adminC.id}`))
        .status
    ).toBe(403);
    expect(
      (
        await authedJson(
          env,
          adminBCookies,
          'POST',
          `/api/manage/salespersons/${adminC.id}/reset-token`
        )
      ).status
    ).toBe(403);

    // 4. 普通超管 B 可以正常创建与管理非超管角色（如 buyer / manager / sales）
    const buyerByB = await authedJson(env, adminBCookies, 'POST', '/api/manage/members', {
      username: 'buyer_by_b',
      name: '普通超管建的买手',
      password: 'BuyerPass#123',
      mustChangePassword: false,
      assignments: [{ role: 'buyer', scopeType: 'global', scopeId: '*' }],
      permissions: ['orders:read'],
    });
    expect(buyerByB.status).toBe(201);
    expect(buyerByB.body.data.permissions).toEqual(['orders:read']);

    // 5. 备份边界：普通超管 B 可列表/校验/试运行，但不可恢复（restore）或删除（DELETE）；主理人可执行
    expect((await authedJson(env, adminBCookies, 'GET', '/api/manage/backups')).status).toBe(200);
    expect(
      (
        await authedJson(
          env,
          adminBCookies,
          'POST',
          '/api/manage/backups/backup_2026-04-20.json.gz/validate'
        )
      ).status
    ).toBe(200);
    expect(
      (
        await authedJson(
          env,
          adminBCookies,
          'POST',
          '/api/manage/backups/backup_2026-04-20.json.gz/dry-run'
        )
      ).status
    ).toBe(200);
    expect(
      (
        await authedJson(
          env,
          adminBCookies,
          'POST',
          '/api/manage/backups/backup_2026-04-20.json.gz/restore'
        )
      ).status
    ).toBe(403);
    expect(
      (
        await authedJson(
          env,
          adminBCookies,
          'DELETE',
          '/api/manage/backups/backup_2026-04-20.json.gz'
        )
      ).status
    ).toBe(403);
    expect(env.R2_BACKUP_BUCKET.delete).not.toHaveBeenCalled();

    // 主理人可执行恢复（非 prod 预览摘要模式）与删除
    expect(
      (
        await authedJson(
          env,
          ownerCookies,
          'POST',
          '/api/manage/backups/backup_2026-04-20.json.gz/restore'
        )
      ).status
    ).toBe(200);
    expect(
      (
        await authedJson(
          env,
          ownerCookies,
          'DELETE',
          '/api/manage/backups/backup_2026-04-20.json.gz'
        )
      ).status
    ).toBe(200);
    expect(env.R2_BACKUP_BUCKET.delete).toHaveBeenCalledWith('backup_2026-04-20.json.gz');

    // 主理人可正常管理普通超管 B 与 C
    expect(
      (
        await authedJson(env, ownerCookies, 'PATCH', `/api/manage/members/${adminB.id}`, {
          name: '主理人更新超管B',
        })
      ).status
    ).toBe(200);
  });

  it('validates ownership transfer preconditions, atomic rollback on concurrent target demotion, and instant live-DB handoff', async () => {
    const env = setupEnv();
    const { user: ownerA, cookies: ownerACookies } = await loginAs(
      env,
      'rootowner',
      'OwnerPass#123'
    );

    const bRes = await authedJson(env, ownerACookies, 'POST', '/api/manage/members', {
      username: 'successor_admin',
      name: '接班超管',
      password: 'SuccessorPass#123',
      mustChangePassword: false,
      assignments: [{ role: 'admin', scopeType: 'global', scopeId: '*' }],
    });
    expect(bRes.status).toBe(201);
    const adminB = bRes.body.data;

    const mgrRes = await authedJson(env, ownerACookies, 'POST', '/api/manage/members', {
      username: 'mgr_user',
      name: '总部运营',
      password: 'ManagerPass#123',
      mustChangePassword: false,
      assignments: [{ role: 'manager', scopeType: 'global', scopeId: '*' }],
    });
    expect(mgrRes.status).toBe(201);
    const manager = mgrRes.body.data;

    const { cookies: adminBCookies } = await loginAs(env, 'successor_admin', 'SuccessorPass#123');

    // 非主理人尝试移交 -> 403
    expect(
      (
        await authedJson(
          env,
          adminBCookies,
          'POST',
          `/api/manage/members/${ownerA.id}/transfer-ownership`,
          { currentPassword: 'SuccessorPass#123' }
        )
      ).status
    ).toBe(403);

    // 密码错误 -> 400
    expect(
      (
        await authedJson(
          env,
          ownerACookies,
          'POST',
          `/api/manage/members/${adminB.id}/transfer-ownership`,
          { currentPassword: 'WrongPassword#999' }
        )
      ).status
    ).toBe(400);

    // 移交给自己 -> 400
    expect(
      (
        await authedJson(
          env,
          ownerACookies,
          'POST',
          `/api/manage/members/${ownerA.id}/transfer-ownership`,
          { currentPassword: 'OwnerPass#123' }
        )
      ).status
    ).toBe(400);

    // 移交给非超管（manager）-> 400
    expect(
      (
        await authedJson(
          env,
          ownerACookies,
          'POST',
          `/api/manage/members/${manager.id}/transfer-ownership`,
          { currentPassword: 'OwnerPass#123' }
        )
      ).status
    ).toBe(400);

    // 并发竞态测试：在 batch 提交瞬间目标被停用 -> 批内 buildActiveGlobalOwnerInvariantStatement 触发回滚 409
    const realBatch = env.DB.batch.bind(env.DB);
    let raceInjected = false;
    const racingEnv = {
      ...env,
      DB: new Proxy(env.DB, {
        get(target, prop) {
          if (prop === 'batch') {
            return async (stmts) => {
              if (!raceInjected) {
                raceInjected = true;
                await target
                  .prepare('UPDATE users SET is_active = 0 WHERE id = ?')
                  .bind(adminB.id)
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

    const raceRes = await authedJson(
      racingEnv,
      ownerACookies,
      'POST',
      `/api/manage/members/${adminB.id}/transfer-ownership`,
      { currentPassword: 'OwnerPass#123' }
    );
    expect(raceRes.status).toBe(409);

    // 验证主理人状态完全回滚：ownerA 仍是唯一主理人
    const ownerAfterRace = await env.DB.prepare('SELECT id, is_owner FROM users WHERE is_owner = 1').all();
    expect(ownerAfterRace.results).toEqual([{ id: ownerA.id, is_owner: 1 }]);

    // 恢复 adminB 启用态后正式移交 -> 200
    await env.DB.prepare('UPDATE users SET is_active = 1 WHERE id = ?').bind(adminB.id).run();
    const okRes = await authedJson(
      env,
      ownerACookies,
      'POST',
      `/api/manage/members/${adminB.id}/transfer-ownership`,
      { currentPassword: 'OwnerPass#123' }
    );
    expect(okRes.status).toBe(200);
    expect(okRes.body.data.id).toBe(adminB.id);
    expect(okRes.body.data.isOwner).toBe(true);

    // 实时 DB 鉴权：原主理人 A 即使不重新登录，旧 Cookie 立刻无法再执行 Owner 专属操作（恢复备份 / 操作 adminB）
    expect(
      (
        await authedJson(
          env,
          ownerACookies,
          'POST',
          '/api/manage/backups/backup_2026-04-20.json.gz/restore'
        )
      ).status
    ).toBe(403);
    expect(
      (
        await authedJson(env, ownerACookies, 'PATCH', `/api/manage/members/${adminB.id}`, {
          name: '原主理人试图越权',
        })
      ).status
    ).toBe(403);

    // 新主理人 B 无需重登，原有 Cookie 立刻拥有 Owner 专属能力（恢复备份 & 修改原主理人 A）
    expect(
      (
        await authedJson(
          env,
          adminBCookies,
          'POST',
          '/api/manage/backups/backup_2026-04-20.json.gz/restore'
        )
      ).status
    ).toBe(200);
    expect(
      (
        await authedJson(env, adminBCookies, 'PATCH', `/api/manage/members/${ownerA.id}`, {
          name: '卸任主理人A',
        })
      ).status
    ).toBe(200);

    // /me 反映最新 isOwner 状态
    const meA = await authedJson(env, ownerACookies, 'GET', '/api/v1/auth/me');
    const meB = await authedJson(env, adminBCookies, 'GET', '/api/v1/auth/me');
    expect(meA.body.data.isOwner).toBe(false);
    expect(meA.body.data.capabilities.isOwner).toBe(false);
    expect(meB.body.data.isOwner).toBe(true);
    expect(meB.body.data.capabilities.isOwner).toBe(true);
  });

  it('enforces buyer role capabilities, custom direct orders:read layering, store-only rejection, and composite buyer+store_manager isolation', async () => {
    const env = setupEnv();
    const { cookies: ownerCookies } = await loginAs(env, 'rootowner', 'OwnerPass#123');
    const storeA = await createStore(env, ownerCookies, 'HZ-A', '杭州店');
    const storeB = await createStore(env, ownerCookies, 'SH-B', '上海店');

    // 1. 纯门店角色禁止叠加自定义直授权限 -> 400
    const badStorePermRes = await authedJson(env, ownerCookies, 'POST', '/api/manage/members', {
      username: 'store_sales_bad',
      name: '门店销售越权叠加',
      password: 'SalesPass#123',
      primaryStoreId: storeA.id,
      assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeA.id }],
      permissions: ['orders:read'],
    });
    expect(badStorePermRes.status).toBe(400);

    // 2. 创建标准买手（无额外权限）
    const buyerCreate = await authedJson(env, ownerCookies, 'POST', '/api/manage/members', {
      username: 'brand_buyer',
      name: '品牌买手',
      password: 'BuyerPass#123',
      mustChangePassword: false,
      assignments: [{ role: 'buyer', scopeType: 'global', scopeId: '*' }],
    });
    expect(buyerCreate.status).toBe(201);
    const buyerLogin = await loginAs(env, 'brand_buyer', 'BuyerPass#123');
    expect(buyerLogin.data.defaultHome).toBe('/admin/goods-overview');
    expect(buyerLogin.data.capabilities).toMatchObject({
      canAccessAdmin: true,
      canAccessSales: false,
      isBuyer: true,
      canViewCost: true,
      isGlobalAdmin: false,
      isGlobalManager: false,
    });

    // 买手核心商品/采购/库存/门店只读路由放行
    expect((await authedJson(env, buyerLogin.cookies, 'GET', '/api/manage/products')).status).toBe(200);
    expect(
      (await authedJson(env, buyerLogin.cookies, 'GET', '/api/manage/goods-overview')).status
    ).toBe(200);
    expect(
      (await authedJson(env, buyerLogin.cookies, 'GET', '/api/manage/purchase-orders')).status
    ).toBe(200);
    expect(
      (await authedJson(env, buyerLogin.cookies, 'GET', '/api/manage/inventory-dashboard')).status
    ).toBe(200);
    expect((await authedJson(env, buyerLogin.cookies, 'GET', '/api/manage/stocktakes')).status).toBe(
      200
    );
    expect((await authedJson(env, buyerLogin.cookies, 'GET', '/api/manage/stores')).status).toBe(200);

    // 买手默认不可访问订单、客户、应收、成员、统计与销售端
    expect((await authedJson(env, buyerLogin.cookies, 'GET', '/api/manage/orders')).status).toBe(403);
    expect((await authedJson(env, buyerLogin.cookies, 'GET', '/api/manage/customers')).status).toBe(
      403
    );
    expect(
      (await authedJson(env, buyerLogin.cookies, 'GET', '/api/manage/receivables')).status
    ).toBe(403);
    expect((await authedJson(env, buyerLogin.cookies, 'GET', '/api/manage/members')).status).toBe(
      403
    );
    expect((await authedJson(env, buyerLogin.cookies, 'GET', '/api/manage/stats')).status).toBe(403);
    expect((await authedJson(env, buyerLogin.cookies, 'GET', '/api/sales/orders')).status).toBe(403);

    // 3. 创建「买手 + 自定义 orders:read 附加权限」账号
    const buyerPlusCreate = await authedJson(env, ownerCookies, 'POST', '/api/manage/members', {
      username: 'buyer_with_orders',
      name: '可查单买手',
      password: 'BuyerPass#123',
      mustChangePassword: false,
      assignments: [{ role: 'buyer', scopeType: 'global', scopeId: '*' }],
      permissions: ['orders:read'],
    });
    expect(buyerPlusCreate.status).toBe(201);
    const buyerPlusLogin = await loginAs(env, 'buyer_with_orders', 'BuyerPass#123');
    expect(buyerPlusLogin.data.defaultHome).toBe('/admin/goods-overview');
    expect(buyerPlusLogin.user.permissions).toContain('orders:read');
    expect(buyerPlusLogin.user.permissions).not.toContain('orders:manage');

    // 允许只读查订单列表与统计，严格拒绝导出、下单、客户与应收
    expect(
      (await authedJson(env, buyerPlusLogin.cookies, 'GET', '/api/manage/orders')).status
    ).toBe(200);
    expect(
      (await authedJson(env, buyerPlusLogin.cookies, 'GET', '/api/manage/orders/stats')).status
    ).toBe(200);
    expect(
      (await authedJson(env, buyerPlusLogin.cookies, 'GET', '/api/manage/orders/export')).status
    ).toBe(403);
    expect(
      (await authedJson(env, buyerPlusLogin.cookies, 'POST', '/api/manage/orders', {})).status
    ).toBe(403);
    expect(
      (await authedJson(env, buyerPlusLogin.cookies, 'GET', '/api/manage/customers')).status
    ).toBe(403);
    expect(
      (await authedJson(env, buyerPlusLogin.cookies, 'GET', '/api/manage/receivables')).status
    ).toBe(403);

    // 4. 复合角色 buyer(global) + store_manager(storeA) 必须保持 storeA 的订单与成员作用域隔离（不越权看 storeB）
    const salesBCreate = await authedJson(env, ownerCookies, 'POST', '/api/manage/members', {
      username: 'sales_store_b',
      name: '上海店销售',
      password: 'SalesPass#123',
      mustChangePassword: false,
      primaryStoreId: storeB.id,
      assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeB.id }],
    });
    expect(salesBCreate.status).toBe(201);
    const salesB = salesBCreate.body.data;

    const salesACreate = await authedJson(env, ownerCookies, 'POST', '/api/manage/members', {
      username: 'sales_store_a',
      name: '杭州店销售',
      password: 'SalesPass#123',
      mustChangePassword: false,
      primaryStoreId: storeA.id,
      assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeA.id }],
    });
    expect(salesACreate.status).toBe(201);
    const salesA = salesACreate.body.data;

    const compositeCreate = await authedJson(env, ownerCookies, 'POST', '/api/manage/members', {
      username: 'buyer_and_hz_mgr',
      name: '买手兼杭州店长',
      password: 'CompositePass#123',
      mustChangePassword: false,
      primaryStoreId: storeA.id,
      assignments: [
        { role: 'buyer', scopeType: 'global', scopeId: '*' },
        { role: 'store_manager', scopeType: 'store', scopeId: storeA.id },
      ],
    });
    expect(compositeCreate.status).toBe(201);
    const compositeLogin = await loginAs(env, 'buyer_and_hz_mgr', 'CompositePass#123');

    // 成员列表仅可见 storeA 相关成员（含自己与杭州店销售），绝对不可见上海店销售
    const memberListRes = await authedJson(
      env,
      compositeLogin.cookies,
      'GET',
      '/api/manage/members'
    );
    expect(memberListRes.status).toBe(200);
    const visibleIds = memberListRes.body.data.map((m) => m.id);
    expect(visibleIds).toContain(salesA.id);
    expect(visibleIds).not.toContain(salesB.id);

    // 尝试修改上海店销售 -> 403
    expect(
      (
        await authedJson(env, compositeLogin.cookies, 'PATCH', `/api/manage/members/${salesB.id}`, {
          name: '越权改上海店',
        })
      ).status
    ).toBe(403);
  });

  it('closes R1 audit gaps: store-only direct-perm demotion, store-less sales, concurrent transferOwnership races, cookie token exposure, and read-only order detail side-effects', async () => {
    const env = setupEnv();
    const { user: ownerA, cookies: ownerACookies } = await loginAs(env, 'rootowner', 'OwnerPass#123');
    const storeA = await createStore(env, ownerACookies, 'HZ-R1', '杭州R1店');

    // 1. H-2: 未绑门店的 sales(global) 仍属门店角色，禁止叠加全局直授权限 -> 400
    const storelessSalesRes = await authedJson(env, ownerACookies, 'POST', '/api/manage/members', {
      username: 'sales_storeless_bad',
      name: '无门店销售越权',
      password: 'SalesPass#123',
      assignments: [{ role: 'sales', scopeType: 'global', scopeId: '*' }],
      permissions: ['orders:read'],
    });
    expect(storelessSalesRes.status).toBe(400);

    // 2. H-1: 买手（带直授 orders:read）降级为纯 store_manager 且省略 permissions -> 400；显式传 permissions: [] -> 200
    const buyerRes = await authedJson(env, ownerACookies, 'POST', '/api/manage/members', {
      username: 'buyer_demote_test',
      name: '待降级买手',
      password: 'BuyerPass#123',
      mustChangePassword: false,
      assignments: [{ role: 'buyer', scopeType: 'global', scopeId: '*' }],
      permissions: ['orders:read'],
    });
    expect(buyerRes.status).toBe(201);
    const buyerId = buyerRes.body.data.id;

    const demoteWithoutClearing = await authedJson(
      env,
      ownerACookies,
      'PATCH',
      `/api/manage/members/${buyerId}`,
      {
        primaryStoreId: storeA.id,
        assignments: [{ role: 'store_manager', scopeType: 'store', scopeId: storeA.id }],
      }
    );
    expect(demoteWithoutClearing.status).toBe(400);

    const demoteWithClearing = await authedJson(
      env,
      ownerACookies,
      'PATCH',
      `/api/manage/members/${buyerId}`,
      {
        primaryStoreId: storeA.id,
        assignments: [{ role: 'store_manager', scopeType: 'store', scopeId: storeA.id }],
        permissions: [],
      }
    );
    expect(demoteWithClearing.status).toBe(200);
    expect(demoteWithClearing.body.data.permissions).toEqual([]);

    // 3. H2 (v1/users): 对纯门店用户调用 PUT /api/v1/users/:id 省略 role 但追加 permissions -> 400
    const v1StorePermRes = await authedJson(env, ownerACookies, 'PUT', `/api/v1/users/${buyerId}`, {
      permissions: ['orders:read'],
    });
    expect(v1StorePermRes.status).toBe(400);

    // 4. M2 (orders/detail): buyer + orders:read 执行 GET / HEAD /api/manage/orders/:id 不得清除 unread_by_admin；manager 执行 GET 会清除
    const buyerRoRes = await authedJson(env, ownerACookies, 'POST', '/api/manage/members', {
      username: 'buyer_ro_detail',
      name: '只读详情买手',
      password: 'BuyerPass#123',
      mustChangePassword: false,
      assignments: [{ role: 'buyer', scopeType: 'global', scopeId: '*' }],
      permissions: ['orders:read'],
    });
    expect(buyerRoRes.status).toBe(201);
    const buyerRoLogin = await loginAs(env, 'buyer_ro_detail', 'BuyerPass#123');

    const mgrRes = await authedJson(env, ownerACookies, 'POST', '/api/manage/members', {
      username: 'ops_mgr_detail',
      name: '运营经理',
      password: 'ManagerPass#123',
      mustChangePassword: false,
      assignments: [{ role: 'manager', scopeType: 'global', scopeId: '*' }],
    });
    expect(mgrRes.status).toBe(201);
    const mgrLogin = await loginAs(env, 'ops_mgr_detail', 'ManagerPass#123');

    const salesRes = await authedJson(env, ownerACookies, 'POST', '/api/manage/members', {
      username: 'sales_order_owner',
      name: '下单销售',
      password: 'SalesPass#123',
      mustChangePassword: false,
      primaryStoreId: storeA.id,
      assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeA.id }],
    });
    expect(salesRes.status).toBe(201);
    const salesUser = salesRes.body.data;

    const orderId = 'ord_r1_unread_check';
    const ts = Date.now();
    await env.DB.prepare(
      `INSERT INTO orders (
        id, order_no, salesperson_id, store_id, store_name_snapshot,
        original_data, current_data, status, unread_by_admin, unread_by_sales,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 1, 0, ?, ?)`
    )
      .bind(
        orderId,
        'ORD-R1-0001',
        salesUser.id,
        storeA.id,
        storeA.name,
        JSON.stringify({ name: '定制样衣', quantity: 1 }),
        JSON.stringify({ name: '定制样衣', quantity: 1 }),
        ts,
        ts
      )
      .run();

    // 只读买手 GET 与 HEAD 详情均返回 200，且 unread_by_admin 仍保持为 1
    expect(
      (await authedJson(env, buyerRoLogin.cookies, 'GET', `/api/manage/orders/${orderId}`)).status
    ).toBe(200);
    expect(
      (await authedJson(env, buyerRoLogin.cookies, 'HEAD', `/api/manage/orders/${orderId}`)).status
    ).toBe(200);
    const unreadAfterBuyer = await env.DB.prepare('SELECT unread_by_admin FROM orders WHERE id = ?')
      .bind(orderId)
      .first();
    expect(Number(unreadAfterBuyer?.unread_by_admin)).toBe(1);

    // 运营经理（具 orders:manage）HEAD 不写，GET 会清除 unread_by_admin -> 0
    expect(
      (await authedJson(env, mgrLogin.cookies, 'HEAD', `/api/manage/orders/${orderId}`)).status
    ).toBe(200);
    const unreadAfterMgrHead = await env.DB.prepare('SELECT unread_by_admin FROM orders WHERE id = ?')
      .bind(orderId)
      .first();
    expect(Number(unreadAfterMgrHead?.unread_by_admin)).toBe(1);

    expect(
      (await authedJson(env, mgrLogin.cookies, 'GET', `/api/manage/orders/${orderId}`)).status
    ).toBe(200);
    const unreadAfterMgrGet = await env.DB.prepare('SELECT unread_by_admin FROM orders WHERE id = ?')
      .bind(orderId)
      .first();
    expect(Number(unreadAfterMgrGet?.unread_by_admin)).toBe(0);

    // 5. H1 (v1/auth): Web HttpOnly Cookie 携带伪造 X-Client-Surface: miniprogram 刷新或改密时，严禁在 JSON body 暴露令牌
    const spoofRefreshRes = await app.request(
      'https://app.example.com/api/v1/auth/refresh',
      {
        method: 'POST',
        headers: {
          Cookie: buildCookieHeader(buyerRoLogin.cookies),
          Origin: 'https://app.example.com',
          'Content-Type': 'application/json',
          'X-Client-Surface': 'miniprogram',
        },
        body: JSON.stringify({ clientSurface: 'miniprogram' }),
      },
      env
    );
    expect(spoofRefreshRes.status).toBe(200);
    const spoofRefreshBody = await spoofRefreshRes.json();
    expect(spoofRefreshBody.data.accessToken).toBeUndefined();
    expect(spoofRefreshBody.data.refreshToken).toBeUndefined();

    const refreshedCookies = { ...buyerRoLogin.cookies, ...extractCookies(spoofRefreshRes) };
    const spoofChangePwdRes = await app.request(
      'https://app.example.com/api/v1/auth/change-password',
      {
        method: 'POST',
        headers: {
          Cookie: buildCookieHeader(refreshedCookies),
          Origin: 'https://app.example.com',
          'Content-Type': 'application/json',
          'X-Client-Surface': 'miniprogram',
        },
        body: JSON.stringify({
          currentPassword: 'BuyerPass#123',
          newPassword: 'BuyerPass#456',
          clientSurface: 'miniprogram',
        }),
      },
      env
    );
    expect(spoofChangePwdRes.status).toBe(200);
    const spoofChangePwdBody = await spoofChangePwdRes.json();
    expect(spoofChangePwdBody.data?.accessToken).toBeUndefined();

    // 6. H-3 / H3: 并发主理人移交竞态原子回滚（batch 提交瞬间主理人已从 ownerA 移交给 targetAdmin -> 409 回滚）
    const targetAdminRes = await authedJson(env, ownerACookies, 'POST', '/api/manage/members', {
      username: 'race_target_admin',
      name: '竞态接任超管',
      password: 'AdminPass#123',
      mustChangePassword: false,
      primaryStoreId: storeA.id,
      assignments: [
        { role: 'admin', scopeType: 'global', scopeId: '*' },
        { role: 'sales', scopeType: 'store', scopeId: storeA.id },
      ],
    });
    expect(targetAdminRes.status).toBe(201);
    const targetAdmin = targetAdminRes.body.data;

    const createRacingTransferEnv = () => {
      const realBatch = env.DB.batch.bind(env.DB);
      let injected = false;
      return {
        ...env,
        DB: new Proxy(env.DB, {
          get(target, prop) {
            if (prop === 'batch') {
              return async (stmts) => {
                if (!injected) {
                  injected = true;
                  await realBatch([
                    target.prepare('UPDATE users SET is_owner = 0 WHERE id = ?').bind(ownerA.id),
                    target.prepare('UPDATE users SET is_owner = 1 WHERE id = ?').bind(targetAdmin.id),
                  ]);
                }
                return realBatch(stmts);
              };
            }
            const val = target[prop];
            return typeof val === 'function' ? val.bind(target) : val;
          },
        }),
      };
    };

    const restoreOriginalOwner = async () => {
      await env.DB.batch([
        env.DB.prepare('UPDATE users SET is_owner = 0 WHERE id = ?').bind(targetAdmin.id),
        env.DB.prepare('UPDATE users SET is_owner = 1 WHERE id = ?').bind(ownerA.id),
      ]);
    };

    // 6a. PATCH /api/manage/members/:id 并发移交 -> 409 且文案精确指向并发变更（非末位超管误报），新主理人完好
    const patchMemberRace = await authedJson(
      createRacingTransferEnv(),
      ownerACookies,
      'PATCH',
      `/api/manage/members/${targetAdmin.id}`,
      { isActive: false }
    );
    expect(patchMemberRace.status).toBe(409);
    expect(String(patchMemberRace.body?.error || '')).toContain('并发变更');
    expect(
      (await env.DB.prepare('SELECT is_active, is_owner FROM users WHERE id = ?').bind(targetAdmin.id).first())
    ).toEqual({ is_active: 1, is_owner: 1 });
    await restoreOriginalOwner();

    // 6b. POST /api/manage/members/:id/force-logout 并发移交 -> 409
    const forceLogoutRace = await authedJson(
      createRacingTransferEnv(),
      ownerACookies,
      'POST',
      `/api/manage/members/${targetAdmin.id}/force-logout`
    );
    expect(forceLogoutRace.status).toBe(409);
    await restoreOriginalOwner();

    // 6c. PUT /api/v1/users/:id 并发移交 -> 409 且新主理人完好
    const putV1UserRace = await authedJson(
      createRacingTransferEnv(),
      ownerACookies,
      'PUT',
      `/api/v1/users/${targetAdmin.id}`,
      { role: 'viewer' }
    );
    expect(putV1UserRace.status).toBe(409);
    expect(
      (await env.DB.prepare('SELECT role, is_owner FROM users WHERE id = ?').bind(targetAdmin.id).first())
    ).toEqual({ role: 'admin', is_owner: 1 });
    await restoreOriginalOwner();

    // 6d. PATCH /api/manage/salespersons/:id 并发移交 -> 409 且文案精确指向并发变更，新主理人未被停用
    const patchSalespersonRace = await authedJson(
      createRacingTransferEnv(),
      ownerACookies,
      'PATCH',
      `/api/manage/salespersons/${targetAdmin.id}`,
      { isActive: false }
    );
    expect(patchSalespersonRace.status).toBe(409);
    expect(String(patchSalespersonRace.body?.error || '')).toContain('并发变更');
    expect(
      (await env.DB.prepare('SELECT is_active, is_owner FROM users WHERE id = ?').bind(targetAdmin.id).first())
    ).toEqual({ is_active: 1, is_owner: 1 });
    await restoreOriginalOwner();

    // 6e. R2 M-1: DELETE /api/manage/members/:id/sessions/:sid 并发移交 -> 409 且会话保持活跃；不存在会话 -> 404
    const targetAdminLogin = await loginAs(env, 'race_target_admin', 'AdminPass#123');
    const targetSessionId = targetAdminLogin.data.sessionId;
    expect(targetSessionId).toBeTruthy();

    const revokeSessionRace = await authedJson(
      createRacingTransferEnv(),
      ownerACookies,
      'DELETE',
      `/api/manage/members/${targetAdmin.id}/sessions/${targetSessionId}`
    );
    expect(revokeSessionRace.status).toBe(409);
    const sessionAfterRace = await env.DB.prepare(
      'SELECT revoked_at FROM user_sessions WHERE id = ?'
    )
      .bind(targetSessionId)
      .first();
    expect(sessionAfterRace?.revoked_at).toBeNull();
    await restoreOriginalOwner();

    const revokeMissingSession = await authedJson(
      env,
      ownerACookies,
      'DELETE',
      `/api/manage/members/${targetAdmin.id}/sessions/non-existent-sid`
    );
    expect(revokeMissingSession.status).toBe(404);

    // 7. R2 M-2: 授权（403）必须严格先于直授权限参数校验（400），消除店长跨店探测侧信道
    const storeMgrCreate = await authedJson(env, ownerACookies, 'POST', '/api/manage/members', {
      username: 'store_mgr_probe',
      name: '杭州店长',
      password: 'StoreMgrPass#123',
      mustChangePassword: false,
      primaryStoreId: storeA.id,
      assignments: [{ role: 'store_manager', scopeType: 'store', scopeId: storeA.id }],
    });
    expect(storeMgrCreate.status).toBe(201);
    const storeMgrLogin = await loginAs(env, 'store_mgr_probe', 'StoreMgrPass#123');

    // 店长试图将带直授 orders:read 的总部买手降级为本店销售（省略 permissions）-> 必须返回 403 而非 400
    const probeBuyerRes = await authedJson(
      env,
      storeMgrLogin.cookies,
      'PATCH',
      `/api/manage/members/${buyerRoRes.body.data.id}`,
      {
        primaryStoreId: storeA.id,
        assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeA.id }],
      }
    );
    expect(probeBuyerRes.status).toBe(403);

    // 普通超管试图将带有直授权限的 Owner 降级为门店角色（省略 permissions）-> 必须返回 403 而非 400
    await env.DB.prepare('UPDATE users SET permissions = ? WHERE id = ?')
      .bind(JSON.stringify(['orders:read']), ownerA.id)
      .run();
    const ordinaryAdminProbeOwner = await authedJson(
      env,
      targetAdminLogin.cookies,
      'PATCH',
      `/api/manage/members/${ownerA.id}`,
      {
        primaryStoreId: storeA.id,
        assignments: [{ role: 'store_manager', scopeType: 'store', scopeId: storeA.id }],
      }
    );
    expect(ordinaryAdminProbeOwner.status).toBe(403);

    // 8. R2 O-R2-1 & O-R2-2: data-scope.js 直授权限能力位严格对齐 OPA O-1，防止残留权限绕过成本脱敏与门户隔离
    const staleStoreMgrCap = deriveUserCapabilities({
      id: 'u-sm-stale',
      type: 'user',
      role: 'store_manager',
      assignments: [{ role: 'store_manager', scope_type: 'store', scope_id: 'store_hz' }],
      permissions: ['products:manage', 'admin:full'],
    });
    expect(staleStoreMgrCap.isGlobalAdmin).toBe(false);
    expect(staleStoreMgrCap.canViewCost).toBe(false);

    const staleRevokedCap = deriveUserCapabilities({
      id: 'u-revoked-stale',
      type: 'user',
      role: 'buyer',
      assignments: [],
      permissions: ['portal:admin', 'portal:sales', 'products:manage', 'admin:full'],
    });
    expect(staleRevokedCap.canAccessAdmin).toBe(false);
    expect(staleRevokedCap.canAccessSales).toBe(false);
    expect(staleRevokedCap.canViewCost).toBe(false);
    expect(staleRevokedCap.isGlobalAdmin).toBe(false);

    const legacySalespersonCap = deriveUserCapabilities({
      id: 'sp-stale',
      type: 'salesperson',
      storeId: 'store_hz',
      permissions: ['portal:admin', 'products:manage', 'admin:full', 'orders:manage'],
    });
    expect(legacySalespersonCap.canAccessAdmin).toBe(false);
    expect(legacySalespersonCap.canViewCost).toBe(false);
    expect(legacySalespersonCap.isGlobalAdmin).toBe(false);
    expect(resolveActionScope({
      id: 'sp-stale',
      type: 'salesperson',
      storeId: 'store_hz',
      permissions: ['orders:manage'],
    }, 'orders:manage').mode).not.toBe('global');

    // 正向：合法全局 api_key 或全局角色直授 products:manage 仍正常拥有 canViewCost
    expect(
      deriveUserCapabilities({
        id: 'key-global',
        type: 'api_key',
        scope_type: 'global',
        permissions: ['products:manage'],
      }).canViewCost
    ).toBe(true);
  });
});
