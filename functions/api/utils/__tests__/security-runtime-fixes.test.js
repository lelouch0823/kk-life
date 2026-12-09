import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

import { checkFtsTable, clearFtsCache } from '../fts.js';
import { JWT_EXPIRY_SECONDS } from '../constants.js';
import { getRequestAuditContext } from '../../../lib/hono/_shared/audit-helpers.js';
import { app as mainHonoApp } from '../../../lib/hono/app.js';
import apiDocsApp from '../../../lib/hono/routes/v1/api-docs.js';
import {
  __resetTurnstileRateLimitForTest,
  onRequestPost as turnstilePost,
} from '../../turnstile/verify.js';
import * as cacheMiddlewareModule from '../../../lib/hono/middleware/cache.js';
import {
  rateLimitMiddleware,
  _resetMemoryCountersForTest,
} from '../../../lib/hono/middleware/rateLimit.js';

describe('backend security & runtime regression suite', () => {
  beforeEach(() => {
    clearFtsCache();
    __resetTurnstileRateLimitForTest();
    _resetMemoryCountersForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('does not cache transient D1 errors as false in checkFtsTable and expires false results after TTL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-18T00:00:00.000Z'));

    const firstMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('D1 transient timeout'))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ name: 'products_fts' });
    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({ first: firstMock })),
      })),
    };

    // 1. 瞬态异常返回 false，但不缓存
    await expect(checkFtsTable(db, 'products_fts')).resolves.toBe(false);
    // 2. 紧接下一次调用会重新查 D1，收到合法 null（缓存 30s）
    await expect(checkFtsTable(db, 'products_fts')).resolves.toBe(false);
    expect(firstMock).toHaveBeenCalledTimes(2);
    // 3. TTL 内命中缓存，不重复查 D1
    vi.advanceTimersByTime(10_000);
    await expect(checkFtsTable(db, 'products_fts')).resolves.toBe(false);
    expect(firstMock).toHaveBeenCalledTimes(2);
    // 4. 超过 30s TTL 后重新查询并发现新建的 FTS 表
    vi.advanceTimersByTime(25_000);
    await expect(checkFtsTable(db, 'products_fts')).resolves.toBe(true);
    expect(firstMock).toHaveBeenCalledTimes(3);
  });

  it('sets JWT_EXPIRY_SECONDS to exactly 7 days (604800 seconds)', () => {
    expect(JWT_EXPIRY_SECONDS).toBe(7 * 24 * 60 * 60);
    expect(JWT_EXPIRY_SECONDS).toBe(604800);
  });

  it('infers source_app=sales-web for salesperson actor type in audit context', () => {
    const mockContext = {
      get: (key) =>
        key === 'user' ? { id: 'sp-1', name: 'Alice', type: 'salesperson' } : null,
      req: {
        header: () => null,
      },
    };
    const ctx = getRequestAuditContext(mockContext);
    expect(ctx.source_app).toBe('sales-web');
    expect(ctx.actor_type).toBe('salesperson');
  });

  it('includes Idempotency-Key in global CORS Access-Control-Allow-Headers', async () => {
    const res = await mainHonoApp.request(
      'http://localhost/api/v1/health',
      {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://app.example.com',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'Content-Type, Idempotency-Key',
        },
      },
      { ENVIRONMENT: 'development' }
    );
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('Idempotency-Key');
  });

  it('pins Swagger UI version with SRI hashes and disables public api-docs in production by default', async () => {
    const app = new Hono();
    app.route('/api/v1/api-docs', apiDocsApp);

    const devRes = await app.request('http://localhost/api/v1/api-docs', {}, { ENVIRONMENT: 'development' });
    expect(devRes.status).toBe(200);
    const html = await devRes.text();
    expect(html).toContain('swagger-ui-dist@5.17.14/swagger-ui.css');
    expect(html).toContain('swagger-ui-dist@5.17.14/swagger-ui-bundle.js');
    expect(html).toContain('integrity="sha384-');
    expect(html).toContain('crossorigin="anonymous"');

    const prodRes = await app.request(
      'https://example.com/api/v1/api-docs',
      {},
      { ENVIRONMENT: 'production' }
    );
    expect(prodRes.status).toBe(404);

    const prodSpecRes = await app.request(
      'https://example.com/api/v1/api-docs/openapi.json',
      {},
      { ENVIRONMENT: 'production' }
    );
    expect(prodSpecRes.status).toBe(404);
  });

  it('enforces KV expirationTtl >= 60s on Turnstile rate limit even for short windows', async () => {
    const kvPut = vi.fn(async () => undefined);
    const kvGet = vi.fn(async () => null);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: true }))));

    const res = await turnstilePost({
      request: new Request('https://example.com/api/turnstile/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.7' },
        body: JSON.stringify({ token: 'tok-1' }),
      }),
      env: {
        ENVIRONMENT: 'production',
        TURNSTILE_SECRET_KEY: 'secret',
        TURNSTILE_RATE_LIMIT_WINDOW_MS: '5000',
        KV: { get: kvGet, put: kvPut },
      },
    });

    expect(res.status).toBe(200);
    expect(kvPut).toHaveBeenCalledWith(
      expect.stringContaining('turnstile:rl:198.51.100.7:'),
      '1',
      { expirationTtl: 60 }
    );
  });

  it('removes dead conditionalCache export and guards waitUntil when executionCtx getter throws', async () => {
    expect(cacheMiddlewareModule.conditionalCache).toBeUndefined();

    globalThis.caches = {
      default: {
        match: vi.fn(async () => null),
        put: vi.fn(async () => undefined),
      },
    };
    const app = new Hono();
    app.get('/ping', cacheMiddlewareModule.withCache(30), (c) => c.json({ ok: true }));

    // 不传 ExecutionContext 时 Hono 的 c.executionCtx getter 会抛错；修复后不得影响正常 200 响应
    const cacheRes = await app.request('http://localhost/ping', {}, {});
    expect(cacheRes.status).toBe(200);

    const rlContext = {
      env: {
        RATE_LIMIT_KV: {
          get: vi.fn(async () => '0'),
          put: vi.fn(async () => undefined),
        },
      },
      req: {
        url: 'https://example.com/api/manage/orders',
        header: () => '198.51.100.9',
      },
      get executionCtx() {
        throw new Error('No ExecutionContext');
      },
      json: vi.fn(),
      header: vi.fn(),
    };
    const next = vi.fn(async () => undefined);
    await expect(rateLimitMiddleware(rlContext, next)).resolves.toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });
});
