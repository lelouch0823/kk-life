import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, HttpClient, KKImageClient } from '../../sdk/src/index.ts';
import {
  generateApiModules,
  generateClient,
  generateIndex,
  generatePackageJson,
  writeSdkToDir,
} from '../generate-sdk.js';

describe('SDK HttpClient & KKImageClient runtime behavior', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('consumes response body only once for non-JSON error responses (no double-read TypeError)', async () => {
    let bodyConsumed = false;
    const textSpy = vi.fn(async () => {
      if (bodyConsumed) {
        throw new TypeError('Body has already been consumed');
      }
      bodyConsumed = true;
      return '<html>502 Bad Gateway</html>';
    });
    const jsonSpy = vi.fn(async () => {
      throw new Error('should not call response.json() directly');
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        statusText: 'Bad Gateway',
        headers: new Headers({ 'content-type': 'text/html' }),
        text: textSpy,
        json: jsonSpy,
      })
    );

    const client = new HttpClient({ baseUrl: 'https://api.example.com/api' });

    await expect(client.request('GET', '/manage/orders')).rejects.toMatchObject({
      name: 'ApiError',
      status: 502,
      response: '<html>502 Bad Gateway</html>',
    });
    expect(textSpy).toHaveBeenCalledTimes(1);
    expect(jsonSpy).not.toHaveBeenCalled();
  });

  it('parses JSON error bodies, 200 JSON responses, and 204 empty responses safely', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 422,
        statusText: 'Unprocessable Entity',
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ error: 'Invalid SKU' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'application/json; charset=utf-8' }),
        text: async () => JSON.stringify({ success: true, data: [{ id: '1' }] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 204,
        statusText: 'No Content',
        headers: new Headers(),
        text: async () => '',
      });

    vi.stubGlobal('fetch', fetchMock);
    const client = new HttpClient({ baseUrl: 'https://api.example.com/api/' });

    await expect(client.request('GET', '/manage/products')).rejects.toMatchObject({
      name: 'ApiError',
      status: 422,
      response: { error: 'Invalid SKU' },
    });

    await expect(client.request('GET', '/manage/products', { query: { page: 2 } })).resolves.toEqual(
      {
        success: true,
        data: [{ id: '1' }],
      }
    );
    expect(fetchMock.mock.calls[1][0]).toBe('https://api.example.com/api/manage/products?page=2');

    await expect(client.request('DELETE', '/manage/products/1')).resolves.toBeUndefined();
  });

  it('supports setApiKey, setToken, explicit/auto Idempotency-Key, and URL-encoded path params', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ success: true }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const sdk = new KKImageClient({ baseUrl: 'https://api.example.com/api' });
    sdk.setToken('jwt-1');
    sdk.setApiKey('key-999');

    await sdk.files.updateFiles(
      'folder/a?b=1',
      { name: 'renamed.png' },
      { idempotencyKey: 'idem-explicit-sdk' }
    );

    const [calledUrl, calledInit] = fetchMock.mock.calls[0];
    expect(calledUrl).toBe('https://api.example.com/api/manage/files/folder%2Fa%3Fb%3D1');
    const headers = new Headers(calledInit.headers);
    expect(headers.get('Authorization')).toBe('Bearer jwt-1');
    expect(headers.get('X-API-Key')).toBe('key-999');
    expect(headers.get('Idempotency-Key')).toBe('idem-explicit-sdk');

    // 未显式传 idempotencyKey 时，POST 自动注入 Idempotency-Key
    await sdk.files.createFiles({ name: 'auto.png' });
    const autoHeaders = new Headers(fetchMock.mock.calls[1][1].headers);
    expect(autoHeaders.get('Idempotency-Key')).toMatch(/^idem-/);

    // GET 请求不注入 Idempotency-Key
    await sdk.orders.listOrders();
    const getHeaders = new Headers(fetchMock.mock.calls[2][1].headers);
    expect(getHeaders.get('Idempotency-Key')).toBeNull();
  });

  it('maps request timeout aborts to ApiError 408', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            });
          })
      )
    );

    const client = new HttpClient({ baseUrl: 'https://api.example.com/api', timeout: 50 });
    const pending = client.request('GET', '/manage/orders').catch((e) => e);
    await vi.advanceTimersByTimeAsync(50);

    const error = await pending;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(408);
  });
});

describe('scripts/generate-sdk.js SOTA generator', () => {
  it('generates prepublishOnly, setApiKey, encodeURIComponent, and single-read client', () => {
    const pkg = JSON.parse(generatePackageJson());
    expect(pkg.scripts.prepublishOnly).toBe('pnpm build');
    expect(pkg.scripts.prepublish).toBeUndefined();

    const clientCode = generateClient();
    expect(clientCode).toContain('await response.text()');
    expect(clientCode).not.toContain('await response.json()');
    expect(clientCode).toContain('idempotencyKey');

    const indexCode = generateIndex({ files: '' });
    expect(indexCode).toContain('setApiKey(apiKey: string): void');

    const modules = generateApiModules({
      paths: {
        '/manage/files/{id}': {
          patch: {
            tags: ['文件管理'],
            summary: '更新文件',
            parameters: [{ name: 'id', in: 'path', required: true }],
            requestBody: {
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { name: { type: 'string' } } },
                },
              },
            },
          },
        },
      },
    });
    expect(modules.files).toContain('${encodeURIComponent(id)}');
  });

  it('cleans stale src/api/*.ts files before writing newly generated modules', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-sdk-gen-'));
    try {
      const apiDir = path.join(tmpDir, 'src', 'api');
      fs.mkdirSync(apiDir, { recursive: true });
      fs.writeFileSync(path.join(apiDir, 'obsolete.ts'), '// stale module');

      writeSdkToDir(
        {
          openapi: '3.1.0',
          info: { title: 'Test', version: '1.0.0' },
          paths: {
            '/manage/orders': {
              get: {
                tags: ['订单管理'],
                summary: '订单列表',
              },
            },
          },
        },
        tmpDir
      );

      expect(fs.existsSync(path.join(apiDir, 'obsolete.ts'))).toBe(false);
      expect(fs.existsSync(path.join(apiDir, 'orders.ts'))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'src', 'client.ts'))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
