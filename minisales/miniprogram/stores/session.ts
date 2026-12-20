import { STORAGE_KEYS } from '../config/api';

export interface SalesStoreItem {
  id: string;
  name: string;
  code: string;
}

export interface UnifiedUserProfile {
  id: string;
  username: string | null;
  name: string;
  email: string | null;
  phone: string | null;
  primaryStoreId: string | null;
  store: string | null;
  role: string;
  roles: string[];
  permissions: string[];
  type: string;
  mustChangePassword: boolean;
  canAccessAdmin: boolean;
  canAccessSales: boolean;
  sessionId: string | null;
}

export interface SalesAdvisorProfile {
  id: string;
  name: string;
  store: string | null;
  storeId: string | null;
  phone: string | null;
  sessionId: string | null;
  canAccessAdmin: boolean;
  salesStoreIds: string[];
  salesStores: SalesStoreItem[];
}

export type SessionBootStatus =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'unauthenticated'
  | 'must_change_password'
  | 'forbidden'
  | 'transient_error';

export interface SessionState {
  status: SessionBootStatus;
  user: UnifiedUserProfile | null;
  salesProfile: SalesAdvisorProfile | null;
  activeStoreId: string | null;
  loginMethod: 'password' | 'wechat' | null;
  wechatConfigured: boolean;
  lastError: string | null;
}

type SessionListener = (state: SessionState) => void;

const listeners = new Set<SessionListener>();

let state: SessionState = {
  status: 'idle',
  user: null,
  salesProfile: null,
  activeStoreId: null,
  loginMethod: null,
  wechatConfigured: true,
  lastError: null,
};

function emit(): void {
  const snapshot = getSessionState();
  listeners.forEach((fn) => {
    try {
      fn(snapshot);
    } catch {
      // ignore subscriber error
    }
  });
}

export function getSessionState(): SessionState {
  return { ...state };
}

export function subscribeSession(listener: SessionListener): () => void {
  listeners.add(listener);
  listener(getSessionState());
  return () => {
    listeners.delete(listener);
  };
}

function sanitizeStoredUser(raw: unknown): UnifiedUserProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = String(r.id || '').trim();
  if (!id) return null;
  const roles = Array.isArray(r.roles) ? r.roles.map((x) => String(x || '')).filter(Boolean) : [];
  const permissions = Array.isArray(r.permissions)
    ? r.permissions.map((x) => String(x || '')).filter(Boolean)
    : [];
  return {
    id,
    username: r.username ? String(r.username) : null,
    name: String(r.name || r.username || '销售顾问'),
    email: r.email ? String(r.email) : null,
    phone: r.phone ? String(r.phone) : null,
    primaryStoreId: r.primaryStoreId ? String(r.primaryStoreId) : null,
    store: r.store ? String(r.store) : null,
    role: String(r.role || roles[0] || 'sales'),
    roles,
    permissions,
    type: String(r.type || 'user'),
    mustChangePassword: Boolean(r.mustChangePassword),
    canAccessAdmin: Boolean(r.canAccessAdmin),
    canAccessSales: Boolean(r.canAccessSales),
    sessionId: r.sessionId ? String(r.sessionId) : null,
  };
}

function sanitizeStoredSalesProfile(raw: unknown): SalesAdvisorProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = String(r.id || '').trim();
  if (!id) return null;
  const salesStores: SalesStoreItem[] = Array.isArray(r.salesStores)
    ? r.salesStores
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          const sr = item as Record<string, unknown>;
          const sid = String(sr.id || '').trim();
          return sid ? { id: sid, name: String(sr.name || sid), code: String(sr.code || '') } : null;
        })
        .filter((x): x is SalesStoreItem => Boolean(x))
    : [];
  const salesStoreIds = Array.isArray(r.salesStoreIds)
    ? r.salesStoreIds.map((x) => String(x || '').trim()).filter(Boolean)
    : salesStores.map((s) => s.id);

  return {
    id,
    name: String(r.name || '销售顾问'),
    store: r.store ? String(r.store) : salesStores[0]?.name || null,
    storeId: r.storeId ? String(r.storeId) : salesStores[0]?.id || null,
    phone: r.phone ? String(r.phone) : null,
    sessionId: r.sessionId ? String(r.sessionId) : null,
    canAccessAdmin: Boolean(r.canAccessAdmin),
    salesStoreIds,
    salesStores,
  };
}

