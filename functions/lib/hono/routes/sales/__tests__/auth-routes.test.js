import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  verifyAndMigratePassword: vi.fn(),
  getWeChatOpenid: vi.fn(),
  checkAndRespondLockout: vi.fn(),
  handleLoginFailure: vi.fn(),
  clearFailures: vi.fn(),
  issueSalesSession: vi.fn(),
  rotateSalesSession: vi.fn(),
  clearSalesSessionCookies: vi.fn(),
  verifySalesTurnstileIfRequired: vi.fn(),
  getClientIp: vi.fn(() => '127.0.0.1'),
  getUserAgent: vi.fn(() => 'Vitest'),
  recordLogin: vi.fn(),
  findByWechatOpenid: vi.fn(),
  findByLoginIdentifier: vi.fn(),
  pruneExpired: vi.fn(),
  revokeById: vi.fn(),
  findByRefreshHash: vi.fn(),
  hashSalesRefreshToken: vi.fn(),
  verifyJWT: vi.fn(),
  scheduleAuditEvent: vi.fn(),
}));

vi.mock('../../../../../services/WeChatService.js', () => ({
  getWeChatOpenid: mocks.getWeChatOpenid,
}));

vi.mock('../../../../../_shared/utils.js', async () => {
  const actual = await vi.importActual('../../../../../_shared/utils.js');
  return {
    ...actual,
    verifyJWT: mocks.verifyJWT,
    MSG: {
      AUTH: {
        EXPIRED: 'AUTH_EXPIRED',
        FORBIDDEN: 'AUTH_FORBIDDEN',
      },
      SALESPERSON: {
        DISABLED: 'SALESPERSON_DISABLED',
        NOT_FOUND: 'SALESPERSON_NOT_FOUND',
        INVALID_PASSWORD: 'INVALID_PASSWORD',
      },
    },
  };
});

vi.mock('../../../middleware/rateLimit.js', () => ({
  loginRateLimitMiddleware: async (_c, next) => next(),
}));

vi.mock('../../../../../repositories/SalespersonRepository.js', () => ({
  SalespersonRepository: vi.fn(() => ({
    recordLogin: mocks.recordLogin,
    findByWechatOpenid: mocks.findByWechatOpenid,
    findByLoginIdentifier: mocks.findByLoginIdentifier,
    verifyAndMigratePassword: mocks.verifyAndMigratePassword,
  })),
}));

vi.mock('../../../../../repositories/SalesSessionRepository.js', () => ({
  SalesSessionRepository: vi.fn(() => ({
    pruneExpired: mocks.pruneExpired,
    revokeById: mocks.revokeById,
    findByRefreshHash: mocks.findByRefreshHash,
  })),
  hashSalesRefreshToken: mocks.hashSalesRefreshToken,
}));

vi.mock('../../../_shared/auth-helpers.js', () => ({
  SALES_REFRESH_COOKIE: 'sales_refresh',
  checkAndRespondLockout: mocks.checkAndRespondLockout,
  handleLoginFailure: mocks.handleLoginFailure,
  clearFailures: mocks.clearFailures,
  issueSalesSession: mocks.issueSalesSession,
  rotateSalesSession: mocks.rotateSalesSession,
  clearSalesSessionCookies: mocks.clearSalesSessionCookies,
  verifySalesTurnstileIfRequired: mocks.verifySalesTurnstileIfRequired,
  getClientIp: mocks.getClientIp,
  getUserAgent: mocks.getUserAgent,
}));

vi.mock('../../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../../_shared/audit-helpers.js');
  return {
    ...actual,
    scheduleAuditEvent: mocks.scheduleAuditEvent,
  };
});

import authApp from '../auth.js';

function createApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.route('/api/sales', authApp);
  return app;
}

