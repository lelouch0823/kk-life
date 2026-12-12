// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  getPublicStatus: vi.fn(),
  searchByImage: vi.fn(),
  scheduleAuditEvent: vi.fn(),
}));

vi.mock('../../../../../../services/visual-search/VisualSearchService.js', () => ({
  VisualSearchService: vi.fn(() => ({
    getPublicStatus: mocks.getPublicStatus,
    searchByImage: mocks.searchByImage,
  })),
}));

vi.mock('../../../../middleware/auth.js', () => ({
  requirePermission: () => async (_c, next) => next(),
}));

vi.mock('../../../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../../../_shared/audit-helpers.js');
  return {
    ...actual,
    scheduleAuditEvent: mocks.scheduleAuditEvent,
  };
});

import productsApp from '../index.js';

function createApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.route('/api/manage/products', productsApp);
  return app;
}

function createMockDb({ categories = [], products = [], brands = [], upstreamCodes = [] } = {}) {
  return {
    prepare: (sql) => {
      const normalized = String(sql).replace(/\s+/g, ' ').trim();
      const execAll = async () => {
        if (normalized.includes('FROM categories')) {
          return { results: categories };
        }
        if (normalized.includes('SELECT DISTINCT') && normalized.includes('brand')) {
          return { results: brands };
        }
        if (normalized.includes('FROM variant_upstream_codes')) {
          return { results: upstreamCodes };
        }
        if (normalized.includes('FROM products p')) {
          return { results: products };
        }
        return { results: [] };
      };
      return {
        bind: () => ({ all: execAll, first: async () => (await execAll()).results[0] || null }),
        all: execAll,
        first: async () => (await execAll()).results[0] || null,
      };
    },
  };
}

describe('manage products suggest & visual-search routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPublicStatus.mockResolvedValue({ enabled: true, indexedCount: 42 });
    mocks.searchByImage.mockResolvedValue({
      matches: [
        {
          productRow: {
            id: 'p-1',
            name: '雪松香薰蜡烛',
            status: 'active',
            images: '["https://example.com/a.jpg"]',
          },
          visualMatch: { score: 0.91 },
        },
      ],
      meta: { queryTimeMs: 38 },
    });
  });

  it('returns discovery payload with hotKeywords and category tree when q is empty', async () => {
    const app = createApp();
    const DB = createMockDb({
      categories: [
        { id: 'c-1', name: '家居香氛', parent_id: null, sort_order: 1, product_count: 143 },
        { id: 'c-1-1', name: '香薰蜡烛', parent_id: 'c-1', sort_order: 1, product_count: 68 },
      ],
      brands: [{ brand: 'ASTIER DE VILLATTE', count: 120 }],
      products: [{ name: '维拉特白瓷香薰', brand: 'ASTIER DE VILLATTE', spu: 'ADV001' }],
    });

    const res = await app.request('http://localhost/api/manage/products/suggest', {}, { DB });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.mode).toBe('discovery');
    expect(body.data.discovery.categories).toEqual([
      { id: 'c-1', name: '家居香氛', count: 143 },
    ]);
    expect(body.data.discovery.hotKeywords.some((k) => k.text === '香薰蜡烛')).toBe(true);
    expect(body.data.discovery.hotKeywords.some((k) => k.text === '家居香氛')).toBe(true);
    expect(body.data.discovery.hotKeywords.some((k) => k.text === 'ASTIER DE VILLATTE')).toBe(
      true
    );
  });

  it('matches pinyin initials, categories, brands, and upstream supplier codes across statuses', async () => {
    const app = createApp();
    const DB = createMockDb({
      categories: [
        { id: 'c-1', name: '家居香氛', parent_id: null, sort_order: 1, product_count: 143 },
        { id: 'c-1-1', name: '香薰蜡烛', parent_id: 'c-1', sort_order: 1, product_count: 68 },
      ],
      products: [
        {
          id: 'p-1',
          name: '雪松香薰蜡烛',
          brand: 'ASTIER',
          category: '香薰蜡烛',
          spu: 'SPU-XX-01',
          product_code: 'PC-01',
          currency: 'CNY',
          price: 490,
          available_quantity: 8,
          status: 'archived',
        },
      ],
      upstreamCodes: [
        {
          product_id: 'p-1',
          system_code: 'OQ6NU2620',
          supplier_code: 'TSCALX2-DL',
          system_code_norm: 'oq6nu2620',
          supplier_code_norm: 'tscalx2dl',
        },
      ],
    });

    // 拼音首字母匹配（xxlz -> 香薰蜡烛，含分类 + 已下架商品）
    const resPinyin = await app.request(
      'http://localhost/api/manage/products/suggest?q=xxlz',
      {},
      { DB }
    );
    expect(resPinyin.status).toBe(200);
    const bodyPinyin = await resPinyin.json();
    expect(bodyPinyin.data.mode).toBe('suggest');
    expect(bodyPinyin.data.suggestions.some((s) => s.type === 'category' && s.text === '香薰蜡烛')).toBe(
      true
    );
    const productHit = bodyPinyin.data.suggestions.find((s) => s.type === 'product');
    expect(productHit).toMatchObject({ id: 'p-1', status: 'archived', matchKind: 'pinyin' });

    // 上游供应商款号匹配
    const resCode = await app.request(
      'http://localhost/api/manage/products/suggest?q=TSCALX2',
      {},
      { DB }
    );
    expect(resCode.status).toBe(200);
    const bodyCode = await resCode.json();
    const codeHit = bodyCode.data.suggestions.find((s) => s.type === 'product' && s.id === 'p-1');
    expect(codeHit).toMatchObject({ matchKind: 'code', matchedCode: 'TSCALX2-DL' });
  });

  it('exposes visual-search status and handles multipart image search with audit', async () => {
    const app = createApp();

    const statusRes = await app.request(
      'http://localhost/api/manage/products/visual-search/status',
      {},
      { DB: {} }
    );
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual({
      success: true,
      data: { enabled: true, indexedCount: 42 },
    });

    // 缺图返回 400
    const badForm = new FormData();
    const badRes = await app.request(
      'http://localhost/api/manage/products/visual-search',
      { method: 'POST', body: badForm },
      { DB: {} }
    );
    expect(badRes.status).toBe(400);

    // 正常传图 + 叠加筛选
    const okForm = new FormData();
    okForm.append('image', new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: 'image/jpeg' }), 'q.jpg');
    okForm.append('brand', 'ASTIER');
    okForm.append('status', 'active');
    const okRes = await app.request(
      'http://localhost/api/manage/products/visual-search',
      { method: 'POST', body: okForm },
      { DB: {} },
      { waitUntil: vi.fn() }
    );
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json();
    expect(okBody.success).toBe(true);
    expect(okBody.data).toHaveLength(1);
    expect(okBody.data[0].visualMatch).toEqual({ score: 0.91 });
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'product.visual_search',
        result: 'success',
      })
    );
  });
});
