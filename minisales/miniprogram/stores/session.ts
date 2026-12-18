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

export function hydrateSessionFromStorage(): void {
  try {
    const user = (wx.getStorageSync(STORAGE_KEYS.USER_PROFILE) as UnifiedUserProfile) || null;
    const salesProfile =
      (wx.getStorageSync(STORAGE_KEYS.SALES_PROFILE) as SalesAdvisorProfile) || null;
    const storedActiveStore =
      (wx.getStorageSync(STORAGE_KEYS.ACTIVE_STORE_ID) as string) || null;
    const loginMethod =
      (wx.getStorageSync(STORAGE_KEYS.LOGIN_METHOD) as 'password' | 'wechat' | '') || null;
    const wechatFlag = wx.getStorageSync(STORAGE_KEYS.WECHAT_ENABLED);

    state = {
      ...state,
      user: user && typeof user === 'object' ? user : null,
      salesProfile: salesProfile && typeof salesProfile === 'object' ? salesProfile : null,
      activeStoreId: storedActiveStore || salesProfile?.storeId || salesProfile?.salesStores?.[0]?.id || null,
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
  let nextActiveStore = state.activeStoreId;
  if (profile) {
    const allowedIds = profile.salesStores.map((s) => s.id);
    if (!nextActiveStore || (allowedIds.length > 0 && !allowedIds.includes(nextActiveStore))) {
      nextActiveStore = profile.storeId || profile.salesStores[0]?.id || null;
    }
  } else {
    nextActiveStore = null;
  }

  state = {
    ...state,
    salesProfile: profile,
    activeStoreId: nextActiveStore,
  };

  try {
    if (profile) {
      wx.setStorageSync(STORAGE_KEYS.SALES_PROFILE, profile);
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
  if (state.activeStoreId && profile.salesStores.length > 0) {
    const hit = profile.salesStores.find((s) => s.id === state.activeStoreId);
    if (hit) return hit.name;
  }
  return profile.store || profile.salesStores[0]?.name || '';
}
