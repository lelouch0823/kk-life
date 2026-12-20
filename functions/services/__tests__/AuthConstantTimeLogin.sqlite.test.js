/**
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { hashPassword } from '../../api/utils/id.js';
import { AuthSessionService } from '../AuthSessionService.js';
import { buildLockoutKey } from '../LoginLockoutService.js';
import v1AuthApp from '../../lib/hono/routes/v1/auth.js';
import salesAuthApp from '../../lib/hono/routes/sales/auth.js';
import { _resetMemoryCountersForTest } from '../../lib/hono/middleware/rateLimit.js';

function createAuthApps() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json({ success: false, error: err?.message || 'Internal Error' }, Number(err?.statusCode || 500))
  );
  app.route('/api/v1/auth', v1AuthApp);
  app.route('/api/sales/auth', salesAuthApp);
  return app;
}

describe('Constant-time password login anti-enumeration & lockout enforcement (real SQLite D1)', () => {
  let db;
  let env;
  const pepper = 'test-pepper-secret-0123456789';

  beforeEach(async () => {
    _resetMemoryCountersForTest();
    db = createRealSqliteD1();
    const now = Date.now();
    const disabledPasswordHash = await hashPassword('CorrectPass#2026', pepper);

    await db
      .prepare(
        `INSERT INTO stores (id, code, name, region, is_active, created_at, updated_at)
         VALUES ('store-1', 'ST-01', '杭州店', '华东', 1, ?, ?)`
      )
      .bind(now, now)
      .run();

    await db
      .prepare(
        `INSERT INTO users (id, username, phone, password_hash, name, role, is_active, is_owner, created_at, updated_at)
         VALUES ('u-disabled', 'disabled.staff', '13900001111', ?, '禁用员工', 'sales', 0, 0, ?, ?)`
      )
      .bind(disabledPasswordHash, now, now)
      .run();

    await db
      .prepare(
        `INSERT INTO user_role_assignments (id, user_id, role, scope_type, scope_id, created_at)
         VALUES ('ura-dis-1', 'u-disabled', 'sales', 'store', 'store-1', ?)`
      )
      .bind(now)
      .run();

    env = {
      DB: db,
      JWT_SECRET: 'jwt-secret-0123456789abcdef',
      PASSWORD_PEPPER: pepper,
      DISABLE_TURNSTILE: 'true',
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db?.close();
  });

  it('executes equivalent-iteration dummy PBKDF2 for missing user and throws 401 before checking is_active for disabled user', async () => {
    const deriveSpy = vi.spyOn(crypto.subtle, 'deriveBits');
    const service = new AuthSessionService(env);

    // 1. 用户不存在：必须执行 100,000 次迭代 dummy PBKDF2 并抛 401
    await expect(service.authenticateByPassword('ghost.user', 'AnyPass#1')).rejects.toMatchObject({
      statusCode: 401,
    });
    expect(deriveSpy).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'PBKDF2', iterations: 100000 }),
      expect.anything(),
      256
    );

    // 2. 禁用账号 + 错误密码：必须先验密并抛 401（绝不提前泄 403）
    await expect(
      service.authenticateByPassword('disabled.staff', 'WrongPass#999')
    ).rejects.toMatchObject({
      statusCode: 401,
    });

    // 3. 禁用账号 + 正确密码：验密通过后才抛 403
    await expect(
      service.authenticateByPassword('disabled.staff', 'CorrectPass#2026')
    ).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it('prevents 403 enumeration and enforces 5-attempt D1 lockout on /api/v1/auth/login, /api/v1/auth/token, and /api/sales/auth/login', async () => {
    const app = createAuthApps();

    // A. /api/v1/auth/login：禁用账号错密码 1~4 次返回 401，第 5 次触发 429 锁定
    for (let i = 1; i <= 4; i += 1) {
      const res = await app.request(
        'https://app.example.com/api/v1/auth/login',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.11' },
          body: JSON.stringify({ identifier: 'disabled.staff', password: `wrong-${i}` }),
        },
        env
      );
      expect(res.status).toBe(401);
    }
    const v1LoginFifth = await app.request(
      'https://app.example.com/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.11' },
        body: JSON.stringify({ identifier: 'disabled.staff', password: 'wrong-5' }),
      },
      env
    );
    expect(v1LoginFifth.status).toBe(429);

    const v1LockRow = await db
      .prepare('SELECT attempts, locked_until FROM login_lockouts WHERE lock_key = ?')
      .bind(buildLockoutKey('198.51.100.11', 'disabled.staff'))
      .first();
    expect(v1LockRow?.attempts).toBe(5);
    expect(Number(v1LockRow?.locked_until)).toBeGreaterThan(Date.now());

    // 另换 IP 提交禁用账号的正确密码 -> 403
    const v1LoginCorrect = await app.request(
      'https://app.example.com/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.12' },
        body: JSON.stringify({ identifier: 'disabled.staff', password: 'CorrectPass#2026' }),
      },
      env
    );
    expect(v1LoginCorrect.status).toBe(403);

    // B. /api/v1/auth/token：禁用账号错密码返回 401 并累计锁定，正确密码返回 403
    for (let i = 1; i <= 4; i += 1) {
      const res = await app.request(
        'https://app.example.com/api/v1/auth/token',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.21' },
          body: JSON.stringify({ username: 'disabled.staff', password: `wrong-${i}` }),
        },
        env
      );
      expect(res.status).toBe(401);
    }
    const tokenFifth = await app.request(
      'https://app.example.com/api/v1/auth/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.21' },
        body: JSON.stringify({ username: 'disabled.staff', password: 'wrong-5' }),
      },
      env
    );
    expect(tokenFifth.status).toBe(429);

    const tokenCorrect = await app.request(
      'https://app.example.com/api/v1/auth/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.22' },
        body: JSON.stringify({ username: 'disabled.staff', password: 'CorrectPass#2026' }),
      },
      env
    );
    expect(tokenCorrect.status).toBe(403);

    // C. /api/sales/auth/login：禁用统一销售账号错密码返回 401 并累计锁定，正确密码返回 403
    for (let i = 1; i <= 4; i += 1) {
      const res = await app.request(
        'https://app.example.com/api/sales/auth/login',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.31' },
          body: JSON.stringify({ username: 'disabled.staff', password: `wrong-${i}` }),
        },
        env
      );
      expect(res.status).toBe(401);
    }
    const salesFifth = await app.request(
      'https://app.example.com/api/sales/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.31' },
        body: JSON.stringify({ username: 'disabled.staff', password: 'wrong-5' }),
      },
      env
    );
    expect(salesFifth.status).toBe(429);

    const salesCorrect = await app.request(
      'https://app.example.com/api/sales/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.32' },
        body: JSON.stringify({ username: 'disabled.staff', password: 'CorrectPass#2026' }),
      },
      env
    );
    expect(salesCorrect.status).toBe(403);
  });
});
