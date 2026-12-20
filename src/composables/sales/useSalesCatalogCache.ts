/**
 * 销售端本地 IndexedDB 版本化目录缓存 (useSalesCatalogCache - SOTA Actor 架构)
 * ============================================================================
 *
 * - **单通道串行化 IDB Actor（FIFO 队列）**：全部 IndexedDB 读/写/清空操作串行入队，
 *   全量监听 `tx.oncomplete` / `tx.onerror` / `tx.onabort` 与 `db.onversionchange`，
 *   写事务内双检 `startEpoch === syncEpoch && activeScopeId === scopeId` 杜绝登出/切号乱序写回，
 *   遇 `QuotaExceededError` / 隐私模式自动熔断降级为纯内存模式；
 * - **任务身份安全锁 + 指数退避**：`finally` 仅按 `inFlightSync === task` 释放并发锁，
 *   同步失败执行 30s → 60s → 120s 指数退避抑制重试风暴；
 * - **非阻塞冷启动 SWR**：冷启动无快照时后台静默同步、前台交互立即返回 `null` 走实时 `/suggest`
 *   与 `facetsOnly=1`（绝不阻塞首屏打字 30s），全程透传调用方 `AbortSignal`；
 * - **精准款号回退判别**：中文/拼音/本地品牌/归一化 SPU 与货号本地 1ms 秒出；仅当输入符合纯 ASCII
 *   编码形态（`/^[A-Za-z0-9\s\-_!！/\\·.,]+$/` 且含数字或长度 >= 3）且本地无命中时回退服务端查
 *   `variant_upstream_codes`。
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
import { ensurePinyinForQuery } from '@/composables/usePinyinMatcher';
import { normalizeLookupToken } from '../../../shared/utils/upstream-code-normalizer.js';

const IDB_NAME = 'kk_sales_catalog_cache_v1';
const IDB_VERSION = 1;
const IDB_STORE = 'snapshots';
const REVALIDATE_INTERVAL_MS = 120_000;
const MAX_STALE_MS = 24 * 60 * 60 * 1000;
const FAILURE_BACKOFF_BASE_MS = 30_000;
const FAILURE_BACKOFF_MAX_MS = 120_000;
const ASCII_CODE_SHAPE_RE = /^[A-Za-z0-9\s\-_!！/\\·.,]+$/;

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

export interface LocalCatalogQueryOptions {
  signal?: AbortSignal;
}

export interface EnsureSnapshotOptions {
  /** 是否阻塞等待冷启动网络同步完成；默认 false（非阻塞 SWR） */
  waitForNetwork?: boolean;
  signal?: AbortSignal;
}

let activeScopeId: string | null = null;
let memorySnapshot: SalesLocalCatalogSnapshot | null = null;
let lastCheckedAt = 0;
let inFlightSync: Promise<SalesLocalCatalogSnapshot | null> | null = null;
let activeController: AbortController | null = null;
let syncEpoch = 0;
let consecutiveFailures = 0;
let backoffUntil = 0;

// 单通道串行化 IDB Actor（FIFO 队列）与熔断降级状态
let idbActorQueue: Promise<unknown> = Promise.resolve();
let idbDegraded = false;

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined' && typeof indexedDB.open === 'function';
}

function isQuotaOrPrivacyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = String((err as { name?: unknown }).name || '');
  const message = String((err as { message?: unknown }).message || '');
  return (
    name === 'QuotaExceededError' ||
    name === 'SecurityError' ||
    name === 'InvalidStateError' ||
    name === 'UnknownError' ||
    /quota/i.test(message)
  );
}

function markIdbDegradedIfNeeded(err: unknown): void {
  if (isQuotaOrPrivacyError(err)) {
    idbDegraded = true;
  }
}

function enqueueIdbActor<T>(operation: () => Promise<T>, fallback: T): Promise<T> {
  const run = idbActorQueue.then(
    () => operation(),
    () => operation()
  );
  const safeRun = run.catch((err: unknown) => {
    markIdbDegradedIfNeeded(err);
    return fallback;
  });
  idbActorQueue = safeRun.then(
    () => undefined,
    () => undefined
  );
  return safeRun;
}

