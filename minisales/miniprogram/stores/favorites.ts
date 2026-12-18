import {
  addSalesFavorite,
  fetchFavoriteSummary,
  removeSalesFavorite,
} from '../services/sales/favorites';

/**
 * 销售收藏夹状态（1:1 对齐 Web useSalesFavorites.ts）：
 * - 按 salespersonId 严格隔离，防切号串数据
 * - mutationEpoch + recentMutations 防止在途 summary 回包覆盖本地乐观收藏操作
 * - 乐观更新 + 失败回滚 + 跨 Tab version 通知
 */

export interface FavoritesState {
  scopeId: string | null;
  initialized: boolean;
  totalCount: number;
  favoriteIds: string[];
  version: number;
}

type FavoritesListener = (state: FavoritesState) => void;

const listeners = new Set<FavoritesListener>();

let scopeId: string | null = null;
let initialized = false;
let favoriteIdSet = new Set<string>();
const pendingProductIds = new Set<string>();
let version = 0;
let summarySeq = 0;
let scopeEpoch = 0;
let mutationEpoch = 0;
const recentMutations = new Map<string, { favorited: boolean; epoch: number }>();

function emit(): void {
  const snapshot = getFavoritesState();
  listeners.forEach((fn) => {
    try {
      fn(snapshot);
    } catch {
      // ignore
    }
  });
}

export function getFavoritesState(): FavoritesState {
  return {
    scopeId,
    initialized,
    totalCount: favoriteIdSet.size,
    favoriteIds: Array.from(favoriteIdSet),
    version,
  };
}

export function subscribeFavorites(listener: FavoritesListener): () => void {
  listeners.add(listener);
  listener(getFavoritesState());
  return () => {
    listeners.delete(listener);
  };
}

export function isProductFavorited(productId?: string | null): boolean {
  const clean = String(productId || '').trim();
  return Boolean(clean && favoriteIdSet.has(clean));
}

export function setFavoritesScope(salespersonId: string | null | undefined): void {
  const clean = String(salespersonId || '').trim() || null;
  if (clean === scopeId) return;

  scopeId = clean;
  scopeEpoch += 1;
  summarySeq += 1;
  mutationEpoch += 1;
  initialized = false;
  favoriteIdSet = new Set<string>();
  pendingProductIds.clear();
  recentMutations.clear();
  version += 1;
  emit();

  if (clean) {
    void refreshFavoritesSummary();
  }
}

export function clearFavoritesState(): void {
  setFavoritesScope(null);
}

export async function refreshFavoritesSummary(): Promise<boolean> {
  if (!scopeId) return false;
  const seq = ++summarySeq;
  const startScopeEpoch = scopeEpoch;
  const startMutationEpoch = mutationEpoch;

  const res = await fetchFavoriteSummary();
  if (seq !== summarySeq || startScopeEpoch !== scopeEpoch) {
    return false;
  }
  if (!res.ok) {
    return false;
  }

  const merged = new Set<string>(res.productIds);
  if (mutationEpoch !== startMutationEpoch) {
    for (const [pid, record] of recentMutations.entries()) {
      if (record.epoch > startMutationEpoch) {
        if (record.favorited) merged.add(pid);
        else merged.delete(pid);
      }
    }
  }

  favoriteIdSet = merged;
  initialized = true;
  version += 1;
  emit();
  return true;
}

export async function toggleProductFavorite(productId: string): Promise<{
  ok: boolean;
  favorited: boolean;
  error: string | null;
}> {
  const pid = String(productId || '').trim();
  if (!pid || !scopeId) {
    return { ok: false, favorited: false, error: '当前未登录' };
  }
  if (pendingProductIds.has(pid)) {
    return { ok: false, favorited: favoriteIdSet.has(pid), error: null };
  }

  const startScopeEpoch = scopeEpoch;
  const prev = favoriteIdSet.has(pid);
  const next = !prev;

  pendingProductIds.add(pid);
  mutationEpoch += 1;
  recentMutations.set(pid, { favorited: next, epoch: mutationEpoch });

  const optimistic = new Set(favoriteIdSet);
  if (next) optimistic.add(pid);
  else optimistic.delete(pid);
  favoriteIdSet = optimistic;
  version += 1;
  emit();

  try {
    const res = next ? await addSalesFavorite(pid) : await removeSalesFavorite(pid);
    if (startScopeEpoch !== scopeEpoch) {
      return { ok: false, favorited: prev, error: null };
    }
    if (!res.ok) {
      // 回滚乐观变更
      const rolled = new Set(favoriteIdSet);
      if (prev) rolled.add(pid);
      else rolled.delete(pid);
      favoriteIdSet = rolled;
      mutationEpoch += 1;
      recentMutations.set(pid, { favorited: prev, epoch: mutationEpoch });
      version += 1;
      emit();
      return { ok: false, favorited: prev, error: res.error || '操作失败' };
    }
    return { ok: true, favorited: next, error: null };
  } finally {
    pendingProductIds.delete(pid);
  }
}
