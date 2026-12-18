import { beforeEach, describe, expect, it, vi } from 'vitest';
import { API_ENDPOINTS, STORAGE_KEYS } from '../../miniprogram/config/api';
import {
  changeOwnPassword,
  initAuthRuntime,
  loginWithPassword,
  loginWithWechat,
  logoutCurrentDevice,
  refreshUnifiedSession,
  resetAllLocalSessionState,
} from '../../miniprogram/services/auth/index';
import { getSessionState } from '../../miniprogram/stores/session';
import { resetWxMockStorage } from '../setup/wx';

function mockWxRoute(
  handler: (url: string, opts: WechatMiniprogram.RequestOption) => { statusCode: number; data: unknown }
) {
  vi.mocked(wx.request).mockImplementation((opts) => {
    const out = handler(opts.url, opts);
    opts.success?.({
      statusCode: out.statusCode,
      data: out.data as WechatMiniprogram.IAnyObject,
      header: {},
      cookies: [],
      profile: {} as WechatMiniprogram.RequestProfile,
      errMsg: 'request:ok',
    });
    return {} as WechatMiniprogram.RequestTask;
  });
}

describe('Unified auth lifecycle for minisales', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetWxMockStorage();
    resetAllLocalSessionState();
    initAuthRuntime();
  });

  it('logs in with password, persists tokens, hydrates sales profile and media token', async () => {
    mockWxRoute((url) => {
      if (url.endsWith(API_ENDPOINTS.authLogin)) {
        return {
          statusCode: 200,
          data: {
            success: true,
            data: {
              accessToken: 'acc-pass-1',
              refreshToken: 'ref-pass-1',
              user: { id: 'u1', name: '李顾问', role: 'sales', roles: ['sales'] },
              capabilities: { canAccessSales: true, canAccessAdmin: false },
              mustChangePassword: false,
            },
          },
        };
      }
      if (url.endsWith(API_ENDPOINTS.salesMe)) {
        return {
          statusCode: 200,
          data: {
            success: true,
            data: {
              id: 'sp-1',
              name: '李顾问',
              store: '上海安福路店',
              storeId: 'st-sh',
              salesStores: [{ id: 'st-sh', name: '上海安福路店', code: 'SH01' }],
            },
          },
        };
      }
      if (url.endsWith(API_ENDPOINTS.salesMediaToken)) {
        return {
          statusCode: 200,
          data: { success: true, data: { token: 'media-tk-1', expiresIn: 600, expiresAt: Date.now() + 600000 } },
        };
      }
      return { statusCode: 200, data: { success: true, data: { productIds: [], totalCount: 0, list: [], unreadCount: 0 } } };
    });

    const res = await loginWithPassword('13800000000', '123456');
    expect(res.ok).toBe(true);
    expect(wx.getStorageSync(STORAGE_KEYS.ACCESS_TOKEN)).toBe('acc-pass-1');
    expect(wx.getStorageSync(STORAGE_KEYS.REFRESH_TOKEN)).toBe('ref-pass-1');
    expect(getSessionState().status).toBe('ready');
    expect(getSessionState().salesProfile?.store).toBe('上海安福路店');
  });

  it('flags needBind=true when WeChat returns WECHAT_NOT_BOUND', async () => {
    vi.mocked(wx.login).mockImplementation((opts) => {
      opts?.success?.({ code: 'wx-code-abc', errMsg: 'login:ok' });
    });
    mockWxRoute(() => ({
      statusCode: 401,
      data: { success: false, code: 'WECHAT_NOT_BOUND', error: '当前微信尚未绑定任何成员账号' },
    }));

    const res = await loginWithWechat();
    expect(res.ok).toBe(false);
    expect(res.needBind).toBe(true);
  });

  it('retries refresh once on 409 CONCURRENT_REFRESH and updates stored tokens', async () => {
    wx.setStorageSync(STORAGE_KEYS.REFRESH_TOKEN, 'ref-old-12345');
    let calls = 0;
    mockWxRoute((url) => {
      if (url.endsWith(API_ENDPOINTS.authRefresh)) {
        calls += 1;
        if (calls === 1) {
          return {
            statusCode: 409,
            data: { success: false, code: 'CONCURRENT_REFRESH', retryable: true, error: '刷新中' },
          };
        }
        return {
          statusCode: 200,
          data: {
            success: true,
            data: {
              accessToken: 'acc-rotated',
              refreshToken: 'ref-rotated',
              user: { id: 'u1', name: '李顾问', role: 'sales' },
              capabilities: { canAccessSales: true },
            },
          },
        };
      }
      return { statusCode: 200, data: { success: true, data: { token: 'm2', expiresIn: 600 } } };
    });

    const ok = await refreshUnifiedSession();
    expect(ok).toBe(true);
    expect(calls).toBe(2);
    expect(wx.getStorageSync(STORAGE_KEYS.ACCESS_TOKEN)).toBe('acc-rotated');
    expect(wx.getStorageSync(STORAGE_KEYS.REFRESH_TOKEN)).toBe('ref-rotated');
  });

  it('saves refreshed accessToken on changeOwnPassword and revokes refreshToken on logout', async () => {
    wx.setStorageSync(STORAGE_KEYS.ACCESS_TOKEN, 'acc-mcp');
    wx.setStorageSync(STORAGE_KEYS.REFRESH_TOKEN, 'ref-logout-12345');
    const logoutBodies: unknown[] = [];

    mockWxRoute((url, opts) => {
      if (url.endsWith(API_ENDPOINTS.authChangePassword)) {
        return {
          statusCode: 200,
          data: { success: true, data: { accessToken: 'acc-non-mcp', expiresIn: 900 } },
        };
      }
      if (url.endsWith(API_ENDPOINTS.authLogout)) {
        logoutBodies.push(opts.data);
      }
      return { statusCode: 200, data: { success: true } };
    });

    const cp = await changeOwnPassword('old123', 'new123456');
    expect(cp.ok).toBe(true);
    expect(wx.getStorageSync(STORAGE_KEYS.ACCESS_TOKEN)).toBe('acc-non-mcp');

    await logoutCurrentDevice();
    expect(logoutBodies[0]).toEqual({ refreshToken: 'ref-logout-12345' });
    expect(wx.getStorageSync(STORAGE_KEYS.ACCESS_TOKEN)).toBeUndefined();
    expect(wx.reLaunch).toHaveBeenCalledWith(expect.objectContaining({ url: '/pages/login/index' }));
  });
});
