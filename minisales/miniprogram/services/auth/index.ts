import { API_ENDPOINTS, CLIENT_SURFACE, ROUTES, STORAGE_KEYS } from '../../config/api';
import {
  bumpHttpAuthEpoch,
  getHttpAuthEpoch,
  getStoredAccessToken,
  getStoredRefreshToken,
  httpRequest,
  registerHttpAuthHooks,
  runSingleFlightRefresh,
} from '../http/client';
import { clearMediaToken, ensureMediaToken } from '../media/index';
import { fetchSalesProfile } from '../sales/profile';
import {
  clearSessionStore,
  getSessionState,
  hydrateSessionFromStorage,
  setLoginMethod,
  setSalesAdvisorProfile,
  setSessionStatus,
  setUnifiedUserProfile,
  setWechatConfigured,
  type SalesAdvisorProfile,
  type UnifiedUserProfile,
} from '../../stores/session';
import { clearPreorderBagMemory, setPreorderBagScope } from '../../stores/preorder-bag';
import { clearFavoritesState, setFavoritesScope } from '../../stores/favorites';
import {
  clearNotificationsState,
  pauseNotificationPolling,
  resumeNotificationPolling,
  setNotificationsScope,
} from '../../stores/notifications';

/**
 * B1OCK Index 销售端统一认证与会话生命周期服务
 * 1:1 对齐 Web useAuth.ts + Sales.vue：
 * - 统一身份 /api/v1/auth/{login,wechat-login,refresh,change-password,logout,logout-all,me}
 * - 强制改密拦截（mustChangePassword / 403 PASSWORD_CHANGE_REQUIRED）
 * - 401 Single-Flight 静默双令牌刷新 + 409 CONCURRENT_REFRESH 抖动重试
 * - 账号切换严格清理预订袋 / 收藏夹 / 通知 / 媒体票据内存态
 */

export interface AuthActionResult {
  ok: boolean;
  mustChangePassword?: boolean;
  needBind?: boolean;
  wechatNotConfigured?: boolean;
  forbidden?: boolean;
  error?: string;
  retryAfter?: number;
  remaining?: number;
}

let redirectingToLogin = false;
let redirectingToChangePassword = false;
let inflightBootstrap: Promise<SessionBootStatusResult> | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function saveTokens(accessToken?: string | null, refreshToken?: string | null): void {
  try {
    if (accessToken) {
      wx.setStorageSync(STORAGE_KEYS.ACCESS_TOKEN, accessToken);
    }
    if (refreshToken) {
      wx.setStorageSync(STORAGE_KEYS.REFRESH_TOKEN, refreshToken);
    }
  } catch {
    // ignore
  }
}

function normalizeUnifiedUser(payload: Record<string, unknown>): UnifiedUserProfile {
  const u = (payload.user && typeof payload.user === 'object'
    ? payload.user
    : payload) as Record<string, unknown>;
  const cap = (payload.capabilities && typeof payload.capabilities === 'object'
    ? payload.capabilities
    : u.capabilities && typeof u.capabilities === 'object'
      ? u.capabilities
      : {}) as Record<string, unknown>;

  const roles = Array.isArray(u.roles) ? u.roles.map(String) : u.role ? [String(u.role)] : [];
  const permissions = Array.isArray(u.permissions) ? u.permissions.map(String) : [];

  return {
    id: String(u.id || ''),
    username: u.username ? String(u.username) : null,
    name: String(u.name || u.username || '销售顾问'),
    email: u.email ? String(u.email) : null,
    phone: u.phone ? String(u.phone) : null,
    primaryStoreId: u.primaryStoreId ? String(u.primaryStoreId) : null,
    store: u.store ? String(u.store) : null,
    role: String(u.role || roles[0] || 'sales'),
    roles,
    permissions,
    type: String(u.type || 'user'),
    mustChangePassword: Boolean(payload.mustChangePassword ?? u.mustChangePassword),
    canAccessAdmin: Boolean(cap.canAccessAdmin),
    canAccessSales:
      typeof cap.canAccessSales === 'boolean'
        ? cap.canAccessSales
        : roles.includes('sales') || roles.includes('admin') || permissions.includes('portal:sales'),
    sessionId: payload.sessionId ? String(payload.sessionId) : u.sessionId ? String(u.sessionId) : null,
  };
}

function bindScopedStores(profile: SalesAdvisorProfile): void {
  setPreorderBagScope(profile.id);
  setFavoritesScope(profile.id);
  setNotificationsScope(profile.id);
  resumeNotificationPolling();
}

export function resetAllLocalSessionState(): void {
  bumpHttpAuthEpoch();
  inflightBootstrap = null;
  pauseNotificationPolling();
  clearMediaToken();
  clearPreorderBagMemory();
  clearFavoritesState();
  clearNotificationsState();
  clearSessionStore();
}