describe('sales auth routes (stateful dual-token, tokenless)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkAndRespondLockout.mockResolvedValue(null);
    mocks.verifySalesTurnstileIfRequired.mockResolvedValue(null);
    mocks.handleLoginFailure.mockImplementation(async (c, identifier, message = 'LOGIN_FAILED') =>
      c.json({ success: false, error: message, identifier }, 401)
    );
    mocks.clearFailures.mockResolvedValue(undefined);
    mocks.issueSalesSession.mockResolvedValue({
      accessToken: 'sales-jwt',
      expiresIn: 900,
      session: { id: 'sess-1', familyId: 'fam-1', deviceLabel: 'iPhone · Safari' },
    });
    mocks.rotateSalesSession.mockResolvedValue({
      ok: true,
      salesperson: { id: 'sales-1', name: 'Alice', store: 'S1', phone: '13800000000' },
      session: { id: 'sess-2', familyId: 'fam-1' },
      expiresIn: 900,
    });
    mocks.verifyAndMigratePassword.mockResolvedValue(true);
    mocks.recordLogin.mockResolvedValue(undefined);
    mocks.pruneExpired.mockResolvedValue(0);
    mocks.revokeById.mockResolvedValue(true);
    mocks.findByWechatOpenid.mockResolvedValue(null);
    mocks.findByLoginIdentifier.mockResolvedValue({
      salesperson: {
        id: 'sales-1',
        name: 'Alice',
        store: 'S1',
        phone: '13800000000',
        password_hash: 'legacy-hash',
        is_active: 1,
        token_version: 1,
      },
      ambiguous: false,
    });
  });

  it('logs in via /auth/login without leaking jwt or static accessToken in response JSON', async () => {
    const app = createApp();

    const response = await app.request(
      'http://localhost/api/sales/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'Alice', password: '123456' }),
      },
      { DB: {}, JWT_SECRET: 'secret' }
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toEqual(
      expect.objectContaining({
        id: 'sales-1',
        name: 'Alice',
        sessionId: 'sess-1',
        expiresIn: 900,
      })
    );
    expect(body.data.token).toBeUndefined();
    expect(body.data.accessToken).toBeUndefined();
    expect(mocks.verifyAndMigratePassword).toHaveBeenCalledWith('sales-1', '123456', 'legacy-hash');
    expect(mocks.clearFailures).toHaveBeenCalledWith(expect.anything(), 'Alice');
    expect(mocks.issueSalesSession).toHaveBeenCalled();
    expect(mocks.recordLogin).toHaveBeenCalledWith('sales-1', '127.0.0.1', 'Vitest');
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'sales.auth.login',
        targetId: 'sales-1',
      })
    );
  });

  it('degrades recordLogin failure after session issuance without turning login into 500', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.recordLogin.mockRejectedValueOnce(
      new Error("D1_ERROR: Your account has exceeded D1's free tier daily row write limit.")
    );
    const app = createApp();

    const response = await app.request(
      'http://localhost/api/sales/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'Alice', password: '123456' }),
      },
      { DB: {}, JWT_SECRET: 'secret' }
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.data.sessionId).toBe('sess-1');
    errorSpy.mockRestore();
  });

  it('rejects ambiguous duplicate salesperson names with 400 guidance', async () => {
    mocks.findByLoginIdentifier.mockResolvedValueOnce({ salesperson: null, ambiguous: true });
    const app = createApp();

    const response = await app.request(
      'http://localhost/api/sales/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'DupName', password: '123456' }),
      },
      { DB: {}, JWT_SECRET: 'secret' }
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toContain('手机号');
  });

  it('records failed password logins for unknown users', async () => {
    mocks.findByLoginIdentifier.mockResolvedValueOnce({ salesperson: null, ambiguous: false });
    const app = createApp();

    const response = await app.request(
      'http://localhost/api/sales/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'Missing', password: '123456' }),
      },
      { DB: {}, JWT_SECRET: 'secret' }
    );

    expect(response.status).toBe(401);
    expect(mocks.handleLoginFailure).toHaveBeenCalledWith(expect.anything(), 'Missing');
  });

  it('rotates refresh cookie via POST /auth/refresh and emits critical audit on reuse detection', async () => {
    const app = createApp();

    const okRes = await app.request(
      'http://localhost/api/sales/auth/refresh',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_refresh=raw-refresh-1',
          Origin: 'http://localhost',
        },
      },
      { DB: {}, JWT_SECRET: 'secret' }
    );
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json();
    expect(okBody.data).toEqual(
      expect.objectContaining({ id: 'sales-1', sessionId: 'sess-2', expiresIn: 900 })
    );

    mocks.rotateSalesSession.mockResolvedValueOnce({
      ok: false,
      reason: 'reuse_detected',
      sessionId: 'sess-1',
      familyId: 'fam-1',
      salespersonId: 'sales-1',
    });

    const reuseRes = await app.request(
      'http://localhost/api/sales/auth/refresh',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_refresh=stolen-old-refresh',
          Origin: 'http://localhost',
        },
      },
      { DB: {}, JWT_SECRET: 'secret' }
    );
    expect(reuseRes.status).toBe(401);
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'sales.auth.refresh_reuse_detected',
        severity: 'critical',
        result: 'denied',
      })
    );
  });

  it('revokes session and clears cookies on POST /auth/logout', async () => {
    mocks.verifyJWT.mockResolvedValueOnce({
      id: 'sales-1',
      type: 'salesperson',
      sid: 'sess-1',
      name: 'Alice',
    });
    const app = createApp();

    const res = await app.request(
      'http://localhost/api/sales/auth/logout',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_token=jwt-1; sales_refresh=rf-1',
          Origin: 'http://localhost',
        },
      },
      { DB: {}, JWT_SECRET: 'secret' }
    );

    expect(res.status).toBe(200);
    expect(mocks.revokeById).toHaveBeenCalledWith('sess-1', 'sales-1', 'logout');
    expect(mocks.clearSalesSessionCookies).toHaveBeenCalled();
  });

  it('returns needBind for unbound wechat users and 503 when wechat is disabled', async () => {
    const app = createApp();

    mocks.getWeChatOpenid.mockRejectedValueOnce(new Error('微信登录未配置'));
    const disabled = await app.request(
      'http://localhost/api/sales/wechat-login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'wx-code' }),
      },
      { DB: {}, JWT_SECRET: 'secret' }
    );
    expect(disabled.status).toBe(503);

    mocks.getWeChatOpenid.mockResolvedValueOnce({ openid: 'openid-1' });
    const needBind = await app.request(
      'http://localhost/api/sales/wechat-login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'wx-code' }),
      },
      { DB: {}, JWT_SECRET: 'secret', WECHAT_APPID: 'app', WECHAT_SECRET: 'secret2' }
    );

    expect(needBind.status).toBe(200);
    expect(await needBind.json()).toEqual({
      success: true,
      data: { needBind: true, openid: 'openid-1' },
    });
  });

  it('logs in bound wechat users and audits the action', async () => {
    mocks.findByWechatOpenid.mockResolvedValue({
      id: 'sales-1',
      name: 'Alice',
      store: 'S1',
      phone: '13800000000',
      is_active: 1,
    });
    mocks.getWeChatOpenid.mockResolvedValueOnce({ openid: 'openid-1' });
    const app = createApp();

    const response = await app.request(
      'http://localhost/api/sales/wechat-login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'wx-code' }),
      },
      { DB: {}, JWT_SECRET: 'secret', WECHAT_APPID: 'app', WECHAT_SECRET: 'secret2' }
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toEqual(
      expect.objectContaining({
        token: 'sales-jwt',
        sessionId: 'sess-1',
        user: { id: 'sales-1', name: 'Alice', store: 'S1', phone: '13800000000' },
      })
    );
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'sales.auth.wechat_login' })
    );
  });

  it('retires legacy /:token/auth endpoint with 404', async () => {
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/legacy-static-token/auth',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'good' }),
      },
      { DB: {}, JWT_SECRET: 'secret' }
    );
    expect(res.status).toBe(404);
  });
});
