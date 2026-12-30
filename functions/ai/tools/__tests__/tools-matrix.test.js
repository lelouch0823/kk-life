/**
 * M1 新增只读工具矩阵：权限、门店隔离、成本/密码脱敏与分页契约单测
 */
import { describe, expect, it, vi } from 'vitest';
import { executeAITool, canUseAITool } from '../../../utils/ai-tool-executor.js';

const BUYER = {
  id: 'u-buyer',
  role: 'buyer',
  assignments: [{ role: 'buyer', scope_type: 'global', scope_id: '*' }],
};
const STORE_MANAGER_A = {
  id: 'u-sm-a',
  name: '店长A',
  role: 'store_manager',
  assignments: [{ role: 'store_manager', scope_type: 'store', scope_id: 'store-A' }],
};
const VIEWER = {
  id: 'u-viewer',
  role: 'viewer',
  assignments: [{ role: 'viewer', scope_type: 'global', scope_id: '*' }],
};
const AUDITOR = {
  id: 'u-auditor',
  role: 'auditor',
  assignments: [{ role: 'auditor', scope_type: 'global', scope_id: '*' }],
};
const MANAGER = {
  id: 'u-manager',
  role: 'manager',
  assignments: [{ role: 'manager', scope_type: 'global', scope_id: '*' }],
};
const ADMIN = {
  id: 'u-admin',
  role: 'admin',
  assignments: [{ role: 'admin', scope_type: 'global', scope_id: '*' }],
};
const USER = {
  id: 'u-user',
  role: 'user',
  assignments: [{ role: 'user', scope_type: 'global', scope_id: '*' }],
};

function collectKeys(value, acc = new Set()) {
  if (!value || typeof value !== 'object') return acc;
  if (Array.isArray(value)) {
    value.forEach((item) => collectKeys(item, acc));
    return acc;
  }
  for (const [k, v] of Object.entries(value)) {
    acc.add(k);
    collectKeys(v, acc);
  }
  return acc;
}