function getCurrentRoutePath(): string {
  try {
    const pages = getCurrentPages();
    const top = pages[pages.length - 1];
    return top?.route ? `/${top.route}` : '';
  } catch {
    return '';
  }
}

export function redirectToLoginPage(): void {
  if (redirectingToLogin) return;
  if (getCurrentRoutePath() === ROUTES.LOGIN) return;
  redirectingToLogin = true;
  wx.reLaunch({
    url: ROUTES.LOGIN,
    complete: () => {
      redirectingToLogin = false;
    },
  });
}

export function redirectToChangePasswordPage(): void {
  if (redirectingToChangePassword) return;
  if (getCurrentRoutePath() === ROUTES.CHANGE_PASSWORD) return;
  redirectingToChangePassword = true;
  wx.reLaunch({
    url: ROUTES.CHANGE_PASSWORD,
    complete: () => {
      redirectingToChangePassword = false;
    },
  });
}

async function hydrateSalesWorkspace(): Promise<{
  ok: boolean;
  authInvalid: boolean;
  forbidden: boolean;
  error?: string;
}> {
  const profileRes = await fetchSalesProfile();
  if (!profileRes.ok || !profileRes.data) {
    if (profileRes.status === 401) {
      return { ok: false, authInvalid: true, forbidden: false, error: profileRes.error || '会话已过期' };
    }
    if (profileRes.status === 403) {
      return { ok: false, authInvalid: false, forbidden: true, error: '当前账号暂无销售工作台访问权限' };
    }
    return {
      ok: false,
      authInvalid: false,
      forbidden: false,
      error: profileRes.error || '网络连接异常，请点击重试',
    };
  }

  setSalesAdvisorProfile(profileRes.data);
  await ensureMediaToken(true);
  bindScopedStores(profileRes.data);
  setSessionStatus('ready');
  return { ok: true, authInvalid: false, forbidden: false };
}

export async function refreshUnifiedSession(): Promise<boolean> {
  const refreshToken = getStoredRefreshToken();
  if (!refreshToken) return false;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await httpRequest<Record<string, unknown>>({
      path: API_ENDPOINTS.authRefresh,
      method: 'POST',
      skipAuth: true,
      skipRefresh: true,
      data: {
        refreshToken,
        clientSurface: CLIENT_SURFACE,
      },
    });

    if (res.ok && res.data) {
      const nextAccess = typeof res.data.accessToken === 'string' ? res.data.accessToken : null;
      const nextRefresh = typeof res.data.refreshToken === 'string' ? res.data.refreshToken : null;
      if (!nextAccess) return false;

      saveTokens(nextAccess, nextRefresh);
      setUnifiedUserProfile(normalizeUnifiedUser(res.data));
      void ensureMediaToken(true);
      return true;
    }

    // 409 CONCURRENT_REFRESH 5 秒同源并发宽限窗：抖动退避后重试一次
    if (res.status === 409 && res.code === 'CONCURRENT_REFRESH' && attempt === 0) {
      const jitter = 150 + Math.floor(Math.random() * 100);
      await sleep(jitter);
      continue;
    }

    return false;
  }

  return false;
}

export function initAuthRuntime(): void {
  hydrateSessionFromStorage();
  registerHttpAuthHooks({
    refreshSession: refreshUnifiedSession,
    onSessionExpired: () => {
      const hasAnyToken = Boolean(getStoredAccessToken() || getStoredRefreshToken());
      if (hasAnyToken || getSessionState().status !== 'unauthenticated') {
        resetAllLocalSessionState();
      }
      redirectToLoginPage();
    },
    onPasswordChangeRequired: () => {
      setSessionStatus('must_change_password');
      redirectToChangePasswordPage();
    },
  });
}

