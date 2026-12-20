import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requestSales: vi.fn(),
}));

vi.mock('@/composables/useRequestAdapters', () => ({
  useRequestAdapters: () => ({
    requestSales: mocks.requestSales,
  }),
}));

vi.mock('@/utils/constants', () => ({
  API: {
    SALES_PRODUCTS: '/api/sales/products',
    SALES_PRODUCT_CATALOG_INDEX: '/api/sales/products/catalog-index',
    SALES_PRODUCT_SUGGEST: '/api/sales/products/suggest',
  },
}));

import {
  clearSalesCatalogCacheSession,
  flushSalesCatalogIdbQueueForTests,
  getSalesCatalogCacheDiagnosticsForTests,
  resetSalesCatalogCacheForTests,
  useSalesCatalogCache,
} from '../useSalesCatalogCache';
import { runSessionCleanup } from '@/utils/session-cleanup';

const SAMPLE_CATALOG_INDEX = {
  available: true,
  generation: '1001',
  builtAt: Date.now(),
  categories: [
    { id: 'cat_tableware', name: '餐桌器皿', parentId: null, sortOrder: 10 },
    { id: 'cat_tw_soup_plate', name: '汤盘', parentId: 'cat_tableware', sortOrder: 120 },
    { id: 'cat_fragrance', name: '家居香氛', parentId: null, sortOrder: 30 },
    { id: 'cat_fr_candle', name: '香氛蜡烛', parentId: 'cat_fragrance', sortOrder: 310 },
  ],
  items: [
    {
      id: 'p-1',
      name: '小号迷宫汤盘',
      brand: 'Astier de Villatte',
      series: 'Labyrinthe',
      category: '汤盘',
      spu: 'ADV-MG-01',
      productCode: 'PM01',
      primaryImage: 'img-1',
      hasImages: true,
      currency: 'CNY',
      price: 880,
      available: 4,
      isLowStock: true,
      weight: 100,
      createdAt: 100,
      updatedAt: 200,
      catIds: ['cat_tw_soup_plate'],
    },
    {
      id: 'p-2',
      name: '圣日耳曼香氛蜡烛',
      brand: 'Trudon',
      series: 'Signature',
      category: '香氛蜡烛',
      spu: 'TRD-02',
      productCode: 'PC02',
      primaryImage: 'img-2',
      hasImages: true,
      currency: 'CNY',
      price: 680,
      available: 0,
      isLowStock: false,
      weight: 60,
      createdAt: 150,
      updatedAt: 250,
      catIds: ['cat_fr_candle'],
    },
  ],
};

function createFakeIndexedDb(options: {
  abortWriteWithError?: DOMException | Error | null;
  abortRead?: boolean;
  delayWriteStart?: () => Promise<void>;
  onOpen?: (db: { close: ReturnType<typeof vi.fn>; onversionchange: (() => void) | null }) => void;
} = {}) {
  const storage = new Map<string, unknown>();
  const putCalls: Array<{ scopeId: string }> = [];
  const clearCalls: number[] = [];
  let openCount = 0;

  const fakeIdb = {
    open: vi.fn(() => {
      openCount += 1;
      const req: Record<string, unknown> = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };

      const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore: vi.fn(),
        close: vi.fn(),
        onversionchange: null as (() => void) | null,
        transaction: (_storeName: string, mode: string) => {
          const tx: Record<string, unknown> = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            abort: () => {
              queueMicrotask(() => {
                (tx.onabort as (() => void) | null)?.();
              });
            },
            objectStore: () => ({
              get: (key: string) => {
                const getReq: Record<string, unknown> = {
                  result: undefined,
                  error: null,
                  onsuccess: null,
                  onerror: null,
                };
                queueMicrotask(() => {
                  if (options.abortRead) {
                    tx.error = new Error('Read aborted');
                    (tx.onabort as (() => void) | null)?.();
                    return;
                  }
                  getReq.result = storage.get(key);
                  (getReq.onsuccess as (() => void) | null)?.();
                  (tx.oncomplete as (() => void) | null)?.();
                });
                return getReq;
              },
              put: (val: { scopeId: string }) => {
                const putReq: Record<string, unknown> = {
                  error: null,
                  onsuccess: null,
                  onerror: null,
                };
                const finishPut = () => {
                  if (options.abortWriteWithError) {
                    tx.error = options.abortWriteWithError;
                    putReq.error = options.abortWriteWithError;
                    (putReq.onerror as (() => void) | null)?.();
                    (tx.onabort as (() => void) | null)?.();
                    return;
                  }
                  putCalls.push({ scopeId: val.scopeId });
                  storage.set(val.scopeId, val);
                  (putReq.onsuccess as (() => void) | null)?.();
                  (tx.oncomplete as (() => void) | null)?.();
                };
                if (mode === 'readwrite' && options.delayWriteStart) {
                  void options.delayWriteStart().then(finishPut);
                } else {
                  queueMicrotask(finishPut);
                }
                return putReq;
              },
              clear: () => {
                queueMicrotask(() => {
                  clearCalls.push(Date.now());
                  storage.clear();
                  (tx.oncomplete as (() => void) | null)?.();
                });
              },
            }),
          };
          return tx;
        },
      };

      queueMicrotask(() => {
        req.result = db;
        (req.onsuccess as (() => void) | null)?.();
        options.onOpen?.(db);
      });

      return req;
    }),
  };

  return {
    fakeIdb,
    storage,
    putCalls,
    clearCalls,
    getOpenCount: () => openCount,
  };
}

