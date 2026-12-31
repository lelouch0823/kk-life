// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createRealSqliteD1 } from '../../../../../../test/helpers/real-sqlite-d1.js';
import procurementAdviceRoutes from '../procurement-advice.js';
import { AppError } from '../../../errors.js';
import { resolveDataScope } from '../../../_shared/data-scope.js';

const NOW = Date.UTC(2026, 11, 20, 8, 0, 0);
const P_ID = 'prod-pa-1';
const V_ID = 'var-pa-1';

let db;
let testKv;

function createMemoryKv() {
  const store = new Map();
  return {
    store,
    get: vi.fn(async (key) => (store.has(key) ? store.get(key) : null)),
    put: vi.fn(async (key, value) => {
      store.set(key, value);
    }),
  };
}

const USERS = {
  buyer: {
    id: 'u-pa-buyer',
    name: 'Buyer',
    type: 'user',
    role: 'buyer',
    permissions: [],
    assignments: [{ role: 'buyer', scope_type: 'global', scope_id: '*' }],
  },
  manager: {
    id: 'u-pa-mgr',
    name: 'Manager',
    type: 'user',
    role: 'manager',
    permissions: [],
    assignments: [{ role: 'manager', scope_type: 'global', scope_id: '*' }],
  },
  storeManager: {
    id: 'u-pa-sm',
    name: 'StoreManager',
    type: 'user',
    role: 'store_manager',
    permissions: [],
    assignments: [{ role: 'store_manager', scope_type: 'store', scope_id: 'store-pa-a' }],
  },
  viewer: {
    id: 'u-pa-viewer',
    name: 'Viewer',
    type: 'user',
    role: 'viewer',
    permissions: [],
    assignments: [{ role: 'viewer', scope_type: 'global', scope_id: '*' }],
  },
};

async function requestAs(user, method, path, body = undefined, scopeOverride = undefined) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    if (user) {
      c.set('user', user);
      if (scopeOverride !== null) {
        c.set('dataScope', scopeOverride === undefined ? resolveDataScope(user) : scopeOverride);
      }
    }
    await next();
  });
  app.route('/api/manage/procurement-advice', procurementAdviceRoutes);
  app.onError((err, c) => {
    const status = err instanceof AppError ? err.statusCode : 500;
    return c.json(
      { success: false, error: err.message, code: err.code || 'INTERNAL_ERROR' },
      status
    );
  });

  const tasks = [];
  const executionCtx = {
    waitUntil(promise) {
      tasks.push(Promise.resolve(promise).catch(() => {}));
    },
    passThroughOnException() {},
  };
  const headers = {};
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  const env = {
    DB: db,
    KV: testKv,
    AI_KV: testKv,
    AUTHZ_ENGINE: 'opa',
    AI_API_KEY: 'route-test-ai-key',
    AI_API_URL: 'https://llm-gateway.example.com/v1',
    AI_MODEL: 'test-procurement-model',
  };

  const res = await app.request(`http://localhost${path}`, init, env, executionCtx);
  return {
    res,
    flush: () => Promise.allSettled(tasks),
  };
}

