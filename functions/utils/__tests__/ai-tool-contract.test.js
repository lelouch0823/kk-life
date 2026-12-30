/**
 * AI 工具清单一致性与 RBAC 契约测试（M0 防漂移单一真源门禁）
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { AI_TOOLS, TOOL_DESCRIPTIONS } from '../../api/utils/ai-prompts.js';
import { DEFAULT_TOOL_NAMES } from '../../ai/content-gate.js';
import {
  AI_TOOL_PERMISSIONS,
  TOOL_ARG_SCHEMAS,
  executeAITool,
  filterAIToolsForUser,
} from '../ai-tool-executor.js';
import { AI_BASE_PERMISSIONS } from '../../lib/hono/_shared/data-scope.js';

const { handleChatMock, handleStreamMock, generateReportMock } = vi.hoisted(() => ({
  handleChatMock: vi.fn(),
  handleStreamMock: vi.fn(),
  generateReportMock: vi.fn(),
}));

vi.mock('../../services/AIService.js', () => ({
  createAIService: () => ({
    handleChat: handleChatMock,
    handleStream: handleStreamMock,
  }),
}));

vi.mock('../../services/AIReportService.js', () => ({
  createAIReportService: () => ({
    generateReport: generateReportMock,
  }),
}));

import aiApp from '../../lib/hono/routes/manage/ai.js';

const ROLE_USERS = {
  admin: {
    id: 'u-admin',
    role: 'admin',
    assignments: [{ role: 'admin', scope_type: 'global', scope_id: '*' }],
  },
  manager: {
    id: 'u-manager',
    role: 'manager',
    assignments: [{ role: 'manager', scope_type: 'global', scope_id: '*' }],
  },
  buyer: {
    id: 'u-buyer',
    role: 'buyer',
    assignments: [{ role: 'buyer', scope_type: 'global', scope_id: '*' }],
  },
  store_manager: {
    id: 'u-store-manager',
    role: 'store_manager',
    storeId: 'store-A',
    assignments: [{ role: 'store_manager', scope_type: 'store', scope_id: 'store-A' }],
  },
  viewer: {
    id: 'u-viewer',
    role: 'viewer',
    assignments: [{ role: 'viewer', scope_type: 'global', scope_id: '*' }],
  },
  auditor: {
    id: 'u-auditor',
    role: 'auditor',
    assignments: [{ role: 'auditor', scope_type: 'global', scope_id: '*' }],
  },
  user: {
    id: 'u-user',
    role: 'user',
    assignments: [{ role: 'user', scope_type: 'global', scope_id: '*' }],
  },
  sales: {
    id: 'u-sales',
    role: 'sales',
    storeId: 'store-A',
    type: 'salesperson',
    assignments: [{ role: 'sales', scope_type: 'store', scope_id: 'store-A' }],
  },
};

const EXPECTED_TOOL_PERMISSIONS = {
  getOrderStats: 'stats:read',
  getCustomerStats: 'stats:read',
  getSpaceStats: 'stats:read',
  getSalespersonStats: 'stats:read',
  getFileStats: 'stats:read',
  getRecentPendingOrders: 'orders:read',
  searchOrders: 'orders:read',
  getOrderDetail: 'orders:read',
  getOrderPayments: 'orders:manage',
  getOrderLogistics: 'orders:read',
  getCustomerOrders: 'orders:manage',
  searchCustomers: 'orders:manage',
  getCustomerDetail: 'orders:manage',
  searchProducts: 'products:read',
  searchVariants: 'products:read',
  getProductDetail: 'products:read',
  getVariantDetail: 'products:read',
  getGoodsOverviewSummary: 'products:manage',
  getGoodsOverviewList: 'products:manage',
  searchPurchaseOrders: 'products:manage',
  getPurchaseOrderDetail: 'products:manage',
  getPurchaseStats: 'products:manage',
  getPurchaseSuggestions: 'products:manage',
  getInventoryDashboard: 'products:manage',
  searchStocktakes: 'products:manage',
  getStocktakeDetail: 'products:manage',
  getReceivablesSummary: 'orders:manage',
  listStores: 'stores:read',
  getStoreInventory: 'stores:read',
  listStoreTransfers: 'stores:read',
  getCategoryTree: 'products:read',
  getProductPriceRules: 'products:read',
  getCustomerProfileStats: 'orders:manage',
  getCustomerCommunications: 'orders:manage',
  listNotifications: 'notifications:read',
  globalSearch: ['files:read', 'products:read', 'orders:read', 'orders:manage'],
  searchAuditLogs: 'audit:read',
  searchFiles: 'files:read',
  searchSpaces: 'spaces:read',
  listAlbums: 'files:read',
  visualSearchProducts: 'products:read',
  propose_create_customer: 'orders:manage',
  propose_create_order: 'orders:manage',
  propose_create_product: 'products:manage',
  propose_create_purchase_order: 'products:manage',
  propose_create_salesperson: 'users:write',
  propose_add_customer_communication: 'orders:manage',
  propose_transition_order_status: 'orders:manage',
  propose_transition_purchase_order_status: 'products:manage',
  propose_create_store_transfer: 'orders:manage',
  propose_transition_store_transfer: 'orders:manage',
};

function createRouteApp(user, db) {
  const app = new Hono();
  app.onError((err, c) =>
    c.json({ success: false, error: err.message }, err.statusCode || err.status || 500)
  );
  app.use('/api/manage/ai/*', async (c, next) => {
    c.set('user', user);
    await next();
  });
  app.route('/api/manage/ai', aiApp);
  return { app, db };
}

function collectKeysRecursive(value, acc = new Set()) {
  if (!value || typeof value !== 'object') return acc;
  if (Array.isArray(value)) {
    for (const item of value) collectKeysRecursive(item, acc);
    return acc;
  }
  for (const [key, entry] of Object.entries(value)) {
    acc.add(key);
    collectKeysRecursive(entry, acc);
  }
  return acc;
}

describe('AI 工具清单一致性契约', () => {
  it('AI_TOOLS、AI_TOOL_PERMISSIONS、TOOL_ARG_SCHEMAS 与 ContentGate 工具名保持零差集', () => {
    const promptNames = AI_TOOLS.map((t) => t.function.name).sort();
    const permissionNames = Object.keys(AI_TOOL_PERMISSIONS).sort();
    const schemaNames = Object.keys(TOOL_ARG_SCHEMAS).sort();
    const gateNames = [...DEFAULT_TOOL_NAMES].sort();

    expect(promptNames.length).toBe(new Set(promptNames).size);
    expect(permissionNames).toEqual(promptNames);
    expect(schemaNames).toEqual(promptNames);
    expect(gateNames).toEqual(promptNames);
  });

  it('每个注册工具均具备非空描述、合法 parameters 与 Zod schema，且 P0-2 权限映射精确匹配', () => {
    for (const tool of AI_TOOLS) {
      const { name, description, parameters } = tool.function;
      expect(typeof description).toBe('string');
      expect(description.length).toBeGreaterThan(0);
      expect(parameters?.type).toBe('object');
      expect(TOOL_ARG_SCHEMAS[name]).toBeDefined();
    }
    expect(AI_TOOL_PERMISSIONS).toEqual(EXPECTED_TOOL_PERMISSIONS);

    // 已补注册的 2 个工具描述同步写入 TOOL_DESCRIPTIONS
    expect(TOOL_DESCRIPTIONS.GET_CUSTOMER_ORDERS).toBeTruthy();
    expect(TOOL_DESCRIPTIONS.GET_PURCHASE_SUGGESTIONS).toBeTruthy();
    expect(DEFAULT_TOOL_NAMES).toContain('getCustomerOrders');
    expect(DEFAULT_TOOL_NAMES).toContain('getPurchaseSuggestions');
  });

  it('8 角色 filterAIToolsForUser 与入口准入矩阵符合权限契约', async () => {
    const allNames = AI_TOOLS.map((t) => t.function.name);
    const expectedNamesByRole = {
      admin: [...allNames].sort(),
      manager: allNames
        .filter((n) => n !== 'searchAuditLogs' && n !== 'propose_create_salesperson')
        .sort(),
      buyer: [
        'searchProducts',
        'searchVariants',
        'getProductDetail',
        'getVariantDetail',
        'getCategoryTree',
        'getProductPriceRules',
        'getGoodsOverviewSummary',
        'getGoodsOverviewList',
        'searchPurchaseOrders',
        'getPurchaseOrderDetail',
        'getPurchaseStats',
        'getPurchaseSuggestions',
        'getInventoryDashboard',
        'searchStocktakes',
        'getStocktakeDetail',
        'listStores',
        'getStoreInventory',
        'listStoreTransfers',
        'searchFiles',
        'listAlbums',
        'searchSpaces',
        'listNotifications',
        'globalSearch',
        'visualSearchProducts',
        'propose_create_product',
        'propose_create_purchase_order',
        'propose_transition_purchase_order_status',
      ].sort(),
      store_manager: [
        'getOrderStats',
        'searchProducts',
        'searchVariants',
        'getProductDetail',
        'getVariantDetail',
        'getCategoryTree',
        'getProductPriceRules',
        'getRecentPendingOrders',
        'searchOrders',
        'getOrderDetail',
        'searchCustomers',
        'getCustomerDetail',
        'getCustomerOrders',
        'getReceivablesSummary',
        'getCustomerProfileStats',
        'getCustomerCommunications',
        'listStores',
        'getStoreInventory',
        'listStoreTransfers',
        'searchFiles',
        'listAlbums',
        'searchSpaces',
        'listNotifications',
        'globalSearch',
        'visualSearchProducts',
        'propose_create_customer',
        'propose_create_order',
        'propose_add_customer_communication',
        'propose_transition_order_status',
        'propose_create_store_transfer',
        'propose_create_salesperson',
        'getOrderPayments',
        'getOrderLogistics',
        'propose_transition_store_transfer',
      ].sort(),
      viewer: [
        'getOrderStats',
        'getCustomerStats',
        'getSpaceStats',
        'getSalespersonStats',
        'getFileStats',
        'searchProducts',
        'searchVariants',
        'getProductDetail',
        'getVariantDetail',
        'getCategoryTree',
        'getProductPriceRules',
        'listStores',
        'getStoreInventory',
        'listStoreTransfers',
        'listNotifications',
        'searchFiles',
        'listAlbums',
        'searchSpaces',
        'globalSearch',
        'visualSearchProducts',
      ].sort(),
      auditor: ['searchAuditLogs'],
      user: [
        'listNotifications',
        'globalSearch',
        'searchFiles',
        'searchSpaces',
        'listAlbums',
      ].sort(),
      sales: [],
    };

    const expectedEntryAllowed = {
      admin: true,
      manager: true,
      buyer: true,
      store_manager: true,
      viewer: true,
      auditor: true,
      user: true,
      sales: false,
    };

    handleChatMock.mockResolvedValue({ message: { role: 'assistant', content: 'ok' } });
    handleStreamMock.mockImplementation(async ({ emit }) => {
      await emit({ type: 'done', data: {} });
      return {};
    });
    generateReportMock.mockResolvedValue('<!DOCTYPE html><html><body>ok</body></html>');

    for (const [role, user] of Object.entries(ROLE_USERS)) {
      const filtered = await filterAIToolsForUser(AI_TOOLS, user);
      expect(filtered.map((t) => t.function.name).sort(), `role=${role} tools`).toEqual(
        expectedNamesByRole[role]
      );

      const db = createRealSqliteD1();
      try {
        const { app } = createRouteApp(user, db);
        const env = {
          DB: db,
          AI_API_URL: 'https://api.example.com/v1',
          AI_API_KEY: 'sk-contract-test',
          AI_MODELS: 'gpt-4o',
          AI_RATE_LIMIT_PER_MINUTE: '1000',
        };

        const chatRes = await app.request(
          'http://localhost/api/manage/ai/chat',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messages: [{ role: 'user', content: 'ping' }] }),
          },
          env,
          { waitUntil: (p) => Promise.resolve(p).catch(() => {}) }
        );
        expect(chatRes.status, `role=${role} /chat`).toBe(expectedEntryAllowed[role] ? 200 : 403);

        const streamRes = await app.request(
          'http://localhost/api/manage/ai/stream',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messages: [{ role: 'user', content: 'ping' }] }),
          },
          env,
          { waitUntil: (p) => Promise.resolve(p).catch(() => {}) }
        );
        expect(streamRes.status, `role=${role} /stream`).toBe(
          expectedEntryAllowed[role] ? 200 : 403
        );
        await streamRes.text();

        // /report 必须始终保留 stats:read + global + canViewCost：8 个基础角色中仅 admin 与 manager 满足
        const reportRes = await app.request(
          'http://localhost/api/manage/ai/report',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          },
          env,
          { waitUntil: (p) => Promise.resolve(p).catch(() => {}) }
        );
        const expectedReportAllowed = role === 'admin' || role === 'manager';
        expect(reportRes.status, `role=${role} /report`).toBe(expectedReportAllowed ? 200 : 403);
      } finally {
        db?.close?.();
      }
    }
  });

  it('AI_BASE_PERMISSIONS 集合与前端准入契约一致', () => {
    expect([...AI_BASE_PERMISSIONS]).toEqual([
      'stats:read',
      'products:read',
      'orders:read',
      'stores:read',
      'audit:read',
      'files:read',
    ]);
  });
});

describe('AI 工具成本脱敏与门店隔离负向契约', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('store_manager 与 viewer 查询商品/变体时返回体零成本字段', async () => {
    const productRepo = {
      search: vi.fn().mockResolvedValue({
        items: [
          {
            id: 'p1',
            name: 'Vase',
            price: 199,
            cost_price: 80,
            avgUnitCost: 75,
            variants: [{ id: 'v1', unit_cost: 50, costPrice: 50, price: 99 }],
          },
        ],
        total: 1,
      }),
      findById: vi.fn().mockResolvedValue({
        id: 'p1',
        name: 'Vase',
        cost_price: 80,
        estimated_shipping_cost: 12,
        price: 199,
      }),
    };
    const variantRepo = {
      findByProductId: vi
        .fn()
        .mockResolvedValue([
          { id: 'v1', product_id: 'p1', status: 'active', unit_cost: 50, avg_unit_cost: 48 },
        ]),
      findById: vi.fn().mockResolvedValue({
        id: 'v1',
        product_id: 'p1',
        unitCost: 50,
        actual_tariff_cost: 5,
      }),
      searchForAI: vi.fn().mockResolvedValue({
        items: [{ id: 'v1', costPrice: 50, sku: 'SKU-1' }],
        total: 1,
      }),
    };

    for (const user of [ROLE_USERS.store_manager, ROLE_USERS.viewer]) {
      const searchRes = await executeAITool('searchProducts', {}, { productRepo, authzUser: user });
      expect(searchRes.error).toBeUndefined();
      const keys1 = collectKeysRecursive(searchRes);
      for (const k of ['cost_price', 'costPrice', 'avgUnitCost', 'unit_cost', 'unitCost']) {
        expect(keys1.has(k)).toBe(false);
      }

      const detailRes = await executeAITool(
        'getProductDetail',
        { id: 'p1' },
        { productRepo, variantRepo, authzUser: user }
      );
      expect(detailRes.error).toBeUndefined();
      expect(collectKeysRecursive(detailRes).has('cost_price')).toBe(false);
      expect(collectKeysRecursive(detailRes).has('estimated_shipping_cost')).toBe(false);
      expect(detailRes.price).toBe(199);

      const variantRes = await executeAITool(
        'getVariantDetail',
        { id: 'v1' },
        { productRepo, variantRepo, authzUser: user }
      );
      expect(variantRes.error).toBeUndefined();
      expect(collectKeysRecursive(variantRes).has('unitCost')).toBe(false);
      expect(collectKeysRecursive(variantRes).has('actual_tariff_cost')).toBe(false);

      const variantSearch = await executeAITool(
        'searchVariants',
        {},
        { variantRepo, authzUser: user }
      );
      expect(collectKeysRecursive(variantSearch).has('costPrice')).toBe(false);
    }
  });

  it('store_manager 无法跨店查询订单详情，列表强制下推本店 storeIds', async () => {
    const orderRepo = {
      listForAdmin: vi
        .fn()
        .mockResolvedValue({ items: [{ id: 'o-a', storeId: 'store-A' }], total: 1 }),
      findActiveById: vi.fn().mockResolvedValue({
        id: 'o-b',
        storeId: 'store-B',
        archived_at: null,
        total_amount: 500,
      }),
    };
    const orderTimelineRepo = { getTimeline: vi.fn().mockResolvedValue([]) };

    const listRes = await executeAITool(
      'searchOrders',
      {},
      { orderRepo, authzUser: ROLE_USERS.store_manager }
    );
    expect(listRes.error).toBeUndefined();
    expect(orderRepo.listForAdmin).toHaveBeenCalledWith(
      expect.objectContaining({ storeIds: ['store-A'] })
    );

    const crossStoreDetail = await executeAITool(
      'getOrderDetail',
      { id: 'o-b' },
      { orderRepo, orderTimelineRepo, authzUser: ROLE_USERS.store_manager }
    );
    expect(crossStoreDetail.error).toBe(true);
    expect(orderTimelineRepo.getTimeline).not.toHaveBeenCalled();

    // viewer 无 orders:read，直接拒绝订单查询
    const viewerOrders = await executeAITool(
      'searchOrders',
      {},
      { orderRepo, authzUser: ROLE_USERS.viewer }
    );
    expect(viewerOrders).toEqual({ error: true, message: 'AI tool permission denied' });
  });
});
