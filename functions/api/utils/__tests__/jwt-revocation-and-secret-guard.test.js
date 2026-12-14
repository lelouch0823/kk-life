// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import {
  ADMIN_AUTH_COOKIE,
  generateJWT,
  generateScopedAccessToken,
  isAdminAuthenticated,
  verifyJWT,
} from '../auth.js';
import { assertProductionSecret, isRemoteProtectedEnv } from '../secret-guard.js';
import { hashPassword } from '../id.js';
import { authMiddleware } from '../../../lib/hono/middleware/auth.js';
import { authenticateAdminUser } from '../../../lib/hono/_shared/auth-helpers.js';
import authRoutes from '../../../lib/hono/routes/v1/auth.js';
import userRoutes from '../../../lib/hono/routes/v1/users.js';
import { onRequest as edgeMiddlewareChain } from '../../../_middleware.js';
import { onRequest as fileRouteHandler } from '../../../file/[id].js';

const edgeAuthMiddleware = Array.isArray(edgeMiddlewareChain)
  ? edgeMiddlewareChain[edgeMiddlewareChain.length - 1]
  : edgeMiddlewareChain;

function createSqliteD1Adapter(sqlite) {
  return {
    prepare(sql) {
      const makeBound = (params = []) => ({
        sql,
        params,
        async first() {
          const row = sqlite.prepare(sql).get(...params);
          return row ?? null;
        },
        async all() {
          const results = sqlite.prepare(sql).all(...params);
          return { results };
        },
        async run() {
          const info = sqlite.prepare(sql).run(...params);
          return {
            success: true,
            meta: {
              changes: Number(info.changes ?? 0),
              last_row_id: Number(info.lastInsertRowid ?? 0),
            },
          };
        },
      });

      return {
        ...makeBound([]),
        bind(...params) {
          return makeBound(params);
        },
      };
    },
    async batch(statements) {
      const results = [];
      sqlite.exec('BEGIN');
      try {
        for (const stmt of statements) {
          if (typeof stmt.run === 'function') {
            results.push(await stmt.run());
          }
        }
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

function createMemoryKv() {
  const store = new Map();
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

function createBootstrappedEnv(overrides = {}) {
  const sqlite = new DatabaseSync(':memory:');
  const bootstrapSql = fs.readFileSync(
    path.resolve(process.cwd(), 'scripts/init-database.sql'),
    'utf8'
  );
  sqlite.exec(bootstrapSql);

  return {
    sqlite,
    env: {
      ENVIRONMENT: 'test',
      JWT_SECRET: 'strong-random-jwt-secret-key-for-revocation-test-0123456789',
      BASIC_USER: 'admin',
      BASIC_PASS: 'StrongRootPass!2026',
      DB: createSqliteD1Adapter(sqlite),
      KV: createMemoryKv(),
      R2_BUCKET: {
        async get() {
          return {
            body: 'private-file-body',
            size: 17,
            httpEtag: '"etag-1"',
            httpMetadata: { contentType: 'text/plain' },
            writeHttpMetadata(headers) {
              headers.set('content-type', 'text/plain');
            },
          };
        },
      },
      ...overrides,
    },
  };
}

function extractTokenFromSetCookie(response) {
  const cookieHeader = response.headers.get('Set-Cookie') || '';
  const match = cookieHeader.match(new RegExp(`(?:kk_access|${ADMIN_AUTH_COOKIE})=([^;]+)`));
  if (!match || !match[1]) {
    throw new Error(`Missing kk_access/${ADMIN_AUTH_COOKIE} in Set-Cookie: ${cookieHeader}`);
  }
  return match[1];
}

function createHonoHarness() {
  const app = new Hono();
  app.use('/api/v1/*', authMiddleware);
  app.use('/api/manage/*', authMiddleware);
  app.route('/api/v1/auth', authRoutes);
  app.route('/api/v1/users', userRoutes);
  app.get('/api/manage/protected', (c) => c.json({ success: true, user: c.get('user') }));
  return app;
}

describe('H-16: secret-guard protects both production and preview environments', () => {
  it('treats preview and production as remote protected environments and fails closed on weak/default secrets', async () => {
    expect(isRemoteProtectedEnv({ ENVIRONMENT: 'production' })).toBe(true);
    expect(isRemoteProtectedEnv({ ENVIRONMENT: 'preview' })).toBe(true);
    expect(isRemoteProtectedEnv({ ENVIRONMENT: 'development' })).toBe(false);

    expect(() =>
      assertProductionSecret({ ENVIRONMENT: 'preview' }, 'JWT_SECRET', 'dev-secret-key-123')
    ).toThrow(/JWT_SECRET 未正确配置/);

    expect(() =>
      assertProductionSecret({ ENVIRONMENT: 'preview' }, 'JWT_SECRET', 'short-secret')
    ).toThrow(/JWT_SECRET 未正确配置/);

    await expect(
      generateJWT(
        { id: 'u1', type: 'admin', role: 'admin' },
        { ENVIRONMENT: 'preview', JWT_SECRET: 'dev-secret-key-123' }
      )
    ).rejects.toThrow(/JWT_SECRET 未正确配置/);

    await expect(
      generateScopedAccessToken(
        { scope: 'file', resourceId: 'f1' },
        { ENVIRONMENT: 'preview', JWT_SECRET: 'dev-secret-key-123' }
      )
    ).rejects.toThrow(/JWT_SECRET 未正确配置/);

    const strongSecret = 'preview-strong-random-secret-key-at-least-32-chars!';
    expect(() =>
      assertProductionSecret({ ENVIRONMENT: 'preview' }, 'JWT_SECRET', strongSecret)
    ).not.toThrow();
  });

  it('enforces a minimum length of 10 characters for BASIC_PASS in production', async () => {
    const baseEnv = {
      ENVIRONMENT: 'production',
      BASIC_USER: 'admin',
      JWT_SECRET: 'production-strong-random-jwt-secret-key-0123456789',
      PASSWORD_PEPPER: 'production-strong-random-pepper-key-0123456789',
    };

    await expect(
      authenticateAdminUser({ ...baseEnv, BASIC_PASS: '123456789' }, 'admin', '123456789')
    ).rejects.toThrow(/BASIC_PASS 未正确配置/);

    const authenticated = await authenticateAdminUser(
      { ...baseEnv, BASIC_PASS: 'Pass12345!' },
      'admin',
      'Pass12345!'
    );
    expect(authenticated).toMatchObject({
      id: 'admin',
      type: 'admin',
      role: 'admin',
    });
  });
});

describe('H-03: immediate admin JWT revocation across Hono API, edge /admin, and /file/:id', () => {
  it('revokes DB user JWT immediately upon logout, role/password update, and user deletion', async () => {
    const { sqlite, env } = createBootstrappedEnv();
    const app = createHonoHarness();
    const nowTs = Date.now();
    const passwordHash = await hashPassword('InitialPass123!', env.JWT_SECRET);

    sqlite
      .prepare(
        `INSERT INTO users (id, username, email, password_hash, name, role, permissions, token_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .run(
        'usr_mgr_1',
        'alice_mgr',
        'alice@example.com',
        passwordHash,
        'Alice Manager',
        'manager',
        JSON.stringify([]),
        nowTs,
        nowTs
      );

    sqlite
      .prepare(
        `INSERT INTO user_role_assignments (id, user_id, role, scope_type, scope_id, created_at)
         VALUES ('ura_mgr_1', 'usr_mgr_1', 'manager', 'global', '*', ?)`
      )
      .run(nowTs);

    // 准备一个私有文件以测试 /file/:id 鉴权吊销
    sqlite
      .prepare(
        `INSERT INTO files (id, name, storage_key, mime_type, size, is_public, is_deleted, created_at)
         VALUES ('file_priv_1', 'secret.txt', 'blobs/secret.txt', 'text/plain', 17, 0, 0, ?)`
      )
      .run(nowTs);

    // 1. 登录获取带 tv=1 与 jti 的 JWT
    const loginRes = await app.request(
      'http://localhost/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice_mgr', password: 'InitialPass123!' }),
      },
      env
    );
    expect(loginRes.status).toBe(200);
    const tokenV1 = extractTokenFromSetCookie(loginRes);
    const decodedV1 = await verifyJWT(tokenV1, env);
    expect(decodedV1.tv).toBe(1);
    expect(typeof decodedV1.jti).toBe('string');

    // 登录态下访问 Hono 受保护接口、边缘 /admin 页面、私有 /file/:id 全部放行
    const apiOk = await app.request(
      'http://localhost/api/manage/protected',
      { headers: { Authorization: `Bearer ${tokenV1}` } },
      env
    );
    expect(apiOk.status).toBe(200);

    const edgeOk = await edgeAuthMiddleware({
      request: new Request('http://localhost/admin/orders', {
        headers: { Cookie: `${ADMIN_AUTH_COOKIE}=${tokenV1}` },
      }),
      env,
      next: async () => new Response('admin-ok', { status: 200 }),
    });
    expect(edgeOk.status).toBe(200);

    const fileOk = await fileRouteHandler({
      request: new Request('http://localhost/file/file_priv_1', {
        headers: { Authorization: `Bearer ${tokenV1}` },
      }),
      env,
      params: { id: 'file_priv_1' },
    });
    expect(fileOk.status).toBe(200);

    // 2. 调用 POST /api/v1/auth/logout 单设备登出 -> 吊销当前 user_sessions 行与 jti，旧 JWT 全入口立即失效（不影响其他设备）
    const logoutRes = await app.request(
      'http://localhost/api/v1/auth/logout',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenV1}` },
      },
      env
    );
    expect(logoutRes.status).toBe(200);
    expect(
      sqlite
        .prepare('SELECT revoked_at FROM user_sessions WHERE id = ?')
        .get(decodedV1.sid).revoked_at
    ).not.toBeNull();

    const apiAfterLogout = await app.request(
      'http://localhost/api/manage/protected',
      { headers: { Authorization: `Bearer ${tokenV1}` } },
      env
    );
    expect(apiAfterLogout.status).toBe(401);

    const edgeAfterLogout = await edgeAuthMiddleware({
      request: new Request('http://localhost/admin/orders', {
        headers: { Cookie: `${ADMIN_AUTH_COOKIE}=${tokenV1}` },
      }),
      env,
      next: async () => new Response('admin-ok', { status: 200 }),
    });
    expect(edgeAfterLogout.status).toBe(302);
    expect(edgeAfterLogout.headers.get('Location')).toContain('/login');

    const fileAfterLogout = await fileRouteHandler({
      request: new Request('http://localhost/file/file_priv_1', {
        headers: { Authorization: `Bearer ${tokenV1}` },
      }),
      env,
      params: { id: 'file_priv_1' },
    });
    expect(fileAfterLogout.status).toBe(401);

    // 3. 重新通过 /api/v1/auth/token 拿到 tv=1 的新 JWT，随后管理员将其角色降级为 viewer -> token_version 升至 2，tv=1 立即失效
    const reloginRes = await app.request(
      'http://localhost/api/v1/auth/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice_mgr', password: 'InitialPass123!' }),
      },
      env
    );
    expect(reloginRes.status).toBe(200);
    const tokenV2 = (await reloginRes.json()).data.token;
    expect((await verifyJWT(tokenV2, env)).tv).toBe(1);

    const rootLoginRes = await app.request(
      'http://localhost/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: env.BASIC_PASS }),
      },
      env
    );
    expect(rootLoginRes.status).toBe(200);
    const rootAdminToken = extractTokenFromSetCookie(rootLoginRes);

    const roleChangeRes = await app.request(
      'http://localhost/api/v1/users/usr_mgr_1',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rootAdminToken}`,
        },
        body: JSON.stringify({ role: 'viewer' }),
      },
      env
    );
    expect(roleChangeRes.status).toBe(200);
    expect(
      sqlite.prepare('SELECT token_version FROM users WHERE id = ?').get('usr_mgr_1').token_version
    ).toBe(2);

    const apiAfterRoleChange = await app.request(
      'http://localhost/api/manage/protected',
      { headers: { Authorization: `Bearer ${tokenV2}` } },
      env
    );
    expect(apiAfterRoleChange.status).toBe(401);

    // 4. 再次登录拿到 tv=2 的 Cookie JWT，管理员重置该账号密码 -> token_version 升至 3，tv=2 立即失效
    const loginV3Res = await app.request(
      'http://localhost/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice_mgr', password: 'InitialPass123!' }),
      },
      env
    );
    expect(loginV3Res.status).toBe(200);
    const tokenV3 = extractTokenFromSetCookie(loginV3Res);
    expect((await verifyJWT(tokenV3, env)).tv).toBe(2);

    const passwordChangeRes = await app.request(
      'http://localhost/api/v1/users/usr_mgr_1',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rootAdminToken}`,
        },
        body: JSON.stringify({ password: 'RotatedPass456!' }),
      },
      env
    );
    expect(passwordChangeRes.status).toBe(200);
    expect(
      sqlite.prepare('SELECT token_version FROM users WHERE id = ?').get('usr_mgr_1').token_version
    ).toBe(3);

    const apiAfterPasswordChange = await app.request(
      'http://localhost/api/manage/protected',
      { headers: { Authorization: `Bearer ${tokenV3}` } },
      env
    );
    expect(apiAfterPasswordChange.status).toBe(401);

    // 5. 使用新密码登录拿到 tv=3 的 JWT，管理员删除该账号 -> 旧 JWT 立即 401 失效
    const loginV4Res = await app.request(
      'http://localhost/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice_mgr', password: 'RotatedPass456!' }),
      },
      env
    );
    expect(loginV4Res.status).toBe(200);
    const tokenV4 = extractTokenFromSetCookie(loginV4Res);
    expect((await verifyJWT(tokenV4, env)).tv).toBe(3);

    const deleteRes = await app.request(
      'http://localhost/api/v1/users/usr_mgr_1',
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${rootAdminToken}` },
      },
      env
    );
    expect(deleteRes.status).toBe(200);

    const apiAfterDelete = await app.request(
      'http://localhost/api/manage/protected',
      { headers: { Authorization: `Bearer ${tokenV4}` } },
      env
    );
    expect(apiAfterDelete.status).toBe(401);
    await expect(
      isAdminAuthenticated(
        new Request('http://localhost/api/space/x', {
          headers: { Authorization: `Bearer ${tokenV4}` },
        }),
        env
      )
    ).resolves.toBe(false);
  });

  it('revokes built-in root admin JWT immediately upon logout via KV jti denylist', async () => {
    const { env } = createBootstrappedEnv();
    const app = createHonoHarness();

    const loginRes = await app.request(
      'http://localhost/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: env.BASIC_PASS }),
      },
      env
    );
    expect(loginRes.status).toBe(200);
    const rootToken = extractTokenFromSetCookie(loginRes);

    const beforeLogout = await app.request(
      'http://localhost/api/manage/protected',
      { headers: { Authorization: `Bearer ${rootToken}` } },
      env
    );
    expect(beforeLogout.status).toBe(200);

    const logoutRes = await app.request(
      'http://localhost/api/v1/auth/logout',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${rootToken}` },
      },
      env
    );
    expect(logoutRes.status).toBe(200);

    const afterLogout = await app.request(
      'http://localhost/api/manage/protected',
      { headers: { Authorization: `Bearer ${rootToken}` } },
      env
    );
    expect(afterLogout.status).toBe(401);
  });

  it('rejects legacy stateless type=admin ADMIN_AUTH tokens across API, edge /admin, and /file/:id in unified D1 runtime and clears stale cookie', async () => {
    const { sqlite, env } = createBootstrappedEnv();
    const app = createHonoHarness();
    const nowTs = Date.now();
    sqlite
      .prepare(
        `INSERT INTO files (id, name, storage_key, mime_type, size, is_public, is_deleted, created_at)
         VALUES ('file_priv_legacy', 'secret.txt', 'blobs/secret.txt', 'text/plain', 17, 0, 0, ?)`
      )
      .run(nowTs);

    const legacyStatelessToken = await generateJWT(
      { id: 'admin', name: 'Administrator', type: 'admin', role: 'admin' },
      env
    );

    // 1. Hono API 拒绝旧无状态 ADMIN_AUTH Cookie 并下发 Max-Age=0 清除旧 Cookie
    const apiRes = await app.request(
      'http://localhost/api/manage/protected',
      { headers: { Cookie: `${ADMIN_AUTH_COOKIE}=${legacyStatelessToken}` } },
      env
    );
    expect(apiRes.status).toBe(401);
    const setCookies =
      typeof apiRes.headers.getSetCookie === 'function'
        ? apiRes.headers.getSetCookie().join('; ')
        : String(apiRes.headers.get('set-cookie') || '');
    expect(setCookies).toContain(`${ADMIN_AUTH_COOKIE}=`);
    expect(setCookies).toContain('Max-Age=0');

    // 2. Edge /admin 中间件拒绝旧无状态 Cookie，清理 Cookie 并 302 跳转 /login 引导 First-Boot Bootstrap
    const edgeRes = await edgeAuthMiddleware({
      request: new Request('http://localhost/admin/members', {
        headers: { Cookie: `${ADMIN_AUTH_COOKIE}=${legacyStatelessToken}` },
      }),
      env,
      next: async () => new Response('admin-ok', { status: 200 }),
    });
    expect(edgeRes.status).toBe(302);
    expect(edgeRes.headers.get('Location')).toContain('/login');
    expect(edgeRes.headers.get('Set-Cookie')).toContain(`${ADMIN_AUTH_COOKIE}=`);
    expect(edgeRes.headers.get('Set-Cookie')).toContain('Max-Age=0');

    // 3. 私有文件 /file/:id 与 isAdminAuthenticated 同样拒绝
    const fileRes = await fileRouteHandler({
      request: new Request('http://localhost/file/file_priv_legacy', {
        headers: { Cookie: `${ADMIN_AUTH_COOKIE}=${legacyStatelessToken}` },
      }),
      env,
      params: { id: 'file_priv_legacy' },
    });
    expect(fileRes.status).toBe(401);
    await expect(
      isAdminAuthenticated(
        new Request('http://localhost/api/space/x', {
          headers: { Cookie: `${ADMIN_AUTH_COOKIE}=${legacyStatelessToken}` },
        }),
        env
      )
    ).resolves.toBe(false);

    // 4. 远端受保护环境（preview/production）即使无 DB 绑定也 fail-closed 拒绝旧无状态 type='admin'
    const remoteEnv = {
      ENVIRONMENT: 'preview',
      JWT_SECRET: 'preview-strong-random-jwt-secret-key-at-least-32-chars!',
    };
    const remoteToken = await generateJWT(
      { id: 'admin', name: 'Administrator', type: 'admin', role: 'admin' },
      remoteEnv
    );
    await expect(
      isAdminAuthenticated(
        new Request('https://preview.example.com/api/space/x', {
          headers: { Cookie: `${ADMIN_AUTH_COOKIE}=${remoteToken}` },
        }),
        remoteEnv
      )
    ).resolves.toBe(false);
  });
});
