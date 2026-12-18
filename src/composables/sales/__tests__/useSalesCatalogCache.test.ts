import { beforeEach, describe, expect, it, vi } from 'vitest';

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

describe('useSalesCatalogCache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSalesCatalogCacheForTests();
  });

  it('syncs catalog index once, serves discovery/pinyin suggest & filter preview locally with zero extra requests, and cleans up on logout', async () => {
    mocks.requestSales.mockResolvedValueOnce({
      status: 200,
      json: vi.fn().mockResolvedValue({
        success: true,
        data: SAMPLE_CATALOG_INDEX,
      }),
    });

    const cache = useSalesCatalogCache();
    cache.setSalespersonScope('sp-1');

    // 1. 发现态（空 q）命中本地快照
    const discovery = await cache.tryLocalSuggestions('', 10);
    expect(discovery).not.toBeNull();
    expect(discovery?.mode).toBe('discovery');
    expect(discovery?.discovery?.categories[0]?.name).toBe('餐桌器皿');
    expect(mocks.requestSales).toHaveBeenCalledTimes(1);

    // 2. 拼音实时联想（如 m'g、tp）零网络请求本地秒出
    const pinyinHit = await cache.tryLocalSuggestions("m'g", 10);
    expect(pinyinHit?.mode).toBe('suggest');
    expect(pinyinHit?.suggestions.some((s) => s.type === 'product' && s.id === 'p-1')).toBe(true);
    expect(mocks.requestSales).toHaveBeenCalledTimes(1);

    // 3. 本地 SPU 直击词不回退服务端
    const localSpuHit = await cache.tryLocalSuggestions('ADV-MG', 10);
    expect(localSpuHit?.suggestions.some((s) => s.id === 'p-1')).toBe(true);
    expect(mocks.requestSales).toHaveBeenCalledTimes(1);

    // 4. 疑似上游供应商款号且本地 SPU/货号未命中 -> 返回 null 回退服务端查 variant_upstream_codes
    const upstreamFallback = await cache.tryLocalSuggestions('TSCALX2!22', 10);
    expect(upstreamFallback).toBeNull();

    // 5. 无搜索词筛选预览本地秒算 total 与 categoryGroups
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
    expect(mocks.requestSales).toHaveBeenCalledTimes(1);

    // 6. 带搜索词筛选预览回退服务端
    const previewWithSearch = await cache.tryLocalFilterPreview({
      search: '白釉',
      stockState: 'all',
    });
    expect(previewWithSearch).toBeNull();

    // 7. 退出登录会话清理后，立即失去本地快照访问权限
    runSessionCleanup();
    expect(await cache.tryLocalSuggestions('', 10)).toBeNull();
    clearSalesCatalogCacheSession();
  });

  it('respects 304 / notModified and throttles revalidation within 2 minutes', async () => {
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
    await cache.ensureSnapshotReady();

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
