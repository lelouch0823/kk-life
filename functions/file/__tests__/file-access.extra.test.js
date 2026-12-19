import { beforeEach, describe, expect, it, vi } from 'vitest';

const authMocks = vi.hoisted(() => ({
  extractAdminAuthToken: vi.fn(),
  extractRequestToken: vi.fn(),
  isAdminUserContext: vi.fn(),
  verifyJWT: vi.fn(),
  verifyScopedAccessToken: vi.fn(),
}));

const authzMocks = vi.hoisted(() => ({
  evaluateActionPermission: vi.fn(),
}));

vi.mock('../../api/utils/auth.js', async () => {
  const actual = await vi.importActual('../../api/utils/auth.js');
  return {
    ...actual,
    extractAdminAuthToken: authMocks.extractAdminAuthToken,
    extractRequestToken: authMocks.extractRequestToken,
    isAdminUserContext: authMocks.isAdminUserContext,
    verifyJWT: authMocks.verifyJWT,
    verifyScopedAccessToken: authMocks.verifyScopedAccessToken,
  };
});

vi.mock('../../lib/authz/index.js', async () => {
  const actual = await vi.importActual('../../lib/authz/index.js');
  return {
    ...actual,
    evaluateActionPermission: authzMocks.evaluateActionPermission,
  };
});

import { onRequest } from '../[id].js';

function createFileRow(overrides = {}) {
  return {
    id: 'file-1',
    folder_id: 'folder-1',
    storage_key: 'hero-key',
    mime_type: 'image/jpeg',
    is_deleted: 0,
    created_by: 'admin-1',
    ...overrides,
  };
}

function createObject(overrides = {}) {
  return {
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('ok'));
        controller.close();
      },
    }),
    httpEtag: '"etag"',
    writeHttpMetadata(headers) {
      headers.set('Content-Type', 'image/jpeg');
    },
    ...overrides,
  };
}

