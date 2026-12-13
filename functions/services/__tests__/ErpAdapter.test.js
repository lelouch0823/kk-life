import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ErpAdapterFactory,
  GenericRestAdapter,
  encodeUtf8Base64,
} from '../ErpAdapter.js';
import { AppError, BadRequestError } from '../../lib/hono/errors.js';

describe('GenericRestAdapter & ErpAdapterFactory safety (INV-05)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects private ERP base URLs before fetch', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const adapter = new GenericRestAdapter({
      baseUrl: 'http://169.254.169.254',
      authType: 'api_key',
      credentials: { apiKey: 'secret' },
    });

    await expect(adapter.testConnection()).resolves.toEqual(
      expect.objectContaining({
        success: false,
        message: expect.stringContaining('内网地址'),
      })
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not follow redirects automatically and cancels body on 302 redirect', async () => {
    const cancel = vi.fn(async () => {});
    const fakeRedirectResponse = {
      ok: false,
      status: 302,
      headers: new Headers({ location: 'http://169.254.169.254/latest' }),
      body: { cancel },
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('{"items":[]}', { status: 200 }))
      .mockResolvedValueOnce(fakeRedirectResponse);
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new GenericRestAdapter({
      baseUrl: 'https://erp.example.com',
      authType: 'api_key',
      credentials: { apiKey: 'secret' },
    });

    await adapter.listRemote('product', { limit: 1, page: 1 });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://erp.example.com/api/products?limit=1&page=1',
      expect.objectContaining({
        redirect: 'manual',
        signal: expect.any(AbortSignal),
      })
    );

    await expect(adapter.listRemote('product', { limit: 1, page: 2 })).rejects.toMatchObject({
      statusCode: 502,
      code: 'UPSTREAM_REDIRECT_BLOCKED',
    });
    expect(cancel).toHaveBeenCalled();
  });

  it('encodes malicious erpId to prevent path traversal and rejects empty erpId or missing upstream id', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('{"id":"erp-safe-1"}', { status: 200 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new GenericRestAdapter({
      baseUrl: 'https://erp.example.com',
      authType: 'api_key',
      credentials: { apiKey: 'secret' },
    });

    // 恶意路径穿越 erpId 必须被 encodeURIComponent 编码
    await adapter.pushProduct({ id: 'p-1', name: 'Coat' }, { erpId: '../admin?drop=1' });
    const [calledUrl] = fetchMock.mock.calls[0];
    expect(calledUrl).toBe(
      `https://erp.example.com/api/products/${encodeURIComponent('../admin?drop=1')}`
    );
    expect(calledUrl).not.toContain('/admin');

    // 空 erpId 在 pull 时必须直接拒绝 400
    await expect(adapter.pullProduct('   ')).rejects.toBeInstanceOf(BadRequestError);

    // 上游返回 {} 无 id/erp_id 时必须抛 502 防止空串污染映射表
    await expect(adapter.pushProduct({ id: 'p-2', name: 'Scarf' })).rejects.toMatchObject({
      statusCode: 502,
      code: 'ERP_UPSTREAM_MISSING_ID',
    });
  });

  it('sanitizes upstream 500 errors without leaking raw HTML and cancels response stream', async () => {
    const cancel = vi.fn(async () => {});
    const fakeErrorResponse = {
      ok: false,
      status: 500,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: vi
            .fn()
            .mockResolvedValueOnce({
              done: false,
              value: new TextEncoder().encode('<html>SECRET_DB_STACK_TRACE</html>'),
            })
            .mockResolvedValueOnce({ done: true }),
          cancel,
        }),
        cancel,
      },
    };
    vi.stubGlobal('fetch', vi.fn(async () => fakeErrorResponse));
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const adapter = new GenericRestAdapter({
      baseUrl: 'https://erp.example.com',
      authType: 'api_key',
      credentials: { apiKey: 'secret' },
    });

    let caught = null;
    try {
      await adapter.pushProduct({ id: 'p-1', name: 'Item' });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AppError);
    expect(caught.statusCode).toBe(502);
    expect(caught.message).not.toContain('SECRET_DB_STACK_TRACE');
    expect(cancel).toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  it('supports UTF-8 Basic Auth credentials and fails closed with 501 for unimplemented adapters/oauth2', () => {
    const adapter = new GenericRestAdapter({
      baseUrl: 'https://erp.example.com',
      authType: 'basic',
      credentials: { username: '管理员', password: '密码#2026' },
    });
    const headers = adapter._buildAuthHeaders();
    expect(headers.Authorization).toBe(`Basic ${encodeUtf8Base64('管理员:密码#2026')}`);

    const oauthAdapter = new GenericRestAdapter({
      baseUrl: 'https://erp.example.com',
      authType: 'oauth2',
      credentials: {},
    });
    expect(() => oauthAdapter._buildAuthHeaders()).toThrow(AppError);
    try {
      oauthAdapter._buildAuthHeaders();
    } catch (err) {
      expect(err.statusCode).toBe(501);
    }

    for (const unsupported of ['kingdee', 'yonyou', 'sap', 'rest', 'unknown']) {
      expect(() => ErpAdapterFactory.create({ adapterType: unsupported })).toThrow(AppError);
      try {
        ErpAdapterFactory.create({ adapterType: unsupported });
      } catch (err) {
        expect(err.statusCode).toBe(501);
      }
    }
  });
});
