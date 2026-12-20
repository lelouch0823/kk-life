import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  authenticateSalesperson: vi.fn(),
}));

vi.mock('../../../../api/utils/salesperson-auth.js', () => ({
  authenticateSalesperson: mocks.authenticateSalesperson,
}));

import {
  ensureSalespersonAnchorForUnifiedUser,
  salesAuthMiddleware,
  salesOriginGuardMiddleware,
} from '../sales-auth.js';
import { MSG } from '../../../../_shared/utils.js';

const createApp = () => {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, scope: 'downstream', error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.use('/api/sales/*', salesOriginGuardMiddleware, salesAuthMiddleware);
  app.get('/api/sales/ping', (c) => {
    const salesperson = c.get('salesperson');
    return c.json({
      success: true,
      salespersonId: salesperson?.id || null,
      sessionId: salesperson?.sessionId || null,
    });
  });
  app.post('/api/sales/mutate', (c) => {
    const salesperson = c.get('salesperson');
    return c.json({ success: true, salespersonId: salesperson?.id || null });
  });
  app.get('/api/sales/crash', () => {
    throw new Error('downstream boom');
  });
  return app;
};

describe('salesAuthMiddleware & salesOriginGuardMiddleware', () => {
  let errorSpy;

  beforeEach(() => {
    vi.clearAllMocks();
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.authenticateSalesperson.mockResolvedValue({
      id: 'sp-1',
      name: 'Alice',
      sessionId: 'sess-1',
      is_active: 1,
    });
  });

  afterEach(() => {
    errorSpy?.mockRestore();
  });

  it('accepts valid cookie JWT on tokenless sales routes', async () => {
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/ping',
      {
        headers: { Cookie: 'sales_token=jwt-cookie' },
      },
      { DB: { prepare: vi.fn() } }
    );

    expect(res.status).toBe(200);
    expect(mocks.authenticateSalesperson).toHaveBeenCalledWith(
      expect.any(Request),
      expect.any(Object)
    );
    expect(await res.json()).toEqual(
      expect.objectContaining({ success: true, salespersonId: 'sp-1', sessionId: 'sess-1' })
    );
  });

  it('accepts valid bearer JWT on tokenless sales routes', async () => {
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/ping',
      {
        headers: { Authorization: 'Bearer jwt-bearer' },
      },
      { DB: { prepare: vi.fn() } }
    );

    expect(res.status).toBe(200);
    expect(mocks.authenticateSalesperson).toHaveBeenCalledWith(
      expect.any(Request),
      expect.any(Object)
    );
  });

  it('rejects disabled salesperson with 403', async () => {
    mocks.authenticateSalesperson.mockRejectedValue(new Error(MSG.SALESPERSON.DISABLED));

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/ping',
      {},
      { DB: { prepare: vi.fn() } }
    );
    const payload = await res.json();

    expect(res.status).toBe(403);
    expect(payload).toEqual(
      expect.objectContaining({ success: false, error: MSG.SALESPERSON.DISABLED })
    );
  });

  it('rejects missing salesperson account with 401', async () => {
    mocks.authenticateSalesperson.mockRejectedValue(new Error(MSG.SALESPERSON.NOT_FOUND));

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/ping',
      {},
      { DB: { prepare: vi.fn() } }
    );
    const payload = await res.json();

    expect(res.status).toBe(401);
    expect(payload).toEqual(
      expect.objectContaining({ success: false, error: MSG.SALESPERSON.NOT_FOUND })
    );
  });

  it('blocks cross-site cookie mutations via salesOriginGuardMiddleware', async () => {
    const app = createApp();
    const crossSiteRes = await app.request(
      'http://localhost/api/sales/mutate',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_token=jwt-cookie',
          'Sec-Fetch-Site': 'cross-site',
          Origin: 'https://evil.example',
        },
      },
      { DB: { prepare: vi.fn() } }
    );
    expect(crossSiteRes.status).toBe(403);

    const foreignOriginRes = await app.request(
      'http://localhost/api/sales/mutate',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_token=jwt-cookie',
          Origin: 'https://evil.example',
        },
      },
      { DB: { prepare: vi.fn() } }
    );
    expect(foreignOriginRes.status).toBe(403);

    const sameOriginRes = await app.request(
      'http://localhost/api/sales/mutate',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_token=jwt-cookie',
          Origin: 'http://localhost',
          'Sec-Fetch-Site': 'same-origin',
        },
      },
      { DB: { prepare: vi.fn() } }
    );
    expect(sameOriginRes.status).toBe(200);

    // 本地 Vite dev proxy（localhost:3000 -> 127.0.0.1:8080）非生产回环配对放行
    const localProxyRes = await app.request(
      'http://127.0.0.1:8080/api/sales/mutate',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_token=jwt-cookie',
          Origin: 'http://localhost:3000',
          'Sec-Fetch-Site': 'same-origin',
        },
      },
      { DB: { prepare: vi.fn() } }
    );
    expect(localProxyRes.status).toBe(200);

    // 显式 development 环境下，局域网设备经 Vite 代理（192.168.x.x:3000 -> 127.0.0.1:8080）放行
    const lanDevProxyRes = await app.request(
      'http://127.0.0.1:8080/api/sales/mutate',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_token=jwt-cookie',
          Origin: 'http://192.168.50.201:3000',
          'Sec-Fetch-Site': 'same-origin',
        },
      },
      { DB: { prepare: vi.fn() }, ENVIRONMENT: 'development' }
    );
    expect(lanDevProxyRes.status).toBe(200);

    // 非 development 环境（含 preview / 未设置 / production）下局域网异源一律 403
    const previewLanRes = await app.request(
      'http://127.0.0.1:8080/api/sales/mutate',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_token=jwt-cookie',
          Origin: 'http://192.168.50.201:3000',
          'Sec-Fetch-Site': 'same-origin',
        },
      },
      { DB: { prepare: vi.fn() }, ENVIRONMENT: 'preview' }
    );
    expect(previewLanRes.status).toBe(403);

    // development 环境下外部非局域网域名依然 403
    const devExternalOriginRes = await app.request(
      'http://127.0.0.1:8080/api/sales/mutate',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_token=jwt-cookie',
          Origin: 'https://evil.example',
          'Sec-Fetch-Site': 'same-origin',
        },
      },
      { DB: { prepare: vi.fn() }, ENVIRONMENT: 'development' }
    );
    expect(devExternalOriginRes.status).toBe(403);

    // 生产环境下即便是回环 origin 访问不同域名/或生产标志开启也一律拦截
    const prodCrossRes = await app.request(
      'https://app.kk-life.example/api/sales/mutate',
      {
        method: 'POST',
        headers: {
          Cookie: 'sales_token=jwt-cookie',
          Origin: 'http://localhost:3000',
        },
      },
      { DB: { prepare: vi.fn() }, ENVIRONMENT: 'production' }
    );
    expect(prodCrossRes.status).toBe(403);
  });

  it('does not swallow downstream route errors after auth passes', async () => {
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/crash',
      {},
      { DB: { prepare: vi.fn() } }
    );
    const payload = await res.json();

    expect(res.status).toBe(500);
    expect(payload).toEqual(
      expect.objectContaining({
        success: false,
        scope: 'downstream',
        error: 'downstream boom',
      })
    );
  });

  it('returns generic 500 for unexpected auth errors without leaking internals', async () => {
    mocks.authenticateSalesperson.mockRejectedValue(
      new Error('DB_CONN_TIMEOUT: secret-internal-detail')
    );

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/sales/ping',
      {},
      { DB: { prepare: vi.fn() } }
    );
    const payload = await res.json();

    expect(res.status).toBe(500);
    expect(payload).toEqual(
      expect.objectContaining({ success: false, error: MSG.COMMON.OP_FAILED })
    );
    expect(payload.error).not.toContain('secret-internal-detail');
  });

  it('never falls back to sales_token cookie when X-API-Key is present or authSource is api_key (CORE-05 CSRF bypass prevention)', async () => {
    const app = createApp();

    // 1. 独立挂载场景：伪造 X-API-Key 绕过 CSRF 中间件时，严禁回退消费受害者 sales_token Cookie
    const forgedKeyRes = await app.request(
      'http://localhost/api/sales/mutate',
      {
        method: 'POST',
        headers: {
          'X-API-Key': 'forged-api-key',
          Cookie: 'sales_token=victim-jwt-cookie',
          Origin: 'https://evil.example',
          'Sec-Fetch-Site': 'cross-site',
        },
      },
      { DB: { prepare: vi.fn() } }
    );
    expect(forgedKeyRes.status).toBe(401);
    expect(mocks.authenticateSalesperson).not.toHaveBeenCalled();

    // 2. 前置 authMiddleware 已解析为 api_key 主体时，拒绝落入 Cookie 认证并返回 403
    const upstreamApp = new Hono();
    upstreamApp.use('/api/sales/*', async (c, next) => {
      c.set('user', { id: 'ak-1', name: 'Integration Key', type: 'api_key', permissions: ['portal:sales'] });
      c.set('authSource', 'api_key');
      await next();
    });
    upstreamApp.use('/api/sales/*', salesAuthMiddleware);
    upstreamApp.post('/api/sales/mutate', (c) =>
      c.json({ success: true, salespersonId: c.get('salesperson')?.id })
    );

    const apiKeyRes = await upstreamApp.request(
      'http://localhost/api/sales/mutate',
      {
        method: 'POST',
        headers: {
          'X-API-Key': 'valid-sales-api-key',
          Cookie: 'sales_token=victim-jwt-cookie',
        },
      },
      { DB: { prepare: vi.fn() } }
    );
    expect(apiKeyRes.status).toBe(403);
    expect(mocks.authenticateSalesperson).not.toHaveBeenCalled();
  });

  it('prevents cross-account salesperson anchor collision when id matches another user_id', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY);
      CREATE TABLE salespersons (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        store TEXT,
        phone TEXT,
        access_token TEXT NOT NULL UNIQUE,
        password_hash TEXT,
        plain_password TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        token_version INTEGER DEFAULT 1,
        user_id TEXT UNIQUE,
        store_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO users (id) VALUES ('user-victim'), ('user-overlap'), ('user-migrated');
      -- 历史记录：id 为 'user-overlap'，但已显式归属给 'user-victim'
      INSERT INTO salespersons (id, name, store, phone, access_token, password_hash, is_active, token_version, user_id, store_id, created_at, updated_at)
        VALUES ('user-overlap', 'Victim Sales', 'Store A', '13800000001', 'tok-v', 'hash', 1, 2, 'user-victim', 'st-a', 1, 1);
      -- user-migrated 拥有不同主键的历史锚点 sp-legacy-99
      INSERT INTO salespersons (id, name, store, phone, access_token, password_hash, is_active, token_version, user_id, store_id, created_at, updated_at)
        VALUES ('sp-legacy-99', 'Migrated Sales', 'Store B', '13800000002', 'tok-m', 'hash', 1, 3, 'user-migrated', 'st-b', 1, 1);
    `);

    const makeStmt = (sql, args = []) => ({
      bind: (...nextArgs) => makeStmt(sql, nextArgs),
      first: async () => sqlite.prepare(sql).get(...args) ?? null,
      run: async () => {
        const info = sqlite.prepare(sql).run(...args);
        return { success: true, meta: { changes: Number(info.changes || 0) } };
      },
    });
    const db = { prepare: (sql) => makeStmt(sql) };

    // user-migrated 精确命中显式绑定的 sp-legacy-99
    const migratedAnchor = await ensureSalespersonAnchorForUnifiedUser(db, {
      id: 'user-migrated',
      name: 'Migrated Sales',
    });
    expect(migratedAnchor.id).toBe('sp-legacy-99');

    // user-overlap 绝不能误中归属给 user-victim 的行（即便该行 id === 'user-overlap'）
    const overlapAnchor = await ensureSalespersonAnchorForUnifiedUser(db, {
      id: 'user-overlap',
      name: 'Overlap User',
      store: 'Store New',
      phone: '13900000099',
    });
    expect(overlapAnchor.name).toBe('Overlap User');
    expect(overlapAnchor.store).toBe('Store New');
    // 原属于 user-victim 的锚点保持原样未被篡改
    const victimRow = sqlite
      .prepare('SELECT user_id, name FROM salespersons WHERE id = ?')
      .get('user-overlap');
    expect(victimRow).toEqual({ user_id: 'user-victim', name: 'Victim Sales' });

    sqlite.close();
  });
});
