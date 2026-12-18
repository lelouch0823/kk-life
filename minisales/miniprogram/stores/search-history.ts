import { STORAGE_KEYS } from '../config/api';
import { getSessionState } from './session';

const MAX_HISTORY_ITEMS = 10;

function resolveScopeKey(prefix: string): string {
  const spId = getSessionState().salesProfile?.id || 'guest';
  return `${prefix}${spId}`;
}

export function loadSearchHistory(): string[] {
  try {
    const raw = wx.getStorageSync(resolveScopeKey(STORAGE_KEYS.SEARCH_HISTORY_PREFIX));
    if (Array.isArray(raw)) {
      return raw.map((x) => String(x || '').trim()).filter(Boolean).slice(0, MAX_HISTORY_ITEMS);
    }
  } catch {
    // ignore
  }
  return [];
}

export function recordSearchHistory(keyword: string): string[] {
  const clean = String(keyword || '').trim();
  const current = loadSearchHistory();
  if (!clean) return current;
  const next = [clean, ...current.filter((item) => item !== clean)].slice(0, MAX_HISTORY_ITEMS);
  try {
    wx.setStorageSync(resolveScopeKey(STORAGE_KEYS.SEARCH_HISTORY_PREFIX), next);
  } catch {
    // ignore
  }
  return next;
}

export function clearSearchHistory(): string[] {
  try {
    wx.removeStorageSync(resolveScopeKey(STORAGE_KEYS.SEARCH_HISTORY_PREFIX));
  } catch {
    // ignore
  }
  return [];
}

export type CatalogViewMode = 'grid' | 'list';

export function loadPreferredViewMode(): CatalogViewMode {
  try {
    const raw = wx.getStorageSync(resolveScopeKey(STORAGE_KEYS.VIEW_MODE_PREFIX));
    return raw === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}

export function savePreferredViewMode(mode: CatalogViewMode): void {
  try {
    wx.setStorageSync(resolveScopeKey(STORAGE_KEYS.VIEW_MODE_PREFIX), mode);
  } catch {
    // ignore
  }
}
