/**
 * 销售端本地 IndexedDB 版本化目录缓存 (useSalesCatalogCache)
 * ============================================================
 *
 * - 按当前登录 `salespersonId` 分桶持久化至 IndexedDB（`kk_sales_catalog_cache_v1`），
 *   退出登录 / 401 失效 / 切号时经 `registerSessionStore` 彻底清空内存与本地存储；
 * - 仅存储白名单脱敏选品字段（与服务端 `toClientCatalogIndex()` 对齐，零采购成本、零运营阈值、零客户隐私）；
 * - 带 `generation` 版本号每 2 分钟后台轻量校验一次（一致时服务端 0 D1 读直接返回 `notModified` / `304`）；
 * - 用于驱动本地 1~3ms 零网络请求的 `/suggest`（发现态 + 实时拼音/中文联想）与无搜索词 `facetsOnly` 筛选抽屉预览；
 *   真实商品列表卡片、详情页与下单 100% 走服务端实时接口。
 */

import { useRequestAdapters } from '@/composables/useRequestAdapters';
import { API } from '@/utils/constants';
import { isAbortError, isAppError } from '@/utils/app-error';
import { registerSessionStore } from '@/utils/session-cleanup';
import {
  buildDiscoveryFromSnapshot,
  buildSuggestionsFromSnapshot,
  queryCatalogFromSnapshot,
} from '../../../shared/utils/sales-catalog-query.js';
import { normalizeLookupToken } from '../../../shared/utils/upstream-code-normalizer.js';

const IDB_NAME = 'kk_sales_catalog_cache_v1';
const IDB_VERSION = 1;
const IDB_STORE = 'snapshots';
const REVALIDATE_INTERVAL_MS = 120_000;
const MAX_STALE_MS = 24 * 60 * 60 * 1000;

export interface SalesCatalogCategoryNode {
  id: string;
  name: string;
  parentId: string | null;
  sortOrder: number;
}

export interface SalesCatalogIndexItem {
  id: string;
  name: string;
  brand: string;
  series: string;
  category: string;
  spu: string;
  productCode: string;
  primaryImage: string | null;
  hasImages: boolean;
  currency: string;
  price: number;
  available: number;
  isLowStock: boolean;
  weight: number;
  createdAt: number;
  updatedAt: number;
  catIds: string[];
}

export interface SalesLocalCatalogSnapshot {
  scopeId: string;
  generation: string;
  builtAt: number;
  syncedAt: number;
  categories: SalesCatalogCategoryNode[];
  items: SalesCatalogIndexItem[];
}

export interface LocalFilterPreviewParams {
  search?: string;
  brands?: string[];
  categories?: string[];
  series?: string[];
  stockState?: string;
  minPrice?: number | null;
  maxPrice?: number | null;
}

let activeScopeId: string | null = null;
let memorySnapshot: SalesLocalCatalogSnapshot | null = null;
let lastCheckedAt = 0;
let inFlightSync: Promise<SalesLocalCatalogSnapshot | null> | null = null;
let activeController: AbortController | null = null;
let syncEpoch = 0;

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined' && typeof indexedDB.open === 'function';
}

function openCatalogDb(): Promise<IDBDatabase | null> {
  if (!hasIndexedDb()) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE, { keyPath: 'scopeId' });
          }
        } catch {
          // 忽略升级异常
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readIdbSnapshot(scopeId: string): Promise<SalesLocalCatalogSnapshot | null> {
  const db = await openCatalogDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      const req = store.get(scopeId);
      req.onsuccess = () => {
        const val = req.result;
        if (
          val &&
          val.scopeId === scopeId &&
          Array.isArray(val.items) &&
          Array.isArray(val.categories)
        ) {
          resolve(val as SalesLocalCatalogSnapshot);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
    } catch {
      try {
        db.close();
      } catch {
        // ignore
      }
      resolve(null);
    }
  });
}

async function writeIdbSnapshot(record: SalesLocalCatalogSnapshot): Promise<void> {
  const db = await openCatalogDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      store.put(record);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      try {
        db.close();
      } catch {
        // ignore
      }
      resolve();
    }
  });
}

async function clearAllIdbSnapshots(): Promise<void> {
  const db = await openCatalogDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).clear();
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      try {
        db.close();
      } catch {
        // ignore
      }
      resolve();
    }
  });
}