function safeCloseDb(db: IDBDatabase | null | undefined): void {
  if (!db) return;
  try {
    db.close();
  } catch {
    // 忽略重复关闭或已销毁连接异常
  }
}

function openCatalogDb(allowWhenDegraded = false): Promise<IDBDatabase | null> {
  if (!hasIndexedDb() || (idbDegraded && !allowWhenDegraded)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null): void => {
      if (settled) return;
      settled = true;
      resolve(db);
    };

    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE, { keyPath: 'scopeId' });
          }
        } catch (err: unknown) {
          markIdbDegradedIfNeeded(err);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (db) {
          db.onversionchange = () => {
            safeCloseDb(db);
          };
        }
        finish(db ?? null);
      };
      req.onerror = () => {
        markIdbDegradedIfNeeded(req.error);
        finish(null);
      };
      req.onblocked = () => {
        finish(null);
      };
    } catch (err: unknown) {
      markIdbDegradedIfNeeded(err);
      finish(null);
    }
  });
}

function readIdbSnapshot(
  scopeId: string,
  expectedEpoch: number
): Promise<SalesLocalCatalogSnapshot | null> {
  if (idbDegraded || !hasIndexedDb()) {
    return Promise.resolve(null);
  }
  return enqueueIdbActor<SalesLocalCatalogSnapshot | null>(async () => {
    if (idbDegraded || expectedEpoch !== syncEpoch || activeScopeId !== scopeId) {
      return null;
    }
    const db = await openCatalogDb(false);
    if (!db) return null;

    return new Promise((resolve) => {
      let settled = false;
      let captured: SalesLocalCatalogSnapshot | null = null;
      const finish = (val: SalesLocalCatalogSnapshot | null): void => {
        if (settled) return;
        settled = true;
        safeCloseDb(db);
        resolve(val);
      };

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
            captured = val as SalesLocalCatalogSnapshot;
          }
        };
        req.onerror = () => {
          markIdbDegradedIfNeeded(req.error);
          finish(null);
        };
        tx.oncomplete = () => finish(captured);
        tx.onerror = () => {
          markIdbDegradedIfNeeded(tx.error);
          finish(null);
        };
        tx.onabort = () => {
          markIdbDegradedIfNeeded(tx.error);
          finish(null);
        };
      } catch (err: unknown) {
        markIdbDegradedIfNeeded(err);
        finish(null);
      }
    });
  }, null);
}

function writeIdbSnapshot(
  record: SalesLocalCatalogSnapshot,
  expectedEpoch: number
): Promise<boolean> {
  if (
    idbDegraded ||
    !hasIndexedDb() ||
    expectedEpoch !== syncEpoch ||
    activeScopeId !== record.scopeId
  ) {
    return Promise.resolve(false);
  }

  return enqueueIdbActor<boolean>(async () => {
    // 队列调度前首次检查 epoch 与作用域，阻断已登出/已切号的过期写任务
    if (idbDegraded || expectedEpoch !== syncEpoch || activeScopeId !== record.scopeId) {
      return false;
    }

    const db = await openCatalogDb(false);
    if (!db) return false;

    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        safeCloseDb(db);
        resolve(ok);
      };

      try {
        // 写事务前二次校验 epoch，防止 openCatalogDb 异步期间发生登出或切号
        if (idbDegraded || expectedEpoch !== syncEpoch || activeScopeId !== record.scopeId) {
          finish(false);
          return;
        }
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.oncomplete = () => finish(true);
        tx.onerror = () => {
          markIdbDegradedIfNeeded(tx.error);
          finish(false);
        };
        tx.onabort = () => {
          markIdbDegradedIfNeeded(tx.error);
          finish(false);
        };

        // 写事务内双检 startEpoch === syncEpoch
        if (expectedEpoch !== syncEpoch || activeScopeId !== record.scopeId) {
          try {
            tx.abort();
          } catch {
            // ignore
          }
          finish(false);
          return;
        }

        const store = tx.objectStore(IDB_STORE);
        const putReq = store.put(record);
        putReq.onerror = () => {
          markIdbDegradedIfNeeded(putReq.error);
        };
      } catch (err: unknown) {
        markIdbDegradedIfNeeded(err);
        finish(false);
      }
    });
  }, false);
}

