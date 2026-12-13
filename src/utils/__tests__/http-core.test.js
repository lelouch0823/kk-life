import { afterEach, describe, expect, it, vi } from 'vitest';
import { request } from '../http-core';

describe('http-core request', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('throws normalized error for non-2xx response', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ error: '权限不足: products:manage' }),
      statusText: 'Forbidden',
    });

    await expect(request('/api/manage/products')).rejects.toMatchObject({
      status: 403,
      message: '权限不足: products:manage',
    });
  });

  it('keeps the request timeout active when a caller signal is provided', async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    let settled;
    globalThis.fetch = vi.fn((_url, options = {}) => {
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });

    request('/api/manage/products', { signal: caller.signal, timeout: 25 }).catch((error) => {
      settled = error;
    });

    await vi.advanceTimersByTimeAsync(25);
    await Promise.resolve();

    expect(settled).toMatchObject({
      code: 'TIMEOUT',
      message: '请求超时',
    });
    expect(caller.signal.aborted).toBe(false);
  });

  it('does not translate caller aborts into timeout errors', async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    globalThis.fetch = vi.fn((_url, options = {}) => {
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          const err = new Error('Caller aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });

    const pending = request('/api/manage/products', { signal: caller.signal, timeout: 100 });
    caller.abort();

    await expect(pending).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Caller aborted',
    });
  });

  it('handles non-2xx responses whose JSON body is null without throwing TypeError', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 502,
      statusText: 'Bad Gateway',
      json: async () => null,
    });

    await expect(request('/api/manage/orders')).rejects.toMatchObject({
      name: 'AppError',
      status: 502,
      message: 'Bad Gateway',
      data: {},
    });
  });

  it('keeps caller AbortSignal wired after receiving response headers so body streaming can still be aborted', async () => {
    const caller = new AbortController();
    let capturedSignal;
    globalThis.fetch = vi.fn(async (_url, options = {}) => {
      capturedSignal = options.signal;
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true }),
      };
    });

    const response = await request('/api/manage/ai/stream', {
      signal: caller.signal,
      timeout: 5000,
    });

    expect(response.ok).toBe(true);
    expect(capturedSignal.aborted).toBe(false);

    // 响应头返回后，调用方仍可主动中止响应体读取，绝不能在 request() finally 中被提前拆链
    caller.abort();
    expect(capturedSignal.aborted).toBe(true);
  });

  it('preserves structured backend error code on thrown AppError', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      json: async () => ({
        success: false,
        code: 'PASSWORD_CHANGE_REQUIRED',
        error: '请先修改初始密码',
      }),
    });

    await expect(request('/api/manage/orders')).rejects.toMatchObject({
      name: 'AppError',
      status: 403,
      code: 'PASSWORD_CHANGE_REQUIRED',
      message: '请先修改初始密码',
    });
  });
});