describe('M1 新增只读工具矩阵', () => {
  it('getInventoryDashboard: products:manage 权限、limit 上限 20 与货值脱敏', async () => {
    const repo = {
      getSummary: vi.fn().mockResolvedValue({
        totalSkus: 10,
        lowStockCount: 2,
        zeroStockCount: 1,
        totalInventoryValue: 8888,
      }),
      getLowStockItems: vi.fn().mockResolvedValue([{ id: 'v1', cost_price: 5 }]),
      getZeroStockItems: vi.fn().mockResolvedValue([]),
      getRecentMovements: vi.fn().mockResolvedValue([]),
      getTopMovingItems: vi.fn().mockResolvedValue([]),
    };
    await expect(
      executeAITool(
        'getInventoryDashboard',
        {},
        { inventoryDashboardRepo: repo, authzUser: VIEWER }
      )
    ).resolves.toEqual({
      error: true,
      message: 'AI tool permission denied',
    });

    const res = await executeAITool(
      'getInventoryDashboard',
      { limit: 99 },
      {
        inventoryDashboardRepo: repo,
        authzUser: BUYER,
        authzContext: { user: BUYER, dataScope: { mode: 'global', canViewCost: false } },
      }
    );
    expect(repo.getLowStockItems).toHaveBeenCalledWith(20);
    expect(repo.getTopMovingItems).toHaveBeenCalledWith(30, 20);
    expect(res.summary.totalInventoryValue).toBeUndefined();
    expect(collectKeys(res).has('cost_price')).toBe(false);
    expect(res.summary.totalSkus).toBe(10);
  });

  it('searchStocktakes 与 getStocktakeDetail: 状态筛选、分页与明细截断', async () => {
    const stocktakeService = {
      list: vi.fn().mockResolvedValue({ items: [{ id: 'st-1', status: 'counting' }], total: 4 }),
      findById: vi.fn().mockResolvedValue({
        id: 'st-1',
        status: 'counting',
        items: Array.from({ length: 25 }, (_, i) => ({ id: `i-${i + 1}`, systemQty: 10 })),
      }),
    };
    const listRes = await executeAITool(
      'searchStocktakes',
      { status: 'counting', page: 2, limit: 50 },
      { stocktakeService, authzUser: BUYER }
    );
    expect(stocktakeService.list).toHaveBeenCalledWith({ status: 'counting', page: 2, limit: 20 });
    expect(listRes.page).toBe(2);
    expect(listRes.limit).toBe(20);

    const detailRes = await executeAITool(
      'getStocktakeDetail',
      { id: 'st-1', page: 2, limit: 10 },
      { stocktakeService, authzUser: BUYER }
    );
    expect(detailRes.items).toHaveLength(10);
    expect(detailRes.items[0].id).toBe('i-11');
    expect(detailRes.totalItems).toBe(25);
    expect(detailRes.hasMore).toBe(true);
    expect(detailRes.page).toBe(2);

    // store_manager 无 products:manage，拒绝查询盘点
    await expect(
      executeAITool('searchStocktakes', {}, { stocktakeService, authzUser: STORE_MANAGER_A })
    ).resolves.toEqual({
      error: true,
      message: 'AI tool permission denied',
    });
  });

  it('getReceivablesSummary: store_manager 强制本店作用域且越界 storeId 拒绝', async () => {
    const paymentRepo = {
      getReceivablesSummary: vi.fn().mockResolvedValue({ totalOutstanding: 100 }),
      getTopDebtors: vi.fn().mockResolvedValue([{ customerId: 'c1', outstanding: 100 }]),
    };
    const okRes = await executeAITool(
      'getReceivablesSummary',
      {},
      { paymentRepo, authzUser: STORE_MANAGER_A }
    );
    expect(okRes.summary.totalOutstanding).toBe(100);
    expect(paymentRepo.getReceivablesSummary).toHaveBeenCalledWith({ storeIds: ['store-A'] });
    expect(paymentRepo.getTopDebtors).toHaveBeenCalledWith(10, { storeIds: ['store-A'] });

    vi.clearAllMocks();
    const crossRes = await executeAITool(
      'getReceivablesSummary',
      { storeId: 'store-B' },
      { paymentRepo, authzUser: STORE_MANAGER_A }
    );
    expect(crossRes.error).toBe(true);
    expect(paymentRepo.getReceivablesSummary).not.toHaveBeenCalled();

    const globalRes = await executeAITool(
      'getReceivablesSummary',
      { storeId: 'store-B' },
      { paymentRepo, authzUser: MANAGER }
    );
    expect(globalRes.error).toBeUndefined();
    expect(paymentRepo.getReceivablesSummary).toHaveBeenCalledWith({ storeIds: ['store-B'] });
  });

  it('listStores / listStoreTransfers: 门店隔离与 storeId 越界拦截', async () => {
    const storeRepo = {
      list: vi.fn().mockResolvedValue({ results: [{ id: 'store-A', name: 'A店' }], total: 1 }),
    };
    const listRes = await executeAITool(
      'listStores',
      { limit: 5 },
      { storeRepo, authzUser: STORE_MANAGER_A }
    );
    expect(listRes.items).toHaveLength(1);
    expect(storeRepo.list).toHaveBeenCalledWith(
      expect.objectContaining({ storeIds: ['store-A'], limit: 5, page: 1 })
    );

    const storeInventoryService = {
      listTransfers: vi.fn().mockResolvedValue({ results: [{ id: 'tr-1' }], total: 1 }),
    };
    const trRes = await executeAITool(
      'listStoreTransfers',
      { page: 2, limit: 5 },
      { storeInventoryService, authzUser: STORE_MANAGER_A }
    );
    expect(trRes.items).toEqual([{ id: 'tr-1' }]);
    expect(storeInventoryService.listTransfers).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: expect.objectContaining({ storeIds: ['store-A'] }),
        page: 2,
        limit: 5,
      })
    );

    vi.clearAllMocks();
    const crossTr = await executeAITool(
      'listStoreTransfers',
      { storeId: 'store-B' },
      { storeInventoryService, authzUser: STORE_MANAGER_A }
    );
    expect(crossTr.error).toBe(true);
    expect(storeInventoryService.listTransfers).not.toHaveBeenCalled();

    // auditor 无 stores:read
    await expect(
      executeAITool('listStores', {}, { storeRepo, authzUser: AUDITOR })
    ).resolves.toEqual({
      error: true,
      message: 'AI tool permission denied',
    });
  });

  it('getStoreInventory: 越界 storeId 直接拒绝且不调用底层列表，variantIds 走可见性策略', async () => {
    const storeInventoryService = {
      listStoreInventory: vi.fn().mockResolvedValue({
        store: { id: 'store-A' },
        results: [{ variantId: 'v1', onHand: 3 }],
        total: 1,
      }),
      resolveVisibleStoreInventory: vi.fn().mockResolvedValue({
        v1: {
          visibilityMode: 'availability_only',
          ownStores: [{ storeId: 'store-A', onHand: 3, inStock: true }],
          peerStores: [],
        },
      }),
      getGlobalVisibilityMode: vi.fn().mockResolvedValue('availability_only'),
    };

    const crossRes = await executeAITool(
      'getStoreInventory',
      { storeId: 'store-B' },
      { storeInventoryService, authzUser: STORE_MANAGER_A }
    );
    expect(crossRes.error).toBe(true);
    expect(storeInventoryService.listStoreInventory).not.toHaveBeenCalled();

    const ownRes = await executeAITool(
      'getStoreInventory',
      { storeId: 'store-A' },
      { storeInventoryService, authzUser: STORE_MANAGER_A }
    );
    expect(ownRes.mode).toBe('store_inventory');
    expect(storeInventoryService.listStoreInventory).toHaveBeenCalledWith(
      'store-A',
      expect.objectContaining({
        scope: expect.objectContaining({ mode: 'stores', storeIds: ['store-A'] }),
      })
    );

    const visRes = await executeAITool(
      'getStoreInventory',
      { variantIds: ['v1'] },
      { storeInventoryService, authzUser: STORE_MANAGER_A }
    );
    expect(visRes.mode).toBe('variant_visibility');
    expect(storeInventoryService.resolveVisibleStoreInventory).toHaveBeenCalledWith(
      ['v1'],
      expect.objectContaining({ strictActiveStore: true })
    );
  });

  it('getCategoryTree 与 getProductPriceRules: products:read 可用且仅返回公开售价类型', async () => {
    const categoryRepo = {
      getTreeWithCounts: vi
        .fn()
        .mockResolvedValue([{ id: 'cat-1', name: '餐具', productCount: 5, children: [] }]),
    };
    const catRes = await executeAITool('getCategoryTree', {}, { categoryRepo, authzUser: VIEWER });
    expect(catRes.categories[0].productCount).toBe(5);

    const productRepo = {
      findById: vi.fn().mockResolvedValue({ id: 'p1', name: '盘', cost_price: 10 }),
    };
    const priceRuleRepo = {
      findByProductId: vi.fn().mockResolvedValue(
        new Map([
          [
            'v1',
            [
              { variant_id: 'v1', price_type: 'retail', price: 99, unit_cost: 10 },
              { variant_id: 'v1', price_type: 'wholesale', price: 80 },
              { variant_id: 'v1', price_type: 'vip', price: 89 },
              { variant_id: 'v1', price_type: 'cost', price: 10 },
            ],
          ],
        ])
      ),
    };
    const rulesRes = await executeAITool(
      'getProductPriceRules',
      { productId: 'p1' },
      { productRepo, priceRuleRepo, authzUser: VIEWER }
    );
    expect(rulesRes.error).toBeUndefined();
    expect(rulesRes.rules).toHaveLength(3);
    expect(rulesRes.rules.every((r) => ['retail', 'wholesale', 'vip'].includes(r.priceType))).toBe(
      true
    );
    expect(collectKeys(rulesRes).has('unit_cost')).toBe(false);
    expect(collectKeys(rulesRes).has('cost_price')).toBe(false);
  });

  it('getCustomerProfileStats / getCustomerCommunications: 先校验客户门店归属再查询', async () => {
    const customerRepo = {
      findById: vi.fn().mockResolvedValue({ id: 'c1', name: '张三', created_by: 'other-user' }),
      getOrderStats: vi.fn().mockResolvedValue({ orderCount: 3 }),
      getFavoriteProducts: vi.fn().mockResolvedValue([{ productId: 'p1' }]),
      getRfmSegment: vi.fn().mockResolvedValue({ segment: 'vip', orderCount: 3 }),
      getTags: vi.fn().mockResolvedValue([{ name: '大客户' }]),
      getCommunications: vi.fn().mockResolvedValue({ results: [{ id: 'comm-1' }], total: 1 }),
    };
    const orderRepo = { listForAdmin: vi.fn().mockResolvedValue({ items: [], total: 0 }) };

    const deniedStats = await executeAITool(
      'getCustomerProfileStats',
      { customerId: 'c1' },
      { customerRepo, orderRepo, authzUser: STORE_MANAGER_A }
    );
    expect(deniedStats.error).toBe(true);
    expect(customerRepo.getOrderStats).not.toHaveBeenCalled();

    const deniedComm = await executeAITool(
      'getCustomerCommunications',
      { customerId: 'c1' },
      { customerRepo, orderRepo, authzUser: STORE_MANAGER_A }
    );
    expect(deniedComm.error).toBe(true);
    expect(customerRepo.getCommunications).not.toHaveBeenCalled();

    // 本店有订单或本人创建时允许查询且传递门店作用域
    orderRepo.listForAdmin.mockResolvedValue({ items: [{ id: 'o1' }], total: 1 });
    const okStats = await executeAITool(
      'getCustomerProfileStats',
      { customerId: 'c1' },
      { customerRepo, orderRepo, authzUser: STORE_MANAGER_A }
    );
    expect(okStats.error).toBeUndefined();
    expect(okStats.rfm.segment).toBe('vip');
    expect(customerRepo.getOrderStats).toHaveBeenCalledWith('c1', { storeIds: ['store-A'] });
    expect(customerRepo.getFavoriteProducts).toHaveBeenCalledWith('c1', 5, {
      storeIds: ['store-A'],
    });

    const okComm = await executeAITool(
      'getCustomerCommunications',
      { customerId: 'c1', page: 2, limit: 5 },
      { customerRepo, orderRepo, authzUser: STORE_MANAGER_A }
    );
    expect(okComm.items).toEqual([{ id: 'comm-1' }]);
    expect(okComm.page).toBe(2);
    expect(customerRepo.getCommunications).toHaveBeenCalledWith('c1', {
      page: 2,
      limit: 5,
      storeIds: ['store-A'],
      actorIdentifiers: expect.arrayContaining(['u-sm-a', '店长A']),
    });
  });

  it('listNotifications: notifications:read 权限与门店过滤', async () => {
    const notificationRepo = {
      listForAdmin: vi.fn().mockResolvedValue({ list: [{ id: 'n1' }], unreadCount: 7 }),
      countUnreadForAdmin: vi.fn().mockResolvedValue(7),
    };
    const res = await executeAITool(
      'listNotifications',
      { unreadOnly: true },
      { notificationRepo, authzUser: STORE_MANAGER_A }
    );
    expect(res.unreadCount).toBe(7);
    expect(notificationRepo.listForAdmin).toHaveBeenCalledWith({
      unreadOnly: true,
      limit: 10,
      storeIds: ['store-A'],
    });
    expect(await canUseAITool('listNotifications', AUDITOR)).toBe(false);
  });

  it('globalSearch: 动态域裁剪 + 组合角色 viewer(global)+store_manager(A) 严格按动作隔离门店', async () => {
    const compositeUser = {
      id: 'u-comp',
      role: 'viewer',
      assignments: [
        { role: 'viewer', scope_type: 'global', scope_id: '*' },
        { role: 'store_manager', scope_type: 'store', scope_id: 'store-A' },
      ],
    };
    const searchRepo = {
      searchFiles: vi.fn().mockResolvedValue([{ id: 'f1', result_type: 'file' }]),
      searchProducts: vi.fn().mockResolvedValue([{ id: 'p1', result_type: 'product' }]),
      searchOrders: vi.fn().mockResolvedValue([{ id: 'o1', result_type: 'order' }]),
      searchCustomers: vi.fn().mockResolvedValue([{ id: 'c1', result_type: 'customer' }]),
    };

    const res = await executeAITool(
      'globalSearch',
      { query: '测试' },
      { searchRepo, authzUser: compositeUser }
    );
    expect(res.searchedDomains).toEqual({
      files: true,
      products: true,
      orders: true,
      customers: true,
    });
    // orders:read 与 orders:manage 仅来自 store_manager(store-A)，绝不能因 viewer(global) 放大为全站
    expect(searchRepo.searchOrders).toHaveBeenCalledWith('测试', {
      limit: 5,
      storeIds: ['store-A'],
    });
    expect(searchRepo.searchCustomers).toHaveBeenCalledWith('测试', {
      limit: 5,
      storeIds: ['store-A'],
    });

    // buyer 无 orders:read / orders:manage：绝不查询订单与客户域
    vi.clearAllMocks();
    const buyerRes = await executeAITool(
      'globalSearch',
      { query: '盘' },
      { searchRepo, authzUser: BUYER }
    );
    expect(searchRepo.searchOrders).not.toHaveBeenCalled();
    expect(searchRepo.searchCustomers).not.toHaveBeenCalled();
    expect(buyerRes.searchedDomains.orders).toBe(false);
    expect(buyerRes.searchedDomains.customers).toBe(false);
    expect(buyerRes.orders).toBeUndefined();
    expect(buyerRes.customers).toBeUndefined();

    // auditor 四个域全无权限：连 globalSearch 工具本身也不可见、不可执行
    expect(await canUseAITool('globalSearch', AUDITOR)).toBe(false);
    await expect(
      executeAITool('globalSearch', { query: 'x' }, { searchRepo, authzUser: AUDITOR })
    ).resolves.toEqual({
      error: true,
      message: 'AI tool permission denied',
    });
  });

  it('searchAuditLogs: 仅 admin/auditor 可用，metadata 密码/密钥脱敏与截断', async () => {
    const auditLogRepo = {
      list: vi.fn().mockResolvedValue({
        results: [
          {
            id: 'log-1',
            domain: 'ai',
            action: 'ai.report.generate',
            actor_id: 'u-1',
            result: 'success',
            created_at: 123456,
            metadata_json: JSON.stringify({ password: 'super-secret', note: 'x'.repeat(5000) }),
          },
        ],
        total: 30,
      }),
    };
    expect(await canUseAITool('searchAuditLogs', MANAGER)).toBe(false);
    // 即使直授 audit:read，manager 角色仍被 allowedRoles 拦截
    expect(await canUseAITool('searchAuditLogs', { ...MANAGER, permissions: ['audit:read'] })).toBe(
      false
    );
    expect(await canUseAITool('searchAuditLogs', ADMIN)).toBe(true);
    expect(await canUseAITool('searchAuditLogs', AUDITOR)).toBe(true);

    // M3 防撤权口径：显式 assignments 为空（已撤权）时，绝不回退残存 user.role / user.type 放行 allowedRoles
    expect(
      await canUseAITool('searchAuditLogs', {
        id: 'u-revoked',
        role: 'auditor',
        type: 'admin',
        assignments: [],
        permissions: ['audit:read'],
      })
    ).toBe(false);
    // 显式 assignments 中已无 auditor 角色时同样拒绝
    expect(
      await canUseAITool('searchAuditLogs', {
        id: 'u-demoted',
        role: 'auditor',
        assignments: [{ role: 'viewer', scope_type: 'global', scope_id: '*' }],
        permissions: ['audit:read'],
      })
    ).toBe(false);

    const res = await executeAITool(
      'searchAuditLogs',
      { domain: 'ai', page: 2, limit: 5 },
      { auditLogRepo, authzUser: AUDITOR }
    );
    expect(auditLogRepo.list).toHaveBeenCalledWith(expect.objectContaining({ domain: 'ai' }), {
      page: 2,
      pageSize: 5,
    });
    expect(res.items).toHaveLength(1);
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('super-secret');
    expect(serialized).not.toContain('"password"');
    expect(serialized).not.toContain('"note"'.repeat(5));
    expect(serialized.length).toBeLessThan(2000);
  });

  it('列表工具分页透传与上限（searchProducts / searchVariants / searchOrders / searchCustomers / getCustomerOrders / getGoodsOverviewList / searchPurchaseOrders）', async () => {
    const repos = {
      productRepo: { search: vi.fn().mockResolvedValue({ items: [{ id: 'p' }], total: 45 }) },
      variantRepo: { searchForAI: vi.fn().mockResolvedValue({ items: [{ id: 'v' }], total: 45 }) },
      orderRepo: { listForAdmin: vi.fn().mockResolvedValue({ items: [{ id: 'o' }], total: 45 }) },
      customerRepo: { list: vi.fn().mockResolvedValue({ results: [{ id: 'c' }], total: 45 }) },
      goodsOverviewRepo: {
        getList: vi.fn().mockResolvedValue({ items: [{ id: 'g' }], total: 45 }),
      },
      purchaseOrderRepo: { list: vi.fn().mockResolvedValue({ items: [{ id: 'po' }], total: 45 }) },
    };
    const cases = [
      ['searchProducts', 'productRepo', 'search', BUYER],
      ['searchVariants', 'variantRepo', 'searchForAI', VIEWER],
      ['searchOrders', 'orderRepo', 'listForAdmin', STORE_MANAGER_A],
      ['searchCustomers', 'customerRepo', 'list', MANAGER],
      ['getGoodsOverviewList', 'goodsOverviewRepo', 'getList', BUYER],
      ['searchPurchaseOrders', 'purchaseOrderRepo', 'list', BUYER],
    ];
    for (const [toolName, repoKey, method, user] of cases) {
      const res = await executeAITool(
        toolName,
        { page: 3, limit: 10 },
        { ...repos, authzUser: user }
      );
      expect(res.error).toBeUndefined();
      expect(res.page).toBe(3);
      expect(res.limit).toBe(10);
      expect(res.hasMore).toBe(true);
      expect(repos[repoKey][method]).toHaveBeenCalledWith(
        expect.objectContaining({ page: 3, limit: 10 }),
        ...(toolName === 'searchProducts' ? [{ includeFilters: false }] : [])
      );
    }

    const custOrders = await executeAITool(
      'getCustomerOrders',
      { customerId: 'c1', page: 2, limit: 5 },
      { ...repos, authzUser: STORE_MANAGER_A }
    );
    expect(custOrders.page).toBe(2);
    expect(repos.orderRepo.listForAdmin).toHaveBeenLastCalledWith(
      expect.objectContaining({ customerId: 'c1', page: 2, limit: 5, storeIds: ['store-A'] })
    );

    // page 上限 50：page=999 被钳制为 50
    await executeAITool('searchProducts', { page: 999 }, { ...repos, authzUser: BUYER });
    expect(repos.productRepo.search).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 50 }),
      { includeFilters: false }
    );
  });

  it('文件/空间/相册工具对基础 files:read / spaces:read 角色开放且网关强制剥离 password 字段', async () => {
    const fileRepo = {
      searchForAI: vi.fn().mockResolvedValue({ items: [{ id: 'f1' }], total: 1 }),
    };
    const spaceRepo = {
      searchForAI: vi.fn().mockResolvedValue({
        items: [{ id: 's1', name: '加密空间', hasPassword: true, password: 'leak-attempt' }],
        total: 1,
      }),
    };
    const albumRepo = {
      searchForAI: vi.fn().mockResolvedValue({ items: [{ id: 'a1' }], total: 1 }),
    };

    expect(
      (await executeAITool('searchFiles', {}, { fileRepo, authzUser: USER })).items
    ).toHaveLength(1);
    expect(
      (await executeAITool('listAlbums', {}, { albumRepo, authzUser: USER })).items
    ).toHaveLength(1);
    const spRes = await executeAITool('searchSpaces', {}, { spaceRepo, authzUser: USER });
    expect(spRes.items[0].hasPassword).toBe(true);
    expect(JSON.stringify(spRes)).not.toContain('leak-attempt');
  });
});