describe('useSalesCatalogCache (SOTA IDB Actor, non-blocking SWR & code fallback)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetSalesCatalogCacheForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetSalesCatalogCacheForTests();
  });

  it('implements non-blocking cold-start SWR: returns null immediately during cold sync, then serves Chinese/pinyin/brand/normalized-SPU locally in 1ms while falling back on unknown ASCII upstream codes', async () => {
    let resolveCatalog!: (val: unknown) => void;
    mocks.requestSales.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCatalog = resolve;
        })
    );

    const cache = useSalesCatalogCache();
    cache.setSalespersonScope('sp-1');

    // 1. 冷启动无快照：非阻塞 SWR 立即返回 null 交由轻量实时 /suggest，绝不卡死打字等待全量下载
    const coldHit = await cache.tryLocalSuggestions('香氛蜡烛', 10);
    expect(coldHit).toBeNull();
    const coldPreview = await cache.tryLocalFilterPreview({ stockState: 'all' });
    expect(coldPreview).toBeNull();
    expect(mocks.requestSales).toHaveBeenCalledTimes(1);

    // 后台同步完成
    resolveCatalog({
      status: 200,
      json: vi.fn().mockResolvedValue({
        success: true,
        data: SAMPLE_CATALOG_INDEX,
      }),
    });
    await cache.ensureSnapshotReady({ waitForNetwork: true });

    // 2. 发现态（空 q）本地命中
    const discovery = await cache.tryLocalSuggestions('', 10);
    expect(discovery?.mode).toBe('discovery');
    expect(discovery?.discovery?.categories[0]?.name).toBe('餐桌器皿');

    // 3. >=3 字符中文关键词（此前被误杀为疑似款号）本地 1ms 命中，绝不回退服务端
    const zhHit = await cache.tryLocalSuggestions('香氛蜡烛', 10);
    expect(zhHit).not.toBeNull();
    expect(zhHit?.suggestions.some((s) => s.id === 'p-2' || s.text === '香氛蜡烛')).toBe(true);

    // 无命中中文词同样走本地结果（上游款号不含汉字，无需打服务端）
    const zhMiss = await cache.tryLocalSuggestions('咖啡杯', 10);
    expect(zhMiss).not.toBeNull();
    expect(zhMiss?.suggestions).toEqual([]);

    // 4. 全拼（>=3 字母）与 IME 撇号拼音均本地 1ms 命中
    const fullPinyinHit = await cache.tryLocalSuggestions('migong', 10);
    expect(fullPinyinHit).not.toBeNull();
    expect(fullPinyinHit?.suggestions.some((s) => s.type === 'product' && s.id === 'p-1')).toBe(true);

    const imePinyinHit = await cache.tryLocalSuggestions("m'g", 10);
    expect(imePinyinHit?.suggestions.some((s) => s.type === 'product' && s.id === 'p-1')).toBe(true);

    // 5. 英文品牌本地 1ms 命中
    const brandHit = await cache.tryLocalSuggestions('Trudon', 10);
    expect(brandHit).not.toBeNull();
    expect(brandHit?.suggestions.some((s) => s.type === 'brand' && s.text === 'Trudon')).toBe(true);

    // 6. 本地 SPU 与含标点变形款号按 normalizeLookupToken 本地 1ms 命中
    const localSpuHit = await cache.tryLocalSuggestions('ADV-MG', 10);
    expect(localSpuHit?.suggestions.some((s) => s.id === 'p-1')).toBe(true);

    const punctuatedSpuHit = await cache.tryLocalSuggestions('ADV!MG-01', 10);
    expect(punctuatedSpuHit).not.toBeNull();
    expect(punctuatedSpuHit?.suggestions.some((s) => s.id === 'p-1')).toBe(true);

    // 7. 纯 ASCII 编码形态且未命中本地 SPU/货号/品牌/拼音 -> 返回 null 回退服务端查 variant_upstream_codes
    expect(await cache.tryLocalSuggestions('TSCALX2!22', 10)).toBeNull();
    expect(await cache.tryLocalSuggestions('AST20000188', 10)).toBeNull();
    expect(await cache.tryLocalSuggestions('ASPCHO', 10)).toBeNull();

    // 8. 无搜索词筛选预览本地秒算 total 与 categoryGroups
    const previewAll = await cache.tryLocalFilterPreview({
      stockState: 'all',
      categories: ['餐桌器皿'],
    });
    expect(previewAll).toMatchObject({
      ok: true,
      total: 1,
      filters: {
        brands: ['Astier de Villatte'],
      },
    });
    expect(await cache.tryLocalFilterPreview({ search: '白釉', stockState: 'all' })).toBeNull();
    expect(mocks.requestSales).toHaveBeenCalledTimes(1);

    // 9. 退出登录会话清理后立即失效
    runSessionCleanup();
    expect(await cache.tryLocalSuggestions('', 10)).toBeNull();
    clearSalesCatalogCacheSession();
  });

  it('never deadlocks when IndexedDB tx.onabort fires, closes db on versionchange, and circuit-breaks to memory on QuotaExceededError', async () => {
    const quotaError = Object.assign(new Error('Quota exceeded'), { name: 'QuotaExceededError' });
    let openedDb: { close: ReturnType<typeof vi.fn>; onversionchange: (() => void) | null } | null = null;
    const { fakeIdb, getOpenCount } = createFakeIndexedDb({
      abortWriteWithError: quotaError,
      onOpen: (db) => {
        openedDb = db;
      },
    });
    vi.stubGlobal('indexedDB', fakeIdb);

    mocks.requestSales.mockResolvedValueOnce({
      status: 200,
      json: vi.fn().mockResolvedValue({
        success: true,
        data: SAMPLE_CATALOG_INDEX,
      }),
    });

    const cache = useSalesCatalogCache();
    cache.setSalespersonScope('sp-quota');
    const synced = await cache.revalidateInBackground(true);
    await flushSalesCatalogIdbQueueForTests();

    // tx.onabort 正常收口，不死锁、释放 inFlightSync 并自动熔断为纯内存模式
    expect(synced?.items).toHaveLength(2);
    const diag = getSalesCatalogCacheDiagnosticsForTests();
    expect(diag.hasInFlightSync).toBe(false);
    expect(diag.idbDegraded).toBe(true);

    // db.onversionchange 监听器已注册且触发关闭
    expect(typeof openedDb?.onversionchange).toBe('function');
    openedDb?.onversionchange?.();
    expect(openedDb?.close).toHaveBeenCalled();

    // 纯内存快照依然可用，且后续不再尝试打开已熔断的 IndexedDB
    const opensAfterDegrade = getOpenCount();
    const hit = await cache.tryLocalSuggestions('香氛蜡烛', 10);
    expect(hit?.suggestions.length).toBeGreaterThan(0);
    expect(getOpenCount()).toBe(opensAfterDegrade);
  });

  it('prevents out-of-order IDB writeback on logout / scope switch and preserves new scope inFlightSync lock', async () => {
    const { fakeIdb, storage, putCalls } = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', fakeIdb);

    let resolveScopeA!: (val: unknown) => void;
    let resolveScopeB!: (val: unknown) => void;
    mocks.requestSales
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveScopeA = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveScopeB = resolve;
          })
      );

    const cache = useSalesCatalogCache();
    cache.setSalespersonScope('sp-A');
    const syncA = cache.revalidateInBackground(true);

    // 在 sp-A 请求尚未返回时切换为 sp-B，启动 sp-B 自己的同步任务
    cache.setSalespersonScope('sp-B');
    const syncB = cache.revalidateInBackground(true);
    expect(getSalesCatalogCacheDiagnosticsForTests().hasInFlightSync).toBe(true);

    // 旧任务 sp-A 此时迟到返回：绝不能写入 IDB，且其 finally 绝不能清掉 sp-B 的 inFlightSync 锁
    resolveScopeA({
      status: 200,
      json: vi.fn().mockResolvedValue({
        success: true,
        data: { ...SAMPLE_CATALOG_INDEX, generation: 'gen-A' },
      }),
    });
    expect(await syncA).toBeNull();
    await flushSalesCatalogIdbQueueForTests();
    expect(storage.has('sp-A')).toBe(false);
    expect(getSalesCatalogCacheDiagnosticsForTests().hasInFlightSync).toBe(true);

    // 期间再来一次 revalidateInBackground(false) 应复用 sp-B 的 inFlightSync（不会双发）
    const dedupedB = cache.revalidateInBackground(false);
    expect(mocks.requestSales).toHaveBeenCalledTimes(2);

    // sp-B 返回并成功写盘
    resolveScopeB({
      status: 200,
      json: vi.fn().mockResolvedValue({
        success: true,
        data: { ...SAMPLE_CATALOG_INDEX, generation: 'gen-B' },
      }),
    });
    const resultB = await dedupedB;
    await syncB;
    await flushSalesCatalogIdbQueueForTests();
    expect(resultB?.scopeId).toBe('sp-B');
    expect(storage.has('sp-B')).toBe(true);
    expect(putCalls.map((c) => c.scopeId)).toEqual(['sp-B']);

    // 登出后串行清空 IDB，不留残留
    clearSalesCatalogCacheSession();
    await flushSalesCatalogIdbQueueForTests();
    expect(storage.size).toBe(0);
  });

  it('applies exponential backoff (30s -> 60s -> 120s) on failures to prevent retry storms and resets on success', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-20T00:00:00.000Z'));

    mocks.requestSales
      .mockRejectedValueOnce(new Error('503 Service Unavailable'))
      .mockRejectedValueOnce(new Error('503 Service Unavailable'))
      .mockRejectedValueOnce(new Error('503 Service Unavailable'))
      .mockResolvedValueOnce({
        status: 200,
        json: vi.fn().mockResolvedValue({
          success: true,
          data: SAMPLE_CATALOG_INDEX,
        }),
      });

    const cache = useSalesCatalogCache();
    cache.setSalespersonScope('sp-backoff');
    // 等待首次 setSalespersonScope 触发的后台请求落败（第 1 次失败 -> 退避 30s）
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.requestSales).toHaveBeenCalledTimes(1);
    expect(getSalesCatalogCacheDiagnosticsForTests().consecutiveFailures).toBe(1);

    // 29 秒内再触发应被指数退避拦截
    await vi.advanceTimersByTimeAsync(29_000);
    await cache.revalidateInBackground(false);
    expect(mocks.requestSales).toHaveBeenCalledTimes(1);

    // 满 30 秒允许第 2 次尝试 -> 再次失败 -> 退避 60s
    await vi.advanceTimersByTimeAsync(1_500);
    await cache.revalidateInBackground(false);
    expect(mocks.requestSales).toHaveBeenCalledTimes(2);
    expect(getSalesCatalogCacheDiagnosticsForTests().consecutiveFailures).toBe(2);

    // 59 秒内跳过，满 60 秒第 3 次失败 -> 退避封顶 120s
    await vi.advanceTimersByTimeAsync(59_000);
    await cache.revalidateInBackground(false);
    expect(mocks.requestSales).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1_500);
    await cache.revalidateInBackground(false);
    expect(mocks.requestSales).toHaveBeenCalledTimes(3);
    expect(getSalesCatalogCacheDiagnosticsForTests().consecutiveFailures).toBe(3);

    // 119 秒内跳过，满 120 秒第 4 次成功 -> 清零连续失败计数
    await vi.advanceTimersByTimeAsync(119_000);
    await cache.revalidateInBackground(false);
    expect(mocks.requestSales).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(1_500);
    const recovered = await cache.revalidateInBackground(false);
    expect(mocks.requestSales).toHaveBeenCalledTimes(4);
    expect(recovered?.items).toHaveLength(2);
    expect(getSalesCatalogCacheDiagnosticsForTests().consecutiveFailures).toBe(0);
  });

  it('respects caller AbortSignal and 304 / notModified revalidation throttling', async () => {
    mocks.requestSales
      .mockResolvedValueOnce({
        status: 200,
        json: vi.fn().mockResolvedValue({
          success: true,
          data: SAMPLE_CATALOG_INDEX,
        }),
      })
      .mockResolvedValueOnce({
        status: 200,
        json: vi.fn().mockResolvedValue({
          success: true,
          data: { available: true, notModified: true, generation: '1001' },
        }),
      });

    const cache = useSalesCatalogCache();
    cache.setSalespersonScope('sp-2');
    await cache.ensureSnapshotReady({ waitForNetwork: true });

    // 已中止的调用方 signal 立即返回 null
    const abortedController = new AbortController();
    abortedController.abort();
    expect(
      await cache.tryLocalSuggestions('香氛蜡烛', 10, { signal: abortedController.signal })
    ).toBeNull();
    expect(
      await cache.tryLocalFilterPreview({ stockState: 'all' }, { signal: abortedController.signal })
    ).toBeNull();

    // 2 分钟内普通校验被节流跳过
    await cache.revalidateInBackground(false);
    expect(mocks.requestSales).toHaveBeenCalledTimes(1);

    // 强制校验带上 gen=1001 与 If-None-Match，收到 notModified 保留快照
    const res = await cache.revalidateInBackground(true);
    expect(res?.items).toHaveLength(2);
    expect(mocks.requestSales).toHaveBeenCalledTimes(2);
    expect(mocks.requestSales.mock.calls[1][0]).toContain('gen=1001');
    expect(mocks.requestSales.mock.calls[1][1]?.headers).toEqual({
      'If-None-Match': '"v2:1001"',
    });
  });
});