function isFreshSnapshot(snapshot: SalesLocalCatalogSnapshot | null): boolean {
  if (!snapshot) return false;
  return Date.now() - Number(snapshot.syncedAt || 0) <= MAX_STALE_MS;
}

function clearMemoryOnly(): void {
  syncEpoch += 1;
  if (activeController) {
    try {
      activeController.abort();
    } catch {
      // ignore
    }
    activeController = null;
  }
  memorySnapshot = null;
  lastCheckedAt = 0;
  inFlightSync = null;
}

/**
 * 会话清理（登出 / 401 失效 / 跨号切换时调用）：同步清内存与在途请求，并异步清除 IndexedDB 持久化快照
 */
export function clearSalesCatalogCacheSession(): void {
  activeScopeId = null;
  clearMemoryOnly();
  void clearAllIdbSnapshots();
}

registerSessionStore({
  clearMemoryAndTimers: clearSalesCatalogCacheSession,
});

/** 测试隔离辅助 */
export function resetSalesCatalogCacheForTests(): void {
  activeScopeId = null;
  clearMemoryOnly();
}

function resolveStockState(rawStockState?: string): string {
  const normalized = String(rawStockState || '').trim().toLowerCase();
  if (normalized === 'all') return 'all';
  if (normalized === 'out_of_stock') return 'out_of_stock';
  if (normalized === 'low_stock') return 'low_stock';
  return 'in_stock';
}

