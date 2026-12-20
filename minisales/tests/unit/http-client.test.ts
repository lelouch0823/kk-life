import { beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_KEYS } from '../../miniprogram/config/api';
import {
  bumpHttpAuthEpoch,
  createIdempotencyKeyTracker,
  createRequestCancelController,
  extractErrorMessage,
  httpRequest,
  httpUpload,
  registerHttpAuthHooks,
} from '../../miniprogram/services/http/client';
import { resetWxMockStorage } from '../setup/wx';

describe('HTTP client & Single-Flight refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetWxMockStorage();
    bumpHttpAuthEpoch();
  });

  it('injects Bearer, X-Client-Surface, and Idempotency-Key on mutations', async () => {
    wx.setStorageSync(STORAGE_KEYS.ACCESS_TOKEN, 'acc-1');
    vi.mocked(wx.request).mockImplementation((opts) => {
      opts.success?.({
        statusCode: 201,
        data: { success: true, data: { id: 'o-1' } },
        header: {},
        cookies: [],
        profile: {} as WechatMiniprogram.RequestProfile,
        errMsg: 'request:ok',
      });
      return {} as WechatMiniprogram.RequestTask;
    });

    const res = await httpRequest<{ id: string }>({
      path: '/api/sales/orders',
      method: 'POST',
      data: { name: 'Demo' },
      idempotencyKey: 'idem-fixed-1',
    });

    expect(res.ok).toBe(true);
    expect(res.data?.id).toBe('o-1');
    const sentHeader = vi.mocked(wx.request).mock.calls[0][0].header as Record<string, string>;
    expect(sentHeader.Authorization).toBe('Bearer acc-1');
    expect(sentHeader['X-Client-Surface']).toBe('miniprogram');
    expect(sentHeader['Idempotency-Key']).toBe('idem-fixed-1');
  });

  it('deduplicates concurrent 401 refreshes and replays with identical Idempotency-Key', async () => {
    wx.setStorageSync(STORAGE_KEYS.ACCESS_TOKEN, 'expired-jwt');
    let refreshCalls = 0;
    const seenHeaders: Array<Record<string, string>> = [];

    registerHttpAuthHooks({
      refreshSession: async () => {
        refreshCalls += 1;
        wx.setStorageSync(STORAGE_KEYS.ACCESS_TOKEN, 'fresh-jwt');
        return true;
      },
      onSessionExpired: vi.fn(),
      onPasswordChangeRequired: vi.fn(),
    });

    vi.mocked(wx.request).mockImplementation((opts) => {
      const header = (opts.header || {}) as Record<string, string>;
      seenHeaders.push(header);
      const isFresh = header.Authorization === 'Bearer fresh-jwt';
      opts.success?.({
        statusCode: isFresh ? 201 : 401,
        data: isFresh ? { success: true, data: { ok: true } } : { success: false, error: 'expired' },
        header: {},
        cookies: [],
        profile: {} as WechatMiniprogram.RequestProfile,
        errMsg: 'request:ok',
      });
      return {} as WechatMiniprogram.RequestTask;
    });

    const [r1, r2] = await Promise.all([
      httpRequest({ path: '/api/sales/orders', method: 'POST', data: { name: 'A' } }),
      httpRequest({ path: '/api/sales/orders', method: 'POST', data: { name: 'B' } }),
    ]);

    expect(refreshCalls).toBe(1);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    // 同请求重放复用原 Idempotency-Key
    expect(seenHeaders[0]['Idempotency-Key']).toBe(seenHeaders[2]['Idempotency-Key']);
  });

  it('triggers onPasswordChangeRequired when backend returns 403 PASSWORD_CHANGE_REQUIRED', async () => {
    const onPwdChange = vi.fn();
    registerHttpAuthHooks({
      refreshSession: async () => false,
      onSessionExpired: vi.fn(),
      onPasswordChangeRequired: onPwdChange,
    });
    vi.mocked(wx.request).mockImplementation((opts) => {
      opts.success?.({
        statusCode: 403,
        data: { success: false, code: 'PASSWORD_CHANGE_REQUIRED', error: '请先修改密码' },
        header: {},
        cookies: [],
        profile: {} as WechatMiniprogram.RequestProfile,
        errMsg: 'request:ok',
      });
      return {} as WechatMiniprogram.RequestTask;
    });

    const res = await httpRequest({ path: '/api/sales/orders', method: 'GET' });
    expect(res.ok).toBe(false);
    expect(onPwdChange).toHaveBeenCalledTimes(1);
  });

  it('parses ZodError issue message cleanly and tracks retryable idempotency keys', () => {
    expect(
      extractErrorMessage({
        error: { name: 'ZodError', issues: [{ message: '数量必须大于 0', path: ['quantity'] }] },
      })
    ).toBe('数量必须大于 0');

    const tracker = createIdempotencyKeyTracker('ord');
    const k1 = tracker.getKey();
    expect(tracker.shouldResetForStatus(500)).toBe(false);
    expect(tracker.shouldResetForStatus(429)).toBe(false);
    expect(tracker.shouldResetForStatus(409)).toBe(false);
    expect(tracker.shouldResetForStatus(425)).toBe(false);
    expect(tracker.shouldResetForStatus(400, true)).toBe(false);
    expect(tracker.shouldResetForStatus(0)).toBe(false);
    expect(tracker.getKey()).toBe(k1);
    expect(tracker.shouldResetForStatus(201)).toBe(true);
    expect(tracker.shouldResetForStatus(400, false)).toBe(true);
    tracker.reset();
    expect(tracker.getKey()).not.toBe(k1);
  });

  it('injects Idempotency-Key on DELETE mutations and supports RequestCancelController abort + gateway status fallbacks', async () => {
    wx.setStorageSync(STORAGE_KEYS.ACCESS_TOKEN, 'acc-del');
    vi.mocked(wx.request).mockImplementationOnce((opts) => {
      opts.success?.({
        statusCode: 502,
        data: '<html>Bad Gateway</html>',
        header: {},
        cookies: [],
        profile: {} as WechatMiniprogram.RequestProfile,
        errMsg: 'request:ok',
      });
      return {} as WechatMiniprogram.RequestTask;
    });

    const delRes = await httpRequest({
      path: '/api/sales/orders/ord-9',
      method: 'DELETE',
    });
    expect(delRes.ok).toBe(false);
    expect(delRes.error).toBe('服务暂时繁忙，请稍后重试');
    const delHeader = vi.mocked(wx.request).mock.calls[0][0].header as Record<string, string>;
    expect(delHeader['Idempotency-Key']).toBeTruthy();

    // 验证主动取消挂起请求释放连接且标记 aborted=true
    const abortSpy = vi.fn();
    vi.mocked(wx.request).mockImplementationOnce((opts) => {
      return {
        abort: () => {
          abortSpy();
          opts.fail?.({ errMsg: 'request:fail abort' });
        },
        onHeadersReceived: vi.fn(),
        offHeadersReceived: vi.fn(),
        onChunkReceived: vi.fn(),
        offChunkReceived: vi.fn(),
      } as unknown as WechatMiniprogram.RequestTask;
    });

    const canceller = createRequestCancelController();
    const pendingPromise = httpRequest({
      path: '/api/sales/products',
      method: 'GET',
      cancelController: canceller,
    });
    canceller.abort();
    const abortedRes = await pendingPromise;
    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(abortedRes.aborted).toBe(true);
    expect(abortedRes.code).toBe('REQUEST_ABORTED');
    expect(abortedRes.error).toBeNull();

    // 验证上传超时区分码值
    vi.mocked(wx.uploadFile).mockImplementationOnce((opts) => {
      opts.fail?.({ errMsg: 'uploadFile:fail timeout' });
      return {} as WechatMiniprogram.UploadTask;
    });
    const upTimeout = await httpUpload({
      path: '/api/sales/upload',
      filePath: 'wxfile://tmp_a.jpg',
      name: 'file',
    });
    expect(upTimeout.code).toBe('UPLOAD_TIMEOUT');
    expect(upTimeout.retryable).toBe(true);
  });
});