function clearAllIdbSnapshots(): Promise<void> {
  if (!hasIndexedDb()) {
    return Promise.resolve();
  }
  return enqueueIdbActor<void>(async () => {
    // 清空操作即使已因配额触发熔断也尽量执行，确保登出后不残留历史账号快照
    const db = await openCatalogDb(true);
    if (!db) return;

    return new Promise((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        safeCloseDb(db);
        resolve();
      };

      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.oncomplete = () => finish();
        tx.onerror = () => finish();
        tx.onabort = () => finish();
        tx.objectStore(IDB_STORE).clear();
      } catch {
        finish();
      }
    });
  }, undefined);
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(null);

  return new Promise<T | null>((resolve) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      resolve(null);
    };

    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        resolve(signal.aborted ? null : value);
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        resolve(null);
      }
    );
  });
}

function isFreshSnapshot(snapshot: SalesLocalCatalogSnapshot | null): boolean {
  if (!snapshot) return false;
  return Date.now() - Number(snapshot.syncedAt || 0) <= MAX_STALE_MS;
}

function recordSyncSuccess(): void {
  consecutiveFailures = 0;
  backoffUntil = 0;
}

function recordSyncFailure(): void {
  consecutiveFailures += 1;
  const delay = Math.min(
    FAILURE_BACKOFF_MAX_MS,
    FAILURE_BACKOFF_BASE_MS * Math.pow(2, consecutiveFailures - 1)
  );
  backoffUntil = Date.now() + delay;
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
  consecutiveFailures = 0;
  backoffUntil = 0;
}

/**
 * 会话清理（登出 / 401 失效 / 跨号切换时调用）：同步推进 epoch 清内存与中止在途请求，
 * 并在同一 FIFO IDB Actor 队列中串行清除 IndexedDB 持久化快照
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
  idbDegraded = false;
  idbActorQueue = Promise.resolve();
  clearMemoryOnly();
}

/** 测试诊断辅助：等待 FIFO IDB Actor 队列排空 */
export function flushSalesCatalogIdbQueueForTests(): Promise<void> {
  return idbActorQueue.then(() => undefined);
}