async function runBootstrapSalesSession(startEpoch: number): Promise<SessionBootStatusResult> {
  setSessionStatus('loading');
  const accessToken = getStoredAccessToken();
  const refreshToken = getStoredRefreshToken();

  if (!accessToken && !refreshToken) {
    resetAllLocalSessionState();
    return { status: 'unauthenticated' };
  }

  if (!accessToken && refreshToken) {
    const refreshed = await runSingleFlightRefresh();
    if (startEpoch !== getHttpAuthEpoch()) {
      return { status: 'unauthenticated' };
    }
    if (!refreshed) {
      resetAllLocalSessionState();
      return { status: 'unauthenticated' };
    }
  }

  const meRes = await httpRequest<Record<string, unknown>>({
    path: API_ENDPOINTS.authMe,
    method: 'GET',
  });

  if (startEpoch !== getHttpAuthEpoch()) {
    return { status: 'unauthenticated' };
  }

  if (!meRes.ok || !meRes.data) {
    if (meRes.status === 401) {
      resetAllLocalSessionState();
      return { status: 'unauthenticated' };
    }
    setSessionStatus('transient_error', meRes.error || '网络连接异常，请重试');
    return { status: 'transient_error', error: meRes.error || '网络连接异常，请重试' };
  }

  const user = normalizeUnifiedUser(meRes.data);
  setUnifiedUserProfile(user);

  if (user.mustChangePassword) {
    setSessionStatus('must_change_password');
    return { status: 'must_change_password' };
  }

  if (!user.canAccessSales) {
    setSessionStatus('forbidden', '当前账号未开通销售端工作台权限，请联系管理员分配门店销售角色');
    return { status: 'forbidden' };
  }

  const ws = await hydrateSalesWorkspace();
  if (startEpoch !== getHttpAuthEpoch()) {
    return { status: 'unauthenticated' };
  }
  if (!ws.ok) {
    if (ws.authInvalid) {
      resetAllLocalSessionState();
      return { status: 'unauthenticated' };
    }
    if (ws.forbidden) {
      setSessionStatus('forbidden', ws.error || '无权访问销售端');
      return { status: 'forbidden', error: ws.error };
    }
    setSessionStatus('transient_error', ws.error || '加载失败，请重试');
    return { status: 'transient_error', error: ws.error };
  }

  return { status: 'ready' };
}

export async function bootstrapSalesSession(): Promise<SessionBootStatusResult> {
  if (!inflightBootstrap) {
    const startEpoch = getHttpAuthEpoch();
    const promise = runBootstrapSalesSession(startEpoch).finally(() => {
      if (inflightBootstrap === promise) {
        inflightBootstrap = null;
      }
    });
    inflightBootstrap = promise;
  }
  return inflightBootstrap;
}

export interface SessionBootStatusResult {
  status: 'ready' | 'unauthenticated' | 'must_change_password' | 'forbidden' | 'transient_error';
  error?: string;
}

export async function loginWithPassword(
  username: string,
  password: string
): Promise<AuthActionResult> {
  const res = await httpRequest<Record<string, unknown>>({
    path: API_ENDPOINTS.authLogin,
    method: 'POST',
    skipAuth: true,
    skipRefresh: true,
    data: {
      username: username.trim(),
      password,
      clientSurface: CLIENT_SURFACE,
    },
  });

  if (!res.ok || !res.data) {
    return {
      ok: false,
      error: res.error || '登录失败，请检查账号和密码',
      retryAfter: res.retryAfter,
      remaining: res.remaining,
    };
  }

  const accessToken = typeof res.data.accessToken === 'string' ? res.data.accessToken : null;
  const refreshToken = typeof res.data.refreshToken === 'string' ? res.data.refreshToken : null;
  if (!accessToken) {
    return { ok: false, error: '服务端未下发小程序访问凭证，请检查后端版本' };
  }

  bumpHttpAuthEpoch();
  saveTokens(accessToken, refreshToken);
  const user = normalizeUnifiedUser(res.data);
  setUnifiedUserProfile(user);
  setLoginMethod('password');

  if (user.mustChangePassword) {
    setSessionStatus('must_change_password');
    return { ok: true, mustChangePassword: true };
  }

  if (!user.canAccessSales) {
    resetAllLocalSessionState();
    return {
      ok: false,
      forbidden: true,
      error: '该账号未配置销售工作台权限，请联系管理员开通',
    };
  }

  const ws = await hydrateSalesWorkspace();
  if (!ws.ok) {
    return { ok: false, forbidden: ws.forbidden, error: ws.error || '初始化工作台失败' };
  }

  return { ok: true };
}

function requestWxLoginCode(): Promise<string> {
  return new Promise((resolve, reject) => {
    wx.login({
      success: (res) => {
        if (res.code) resolve(res.code);
        else reject(new Error('未能获取微信登录凭证'));
      },
      fail: (err) => reject(new Error(err?.errMsg || '微信登录调用失败')),
    });
  });
}

