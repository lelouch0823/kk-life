import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import {
  SalesOrderApplicationService,
  enrichSalesOrderDetail,
  enrichSalesOrderListItems,
  sanitizeSalesOrderPayloadData,
} from '../SalesOrderApplicationService.js';

function createSqliteAdapter() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE files (
      id TEXT PRIMARY KEY,
      storage_key TEXT NOT NULL,
      is_deleted INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE product_dimensions (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL,
      name TEXT NOT NULL
    );
    CREATE TABLE product_variants (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL,
      sku TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      options_values TEXT DEFAULT '{}',
      stock_quantity INTEGER DEFAULT 0
    );
    CREATE TABLE inventory_balances (
      variant_id TEXT PRIMARY KEY,
      on_hand INTEGER DEFAULT 0,
      reserved INTEGER DEFAULT 0,
      available INTEGER
    );
    CREATE TABLE order_lines (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL,
      product_id TEXT,
      variant_id TEXT,
      snapshot_name TEXT,
      snapshot_sku TEXT,
      snapshot_specs TEXT,
      snapshot_image TEXT,
      ordered_qty INTEGER DEFAULT 1,
      created_at INTEGER DEFAULT 0
    );
    CREATE TABLE purchase_orders (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL
    );
    CREATE TABLE purchase_order_items (
      id TEXT PRIMARY KEY,
      po_id TEXT NOT NULL,
      variant_id TEXT NOT NULL,
      quantity INTEGER DEFAULT 0,
      received_qty INTEGER DEFAULT 0,
      cancelled_qty INTEGER DEFAULT 0
    );
  `);

  const makeStmt = (sql, args = []) => ({
    bind: (...nextArgs) => makeStmt(sql, nextArgs),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args).map((r) => ({ ...r })) }),
    run: async () => {
      const info = sqlite.prepare(sql).run(...args);
      return { success: true, meta: { changes: Number(info.changes || 0) } };
    },
  });

  return {
    sqlite,
    db: { prepare: (sql) => makeStmt(sql) },
  };
}

describe('SalesOrderApplicationService', () => {
  it('deducts reserved stock when inventory_balances.available is NULL and redacts internal cost fields', async () => {
    const { sqlite, db } = createSqliteAdapter();
    sqlite.exec(`
      INSERT INTO files VALUES ('file-active', 'cas-active-key', 0), ('file-deleted', 'cas-del-key', 1);
      INSERT INTO product_variants VALUES ('var-1', 'prod-1', 'SKU-01', 'active', '{"color":"象牙白"}', 99);
      -- available 为 NULL 时必须按 MAX(on_hand - reserved, 0) = 6 计算，严禁误报 on_hand(10) 或旧 stock_quantity(99)
      INSERT INTO inventory_balances VALUES ('var-1', 10, 4, NULL);
      INSERT INTO order_lines VALUES
        ('line-1', 'ord-1', 'prod-1', 'var-1', '白瓷杯', 'SKU-01', '{"stockSnapshot":8}', 'file-active', 2, 100),
        ('line-2', 'ord-1', 'prod-1', 'var-1', '已删图项', 'SKU-01', '{}', 'file-deleted', 1, 101);
    `);

    const listItems = await enrichSalesOrderListItems(db, [{ id: 'ord-1', quantity: 3 }]);
    expect(listItems[0].primaryCurrentStock).toBe(6);
    expect(listItems[0].linePreviews[0].currentAvailableStock).toBe(6);

    const detail = await enrichSalesOrderDetail(db, {
      id: 'ord-1',
      originalData: {
        name: '白瓷杯',
        cost_price: 120,
        supplierName: '机密上游',
      },
      currentData: {
        name: '白瓷杯',
        purchasePrice: 115,
        lines: [{ name: '白瓷杯', costPrice: 120, supplier_sku: 'SUP-SECRET' }],
      },
      lines: [
        { id: 'line-1', productId: 'prod-1', variantId: 'var-1' },
        { id: 'line-2', productId: 'prod-1', variantId: 'var-1' },
      ],
    });

    expect(detail.lines[0].currentAvailableStock).toBe(6);
    expect(detail.lines[0].snapshotImageUrl).toBe('/file/cas-active-key');
    expect(detail.lines[1].snapshotImageUrl).toBeNull();
    expect(detail.originalData).not.toHaveProperty('cost_price');
    expect(detail.originalData).not.toHaveProperty('supplierName');
    expect(detail.currentData).not.toHaveProperty('purchasePrice');
    expect(detail.currentData.lines[0]).not.toHaveProperty('costPrice');
    expect(detail.currentData.lines[0]).not.toHaveProperty('supplier_sku');

    expect(
      sanitizeSalesOrderPayloadData({ a: 1, suggested_purchase_price: 88 })
    ).toEqual({ a: 1 });

    sqlite.close();
  });

  it('forwards expectedUpdatedAt optimistic lock and isolates post-commit projection refresh errors', async () => {
    const prepareManagedOrderUpdateBatch = vi.fn(async () => ({
      hasMutations: true,
      statements: [{ run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })) }],
      affectedVariantIds: ['var-1'],
      compositeMeta: {},
    }));
    const refreshProjectionsByVariantIds = vi.fn(async () => {
      throw new Error('transient D1 projection timeout');
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const db = {
      batch: vi.fn(async (stmts) => stmts.map(() => ({ success: true, meta: { changes: 1 } }))),
    };
    const svc = new SalesOrderApplicationService(db, {
      creationService: {
        prepareUpdateOrder: vi.fn(async () => ({
          finalUpdates: { remark: '更新备注' },
          normalizedVariantId: undefined,
          reason: '客户补充说明',
          fileIds: undefined,
          productId: undefined,
        })),
        getSalesEditableFields: () => ['remark'],
      },
      commandService: {
        prepareManagedOrderUpdateBatch,
        mapUpdateBatchError: vi.fn(),
      },
      demandService: {
        refreshProjectionsByVariantIds,
      },
    });

    const result = await svc.updateSalesOrder({
      order: { id: 'ord-1', status: 'rejected', variantId: 'var-1', lines: [{ id: 'l-1' }] },
      salesperson: { id: 'sp-1', name: 'Alice' },
      body: {
        reason: '驳回修正重提',
        expectedUpdatedAt: 1710000000123,
        updates: { remark: '更新备注' },
      },
    });

    expect(result.hasMutations).toBe(true);
    expect(prepareManagedOrderUpdateBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedUpdatedAt: 1710000000123,
        finalUpdates: { remark: '更新备注', status: 'pending' },
      })
    );
    expect(refreshProjectionsByVariantIds).toHaveBeenCalledWith(['var-1']);
    errorSpy.mockRestore();
  });

  it('enforces store scope isolation for unified sales accounts during order creation precheck', async () => {
    const svc = new SalesOrderApplicationService({});

    // 1. 被撤销全部门店授权的统一销售账号严禁回退旧 storeId 创建孤儿单
    await expect(
      svc.validateAndPrepareCreate(
        { id: 'sp-1', isUnifiedUser: true, storeId: 'store-old', salesStoreIds: [] },
        { name: '手工单', quantity: 1 }
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    // 2. 授权 store-a 的销售员尝试向 store-b 越权建单 -> 403
    await expect(
      svc.validateAndPrepareCreate(
        { id: 'sp-1', isUnifiedUser: true, storeId: 'store-a', salesStoreIds: ['store-a'] },
        { name: '手工单', quantity: 1, storeId: 'store-b' }
      )
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});