export function useSalesCatalogCache() {
  const { requestSales } = useRequestAdapters();

  const revalidateInBackground = async (force = false): Promise<SalesLocalCatalogSnapshot | null> => {
    const scope = activeScopeId;
    const catalogEndpoint = (API as Record<string, unknown>).SALES_PRODUCT_CATALOG_INDEX;
    if (!scope || typeof catalogEndpoint !== 'string' || !catalogEndpoint) {
      return isFreshSnapshot(memorySnapshot) ? memorySnapshot : null;
    }

    const now = Date.now();
    if (!force && lastCheckedAt > 0 && now - lastCheckedAt < REVALIDATE_INTERVAL_MS) {
      return isFreshSnapshot(memorySnapshot) ? memorySnapshot : null;
    }

    if (inFlightSync) {
      return inFlightSync;
    }

    const startEpoch = syncEpoch;
    const controller = new AbortController();
    activeController = controller;

    const currentLocal =
      memorySnapshot && memorySnapshot.scopeId === scope && isFreshSnapshot(memorySnapshot)
        ? memorySnapshot
        : null;

    const query = new URLSearchParams();
    if (currentLocal?.generation) {
      query.set('gen', currentLocal.generation);
    }
    const url = query.toString() ? `${catalogEndpoint}?${query.toString()}` : catalogEndpoint;
    const headers: Record<string, string> = {};
    if (currentLocal?.generation) {
      headers['If-None-Match'] = `"v2:${currentLocal.generation}"`;
    }

    const task = (async (): Promise<SalesLocalCatalogSnapshot | null> => {
      try {
        const response = await requestSales(url, {
          signal: controller.signal,
          headers,
        });

        if (startEpoch !== syncEpoch || activeScopeId !== scope) {
          return null;
        }

        if (response?.status === 304) {
          lastCheckedAt = Date.now();
          if (currentLocal) {
            currentLocal.syncedAt = lastCheckedAt;
            void writeIdbSnapshot(currentLocal);
          }
          return currentLocal;
        }

        const json = await response.json();
        if (startEpoch !== syncEpoch || activeScopeId !== scope) {
          return null;
        }

        const payload = json?.data;
        if (!json?.success || !payload || payload.available === false) {
          lastCheckedAt = Date.now();
          return currentLocal;
        }

        if (payload.notModified) {
          lastCheckedAt = Date.now();
          if (currentLocal) {
            currentLocal.syncedAt = lastCheckedAt;
            void writeIdbSnapshot(currentLocal);
          }
          return currentLocal;
        }

        if (!Array.isArray(payload.items) || !Array.isArray(payload.categories)) {
          return currentLocal;
        }

        const nextSnapshot: SalesLocalCatalogSnapshot = {
          scopeId: scope,
          generation: String(payload.generation ?? '0'),
          builtAt: Number(payload.builtAt || Date.now()),
          syncedAt: Date.now(),
          categories: payload.categories,
          items: payload.items,
        };

        memorySnapshot = nextSnapshot;
        lastCheckedAt = nextSnapshot.syncedAt;
        await writeIdbSnapshot(nextSnapshot);
        return nextSnapshot;
      } catch (err: unknown) {
        if (isAbortError(err)) {
          return null;
        }
        if (isAppError(err) && err.status === 304) {
          lastCheckedAt = Date.now();
          if (currentLocal) {
            currentLocal.syncedAt = lastCheckedAt;
            void writeIdbSnapshot(currentLocal);
          }
          return currentLocal;
        }
        return currentLocal;
      } finally {
        if (activeController === controller) {
          activeController = null;
        }
        inFlightSync = null;
      }
    })();

    inFlightSync = task;
    return task;
  };

  const setSalespersonScope = (scopeId: string | null): void => {
    const clean = scopeId ? String(scopeId).trim() : '';
    if (!clean) {
      activeScopeId = null;
      clearMemoryOnly();
      return;
    }
    if (activeScopeId === clean && memorySnapshot && memorySnapshot.scopeId === clean) {
      void revalidateInBackground(false);
      return;
    }

    activeScopeId = clean;
    clearMemoryOnly();
    const startEpoch = syncEpoch;

    void (async () => {
      const stored = await readIdbSnapshot(clean);
      if (startEpoch !== syncEpoch || activeScopeId !== clean) return;
      if (stored && isFreshSnapshot(stored)) {
        memorySnapshot = stored;
      }
      await revalidateInBackground(false);
    })();
  };

  const ensureSnapshotReady = async (): Promise<SalesLocalCatalogSnapshot | null> => {
    const scope = activeScopeId;
    if (!scope) return null;

    if (memorySnapshot && memorySnapshot.scopeId === scope && isFreshSnapshot(memorySnapshot)) {
      if (Date.now() - lastCheckedAt >= REVALIDATE_INTERVAL_MS) {
        void revalidateInBackground(false);
      }
      return memorySnapshot;
    }

    const stored = await readIdbSnapshot(scope);
    if (activeScopeId !== scope) return null;
    if (stored && isFreshSnapshot(stored)) {
      memorySnapshot = stored;
      if (Date.now() - lastCheckedAt >= REVALIDATE_INTERVAL_MS) {
        void revalidateInBackground(false);
      }
      return stored;
    }

    return revalidateInBackground(false);
  };

  const tryLocalSuggestions = async (rawQuery: string, limit = 10) => {
    const snapshot = await ensureSnapshotReady();
    if (!snapshot) return null;

    const trimmed = String(rawQuery || '').trim();
    if (!trimmed) {
      return buildDiscoveryFromSnapshot(snapshot);
    }

    const normCode = normalizeLookupToken(trimmed);
    const hasCodeDigit = /\d/.test(normCode);
    const looksLikeCode = Boolean(normCode) && (hasCodeDigit || normCode.length >= 3);

    if (looksLikeCode) {
      const lowerRaw = trimmed.toLowerCase();
      const hasDirectCodeMatch = snapshot.items.some(
        (item) =>
          (item.spu && String(item.spu).toLowerCase().includes(lowerRaw)) ||
          (item.productCode && String(item.productCode).toLowerCase().includes(lowerRaw))
      );
      // 可能在查上游供应商款号（variant_upstream_codes），本地未直接命中 SPU/货号时回退服务端确保 100% 召回
      if (!hasDirectCodeMatch) {
        return null;
      }
    }

    return buildSuggestionsFromSnapshot(snapshot, trimmed, limit);
  };

  const tryLocalFilterPreview = async (params: LocalFilterPreviewParams = {}) => {
    const trimmedSearch = String(params.search || '').trim();
    // 带搜索词时涉及 FTS description 正文与变体编码召回，交由服务端方案 3 确保 100% 精确计数
    if (trimmedSearch) {
      return null;
    }

    const snapshot = await ensureSnapshotReady();
    if (!snapshot) return null;

    const result = queryCatalogFromSnapshot(snapshot, {
      brands: params.brands || [],
      categories: params.categories || [],
      seriesList: params.series || [],
      stockState: resolveStockState(params.stockState),
      minPrice: params.minPrice ?? undefined,
      maxPrice: params.maxPrice ?? undefined,
      facetsOnly: true,
      includeFilters: true,
    });

    return {
      ok: true as const,
      total: Number(result.total || 0),
      ...(result.filters ? { filters: result.filters } : {}),
    };
  };

  return {
    setSalespersonScope,
    revalidateInBackground,
    ensureSnapshotReady,
    tryLocalSuggestions,
    tryLocalFilterPreview,
  };
}