beforeAll(async () => {
  db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
  await db
    .prepare(
      'INSERT INTO stores (id, code, name, is_active, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)'
    )
    .bind('store-pa-a', 'PA-A', '门店PA', NOW, NOW)
    .run();
  await db
    .prepare(
      'INSERT INTO products (id, name, brand, category, images, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .bind(P_ID, '测试羊毛大衣', 'MaisonPA', '大衣', '[]', NOW, NOW)
    .run();
  await db
    .prepare(
      `INSERT INTO product_variants (id, product_id, sku, price, cost_price, moq, order_step, pack_size, stock_quantity, status, created_at, updated_at)
       VALUES (?, ?, 'SKU-PA-1', 2000, 555.5, 2, 2, 2, 10, 'active', ?, ?)`
    )
    .bind(V_ID, P_ID, NOW, NOW)
    .run();
});

beforeEach(() => {
  testKv = createMemoryKv();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

afterAll(() => {
  try {
    db.close?.();
  } catch {
    // ignore
  }
});

describe('/api/manage/procurement-advice RBAC via real OPA', () => {
  it('grants buyer and manager with products:manage access and rejects store_manager/viewer with 403', async () => {
    const rBuyer = await requestAs(
      USERS.buyer,
      'GET',
      `/api/manage/procurement-advice?variantId=${V_ID}`
    );
    expect(rBuyer.res.status).toBe(200);

    const rStoreMgr = await requestAs(
      USERS.storeManager,
      'GET',
      `/api/manage/procurement-advice?variantId=${V_ID}`
    );
    expect(rStoreMgr.res.status).toBe(403);

    const rViewer = await requestAs(
      USERS.viewer,
      'POST',
      '/api/manage/procurement-advice/sources',
      {
        name: '非法添加',
        url: 'https://brand.example.com/',
      }
    );
    expect(rViewer.res.status).toBe(403);

    const rNoUser = await requestAs(
      null,
      'GET',
      `/api/manage/procurement-advice?variantId=${V_ID}`
    );
    expect(rNoUser.res.status).toBe(401);
  });

  it('enforces action store scope on storeId parameter (stores scope allowed/denied and missing storeId fail-closed)', async () => {
    // 门店级 buyer 作用域主体（持有 products:manage 但 assignments 限定门店 store-pa-a）
    const storeBuyer = {
      id: 'u-pa-store-buyer',
      name: 'StoreBuyer',
      type: 'user',
      role: 'buyer',
      permissions: [],
      assignments: [{ role: 'buyer', scope_type: 'store', scope_id: 'store-pa-a' }],
    };
    const storesScope = { mode: 'stores', storeIds: ['store-pa-a'] };
    const inScope = await requestAs(
      storeBuyer,
      'GET',
      `/api/manage/procurement-advice?variantId=${V_ID}&storeId=store-pa-a`,
      undefined,
      storesScope
    );
    expect(inScope.res.status).toBe(200);

    const outScope = await requestAs(
      storeBuyer,
      'GET',
      `/api/manage/procurement-advice?variantId=${V_ID}&storeId=store-pa-other`,
      undefined,
      storesScope
    );
    expect(outScope.res.status).toBe(403);

    const missingStoreId = await requestAs(
      storeBuyer,
      'GET',
      `/api/manage/procurement-advice?variantId=${V_ID}`,
      undefined,
      storesScope
    );
    expect(missingStoreId.res.status).toBe(403);
  });

  it('GET / runs end-to-end through real callAI gateway with sourceUrl verification and never 5xx on external outage', async () => {
    await requestAs(USERS.buyer, 'POST', '/api/manage/procurement-advice/sources', {
      name: '品牌官网FR',
      productId: P_ID,
      url: 'https://pa-brand.example.fr/item',
      language: 'fr',
    });

    const fetchSpy = vi.fn(async (url, init) => {
      expect(init.redirect).toBe('manual');
      if (String(url).startsWith('https://llm-gateway.example.com/v1/chat/completions')) {
        const payload = JSON.parse(init.body);
        // 确认发给外部模型的请求未携带内部成本 555.5
        expect(JSON.stringify(payload.messages)).not.toContain('555.5');
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: JSON.stringify([
                    {
                      title: '法国官网冬季主推',
                      summary: '品牌法国官网主推款上线',
                      signalType: 'new_arrival',
                      sourceUrl: 'https://pa-brand.example.fr/item',
                    },
                    {
                      title: '幻觉伪造来源',
                      summary: '伪造链接',
                      sourceUrl: 'https://fake-site.example.com/not-real',
                    },
                  ]),
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 60, total_tokens: 160 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (String(url).startsWith('https://pa-brand.example.fr/item')) {
        return new Response('<html><body><p>Manteau €1200 collection hiver</p></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const okRes = await requestAs(
      USERS.buyer,
      'GET',
      `/api/manage/procurement-advice?variantId=${V_ID}&refresh=1`
    );
    expect(okRes.res.status).toBe(200);
    const okJson = await okRes.res.json();
    expect(okJson.success).toBe(true);
    expect(okJson.data.baseline).toBeDefined();
    expect(okJson.data.intel.intelStatus).toBe('degraded'); // 1 条幻觉链接被拦截 → degraded
    expect(okJson.data.intel.items).toHaveLength(1);
    expect(okJson.data.intel.items[0].sourceUrl).toBe('https://pa-brand.example.fr/item');
    expect(okJson.data.intel.items[0].sourceName).toBe('品牌官网FR');
    expect(okJson.data.intel.provenanceDroppedCount).toBe(1);

    // 外部网页全部不可达 + 搜索未配置：推进系统时钟越过 30s 刷新冷却，接口仍返回 200 + 完整 baseline
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('external network down');
      })
    );
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    const degradeRes = await requestAs(
      USERS.buyer,
      'GET',
      `/api/manage/procurement-advice?variantId=${V_ID}&refresh=1`
    );
    vi.restoreAllMocks();
    expect(degradeRes.res.status).toBe(200);
    const degJson = await degradeRes.res.json();
    expect(degJson.data.intel.intelStatus).toBe('unavailable');
    expect(degJson.data.intel.reasonCode).toBe('ALL_SOURCES_UNREACHABLE');
    expect(typeof degJson.data.baseline.baselineQty).toBe('number');

    // 参数错误返回 400 而非 500
    const badRes = await requestAs(USERS.buyer, 'GET', '/api/manage/procurement-advice');
    expect(badRes.res.status).toBe(400);
  });

  it('uses action scope rather than dataScope for GET / and rejects non-global scope without storeId (403)', async () => {
    const storeBuyer = {
      id: 'u-pa-store-buyer-2',
      name: 'StoreBuyer2',
      type: 'user',
      role: 'buyer',
      permissions: [],
      assignments: [{ role: 'buyer', scope_type: 'store', scope_id: 'store-pa-a' }],
    };
    const missingStore = await requestAs(storeBuyer, 'GET', `/api/manage/procurement-advice?variantId=${V_ID}`);
    expect(missingStore.res.status).toBe(403);

    const withStore = await requestAs(
      storeBuyer,
      'GET',
      `/api/manage/procurement-advice?variantId=${V_ID}&storeId=store-pa-a`
    );
    expect(withStore.res.status).toBe(200);

    // 组合角色 buyer(global) + store_manager(store)：即使默认 dataScope 为 stores mode，
    // GET / 无 storeId 仍按 products:manage 动作级 global 作用域放行
    const dualRoleBuyer = {
      id: 'u-pa-dual-buyer',
      name: 'DualBuyer',
      type: 'user',
      role: 'buyer',
      permissions: [],
      assignments: [
        { role: 'buyer', scope_type: 'global', scope_id: '*' },
        { role: 'store_manager', scope_type: 'store', scope_id: 'store-pa-a' },
      ],
    };
    const dualNoStore = await requestAs(
      dualRoleBuyer,
      'GET',
      `/api/manage/procurement-advice?variantId=${V_ID}`,
      undefined,
      { mode: 'stores', storeIds: ['store-pa-a'] }
    );
    expect(dualNoStore.res.status).toBe(200);

    // 门店级 buyer 带越权 storeId 仍 403（即使 dataScope 显示 global）
    const crossStore = await requestAs(
      storeBuyer,
      'GET',
      `/api/manage/procurement-advice?variantId=${V_ID}&storeId=store-pa-other`,
      undefined,
      { mode: 'global', storeIds: null }
    );
    expect(crossStore.res.status).toBe(403);
  });

  it('guards all /sources CRUD endpoints with global products:manage scope', async () => {
    const storeBuyer = {
      id: 'u-pa-store-buyer-3',
      name: 'StoreBuyer3',
      type: 'user',
      role: 'buyer',
      permissions: [],
      assignments: [{ role: 'buyer', scope_type: 'store', scope_id: 'store-pa-a' }],
    };
    const validBody = { name: '门店越权源', url: 'https://store-guard.example.com/new' };

    const storeCases = [
      await requestAs(storeBuyer, 'GET', '/api/manage/procurement-advice/sources'),
      await requestAs(storeBuyer, 'POST', '/api/manage/procurement-advice/sources', validBody),
      await requestAs(storeBuyer, 'PUT', '/api/manage/procurement-advice/sources/non-existent', { name: '改名' }),
      await requestAs(storeBuyer, 'DELETE', '/api/manage/procurement-advice/sources/non-existent'),
    ];
    for (const { res } of storeCases) {
      expect(res.status).toBe(403);
    }

    // 店长（store/none 作用域）同样全部 403
    const smCases = [
      await requestAs(USERS.storeManager, 'GET', '/api/manage/procurement-advice/sources'),
      await requestAs(USERS.storeManager, 'POST', '/api/manage/procurement-advice/sources', validBody),
      await requestAs(USERS.storeManager, 'PUT', '/api/manage/procurement-advice/sources/non-existent', { name: '改名' }),
      await requestAs(USERS.storeManager, 'DELETE', '/api/manage/procurement-advice/sources/non-existent'),
    ];
    for (const { res } of smCases) {
      expect(res.status).toBe(403);
    }

    // 组合角色 buyer(global)+store_manager(store) 在 dataScope=stores 下仍可访问 /sources
    const dualRoleBuyer = {
      ...USERS.buyer,
      id: 'u-pa-dual-sources',
      assignments: [
        { role: 'buyer', scope_type: 'global', scope_id: '*' },
        { role: 'store_manager', scope_type: 'store', scope_id: 'store-pa-a' },
      ],
    };
    const globalList = await requestAs(
      dualRoleBuyer,
      'GET',
      '/api/manage/procurement-advice/sources',
      undefined,
      { mode: 'stores', storeIds: ['store-pa-a'] }
    );
    expect(globalList.res.status).toBe(200);
  });

  it('serves second non-refresh request from memory KV cache without calling external fetch or LLM again', async () => {
    const sfx = Date.now();
    const pCache = `prod-cache-${sfx}`;
    const vCache = `var-cache-${sfx}`;
    const url = `https://cache-brand.example.com/new-${sfx}`;
    await db
      .prepare(
        'INSERT INTO products (id, name, brand, category, images, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .bind(pCache, '缓存测试商品', 'CacheBrand', '大衣', '[]', NOW, NOW)
      .run();
    await db
      .prepare(
        "INSERT INTO product_variants (id, product_id, sku, price, moq, order_step, pack_size, status, created_at, updated_at) VALUES (?, ?, ?, 100, 1, 1, 1, 'active', ?, ?)"
      )
      .bind(vCache, pCache, `SKU-CACHE-${sfx}`, NOW, NOW)
      .run();
    const created = await requestAs(USERS.buyer, 'POST', '/api/manage/procurement-advice/sources', {
      productId: pCache,
      name: '缓存品牌官网',
      url,
      language: 'en',
    });
    expect(created.res.status).toBe(201);
    await created.flush();

    const fetchSpy = vi.fn(async (reqUrl) => {
      if (String(reqUrl).includes('llm-gateway.example.com')) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify([
                    { title: '缓存情报', summary: '缓存命中测试', sourceUrl: url },
                  ]),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (String(reqUrl).startsWith(url)) {
        return new Response(`<html><body>Brand new arrival quote ${sfx}</body></html>`, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const r1 = await requestAs(
      USERS.buyer,
      'GET',
      `/api/manage/procurement-advice?variantId=${vCache}`
    );
    expect(r1.res.status).toBe(200);
    const j1 = await r1.res.json();
    expect(j1.data.intel.cacheHit).toBe(false);
    expect(j1.data.intel.intelStatus).toBe('ok');

    const callsAfterFirst = fetchSpy.mock.calls.length;
    const r2 = await requestAs(
      USERS.buyer,
      'GET',
      `/api/manage/procurement-advice?variantId=${vCache}`
    );
    expect(r2.res.status).toBe(200);
    const j2 = await r2.res.json();
    expect(j2.data.intel.cacheHit).toBe(true);
    expect(j2.data.intel.items).toHaveLength(1);
    expect(fetchSpy.mock.calls.length).toBe(callsAfterFirst);
  });
});

describe('procurement intel sources CRUD with audit logging and SSRF write guard', () => {
  it('rejects private / non-HTTPS source URLs at write time and audits create/update/delete', async () => {
    // 1. 内网、明文 http、metadata IP 一律 400 拒绝入库
    for (const badUrl of [
      'http://127.0.0.1/hook',
      'http://example.com/http',
      'https://169.254.169.254/meta',
      'https://user:pw@example.com/',
    ]) {
      const r = await requestAs(USERS.manager, 'POST', '/api/manage/procurement-advice/sources', {
        name: '恶意源',
        url: badUrl,
      });
      expect(r.res.status).toBe(400);
      await r.flush();
    }

    // 2. 合法 HTTPS 创建成功（201）
    const rCreate = await requestAs(
      USERS.manager,
      'POST',
      '/api/manage/procurement-advice/sources',
      {
        brand: 'BrandCRUD',
        name: 'CRUD品牌官网',
        url: 'https://crud-brand.example.com/new',
        language: 'ja',
        sortOrder: 5,
      }
    );
    expect(rCreate.res.status).toBe(201);
    const jCreate = await rCreate.res.json();
    const sourceId = jCreate.data.id;
    await rCreate.flush();

    let audit = await db
      .prepare(
        "SELECT action, domain FROM audit_logs WHERE action = 'procurement_intel.source.create' AND target_id = ?"
      )
      .bind(sourceId)
      .first();
    expect(audit).toBeTruthy();
    expect(audit.domain).toBe('procurement-advice');

    // 3. 部分更新只改 name，url 与 language 保持不变
    const rUpdate = await requestAs(
      USERS.manager,
      'PUT',
      `/api/manage/procurement-advice/sources/${sourceId}`,
      {
        name: 'CRUD品牌官网-改名',
      }
    );
    expect(rUpdate.res.status).toBe(200);
    const jUpdate = await rUpdate.res.json();
    expect(jUpdate.data.name).toBe('CRUD品牌官网-改名');
    expect(jUpdate.data.url).toBe('https://crud-brand.example.com/new');
    expect(jUpdate.data.language).toBe('ja');
    await rUpdate.flush();

    // 4. 更新为私网 URL 被拒绝且不污染库中数据
    const rBadUpd = await requestAs(
      USERS.manager,
      'PUT',
      `/api/manage/procurement-advice/sources/${sourceId}`,
      {
        url: 'http://10.0.0.9/private',
      }
    );
    expect(rBadUpd.res.status).toBe(400);
    await rBadUpd.flush();
    const afterBad = await db
      .prepare('SELECT url FROM procurement_intel_sources WHERE id = ?')
      .bind(sourceId)
      .first();
    expect(afterBad.url).toBe('https://crud-brand.example.com/new');

    // 5. 查询列表可见
    const rList = await requestAs(
      USERS.buyer,
      'GET',
      '/api/manage/procurement-advice/sources?language=ja&limit=50'
    );
    expect(rList.res.status).toBe(200);
    const jList = await rList.res.json();
    expect(jList.data.items.some((s) => s.id === sourceId)).toBe(true);

    // 6. 删除与不存在 404，审计落库
    const rDel = await requestAs(
      USERS.manager,
      'DELETE',
      `/api/manage/procurement-advice/sources/${sourceId}`
    );
    expect(rDel.res.status).toBe(200);
    await rDel.flush();
    const auditDel = await db
      .prepare(
        "SELECT action FROM audit_logs WHERE action = 'procurement_intel.source.delete' AND target_id = ?"
      )
      .bind(sourceId)
      .first();
    expect(auditDel).toBeTruthy();

    const rDelAgain = await requestAs(
      USERS.manager,
      'DELETE',
      `/api/manage/procurement-advice/sources/${sourceId}`
    );
    expect(rDelAgain.res.status).toBe(404);
    await rDelAgain.flush();
  });
});
