import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  generateJWT: vi.fn(),
  verifyJWT: vi.fn(),
  extractAdminAuthToken: vi.fn(),
  isAdminUserContext: vi.fn(),
  verifyTurnstile: vi.fn(),
  checkAndRespondLockout: vi.fn(),
  handleLoginFailure: vi.fn(),
  clearFailures: vi.fn(),
  authenticateAdminUser: vi.fn(),
  scheduleAuditEvent: vi.fn(),
}));

vi.mock('../../../../../_shared/utils.js', () => ({
  generateJWT: mocks.generateJWT,
  verifyJWT: mocks.verifyJWT,
  extractAdminAuthToken: mocks.extractAdminAuthToken,
  isAdminUserContext: mocks.isAdminUserContext,
  ADMIN_AUTH_COOKIE: 'ADMIN_AUTH',
  verifyTurnstile: mocks.verifyTurnstile,
  MSG: {
    AUTH: {
      VERIFY_FAILED: 'VERIFY_FAILED',
      VERIFY_ERROR: 'VERIFY_ERROR',
      UNCONFIGURED: 'UNCONFIGURED',
      REQUIRED: 'REQUIRED',
    },
    USER: {
      NAME_REQUIRED: 'NAME_REQUIRED',
      PASSWORD_REQUIRED: 'PASSWORD_REQUIRED',
      INVALID_CHARS: 'INVALID_CHARS',
    },
  },
}));

vi.mock('../../../middleware/rateLimit.js', () => ({
  loginRateLimitMiddleware: async (_c, next) => next(),
  refreshRateLimitMiddleware: async (_c, next) => next(),
}));

vi.mock('../../../_shared/auth-helpers.js', async () => {
  const actual = await vi.importActual('../../../_shared/auth-helpers.js');
  return {
    ...actual,
    checkAndRespondLockout: mocks.checkAndRespondLockout,
    handleLoginFailure: mocks.handleLoginFailure,
    clearFailures: mocks.clearFailures,
    authenticateAdminUser: mocks.authenticateAdminUser,
  };
});

vi.mock('../../../_shared/audit-helpers.js', () => ({
  scheduleAuditEvent: mocks.scheduleAuditEvent,
}));

import authApp from '../auth.js';

function createApp() {
  const app = new Hono();
  app.route('/api/v1/auth', authApp);
  return app;
}

describe('v1 auth login Turnstile configuration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkAndRespondLockout.mockResolvedValue(null);
    mocks.authenticateAdminUser.mockResolvedValue({
      id: 'admin',
      name: 'Administrator',
      type: 'admin',
      role: 'admin',
      permissions: ['admin:full'],
    });
    mocks.generateJWT.mockResolvedValue('jwt-token');
    mocks.verifyTurnstile.mockResolvedValue(true);
  });

  it('fails closed in production when Turnstile secret is missing before checking credentials', async () => {
    const app = createApp();

    const response = await app.request(
      'https://example.com/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'admin',
          password: 'correct-password',
          turnstileToken: 'client-token',
        }),
      },
      {
        ENVIRONMENT: 'production',
        BASIC_USER: 'admin',
        BASIC_PASS: 'correct-password',
        JWT_SECRET: 'secret',
        DB: {},
      }
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'VERIFY_ERROR',
    });
    expect(mocks.authenticateAdminUser).not.toHaveBeenCalled();
    expect(mocks.generateJWT).not.toHaveBeenCalled();
    expect(mocks.verifyTurnstile).not.toHaveBeenCalled();
  });

  it('enforces Turnstile on POST /api/v1/auth/token in production and when secret is configured', async () => {
    const app = createApp();

    const prodMissing = await app.request(
      'https://example.com/api/v1/auth/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'correct-password' }),
      },
      { ENVIRONMENT: 'production', JWT_SECRET: 'secret', DB: {} }
    );
    expect(prodMissing.status).toBe(503);
    expect(mocks.authenticateAdminUser).not.toHaveBeenCalled();

    const missingClientToken = await app.request(
      'https://example.com/api/v1/auth/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'correct-password' }),
      },
      { TURNSTILE_SECRET_KEY: 'ts-secret', JWT_SECRET: 'secret', DB: {} }
    );
    expect(missingClientToken.status).toBe(400);
    expect(mocks.authenticateAdminUser).not.toHaveBeenCalled();

    const okWithTurnstile = await app.request(
      'https://example.com/api/v1/auth/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'admin',
          password: 'correct-password',
          turnstileToken: 'valid-ts',
        }),
      },
      { TURNSTILE_SECRET_KEY: 'ts-secret', JWT_SECRET: 'secret', DB: {} }
    );
    expect(okWithTurnstile.status).toBe(200);
    expect(mocks.verifyTurnstile).toHaveBeenCalledWith('valid-ts', 'ts-secret', expect.any(Object));
  });

  it('skips Turnstile verification in production when TURNSTILE_ENABLED is explicitly false', async () => {
    const app = createApp();

    const response = await app.request(
      'https://example.com/api/v1/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'admin',
          password: 'correct-password',
          turnstileToken: '',
        }),
      },
      {
        ENVIRONMENT: 'production',
        TURNSTILE_ENABLED: 'false',
        TURNSTILE_SECRET_KEY: 'ts-secret',
        BASIC_USER: 'admin',
        BASIC_PASS: 'correct-password',
        JWT_SECRET: 'prod-jwt-secret-value-at-least-32-chars',
        DB: {},
      }
    );

    expect(response.status).toBe(200);
    expect(mocks.verifyTurnstile).not.toHaveBeenCalled();
    expect(mocks.authenticateAdminUser).toHaveBeenCalledTimes(1);
  });

  it('parses user from ADMIN_AUTH cookie before clearing it on POST /logout and records logout audit', async () => {
    mocks.extractAdminAuthToken.mockReturnValue('valid-admin-jwt');
    mocks.verifyJWT.mockResolvedValue({
      id: 'admin-1',
      name: 'Administrator',
      type: 'admin',
      role: 'admin',
    });
    mocks.isAdminUserContext.mockReturnValue(true);

    const app = createApp();
    const res = await app.request(
      'https://example.com/api/v1/auth/logout',
      {
        method: 'POST',
        headers: { Cookie: 'ADMIN_AUTH=valid-admin-jwt' },
      },
      { JWT_SECRET: 'secret', DB: {} }
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Set-Cookie')).toContain('Max-Age=0');
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'admin.auth.logout',
        targetId: 'admin-1',
        target_label: 'Administrator',
      })
    );
  });
});