export function hydrateSessionFromStorage(): void {
  try {
    const user = sanitizeStoredUser(wx.getStorageSync(STORAGE_KEYS.USER_PROFILE));
    const salesProfile = sanitizeStoredSalesProfile(wx.getStorageSync(STORAGE_KEYS.SALES_PROFILE));
    const rawActiveStore = wx.getStorageSync(STORAGE_KEYS.ACTIVE_STORE_ID);
    const storedActiveStore =
      typeof rawActiveStore === 'string' && rawActiveStore.trim() ? rawActiveStore.trim() : null;
    const loginMethod = wx.getStorageSync(STORAGE_KEYS.LOGIN_METHOD);
    const wechatFlag = wx.getStorageSync(STORAGE_KEYS.WECHAT_ENABLED);

    state = {
      ...state,
      user,
      salesProfile,
      activeStoreId:
        storedActiveStore || salesProfile?.storeId || salesProfile?.salesStores?.[0]?.id || null,
      loginMethod: loginMethod === 'wechat' || loginMethod === 'password' ? loginMethod : null,
      wechatConfigured: wechatFlag === false ? false : true,
    };
  } catch {
    // ignore storage error
  }
}

export function setSessionStatus(status: SessionBootStatus, lastError: string | null = null): void {
  state = { ...state, status, lastError };
  emit();
}

export function setUnifiedUserProfile(user: UnifiedUserProfile | null): void {
  state = { ...state, user };
  try {
    if (user) {
      wx.setStorageSync(STORAGE_KEYS.USER_PROFILE, user);
    } else {
      wx.removeStorageSync(STORAGE_KEYS.USER_PROFILE);
    }
  } catch {
    // ignore
  }
  emit();
}

export function setSalesAdvisorProfile(profile: SalesAdvisorProfile | null): void {
  const safeProfile = profile ? sanitizeStoredSalesProfile(profile) : null;
  let nextActiveStore = state.activeStoreId;
  if (safeProfile) {
    const allowedIds = safeProfile.salesStores.map((s) => s.id);
    if (!nextActiveStore || (allowedIds.length > 0 && !allowedIds.includes(nextActiveStore))) {
      nextActiveStore = safeProfile.storeId || safeProfile.salesStores[0]?.id || null;
    }
  } else {
    nextActiveStore = null;
  }

  state = {
    ...state,
    salesProfile: safeProfile,
    activeStoreId: nextActiveStore,
  };

  try {
    if (safeProfile) {
      wx.setStorageSync(STORAGE_KEYS.SALES_PROFILE, safeProfile);
      if (nextActiveStore) {
        wx.setStorageSync(STORAGE_KEYS.ACTIVE_STORE_ID, nextActiveStore);
      }
    } else {
      wx.removeStorageSync(STORAGE_KEYS.SALES_PROFILE);
      wx.removeStorageSync(STORAGE_KEYS.ACTIVE_STORE_ID);
    }
  } catch {
    // ignore
  }
  emit();
}

export function setActiveStoreId(storeId: string | null): void {
  state = { ...state, activeStoreId: storeId };
  try {
    if (storeId) {
      wx.setStorageSync(STORAGE_KEYS.ACTIVE_STORE_ID, storeId);
    } else {
      wx.removeStorageSync(STORAGE_KEYS.ACTIVE_STORE_ID);
    }
  } catch {
    // ignore
  }
  emit();
}

export function setLoginMethod(method: 'password' | 'wechat' | null): void {
  state = { ...state, loginMethod: method };
  try {
    if (method) {
      wx.setStorageSync(STORAGE_KEYS.LOGIN_METHOD, method);
    } else {
      wx.removeStorageSync(STORAGE_KEYS.LOGIN_METHOD);
    }
  } catch {
    // ignore
  }
  emit();
}

export function setWechatConfigured(enabled: boolean): void {
  state = { ...state, wechatConfigured: enabled };
  try {
    wx.setStorageSync(STORAGE_KEYS.WECHAT_ENABLED, enabled);
  } catch {
    // ignore
  }
  emit();
}

export function clearSessionStore(): void {
  state = {
    status: 'unauthenticated',
    user: null,
    salesProfile: null,
    activeStoreId: null,
    loginMethod: state.loginMethod,
    wechatConfigured: state.wechatConfigured,
    lastError: null,
  };
  try {
    wx.removeStorageSync(STORAGE_KEYS.ACCESS_TOKEN);
    wx.removeStorageSync(STORAGE_KEYS.REFRESH_TOKEN);
    wx.removeStorageSync(STORAGE_KEYS.USER_PROFILE);
    wx.removeStorageSync(STORAGE_KEYS.SALES_PROFILE);
    wx.removeStorageSync(STORAGE_KEYS.ACTIVE_STORE_ID);
  } catch {
    // ignore
  }
  emit();
}

export function getAdvisorInitial(name?: string | null): string {
  const clean = String(name || '').trim();
  return clean ? clean.slice(0, 1).toUpperCase() : '';
}

export function getActiveStoreName(): string {
  const profile = state.salesProfile;
  if (!profile) return '';
  const stores = Array.isArray(profile.salesStores) ? profile.salesStores : [];
  if (state.activeStoreId && stores.length > 0) {
    const hit = stores.find((s) => s.id === state.activeStoreId);
    if (hit) return hit.name;
  }
  return profile.store || stores[0]?.name || '';
}
