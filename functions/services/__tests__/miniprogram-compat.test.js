import { describe, expect, it, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { csrfOriginGuardMiddleware } from '../../lib/hono/middleware/csrf.js';
import { generateScopedAccessToken, verifyScopedAccessToken } from '../../api/utils/auth.js';
import profileApp from '../../lib/hono/routes/sales/profile.js';
import ordersApp from '../../lib/hono/routes/sales/orders.js';
import v1AuthApp from '../../lib/hono/routes/v1/auth.js';
import { OrderRepository } from '../../repositories/OrderRepository.js';
import { SalesOrderApplicationService } from '../SalesOrderApplicationService.js';
import { AuthSessionService } from '../AuthSessionService.js';
import { MemberService } from '../MemberService.js';
import { UserSessionRepository } from '../../repositories/UserSessionRepository.js';
import { handleFileDeliveryRequest } from '../FileDeliveryService.js';

const TEST_SECRET = 'miniprogram-compat-unit-test-secret-0123456789';

function createStubDb(overrides = {}) {
  return {
    prepare: (sql) => ({
      bind: (...args) => ({
        run: async () => (overrides.run ? overrides.run(sql, args) : { success: true }),
        first: async () => (overrides.first ? overrides.first(sql, args) : null),
        all: async () => (overrides.all ? overrides.all(sql, args) : { results: [] }),
      }),
      all: async () => ({ results: [] }),
    }),
    batch: async () => [],
  };
}

describe('miniprogram backend compatibility', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('csrfOriginGuardMiddleware WeChat Mini Program Referer policy', () => {
    function createCsrfApp() {
      const app = new Hono();
      app.use('/api/*', csrfOriginGuardMiddleware);
      app.post('/api/v1/auth/login', (c) => c.json({ success: true }));
      return app;
    }

    it('allows WeChat Mini Program Referer matching WECHAT_APPID in production', async () => {
      const app = createCsrfApp();
      const res = await app.request(
        'https://index.kaylaart.com/api/v1/auth/login',
        {
          method: 'POST',
          headers: {
            Referer: 'https://servicewechat.com/wxc6042576446db9bc/devtools/page-frame.html',
          },
        },
        {
          ENVIRONMENT: 'production',
          WECHAT_APPID: 'wxc6042576446db9bc',
          CORS_ORIGINS: 'https://index.kaylaart.com',
        }
      );

      expect(res.status).toBe(200);
    });

    it('rejects servicewechat.com Referer with mismatched AppID', async () => {
      const app = createCsrfApp();
      const res = await app.request(
        'https://index.kaylaart.com/api/v1/auth/login',
        {
          method: 'POST',
          headers: {
            Referer: 'https://servicewechat.com/wx9999999999999999/1/page-frame.html',
          },
        },
        {
          ENVIRONMENT: 'production',
          WECHAT_APPID: 'wxc6042576446db9bc',
          CORS_ORIGINS: 'https://index.kaylaart.com',
        }
      );

      expect(res.status).toBe(403);
    });

    it('rejects servicewechat.com Referer when Origin header is present (browser cross-site)', async () => {
      const app = createCsrfApp();
      const res = await app.request(
        'https://index.kaylaart.com/api/v1/auth/login',
        {
          method: 'POST',
          headers: {
            Origin: 'https://evil.example',
            Referer: 'https://servicewechat.com/wxc6042576446db9bc/1/page-frame.html',
          },
        },
        {
          ENVIRONMENT: 'production',
          WECHAT_APPID: 'wxc6042576446db9bc',
          CORS_ORIGINS: 'https://index.kaylaart.com',
        }
      );

      expect(res.status).toBe(403);
    });

    it('fails closed in production when WECHAT_APPID is unset', async () => {
      const app = createCsrfApp();
      const res = await app.request(
        'https://index.kaylaart.com/api/v1/auth/login',
        {
          method: 'POST',
          headers: {
            Referer: 'https://servicewechat.com/wxc6042576446db9bc/1/page-frame.html',
          },
        },
        {
          ENVIRONMENT: 'production',
          CORS_ORIGINS: 'https://index.kaylaart.com',
        }
      );

      expect(res.status).toBe(403);
    });
  });

  describe('v1/auth miniprogram dual-token lifecycle', () => {
    const sampleUser = {
      id: 'u-sales-1',
      username: 'sales01',
      name: '顾问甲',
      role: 'sales',
      roles: ['sales'],
      assignments: [{ role: 'sales', scope_type: 'store', scope_id: 'store-1' }],
      permissions: ['portal:sales'],
      capabilities: { canAccessAdmin: false, canAccessSales: true },
      salesStores: [{ id: 'store-1', name: '上海旗舰店', code: 'SH01' }],
      defaultHome: '/sales',
      mustChangePassword: false,
      type: 'user',
    };

    it('returns accessToken and refreshToken on POST /login only for miniprogram clientSurface', async () => {
      vi.spyOn(AuthSessionService.prototype, 'authenticateByPassword').mockResolvedValue(sampleUser);
      vi.spyOn(AuthSessionService.prototype, 'issueSession').mockResolvedValue({
        user: sampleUser,
        session: { id: 'sess-mp-1' },
        accessToken: 'mp-access-token',
        refreshToken: 'mp-refresh-token-12345',
        expiresIn: 900,
      });
      vi.spyOn(AuthSessionService.prototype, 'recordLoginBestEffort').mockResolvedValue(undefined);

      const app = new Hono();
      app.route('/api/v1/auth', v1AuthApp);
      const env = { DB: createStubDb(), JWT_SECRET: TEST_SECRET };

      const mpRes = await app.request(
        'http://localhost/api/v1/auth/login',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Client-Surface': 'miniprogram',
          },
          body: JSON.stringify({ username: 'sales01', password: 'secret', clientSurface: 'miniprogram' }),
        },
        env
      );
      expect(mpRes.status).toBe(200);
      const mpBody = await mpRes.json();
      expect(mpBody.data.accessToken).toBe('mp-access-token');
      expect(mpBody.data.refreshToken).toBe('mp-refresh-token-12345');

      const webRes = await app.request(
        'http://localhost/api/v1/auth/login',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'sales01', password: 'secret' }),
        },
        env
      );
      expect(webRes.status).toBe(200);
      const webBody = await webRes.json();
      expect(webBody.data.accessToken).toBeUndefined();
      expect(webBody.data.refreshToken).toBeUndefined();
    });

    it('returns rotated accessToken and refreshToken on POST /refresh for miniprogram', async () => {
      vi.spyOn(AuthSessionService.prototype, 'rotateSession').mockResolvedValue({
        ok: true,
        user: sampleUser,
        session: { id: 'sess-mp-2' },
        accessToken: 'mp-access-token-2',
        refreshToken: 'mp-refresh-token-2',
        expiresIn: 900,
      });

      const app = new Hono();
      app.route('/api/v1/auth', v1AuthApp);
      const env = { DB: createStubDb(), JWT_SECRET: TEST_SECRET };

      const res = await app.request(
        'http://localhost/api/v1/auth/refresh',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Client-Surface': 'miniprogram',
          },
          body: JSON.stringify({
            refreshToken: 'old-refresh-token-12345',
            clientSurface: 'miniprogram',
          }),
        },
        env
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.accessToken).toBe('mp-access-token-2');
      expect(body.data.refreshToken).toBe('mp-refresh-token-2');
    });

    it('returns refreshed accessToken on POST /change-password for miniprogram', async () => {
      vi.spyOn(MemberService.prototype, 'changeOwnPassword').mockResolvedValue({ tokenVersion: 2 });
      vi.spyOn(AuthSessionService.prototype, 'signAccessJwt').mockResolvedValue('fresh-non-mcp-jwt');

      const app = new Hono();
      app.use('/api/v1/auth/*', async (c, next) => {
        c.set('user', { ...sampleUser, sessionId: 'sess-mp-1' });
        await next();
      });
      app.route('/api/v1/auth', v1AuthApp);

      const res = await app.request(
        'http://localhost/api/v1/auth/change-password',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Client-Surface': 'miniprogram',
          },
          body: JSON.stringify({
            currentPassword: 'old-password',
            newPassword: 'new-password-123',
            clientSurface: 'miniprogram',
          }),
        },
        { DB: createStubDb(), JWT_SECRET: TEST_SECRET }
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data?.accessToken).toBe('fresh-non-mcp-jwt');
    });

    it('revokes session via body refreshToken on POST /logout when access token is absent', async () => {
      const findSpy = vi
        .spyOn(UserSessionRepository.prototype, 'findByRefreshHash')
        .mockResolvedValue({ id: 'sess-mp-9', user_id: 'u-sales-1' });
      const revokeSpy = vi
        .spyOn(UserSessionRepository.prototype, 'revokeById')
        .mockResolvedValue(true);

      const app = new Hono();
      app.route('/api/v1/auth', v1AuthApp);

      const res = await app.request(
        'http://localhost/api/v1/auth/logout',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: 'expired-session-refresh-token-999' }),
        },
        { DB: createStubDb(), JWT_SECRET: TEST_SECRET }
      );
      expect(res.status).toBe(200);
      expect(findSpy).toHaveBeenCalled();
      expect(revokeSpy).toHaveBeenCalledWith('sess-mp-9', 'u-sales-1', 'user_logout');
    });
  });

  describe('GET /api/sales/auth/media-token & FileDeliveryService', () => {
    it('issues a scoped sales_file_access token bound to current unified user session', async () => {
      const app = new Hono();
      app.use('/api/sales/*', async (c, next) => {
        c.set('salesperson', {
          id: 'sp-anchor-1',
          userId: 'user-1',
          name: 'Advisor A',
          isUnifiedUser: true,
          sessionId: 'sess-1',
          token_version: 3,
        });
        await next();
      });
      app.route('/api/sales', profileApp);

      const env = { JWT_SECRET: TEST_SECRET };
      const res = await app.request('http://localhost/api/sales/auth/media-token', {}, env);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data.token).toBeTruthy();
      expect(body.data.expiresIn).toBe(600);

      const decoded = await verifyScopedAccessToken(body.data.token, env, 'sales_file_access');
      expect(decoded).toMatchObject({
        type: 'sales_file_access',
        principalType: 'user',
        sub: 'user-1',
        spId: 'sp-anchor-1',
        sid: 'sess-1',
        tv: 3,
      });
    });

    it('rejects sales_file_access token when file does not exist (no 404 oracle)', async () => {
      const env = {
        JWT_SECRET: TEST_SECRET,
        DB: createStubDb({ first: () => null }),
      };
      const mediaToken = await generateScopedAccessToken(
        { type: 'sales_file_access', principalType: 'user', sub: 'u1', sid: 's1', tv: 1 },
        env,
        600
      );

      const req = new Request(`https://index.kaylaart.com/file/missing-key?access=${mediaToken}`);
      const res = await handleFileDeliveryRequest({
        request: req,
        env,
        params: { id: 'missing-key' },
      });
      expect(res.status).toBe(401);
    });
  });

  describe('sales order POST /:id/read and PUT /:id aliases', () => {
    it('accepts POST /:id/read and PUT /:id for WeChat wx.request compatibility', async () => {
      vi.spyOn(OrderRepository.prototype, 'findByIdAndSalesperson').mockResolvedValue({
        id: 'ord-1',
        orderNo: 'ORD-001',
        status: 'pending',
      });
      vi.spyOn(OrderRepository.prototype, 'markAsRead').mockResolvedValue(undefined);
      vi.spyOn(SalesOrderApplicationService.prototype, 'updateSalesOrder').mockResolvedValue({
        hasMutations: false,
        reason: '修正备注',
        productId: null,
        variantId: null,
      });

      const app = new Hono();
      app.use('/api/sales/orders/*', async (c, next) => {
        c.set('salesperson', { id: 'sp-1', name: 'Advisor A' });
        await next();
      });
      app.route('/api/sales/orders', ordersApp);

      const stubDb = createStubDb();

      const readRes = await app.request(
        'http://localhost/api/sales/orders/ord-1/read',
        { method: 'POST' },
        { DB: stubDb }
      );
      expect(readRes.status).toBe(200);

      const putRes = await app.request(
        'http://localhost/api/sales/orders/ord-1',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            reason: '修正备注',
            updates: { remark: '加急' },
          }),
        },
        { DB: stubDb }
      );
      expect(putRes.status).toBe(200);
    });
  });
});