export async function loginWithWechat(): Promise<AuthActionResult> {
  let code = '';
  try {
    code = await requestWxLoginCode();
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '获取微信登录凭证失败' };
  }

  const res = await httpRequest<Record<string, unknown>>({
    path: API_ENDPOINTS.authWechatLogin,
    method: 'POST',
    skipAuth: true,
    skipRefresh: true,
    data: {
      code,
      clientSurface: CLIENT_SURFACE,
    },
  });

  if (!res.ok || !res.data) {
    const errText = res.error || '微信登录失败';
    if (res.status === 503 || errText.includes('微信登录未配置')) {
      setWechatConfigured(false);
      return { ok: false, wechatNotConfigured: true, error: '当前环境尚未配置微信登录' };
    }
    if (
      res.code === 'WECHAT_NOT_BOUND' ||
      (res.status === 401 && errText.includes('尚未绑定'))
    ) {
      setWechatConfigured(true);
      return {
        ok: false,
        needBind: true,
        error: '当前微信尚未绑定成员账号，请先用账号密码登录并自动绑定',
      };
    }
    return { ok: false, error: errText };
  }

  setWechatConfigured(true);
  const accessToken = typeof res.data.accessToken === 'string' ? res.data.accessToken : null;
  const refreshToken = typeof res.data.refreshToken === 'string' ? res.data.refreshToken : null;
  if (!accessToken) {
    return { ok: false, error: '微信登录未返回有效令牌' };
  }

  bumpHttpAuthEpoch();
  saveTokens(accessToken, refreshToken);
  const user = normalizeUnifiedUser(res.data);
  setUnifiedUserProfile(user);
  setLoginMethod('wechat');

  if (user.mustChangePassword) {
    setSessionStatus('must_change_password');
    return { ok: true, mustChangePassword: true };
  }

  if (!user.canAccessSales) {
    resetAllLocalSessionState();
    return {
      ok: false,
      forbidden: true,
      error: '该微信绑定的账号未配置销售端权限',
    };
  }

  const ws = await hydrateSalesWorkspace();
  if (!ws.ok) {
    return { ok: false, forbidden: ws.forbidden, error: ws.error || '初始化工作台失败' };
  }

  return { ok: true };
}

export async function bindWechatAccount(): Promise<{ ok: boolean; error?: string; notConfigured?: boolean }> {
  let code = '';
  try {
    code = await requestWxLoginCode();
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '获取微信授权码失败' };
  }

  const res = await httpRequest({
    path: API_ENDPOINTS.salesBindWechat,
    method: 'POST',
    data: { code },
  });

  if (!res.ok) {
    const errText = res.error || '绑定微信失败';
    if (res.status === 503 || errText.includes('微信登录未配置')) {
      setWechatConfigured(false);
      return { ok: false, notConfigured: true, error: '当前环境尚未配置微信登录' };
    }
    return { ok: false, error: errText };
  }

  setWechatConfigured(true);
  return { ok: true };
}

export async function changeOwnPassword(
  currentPassword: string,
  newPassword: string
): Promise<AuthActionResult> {
  const res = await httpRequest<{ accessToken?: string; expiresIn?: number }>({
    path: API_ENDPOINTS.authChangePassword,
    method: 'POST',
    data: {
      currentPassword,
      newPassword,
      clientSurface: CLIENT_SURFACE,
    },
  });

  if (!res.ok) {
    return { ok: false, error: res.error || '修改密码失败' };
  }

  if (res.data?.accessToken) {
    saveTokens(res.data.accessToken, null);
  }

  const currentUser = getSessionState().user;
  if (currentUser) {
    setUnifiedUserProfile({ ...currentUser, mustChangePassword: false });
  }

  if (getSessionState().status === 'must_change_password') {
    const ws = await hydrateSalesWorkspace();
    if (!ws.ok) {
      return { ok: false, error: ws.error || '改密成功，但工作台初始化失败，请重新登录' };
    }
  } else {
    void ensureMediaToken(true);
  }

  return { ok: true };
}

export async function logoutCurrentDevice(): Promise<void> {
  const refreshToken = getStoredRefreshToken();
  await Promise.allSettled([
    httpRequest({
      path: API_ENDPOINTS.salesLogout,
      method: 'POST',
      skipRefresh: true,
    }),
    httpRequest({
      path: API_ENDPOINTS.authLogout,
      method: 'POST',
      skipRefresh: true,
      data: refreshToken ? { refreshToken } : undefined,
    }),
  ]);
  resetAllLocalSessionState();
  redirectToLoginPage();
}

export async function logoutAllDevices(): Promise<{ ok: boolean; error?: string }> {
  const results = await Promise.allSettled([
    httpRequest({ path: API_ENDPOINTS.salesLogoutAll, method: 'POST', skipRefresh: true }),
    httpRequest({ path: API_ENDPOINTS.authLogoutAll, method: 'POST', skipRefresh: true }),
  ]);

  const anyOk = results.some((r) => r.status === 'fulfilled' && r.value.ok);
  resetAllLocalSessionState();
  redirectToLoginPage();
  return anyOk ? { ok: true } : { ok: false, error: '已清除本机登录态' };
}

export async function ensurePageSessionReady(): Promise<boolean> {
  const current = getSessionState();
  if (current.status === 'ready' && current.salesProfile) {
    void ensureMediaToken();
    return true;
  }

  const boot = await bootstrapSalesSession();
  if (boot.status === 'ready') return true;
  if (boot.status === 'must_change_password') {
    redirectToChangePasswordPage();
    return false;
  }
  if (boot.status === 'unauthenticated') {
    redirectToLoginPage();
    return false;
  }
  return false;
}