/** 测试诊断辅助：读取当前 IDB 熔断降级状态与退避状态 */
export function getSalesCatalogCacheDiagnosticsForTests(): {
  idbDegraded: boolean;
  consecutiveFailures: number;
  backoffUntil: number;
  syncEpoch: number;
  hasInFlightSync: boolean;
} {
  return {
    idbDegraded,
    consecutiveFailures,
    backoffUntil,
    syncEpoch,
    hasInFlightSync: Boolean(inFlightSync),
  };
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

  const revalidateInBackground = async (
    force = false
  ): Promise<SalesLocalCatalogSnapshot | null> => {
    const scope = activeScopeId;
    const catalogEndpoint = (API as Record<string, unknown>).SALES_PRODUCT_CATALOG_INDEX;
    if (!scope || typeof catalogEndpoint !== 'string' || !catalogEndpoint) {
      return isFreshSnapshot(memorySnapshot) ? memorySnapshot : null;
    }

    const now = Date.now();
    if (!force && backoffUntil > now) {
      return isFreshSnapshot(memorySnapshot) ? memorySnapshot : null;
    }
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

    const task: Promise<SalesLocalCatalogSnapshot | null> = (async (): Promise<SalesLocalCatalogSnapshot | null> => {
      try {
        const response = await requestSales(url, {
          signal: controller.signal,
          headers,
        });

        if (startEpoch !== syncEpoch || activeScopeId !== scope) {
          return null;
        }

        if (response?.status === 304) {
          recordSyncSuccess();
          lastCheckedAt = Date.now();
          if (currentLocal) {
            const refreshedLocal: SalesLocalCatalogSnapshot = {
              ...currentLocal,
              syncedAt: lastCheckedAt,
            };
            memorySnapshot = refreshedLocal;
            void writeIdbSnapshot(refreshedLocal, startEpoch);
            return refreshedLocal;
          }
          return null;
        }

        const json = await response.json();
        if (startEpoch !== syncEpoch || activeScopeId !== scope) {
          return null;
        }

        const payload = json?.data;
        if (!json?.success || !payload) {
          recordSyncFailure();
          return currentLocal;
        }

        if (payload.available === false) {
          recordSyncSuccess();
          lastCheckedAt = Date.now();
          return currentLocal;
        }

        if (payload.notModified) {
          recordSyncSuccess();
          lastCheckedAt = Date.now();
          if (currentLocal) {
            const refreshedLocal: SalesLocalCatalogSnapshot = {
              ...currentLocal,
              syncedAt: lastCheckedAt,
            };
            memorySnapshot = refreshedLocal;
            void writeIdbSnapshot(refreshedLocal, startEpoch);
            return refreshedLocal;
          }
          return null;
        }

        if (!Array.isArray(payload.items) || !Array.isArray(payload.categories)) {
          recordSyncFailure();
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

        if (startEpoch !== syncEpoch || activeScopeId !== scope) {
          return null;
        }

        recordSyncSuccess();
        memorySnapshot = nextSnapshot;
        lastCheckedAt = nextSnapshot.syncedAt;
        // 通过 FIFO IDB Actor 持久化（含 tx.onabort 兜底与 QuotaExceeded 降级，绝不死锁）
        await writeIdbSnapshot(nextSnapshot, startEpoch);
        return nextSnapshot;
      } catch (err: unknown) {
        if (isAbortError(err) || startEpoch !== syncEpoch || activeScopeId !== scope) {
          return null;
        }
        if (isAppError(err) && err.status === 304) {
          recordSyncSuccess();
          lastCheckedAt = Date.now();
          if (currentLocal) {
            const refreshedLocal: SalesLocalCatalogSnapshot = {
              ...currentLocal,
              syncedAt: lastCheckedAt,
            };
            memorySnapshot = refreshedLocal;
            void writeIdbSnapshot(refreshedLocal, startEpoch);
            return refreshedLocal;
          }
          return null;
        }
        recordSyncFailure();
        return currentLocal;
      } finally {
        if (activeController === controller) {
          activeController = null;
        }
        // 任务身份安全锁：仅清理自身，绝不误清切换后新作用域的并发同步任务
        if (inFlightSync === task) {
          inFlightSync = null;
        }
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
      const stored = await readIdbSnapshot(clean, startEpoch);
      if (startEpoch !== syncEpoch || activeScopeId !== clean) return;
      if (stored && isFreshSnapshot(stored) && !memorySnapshot) {
        memorySnapshot = stored;
      }
      await revalidateInBackground(false);
    })();
  };

  const ensureSnapshotReady = async (
    options: EnsureSnapshotOptions = {}
  ): Promise<SalesLocalCatalogSnapshot | null> => {
    const { waitForNetwork = false, signal } = options;
    if (signal?.aborted) return null;

    const scope = activeScopeId;
    if (!scope) return null;
    const startEpoch = syncEpoch;

    if (memorySnapshot && memorySnapshot.scopeId === scope && isFreshSnapshot(memorySnapshot)) {
      if (Date.now() - lastCheckedAt >= REVALIDATE_INTERVAL_MS && Date.now() >= backoffUntil) {
        void revalidateInBackground(false);
      }
      return memorySnapshot;
    }

    const stored = await raceWithAbort(readIdbSnapshot(scope, startEpoch), signal);
    if (signal?.aborted || startEpoch !== syncEpoch || activeScopeId !== scope) {
      return null;
    }

    if (memorySnapshot && memorySnapshot.scopeId === scope && isFreshSnapshot(memorySnapshot)) {
      return memorySnapshot;
    }

    if (stored && isFreshSnapshot(stored)) {
      memorySnapshot = stored;
      if (Date.now() - lastCheckedAt >= REVALIDATE_INTERVAL_MS && Date.now() >= backoffUntil) {
        void revalidateInBackground(false);
      }
      return stored;
    }

    // 冷启动无本地快照：后台静默同步，默认非阻塞立即返回 null 让交互直连轻量实时接口
    const syncTask = revalidateInBackground(false);
    if (!waitForNetwork) {
      return null;
    }
    return raceWithAbort(syncTask, signal);
  };

  const tryLocalSuggestions = async (
    rawQuery: string,
    limit = 10,
    options: LocalCatalogQueryOptions = {}
  ) => {
    if (options.signal?.aborted) return null;
    const snapshot = await ensureSnapshotReady({
      waitForNetwork: false,
      signal: options.signal,
    });
    if (!snapshot || options.signal?.aborted) return null;

    const trimmed = String(rawQuery || '').trim();
    if (!trimmed) {
      return buildDiscoveryFromSnapshot(snapshot);
    }

    const isAsciiCodeShape = ASCII_CODE_SHAPE_RE.test(trimmed);
    const normCode = isAsciiCodeShape ? normalizeLookupToken(trimmed) : '';
    const hasCodeDigit = /\d/.test(normCode);
    const looksLikeCode =
      isAsciiCodeShape && Boolean(normCode) && (hasCodeDigit || normCode.length >= 3);

    const localCodeMatches = new Map<
      string,
      { code: string; isExact: boolean; isPrefix: boolean }
    >();
    let hasDirectBrandMatch = false;

    if (looksLikeCode) {
      for (const item of snapshot.items) {
        const spuNorm = item.spu ? normalizeLookupToken(item.spu) : '';
        const codeNorm = item.productCode ? normalizeLookupToken(item.productCode) : '';
        const brandNorm = item.brand ? normalizeLookupToken(item.brand) : '';

        if (brandNorm && brandNorm.includes(normCode)) {
          hasDirectBrandMatch = true;
        }

        if (spuNorm && spuNorm.includes(normCode)) {
          localCodeMatches.set(item.id, {
            code: item.spu,
            isExact: spuNorm === normCode,
            isPrefix: spuNorm.startsWith(normCode),
          });
        } else if (codeNorm && codeNorm.includes(normCode)) {
          localCodeMatches.set(item.id, {
            code: item.productCode,
            isExact: codeNorm === normCode,
            isPrefix: codeNorm.startsWith(normCode),
          });
        }
      }
    }

    // 仅当用户输入拉丁拼音候选词时按需动态加载 pinyin-vendor（首屏/中文/款号搜索零下载）
    await ensurePinyinForQuery(trimmed);
    if (options.signal?.aborted) return null;

    const localResult = buildSuggestionsFromSnapshot(snapshot, trimmed, limit, localCodeMatches);
    const hasLocalSuggestions =
      Array.isArray(localResult?.suggestions) && localResult.suggestions.length > 0;

    // 优先本地命中：中文/拼音/品牌/归一化 SPU 货号 1ms 秒出；
    // 仅当输入符合纯 ASCII 编码形态且本地既无联想命中也未命中 SPU/货号/品牌时，回退服务端查 variant_upstream_codes
    if (looksLikeCode && !hasLocalSuggestions && localCodeMatches.size === 0 && !hasDirectBrandMatch) {
      return null;
    }

    return localResult;
  };

  const tryLocalFilterPreview = async (
    params: LocalFilterPreviewParams = {},
    options: LocalCatalogQueryOptions = {}
  ) => {
    if (options.signal?.aborted) return null;
    const trimmedSearch = String(params.search || '').trim();
    // 带搜索词时涉及 FTS description 正文与变体编码召回，交由服务端确保 100% 精确计数
    if (trimmedSearch) {
      return null;
    }

    const snapshot = await ensureSnapshotReady({
      waitForNetwork: false,
      signal: options.signal,
    });
    if (!snapshot || options.signal?.aborted) return null;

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