function createDb(fileRow, extra = {}) {
  const seenSql = [];
  return {
    seenSql,
    prepare: vi.fn((sql) => {
      seenSql.push(sql);
      if (sql.includes('order_files') || sql.includes('JOIN salespersons') || sql.includes('FROM salespersons')) {
        return {
          bind: vi.fn(() => ({
            first: vi.fn(async () => extra.salesRow || null),
          })),
        };
      }
      if (sql.includes('FROM files')) {
        return {
          bind: vi.fn(() => ({
            first: vi.fn(async () => fileRow),
          })),
        };
      }
      if (sql.includes('FROM folders')) {
        return {
          bind: vi.fn(() => ({
            first: vi.fn(async () => extra.folderRow || null),
          })),
        };
      }
      if (sql.includes('FROM spaces')) {
        return {
          bind: vi.fn(() => ({
            first: vi.fn(async () => extra.spaceRow || null),
          })),
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    }),
  };
}

function mockAuthorizedAdmin(user = { id: 'admin-1', type: 'admin', role: 'admin', permissions: [] }) {
  authMocks.extractAdminAuthToken.mockReturnValue('admin-jwt');
  authMocks.verifyJWT.mockResolvedValue(user);
  authMocks.isAdminUserContext.mockReturnValue(true);
  authzMocks.evaluateActionPermission.mockResolvedValue(true);
}

describe('file access extra coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    globalThis.caches = {
      default: {
        match: vi.fn(async () => null),
        put: vi.fn(async () => undefined),
      },
    };
  });

  it('returns 500 when the database lookup fails for an authenticated request', async () => {
    mockAuthorizedAdmin();
    const response = await onRequest({
      request: new Request('http://localhost/file/file-1'),
      params: { id: 'file-1' },
      env: {
        DB: {
          prepare: vi.fn(() => {
            throw new Error('db down');
          }),
        },
        R2_BUCKET: { get: vi.fn() },
      },
      waitUntil: vi.fn(),
    });

    expect(response.status).toBe(500);
    expect(await response.text()).toContain('Database error');
  });

  it('rejects deleted files before any storage access happens for an authenticated request', async () => {
    mockAuthorizedAdmin();
    const get = vi.fn();
    const response = await onRequest({
      request: new Request('http://localhost/file/file-1'),
      params: { id: 'file-1' },
      env: {
        DB: createDb(createFileRow({ is_deleted: 1 })),
        R2_BUCKET: { get },
      },
      waitUntil: vi.fn(),
    });

    expect(response.status).toBe(404);
    expect(get).not.toHaveBeenCalled();
  });

  it('serves external storage urls with public-share cache policy', async () => {
    authMocks.verifyScopedAccessToken.mockResolvedValue({
      fileRef: 'file-1',
      shareType: 'gallery',
      shareToken: 'gallery-token',
    });
    const fetchSpy = vi.fn(
      async () =>
        new Response('image-bytes', {
          status: 200,
          headers: {
            'Content-Type': 'image/jpeg',
            'Set-Cookie': 'evil=1',
            'x-frame-options': 'deny',
          },
        })
    );
    globalThis.fetch = fetchSpy;

    const response = await onRequest({
      request: new Request('http://localhost/file/file-1?access=token', {
        headers: { 'User-Agent': 'TestUA', Accept: 'image/webp' },
      }),
      params: { id: 'file-1' },
      env: {
        JWT_SECRET: 'jwt-secret',
        DB: createDb(createFileRow({ storage_key: 'https://cdn.example.com/hero.jpg' }), {
          folderRow: { id: 1 },
        }),
        R2_BUCKET: { get: vi.fn() },
      },
      waitUntil: vi.fn(),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('X-Cache')).toBe('MISS-EXTERNAL');
    expect(response.headers.get('Cache-Control')).toBe('private, max-age=900');
    expect(response.headers.get('Content-Type')).toBe('image/jpeg');
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
    expect(response.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://cdn.example.com/hero.jpg',
      expect.objectContaining({
        method: 'GET',
        redirect: 'manual',
        signal: expect.anything(),
      })
    );
  });

  it('blocks SSRF private external URLs before calling fetch', async () => {
    mockAuthorizedAdmin();
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy;

    const response = await onRequest({
      request: new Request('http://localhost/file/file-1'),
      params: { id: 'file-1' },
      env: {
        DB: createDb(createFileRow({ storage_key: 'http://169.254.169.254/latest/meta-data/' })),
        R2_BUCKET: { get: vi.fn() },
      },
      waitUntil: vi.fn(),
    });

    expect(response.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects external redirects and enforces attachment on dangerous external MIME with charset', async () => {
    mockAuthorizedAdmin();
    globalThis.fetch = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { Location: 'http://127.0.0.1/secret' },
        })
    );

    const redirectRes = await onRequest({
      request: new Request('http://localhost/file/file-1'),
      params: { id: 'file-1' },
      env: {
        DB: createDb(createFileRow({ storage_key: 'https://cdn.example.com/redirect' })),
        R2_BUCKET: { get: vi.fn() },
      },
      waitUntil: vi.fn(),
    });
    expect(redirectRes.status).toBe(502);

    globalThis.fetch = vi.fn(
      async () =>
        new Response('<svg onload="alert(1)"></svg>', {
          status: 200,
          headers: { 'Content-Type': 'Image/SVG+XML; charset=utf-8' },
        })
    );
    const svgRes = await onRequest({
      request: new Request('http://localhost/file/file-1'),
      params: { id: 'file-1' },
      env: {
        DB: createDb(createFileRow({ storage_key: 'https://cdn.example.com/a.svg' })),
        R2_BUCKET: { get: vi.fn() },
      },
      waitUntil: vi.fn(),
    });
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get('Content-Disposition')).toBe('attachment');
    expect(svgRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(svgRes.headers.get('Content-Security-Policy')).toContain('sandbox');
  });

  it('denies admin-type users lacking OPA files:read permission (e.g. auditor) with 403', async () => {
    authMocks.extractAdminAuthToken.mockReturnValue('auditor-jwt');
    authMocks.verifyJWT.mockResolvedValue({ id: 'u-auditor', type: 'user', role: 'auditor', permissions: [] });
    authMocks.isAdminUserContext.mockReturnValue(true);
    authzMocks.evaluateActionPermission.mockResolvedValue(false);

    const response = await onRequest({
      request: new Request('http://localhost/file/file-1'),
      params: { id: 'file-1' },
      env: {
        DB: createDb(createFileRow()),
        R2_BUCKET: { get: vi.fn(async () => createObject()) },
      },
      waitUntil: vi.fn(),
    });

    expect(response.status).toBe(403);
    expect(authzMocks.evaluateActionPermission).toHaveBeenCalledWith({
      user: expect.objectContaining({ role: 'auditor' }),
      permission: 'files:read',
    });
  });

  it('normalizes R2 Content-Type with charset before matching ATTACHMENT_ONLY_MIME_TYPES', async () => {
    mockAuthorizedAdmin();
    const response = await onRequest({
      request: new Request('http://localhost/file/file-1'),
      params: { id: 'file-1' },
      env: {
        DB: createDb(createFileRow({ mime_type: 'text/html; charset=utf-8' })),
        R2_BUCKET: {
          get: vi.fn(async () =>
            createObject({
              writeHttpMetadata(headers) {
                headers.set('Content-Type', 'TEXT/HTML; charset=UTF-8');
              },
            })
          ),
        },
      },
      waitUntil: vi.fn(),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Disposition')).toBe('attachment');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Content-Security-Policy')).toContain('sandbox');
  });

  it('checks salesperson active session, token_version, is_active = 1 and covers shared spaces and active product images', async () => {
    authMocks.extractAdminAuthToken.mockReturnValue(null);
    authMocks.extractRequestToken.mockReturnValue('sales-jwt');
    authMocks.verifyJWT.mockResolvedValue({
      id: 'sp-1',
      type: 'salesperson',
      sid: 'sess-1',
      ver: 2,
    });
    const db = createDb(createFileRow(), { salesRow: { '1': 1 } });

    const response = await onRequest({
      request: new Request('http://localhost/file/file-1', {
        headers: { Cookie: 'sales_token=sales-jwt' },
      }),
      params: { id: 'file-1' },
      env: {
        DB: db,
        R2_BUCKET: { get: vi.fn(async () => createObject()) },
      },
      waitUntil: vi.fn(),
    });

    expect(response.status).toBe(200);
    const sessionIdx = db.seenSql.findIndex((sql) => sql.includes('salespersons'));
    const scopeIdx = db.seenSql.findIndex((sql) => sql.includes('variant_images'));
    expect(sessionIdx).toBeGreaterThanOrEqual(0);
    expect(scopeIdx).toBeGreaterThan(sessionIdx);
    const salesSql = db.seenSql[sessionIdx];
    expect(salesSql).toContain('sp.is_active = 1');
    expect(salesSql).toContain('token_version');
    expect(salesSql).toContain('sales_sessions');
    expect(db.seenSql[scopeIdx]).toContain('variant_images');
    expect(db.seenSql[scopeIdx]).toContain('order_files');
  });

  it('rejects legacy stateless salesperson JWT lacking sid or ver with 401', async () => {
    authMocks.extractAdminAuthToken.mockReturnValue(null);
    authMocks.extractRequestToken.mockReturnValue('legacy-sales-jwt');
    authMocks.verifyJWT.mockResolvedValue({ id: 'sp-1', type: 'salesperson' });
    const db = createDb(createFileRow(), { salesRow: { '1': 1 } });

    const response = await onRequest({
      request: new Request('http://localhost/file/file-1', {
        headers: { Cookie: 'sales_token=legacy-sales-jwt' },
      }),
      params: { id: 'file-1' },
      env: {
        DB: db,
        R2_BUCKET: { get: vi.fn(async () => createObject()) },
      },
      waitUntil: vi.fn(),
    });

    expect(response.status).toBe(401);
    expect(db.seenSql.some((sql) => sql.includes('sales_sessions'))).toBe(false);
  });

  it('returns 500 when R2 is not configured for local storage', async () => {
    mockAuthorizedAdmin();

    const response = await onRequest({
      request: new Request('http://localhost/file/file-1'),
      params: { id: 'file-1' },
      env: {
        DB: createDb(createFileRow()),
      },
      waitUntil: vi.fn(),
    });

    expect(response.status).toBe(500);
    expect(await response.text()).toContain('R2 not configured');
  });

  it('returns 404 when R2 misses after authorization', async () => {
    mockAuthorizedAdmin();

    const response = await onRequest({
      request: new Request('http://localhost/file/file-1'),
      params: { id: 'file-1' },
      env: {
        DB: createDb(createFileRow()),
        R2_BUCKET: { get: vi.fn(async () => null) },
      },
      waitUntil: vi.fn(),
    });

    expect(response.status).toBe(404);
  });

  it('applies attachment disposition and conditional request headers to not-modified R2 responses', async () => {
    mockAuthorizedAdmin();
    const get = vi.fn(async () => ({
      httpEtag: '"etag"',
      writeHttpMetadata(headers) {
        headers.delete('Content-Type');
      },
    }));

    const response = await onRequest({
      request: new Request('http://localhost/file/file-1', {
        headers: {
          Range: 'bytes=0-10',
          'If-Match': '"abc"',
          'If-None-Match': '"xyz"',
          'If-Unmodified-Since': 'Mon, 01 Jan 2024 00:00:00 GMT',
          'If-Modified-Since': 'Tue, 02 Jan 2024 00:00:00 GMT',
        },
      }),
      params: { id: 'file-1' },
      env: {
        DB: createDb(createFileRow({ mime_type: 'text/html' })),
        R2_BUCKET: { get },
      },
      waitUntil: vi.fn(),
    });

    expect(response.status).toBe(304);
    expect(response.headers.get('Content-Disposition')).toBe('attachment');
    expect(response.headers.get('Cache-Control')).toBe('private, no-store, max-age=0');
    expect(get).toHaveBeenCalledWith('hero-key', expect.any(Object));
    const [, options] = get.mock.calls[0];
    expect(options.range).toEqual({ offset: 0, length: 11 });
    expect(options.onlyIf).toEqual(
      expect.objectContaining({
        etagMatches: '"abc"',
        etagDoesNotMatch: '"xyz"',
        uploadedBefore: expect.any(Date),
        uploadedAfter: expect.any(Date),
      })
    );
  });

  it('returns partial content when R2 resolves a ranged object body', async () => {
    mockAuthorizedAdmin();

    const response = await onRequest({
      request: new Request('http://localhost/file/file-1', {
        headers: { Range: 'bytes=0-10' },
      }),
      params: { id: 'file-1' },
      env: {
        DB: createDb(createFileRow()),
        R2_BUCKET: {
          get: vi.fn(async () =>
            createObject({
              range: { offset: 0, length: 11 },
            })
          ),
        },
      },
      waitUntil: vi.fn(),
    });

    expect(response.status).toBe(206);
    expect(response.headers.get('X-Cache')).toBe('MISS');
  });
});
