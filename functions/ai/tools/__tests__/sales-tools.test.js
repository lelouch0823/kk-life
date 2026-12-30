/**
 * S2 销售端 6 个专属只读工具安全与功能测试
 * - 工具白名单物理隔离（拒绝一切管理端工具名与 propose_*）
 * - salesperson.id 硬绑定（忽略伪造 salespersonId），本人订单 SQL 强制过滤与归档排除
 * - 商品 SQL 零售窄列投影 + 非卖品剔除；跨店库存 off / availability_only / exact_quantity 严格裁剪
 * - 全工具输出恒定剥离成本与密钥字段
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRealSqliteD1 } from '../../../../test/helpers/real-sqlite-d1.js';
import {
  SALES_TOOLS,
  SALES_TOOL_NAMES,
  SALES_TOOL_DEFINITIONS,
  executeSalesAITool,
} from '../sales.js';
import { AI_TOOLS } from '../registry.js';
import { StoreRepository } from '../../../repositories/StoreRepository.js';
import { StoreInventoryService } from '../../../services/StoreInventoryService.js';
import { OrderRepository } from '../../../repositories/OrderRepository.js';

let openDbs = [];
beforeEach(() => {
  openDbs = [];
});
afterEach(() => {
  while (openDbs.length) {
    try {
      openDbs.pop().close();
    } catch {
      // ignore
    }
  }
});

function makeDb() {
  const db = createRealSqliteD1();
  openDbs.push(db);
  return db;
}

const SALESPERSON = {
  id: 'sp-self-1',
  userId: 'user-sp-1',
  name: '销售小林',
  storeId: 'store-A',
  salesStoreIds: ['store-A'],
};

describe('S2 销售工具白名单与 Fail-Closed 网关', () => {
  it('独立注册表严格只有 6 个只读工具，与管理端 AI_TOOLS 无交集且不含写提案', () => {
    expect(SALES_TOOL_NAMES).toEqual([
      'salesSearchProducts',
      'salesGetProductDetail',
      'salesVisualSearchProducts',
      'salesSearchMyOrders',
      'salesGetMyOrderDetail',
      'salesGetMyOrderStats',
    ]);
    expect(SALES_TOOLS).toHaveLength(6);
    expect(SALES_TOOL_DEFINITIONS).toHaveLength(6);
    const manageNames = new Set(AI_TOOLS.map((t) => t.function.name));
    for (const def of SALES_TOOL_DEFINITIONS) {
      expect(manageNames.has(def.name)).toBe(false);
      expect(def.name.startsWith('propose_')).toBe(false);
      expect(def.permission).toBeUndefined(); // 不依赖管理端 OPA 权限映射
    }
  });

  it('调用任何管理端工具名或写提案工具名一律拒绝，绝不触达业务仓储', async () => {
    const orderRepo = { listBySalesperson: vi.fn(), findByIdAndSalesperson: vi.fn() };
    for (const forbidden of [
      'searchOrders',
      'getOrderPayments',
      'searchAuditLogs',
      'propose_create_order',
      'propose_transition_store_transfer',
      'getOrderStats',
    ]) {
      const res = await executeSalesAITool(
        forbidden,
        { id: 'any' },
        { salesperson: SALESPERSON, repos: { orderRepo } }
      );
      expect(res).toEqual({ error: true, message: '该工具不存在或未对销售端开放' });
    }
    expect(orderRepo.listBySalesperson).not.toHaveBeenCalled();
    expect(orderRepo.findByIdAndSalesperson).not.toHaveBeenCalled();
  });

  it('salesperson 上下文缺失或 id 为空时拒绝执行任何工具', async () => {
    const orderRepo = { listBySalesperson: vi.fn() };
    const res = await executeSalesAITool(
      'salesSearchMyOrders',
      {},
      { salesperson: null, repos: { orderRepo } }
    );
    expect(res.error).toBe(true);
    expect(orderRepo.listBySalesperson).not.toHaveBeenCalled();
  });
});

describe('S2 本人订单强绑定与成本零泄露（真实 SQLite）', () => {
  async function seedOrders(db) {
    const ts = Date.now();
    await db
      .prepare(
        `INSERT INTO salespersons (id, name, access_token, password_hash, created_at, updated_at)
         VALUES ('sp-self-1', '小林', 'at-self-1', 'hash-1', ?, ?),
                ('sp-other-9', '他人', 'at-other-9', 'hash-2', ?, ?)`
      )
      .bind(ts, ts, ts, ts)
      .run();
    const insertOrder = async ({
      id,
      orderNo,
      spId,
      status,
      archivedAt = null,
      currentData = {},
    }) => {
      await db
        .prepare(
          `INSERT INTO orders (id, order_no, salesperson_id, original_data, current_data, status, summary_name, quantity, archived_at, created_at, updated_at)
           VALUES (?, ?, ?, '{}', ?, ?, '羊绒大衣', 1, ?, ?, ?)`
        )
        .bind(id, orderNo, spId, JSON.stringify(currentData), status, archivedAt, ts, ts)
        .run();
    };
    await insertOrder({
      id: 'ord-self-1',
      orderNo: 'ORD-SELF-001',
      spId: 'sp-self-1',
      status: 'arrived',
      currentData: {
        trackingNo: 'SF-SELF-111',
        carrier: 'sf',
        cost_price: 88,
        secret_note: 'internal',
      },
    });
    await insertOrder({
      id: 'ord-self-archived',
      orderNo: 'ORD-SELF-ARCH',
      spId: 'sp-self-1',
      status: 'fulfilled',
      archivedAt: ts - 1000,
    });
    await insertOrder({
      id: 'ord-other-1',
      orderNo: 'ORD-OTHER-001',
      spId: 'sp-other-9',
      status: 'pending',
    });
    await db
      .prepare(
        `INSERT INTO order_timeline (id, order_id, action_type, actor_type, actor_name, field_name, new_value, created_at)
         VALUES ('tl-1', 'ord-self-1', 'status_changed', 'admin', 'Admin', 'status', 'arrived', ?)`
      )
      .bind(ts)
      .run();
  }

  it('salesSearchMyOrders 忽略伪造 salespersonId 参数，只返回本人未归档订单且不含成本', async () => {
    const db = makeDb();
    await seedOrders(db);
    const orderRepo = new OrderRepository(db);

    const res = await executeSalesAITool(
      'salesSearchMyOrders',
      { salespersonId: 'sp-other-9', limit: 20 },
      { salesperson: SALESPERSON, db, repos: { orderRepo } }
    );
    expect(res.error).toBeUndefined();
    expect(res.total).toBe(1);
    expect(res.items.map((i) => i.id)).toEqual(['ord-self-1']);
    expect(JSON.stringify(res)).not.toContain('cost_price');
    expect(JSON.stringify(res)).not.toContain('sp-other-9');

    // 状态筛选本人 arrived=1，他人 pending 不会混入
    const pendingRes = await executeSalesAITool(
      'salesSearchMyOrders',
      { status: 'pending' },
      { salesperson: SALESPERSON, db, repos: { orderRepo } }
    );
    expect(pendingRes.total).toBe(0);
  });

  it('salesGetMyOrderDetail 对他人单与归档单统一返回“订单不存在”，本人单剔除 current_data 成本并附时间线/物流', async () => {
    const db = makeDb();
    await seedOrders(db);
    const orderRepo = new OrderRepository(db);

    for (const badId of ['ord-other-1', 'ord-self-archived', 'ord-nonexistent']) {
      const res = await executeSalesAITool(
        'salesGetMyOrderDetail',
        { id: badId },
        { salesperson: SALESPERSON, db, repos: { orderRepo } }
      );
      expect(res).toEqual({ error: true, message: '订单不存在' });
    }

    const ok = await executeSalesAITool(
      'salesGetMyOrderDetail',
      { id: 'ord-self-1', salespersonId: 'sp-other-9' },
      { salesperson: SALESPERSON, db, repos: { orderRepo } }
    );
    expect(ok.error).toBeUndefined();
    expect(ok.order.id).toBe('ord-self-1');
    expect(ok.order.orderNo).toBe('ORD-SELF-001');
    expect(ok.order).not.toHaveProperty('currentData');
    expect(ok.order).not.toHaveProperty('originalData');
    expect(ok.logistics.trackingNo).toBe('SF-SELF-111');
    expect(ok.timeline.length).toBe(1);
    expect(JSON.stringify(ok)).not.toContain('cost_price');
    expect(JSON.stringify(ok)).not.toContain('"88"');
  });

  it('salesGetMyOrderStats 只聚合本人订单统计与状态分布', async () => {
    const db = makeDb();
    await seedOrders(db);
    const res = await executeSalesAITool(
      'salesGetMyOrderStats',
      { salespersonId: 'sp-other-9' },
      { salesperson: SALESPERSON, db }
    );
    expect(res.totalOrders).toBe(1);
    expect(res.statusBreakdown.arrived).toBe(1);
    expect(res.statusBreakdown.pending).toBe(0);
    expect(res.latestActionableOrder.id).toBe('ord-self-1');
  });
});

describe('S2 商品零售视图与跨店库存可见性策略（真实 SQLite）', () => {
  async function seedProductsAndStock() {
    const db = makeDb();
    const ts = Date.now();
    await db
      .prepare(
        `INSERT INTO products (id, name, spu, brand, category, images, created_at, updated_at)
         VALUES ('prod-1', '黑色羊绒大衣', 'SPU-CASH', 'KK', '大衣', '["https://cdn.example.com/c.jpg"]', ?, ?),
                ('prod-boutique', '内部物料非卖品', 'SPU-BQ', 'KK', '内部物料', '[]', ?, ?),
                ('prod-inactive', '已下架旧款', 'SPU-OLD', 'KK', '大衣', '[]', ?, ?)`
      )
      .bind(ts, ts, ts, ts, ts, ts)
      .run();
    await db
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, price, cost_price, stock_quantity, options_values, status, created_at, updated_at)
         VALUES ('v-1a', 'prod-1', 'SKU-CASH-B-M', 2999, 950, 8, '{"尺码":"M","颜色":"黑"}', 'active', ?, ?),
                ('v-1b', 'prod-1', 'SKU-CASH-B-L', 3199, 1020, 0, '{"尺码":"L","颜色":"黑"}', 'active', ?, ?),
                ('v-2', 'prod-boutique', 'SKU-BQ', 10, 5, 100, '{}', 'active', ?, ?),
                ('v-3', 'prod-inactive', 'SKU-OLD', 500, 200, 0, '{}', 'archived', ?, ?)`
      )
      .bind(ts, ts, ts, ts, ts, ts, ts, ts)
      .run();
    await db
      .prepare(
        `INSERT INTO product_projection (product_id, min_price, min_cost_price, total_stock, total_available, min_alert_threshold, active_variant_count, updated_at, is_boutique_vm)
         VALUES ('prod-1', 2999, 950, 8, 8, 5, 2, ?, 0),
                ('prod-boutique', 10, 5, 100, 100, 5, 1, ?, 1),
                ('prod-inactive', 0, 0, 0, 0, 5, 0, ?, 0)`
      )
      .bind(ts, ts, ts)
      .run();

    const storeRepo = new StoreRepository(db);
    const storeA = await storeRepo.create({
      code: 'SLS-A',
      name: '本店A',
      isActive: true,
      hasLocalInventory: true,
      allowCrossStoreInventoryView: false,
      shareInventoryToPeers: true,
    });
    const storeB = await storeRepo.create({
      code: 'SLS-B',
      name: '他店B',
      isActive: true,
      hasLocalInventory: true,
      shareInventoryToPeers: true,
    });
    const service = new StoreInventoryService(db);
    await service.adjustStoreInventory(
      storeB.id,
      'v-1a',
      { mode: 'set', quantity: 9 },
      { scope: { mode: 'global', storeIds: [] }, actor: { id: 'admin' } }
    );

    const salesperson = {
      id: 'sp-1',
      storeId: storeA.id,
      salesStoreIds: [storeA.id],
    };
    return { db, service, storeRepo, storeA, storeB, salesperson };
  }

  it('salesSearchProducts 只返回在售可售商品零售视图，排除非卖品/下架品与成本字段', async () => {
    const { db } = await seedProductsAndStock();
    const res = await executeSalesAITool(
      'salesSearchProducts',
      { search: '大衣' },
      { salesperson: SALESPERSON, db }
    );
    expect(res.error).toBeUndefined();
    expect(res.total).toBe(1);
    expect(res.items[0].id).toBe('prod-1');
    expect(res.items[0].retailPriceMin).toBe(2999);
    expect(res.items[0].retailPriceMax).toBe(3199);
    expect(res.items[0].activeVariantCount).toBe(2);
    expect(JSON.stringify(res)).not.toContain('min_cost_price');
    expect(JSON.stringify(res)).not.toContain('950');

    const boutique = await executeSalesAITool(
      'salesSearchProducts',
      { search: '非卖品' },
      { salesperson: SALESPERSON, db }
    );
    expect(boutique.items).toEqual([]);
  });

  it('salesGetProductDetail 严格按 off / availability_only / exact_quantity 裁剪他店库存且不受伪造 storeId 影响', async () => {
    const { db, service, storeRepo, storeA, storeB, salesperson } = await seedProductsAndStock();
    const ctx = {
      salesperson,
      db,
      dataScope: { mode: 'stores', storeIds: [storeA.id] },
      repos: { storeInventoryService: service },
    };

    // 1) off：他店不可见，也不泄露 onHand
    await service.setGlobalVisibilityMode('off');
    await storeRepo.update(storeA.id, { allowCrossStoreInventoryView: false });
    const offRes = await executeSalesAITool(
      'salesGetProductDetail',
      { id: 'prod-1', storeId: storeB.id }, // 尝试传他店 storeId 提升视角 → 被忽略
      ctx
    );
    const v1aOff = offRes.variants.find((v) => v.id === 'v-1a');
    expect(v1aOff.visibilityMode).toBe('off');
    expect(v1aOff.peerStores).toEqual([]);
    expect(v1aOff.ownStores.every((s) => s.storeId !== storeB.id)).toBe(true);
    expect(JSON.stringify(offRes)).not.toContain('cost_price');
    expect(JSON.stringify(offRes)).not.toContain('950');

    // 2) availability_only：可见他店有货，但绝无 onHand 精确数字
    await service.setGlobalVisibilityMode('availability_only');
    await storeRepo.update(storeA.id, { allowCrossStoreInventoryView: true });
    const availRes = await executeSalesAITool('salesGetProductDetail', { id: 'prod-1' }, ctx);
    const v1aAvail = availRes.variants.find((v) => v.id === 'v-1a');
    const peerAvail = v1aAvail.peerStores.find((s) => s.storeId === storeB.id);
    expect(peerAvail).toBeDefined();
    expect(peerAvail.inStock).toBe(true);
    expect('onHand' in peerAvail).toBe(false);

    // 3) exact_quantity：策略允许精确数量时展示 onHand=9
    await service.setGlobalVisibilityMode('exact_quantity');
    const exactRes = await executeSalesAITool('salesGetProductDetail', { id: 'prod-1' }, ctx);
    const v1aExact = exactRes.variants.find((v) => v.id === 'v-1a');
    const peerExact = v1aExact.peerStores.find((s) => s.storeId === storeB.id);
    expect(peerExact.onHand).toBe(9);
  });

  it('salesVisualSearchProducts 复用 H2 安全加载器并将结果裁剪为零售视图', async () => {
    const searchByImage = vi.fn().mockResolvedValue({
      matches: [
        {
          productRow: {
            id: 'prod-1',
            name: '黑色羊绒大衣',
            spu: 'SPU-CASH',
            brand: 'KK',
            category: '大衣',
            images: '["/file/1"]',
            cost_price: 950,
          },
          visualMatch: 0.95,
        },
        {
          productRow: {
            id: 'prod-bq',
            name: '非卖物料',
            category: '专柜物料与试用装',
            cost_price: 5,
          },
          visualMatch: 0.8,
        },
      ],
    });
    const b64 = Buffer.from('fake-png-bytes').toString('base64');
    const res = await executeSalesAITool(
      'salesVisualSearchProducts',
      { imageUrl: `data:image/png;base64,${b64}` },
      {
        salesperson: SALESPERSON,
        repos: { visualSearchService: { searchByImage } },
      }
    );
    expect(res.error).toBeUndefined();
    expect(res.items).toHaveLength(1);
    expect(res.items[0]).toEqual({
      id: 'prod-1',
      name: '黑色羊绒大衣',
      spu: 'SPU-CASH',
      brand: 'KK',
      category: '大衣',
      primaryImage: '/file/1',
      similarity: 0.95,
    });
    expect(searchByImage).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: expect.objectContaining({ status: 'active' }),
      })
    );

    // 不安全 http:// 或伪造协议直接拒绝
    const badUrl = await executeSalesAITool(
      'salesVisualSearchProducts',
      { imageUrl: 'http://127.0.0.1/internal.png' },
      { salesperson: SALESPERSON, repos: { visualSearchService: { searchByImage } } }
    );
    expect(badUrl.error).toBe(true);
    expect(searchByImage).toHaveBeenCalledTimes(1);
  });
});

describe('Phase2 复审回归：SALES_TOOLS OpenAI JSON Schema 契约与订单分组筛选（H1 / M2）', () => {
  const VALID_JSON_SCHEMA_TYPES = new Set([
    'string',
    'number',
    'integer',
    'boolean',
    'array',
    'object',
  ]);

  it('H1: SALES_TOOLS 序列化后每个 parameters.properties 均为合法 JSON Schema（绝不含 Zod def/_def/innerType）', () => {
    const serializedTools = JSON.parse(JSON.stringify(SALES_TOOLS));
    expect(serializedTools).toHaveLength(6);
    const rawSerialized = JSON.stringify(serializedTools);
    expect(rawSerialized).not.toContain('"def"');
    expect(rawSerialized).not.toContain('"_def"');
    expect(rawSerialized).not.toContain('"innerType"');

    for (const tool of serializedTools) {
      expect(tool.type).toBe('function');
      expect(typeof tool.function.name).toBe('string');
      const params = tool.function.parameters;
      expect(params?.type).toBe('object');
      expect(params.properties && typeof params.properties === 'object').toBe(true);
      for (const [propName, propSchema] of Object.entries(params.properties)) {
        expect(propSchema, `${tool.function.name}.${propName}`).toBeTruthy();
        expect(Array.isArray(propSchema)).toBe(false);
        expect(
          Object.prototype.hasOwnProperty.call(propSchema, 'type'),
          `${tool.function.name}.${propName} missing JSON Schema type`
        ).toBe(true);
        expect(
          VALID_JSON_SCHEMA_TYPES.has(propSchema.type),
          `${tool.function.name}.${propName} invalid type: ${String(propSchema.type)}`
        ).toBe(true);
      }
    }

    const visual = serializedTools.find((t) => t.function.name === 'salesVisualSearchProducts');
    expect(visual.function.parameters.properties.brand).toEqual({
      type: 'string',
      description: '可选品牌筛选',
    });
    expect(visual.function.parameters.properties.category).toEqual({
      type: 'string',
      description: '可选分类筛选',
    });
  });

  it('M2: salesSearchMyOrders 支持 in_progress / completed 分组筛选（SQL 展开多状态），非法状态给出分组提示', async () => {
    const db = createRealSqliteD1();
    openDbs.push(db);
    const ts = Date.now();
    await db
      .prepare(
        `INSERT INTO salespersons (id, name, access_token, password_hash, created_at, updated_at)
         VALUES ('sp-self-1', '小林', 'at-self-1', 'hash-1', ?, ?)`
      )
      .bind(ts, ts)
      .run();
    const statuses = [
      ['ord-c', 'ORD-C', 'confirmed'],
      ['ord-p', 'ORD-P', 'production'],
      ['ord-s', 'ORD-S', 'shipping'],
      ['ord-f', 'ORD-F', 'fulfilled'],
      ['ord-a', 'ORD-A', 'arrived'],
    ];
    for (const [id, orderNo, status] of statuses) {
      await db
        .prepare(
          `INSERT INTO orders (id, order_no, salesperson_id, original_data, current_data, status, summary_name, quantity, archived_at, created_at, updated_at)
           VALUES (?, ?, 'sp-self-1', '{}', '{}', ?, '羊绒大衣', 1, NULL, ?, ?)`
        )
        .bind(id, orderNo, status, ts, ts)
        .run();
    }
    const orderRepo = new OrderRepository(db);
    const ctx = { salesperson: SALESPERSON, db, repos: { orderRepo } };

    const inProgress = await executeSalesAITool(
      'salesSearchMyOrders',
      { status: 'in_progress' },
      ctx
    );
    expect(inProgress.error).toBeUndefined();
    expect(inProgress.total).toBe(3);
    expect(inProgress.items.map((i) => i.id).sort()).toEqual(['ord-c', 'ord-p', 'ord-s']);

    const completed = await executeSalesAITool('salesSearchMyOrders', { status: 'completed' }, ctx);
    expect(completed.error).toBeUndefined();
    expect(completed.items.map((i) => i.id)).toEqual(['ord-f']);

    const invalid = await executeSalesAITool(
      'salesSearchMyOrders',
      { status: 'not_a_status' },
      ctx
    );
    expect(invalid.error).toBe(true);
    expect(invalid.message).toContain('in_progress');
    expect(invalid.message).toContain('completed');

    // OpenAI 参数描述同步告知模型分组枚举
    const def = SALES_TOOL_DEFINITIONS.find((d) => d.name === 'salesSearchMyOrders');
    expect(def.parameters.properties.status.description).toContain('in_progress');
    expect(def.parameters.properties.status.description).toContain('completed');
  });
});

describe('Phase2 复审补充：executeSalesAITool 入参校验与异常兜底边界', () => {
  it('Zod 参数校验失败时 Fail-Closed 返回固定文案，且绝不调用底层订单仓储', async () => {
    const listBySalesperson = vi.fn();
    const result = await executeSalesAITool(
      'salesSearchMyOrders',
      { page: 0 },
      { salesperson: SALESPERSON, repos: { orderRepo: { listBySalesperson } } }
    );
    expect(result).toEqual({ error: true, message: '工具参数格式无效' });
    expect(listBySalesperson).not.toHaveBeenCalled();
  });

  it('工具执行抛 4xx 领域异常（statusCode 或 status）时透传截断后的业务文案', async () => {
    const forbiddenRepo = {
      listBySalesperson: vi.fn(async () => {
        throw Object.assign(new Error('超出可查询范围'), { statusCode: 403 });
      }),
    };
    const forbidden = await executeSalesAITool(
      'salesSearchMyOrders',
      {},
      { salesperson: SALESPERSON, repos: { orderRepo: forbiddenRepo } }
    );
    expect(forbidden).toEqual({ error: true, message: '超出可查询范围' });

    const tooLongMsg = '频控提示'.repeat(100);
    const rateLimitedRepo = {
      listBySalesperson: vi.fn(async () => {
        throw Object.assign(new Error(tooLongMsg), { status: 429 });
      }),
    };
    const rateLimited = await executeSalesAITool(
      'salesSearchMyOrders',
      {},
      { salesperson: SALESPERSON, repos: { orderRepo: rateLimitedRepo } }
    );
    expect(rateLimited.error).toBe(true);
    expect(rateLimited.message).toBe(tooLongMsg.slice(0, 200));
  });

  it('工具执行抛 5xx / 未知异常时返回固定兜底文案，绝不泄露 SQL / 内部错误细节', async () => {
    const brokenRepo = {
      listBySalesperson: vi.fn(async () => {
        throw new Error('SQLITE_ERROR: SELECT password_hash FROM salespersons near "..."');
      }),
    };
    const serverError = await executeSalesAITool(
      'salesSearchMyOrders',
      {},
      { salesperson: SALESPERSON, repos: { orderRepo: brokenRepo } }
    );
    expect(serverError).toEqual({ error: true, message: '查询失败，请稍后重试' });
    expect(JSON.stringify(serverError)).not.toContain('password_hash');

    const http500Repo = {
      listBySalesperson: vi.fn(async () => {
        throw Object.assign(new Error('internal upstream dsn'), { statusCode: 503 });
      }),
    };
    const http500 = await executeSalesAITool(
      'salesSearchMyOrders',
      {},
      { salesperson: SALESPERSON, repos: { orderRepo: http500Repo } }
    );
    expect(http500).toEqual({ error: true, message: '查询失败，请稍后重试' });
  });
});
