import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  updateComposite,
  updateStatus,
  create,
  batchUpdateStatus,
} from '../order/mutations.js';

function isOrderLinePrefetchSql(sql = '') {
  return sql.includes('ROW_NUMBER() OVER') && sql.includes('COUNT(*) OVER');
}

function createBatchAwareDb({
  allHandler = async () => ({ results: [] }),
  firstHandler = async () => null,
} = {}) {
  const sqlCalls = [];
  const batchCalls = [];
  const allCalls = [];

  return {
    sqlCalls,
    batchCalls,
    allCalls,
    prepare: vi.fn((sql) => {
      sqlCalls.push(String(sql || ''));
      const statement = {
        sql: String(sql || ''),
        params: [],
        bind: vi.fn((...params) => {
          statement.params = params;
          return statement;
        }),
        first: vi.fn(async () => firstHandler(statement)),
        all: vi.fn(async () => {
          allCalls.push({ sql: statement.sql, params: statement.params });
          return allHandler(statement);
        }),
        run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })),
      };
      return statement;
    }),
    batch: vi.fn(async (statements = []) => {
      batchCalls.push(statements);
      return statements.map(() => ({ success: true, meta: { changes: 1 } }));
    }),
  };
}

function createSequentialGuardDb({
  orderUpdateChanges = 0,
  allHandler = async () => ({ results: [] }),
  firstHandler = async () => null,
} = {}) {  const executedSql = [];

  const db = {
    executedSql,
    prepare: vi.fn((sql) => {
      const statement = {
        sql: String(sql || ''),
        params: [],
        bind: vi.fn((...params) => {
          statement.params = params;
          return statement;
        }),
        first: vi.fn(async () => firstHandler(statement)),
        all: vi.fn(async () => allHandler(statement)),
        run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })),
      };
      return statement;
    }),
    batch: vi.fn(async (statements = []) => {
      const results = [];
      let previousChanges = 1;

      for (const statement of statements) {
        const sql = String(statement?.sql || '');
        if (sql.includes("json_extract(CASE WHEN changes() = 1 THEN '{}' ELSE 'not-json' END")) {
          executedSql.push(sql);
          if (previousChanges !== 1) {
            throw new Error('malformed JSON');
          }
          previousChanges = 1;
          results.push({ success: true, meta: { changes: 1 } });
          continue;
        }

        executedSql.push(sql);
        if (sql.includes('UPDATE orders')) {
          previousChanges = orderUpdateChanges;
          results.push({ success: true, meta: { changes: orderUpdateChanges } });
          continue;
        }

        previousChanges = 1;
        results.push({ success: true, meta: { changes: 1 } });
      }

      return results;
    }),
  };

  return db;
}

/**
 * 行重写进度守卫 mock：prefetch（batch 外）返回进度为 0 的行，
 * 模拟"预读之后、batch 执行之前"并发行级命令提交 shipped_qty 的窄竞态。
 * shippedAtExecution > 0 时，batch 内的无进度断言语句解析 'not-json' 抛错。
 */
function createLineRewriteGuardDb({ shippedAtExecution = 0 } = {}) {
  const executedSql = [];
  let allCallCount = 0;

  const progressRow = {
    order_id: 'o-progress',
    id: 'line-1',
    ordered_qty: 1,
    procured_qty: 0,
    received_qty: 0,
    reserved_qty: 0,
    shipped_qty: shippedAtExecution,
    cancelled_qty: 0,
    line_count: 1,
    total_ordered_qty: 1,
    total_shipped_qty: shippedAtExecution,
    total_reserved_qty: 0,
    total_received_qty: 0,
    total_cancelled_qty: 0,
    row_num: 1,
  };

  const db = {
    executedSql,
    prepare: vi.fn((sql) => {
      const statement = {
        sql: String(sql || ''),
        params: [],
        bind: vi.fn((...params) => {
          statement.params = params;
          return statement;
        }),
        first: vi.fn(async () => null),
        all: vi.fn(async () => {
          allCallCount += 1;
          // 首次 all() 是 batch 外的预读（进度 0）；后续 all() 是 batch 抛错后
          // 的权威复核——此时并发行级命令已提交进度
          return allCallCount === 1
            ? { results: [] }
            : { results: [{ ...progressRow }] };
        }),
        run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })),
      };
      return statement;
    }),
    batch: vi.fn(async (statements = []) => {
      const results = [];
      for (const statement of statements) {
        const sql = String(statement?.sql || '');
        if (
          sql.includes('NOT EXISTS') &&
          sql.includes('shipped_qty > 0') &&
          shippedAtExecution > 0
        ) {
          throw new Error('malformed JSON');
        }
        executedSql.push(sql);
        results.push({ success: true, meta: { changes: 1 } });
      }
      return results;
    }),
  };

  return db;
}

describe('Order Mutations SQL Binding', () => {
  let db;
  let timelineRepo;

  beforeEach(() => {
    vi.clearAllMocks();
    db = {
      prepare: vi.fn().mockReturnThis(),
      bind: vi.fn().mockReturnThis(),
      all: vi.fn().mockResolvedValue({ results: [] }),
      first: vi.fn().mockResolvedValue(null),
      run: vi.fn().mockResolvedValue({ success: true }),
      batch: vi.fn().mockResolvedValue([]),
    };
    timelineRepo = {
      createInsertStatement: vi.fn().mockReturnValue({}),
    };
  });

  describe('create()', () => {
    it('should include product_id in the INSERT statement', async () => {
      const params = {
        id: 'o_1',
        orderNo: 'no_1',
        salespersonId: 's_1',
        data: { name: 'New Item' },
        status: 'pending',
        quantity: 5,
        productId: 'p_999',
      };

      await create(db, timelineRepo, params);

      // Extract the order insert prepare call (first statement in batch)
      const insertOrderSql = db.prepare.mock.calls[0][0];
      expect(insertOrderSql).toContain('product_id');

      // Check bind arguments for the order insert
      const bindArgs = db.bind.mock.calls[0];
      expect(bindArgs).toContain('p_999');
    });

    it('should include variant_id in the INSERT statement when provided', async () => {
      const params = {
        id: 'o_2',
        orderNo: 'no_2',
        salespersonId: 's_1',
        data: { name: 'Variant Item' },
        status: 'pending',
        quantity: 1,
        productId: 'p_999',
        variantId: 'v_001',
      };

      await create(db, timelineRepo, params);

      const insertOrderSql = db.prepare.mock.calls[0][0];
      expect(insertOrderSql).toContain('variant_id');

      const bindArgs = db.bind.mock.calls[0];
      expect(bindArgs).toContain('v_001');
    });

    it('writes sidecar payload and lightweight summary columns on create', async () => {
      const params = {
        id: 'o_payload',
        orderNo: 'no_payload',
        salespersonId: 's_1',
        data: { name: 'Payload Item', brand: 'KK', sku: 'SKU-1' },
        status: 'pending',
        quantity: 1,
      };

      await create(db, timelineRepo, params);

      const insertOrderSql = db.prepare.mock.calls[0][0];
      expect(insertOrderSql).toContain('summary_name');
      expect(insertOrderSql).toContain('summary_brand');
      expect(insertOrderSql).toContain('summary_sku');

      const payloadInsertIndex = db.prepare.mock.calls.findIndex(([sql]) =>
        sql.includes('INSERT INTO order_payloads')
      );
      expect(payloadInsertIndex).toBeGreaterThanOrEqual(0);

      const orderBindArgs = db.bind.mock.calls[0];
      expect(orderBindArgs).toContain('Payload Item');
      expect(orderBindArgs).toContain('KK');
      expect(orderBindArgs).toContain('SKU-1');
    });

    it('should create an order_lines row with the display snapshot when a single-line order is created', async () => {
      const params = {
        id: 'o_line',
        orderNo: 'no_line',
        salespersonId: 's_sales',
        data: {
          name: 'Snapshot Item',
          sku: 'SKU-987',
          category: 'Outerwear',
          size: 'L',
          color: 'Blue',
          brand: 'Acme',
          material: 'Metal',
          series: 'Alpha',
          remark: '',
          deadline: '2026-07-01',
        },
        status: 'pending',
        quantity: 3,
        productId: 'p_line',
        variantId: 'v_line',
        mainImageId: 'img-main',
      };

      await create(db, timelineRepo, params);

      // The second prepared statement should insert into order_lines
      const orderLineSql = db.prepare.mock.calls[1][0];
      expect(orderLineSql).toContain('INSERT INTO order_lines');

      const bindArgs = db.bind.mock.calls[1];
      expect(bindArgs[1]).toBe(params.id); // order_id
      expect(bindArgs[2]).toBe(params.productId);
      expect(bindArgs[3]).toBe(params.variantId);
      // R2（F2）：COALESCE(手工 unitPrice, 变体售价)——绑定变体的行
      // unitPrice 恒 null，价格取子查询
      expect(bindArgs[4]).toBe(null);
      expect(bindArgs[5]).toBe(params.variantId); // unit_price 快照子查询参数
      expect(bindArgs[6]).toBe(params.data.name);
      expect(bindArgs[7]).toBe(params.data.sku);
      expect(bindArgs[9]).toBe(params.mainImageId);
      expect(bindArgs[10]).toBe(3);
      expect(bindArgs[11]).toBe(0);
      expect(bindArgs[16]).toBe('unprocured');

      const snapshotSpecs = JSON.parse(bindArgs[8]);
      expect(snapshotSpecs).toEqual({
        category: 'Outerwear',
        size: 'L',
        color: 'Blue',
        brand: 'Acme',
        material: 'Metal',
        series: 'Alpha',
        deadline: '2026-07-01',
      });
    });

    it('normalizes quantity consistently for the order row and order_lines row', async () => {
      const params = {
        id: 'o_qty',
        orderNo: 'no_qty',
        salespersonId: 's_1',
        data: { name: 'Qty Item' },
        status: 'pending',
        quantity: 1.9,
      };

      await create(db, timelineRepo, params);

      const orderBindArgs = db.bind.mock.calls[0];
      const orderLineBindArgs = db.bind.mock.calls[1];

      expect(orderBindArgs[8]).toBe(1);
      expect(orderLineBindArgs[10]).toBe(1); // ordered_qty（unit_price 快照占位后移）
    });

    it('keeps arrived orders at real unprocured line counts instead of fabricating procured/received_qty (ORD-01)', async () => {
      const params = {
        id: 'o_arrived',
        orderNo: 'no_arrived',
        salespersonId: 's_1',
        data: { name: 'Arrived Item' },
        status: 'arrived',
        quantity: 2,
      };

      await create(db, timelineRepo, params);

      const orderLineBindArgs = db.bind.mock.calls[1];
      // 索引整体后移 1 位：unit_price 快照占位插在 variant_id（索引 3）之后
      expect(orderLineBindArgs[10]).toBe(2); // ordered_qty
      expect(orderLineBindArgs[11]).toBe(0); // procured_qty 不伪造
      expect(orderLineBindArgs[12]).toBe(0); // received_qty 不伪造
      expect(orderLineBindArgs[13]).toBe(0); // reserved_qty
      expect(orderLineBindArgs[14]).toBe(0); // shipped_qty
      expect(orderLineBindArgs[15]).toBe(0); // cancelled_qty
      expect(orderLineBindArgs[16]).toBe('unprocured');
    });

    it('rejects order create payloads that exceed a single atomic D1 batch (B17)', async () => {
      const batchDb = createBatchAwareDb();
      const fileIds = Array.from({ length: 205 }, (_, index) => `file-${index + 1}`);

      // 跨块非原子（每块独立事务）会在中途失败时留下"订单已建、行不全"
      // 的悬挂；B17 起超限直接拒绝，不再静默分块
      await expect(
        create(batchDb, timelineRepo, {
          id: 'o-many-files',
          orderNo: 'no-many-files',
          salespersonId: 's-1',
          data: { name: 'Many Files' },
          status: 'pending',
          quantity: 1,
          fileIds,
        })
      ).rejects.toThrow(/单事务上限/);

      expect(batchDb.batch).not.toHaveBeenCalled();
    });

    it('still writes large-but-within-limit create batches as one atomic batch', async () => {
      const batchDb = createBatchAwareDb();
      const fileIds = Array.from({ length: 90 }, (_, index) => `file-${index + 1}`);

      await create(batchDb, timelineRepo, {
        id: 'o-ok-files',
        orderNo: 'no-ok-files',
        salespersonId: 's-1',
        data: { name: 'OK Files' },
        status: 'pending',
        quantity: 1,
        fileIds,
      });

      expect(batchDb.batch).toHaveBeenCalledTimes(1);
      expect(batchDb.batchCalls[0].length).toBeLessThanOrEqual(100);
    });

    it('links the resolved bound product main image into order_files when no files were uploaded', async () => {
      const batchDb = createBatchAwareDb();

      await create(batchDb, timelineRepo, {
        id: 'o_bound_images',
        orderNo: 'no_bound_images',
        salespersonId: 's_sales',
        data: { name: 'Bound Item', sku: 'SKU-BOUND' },
        status: 'pending',
        quantity: 2,
        productId: 'p_bound',
        variantId: 'v_bound',
        mainImageId: 'img-main',
        fileIds: [],
        lines: [
          {
            productId: 'p_bound',
            variantId: 'v_bound',
            quantity: 1,
            mainImageId: 'img-main',
            data: { name: 'Bound Item', sku: 'SKU-BOUND' },
          },
          {
            productId: 'p_other',
            variantId: 'v_other',
            quantity: 1,
            mainImageId: 'img-second',
            data: { name: 'Second Item', sku: 'SKU-SECOND' },
          },
        ],
      });

      const fileStatements = batchDb.batchCalls[0].filter((statement) =>
        statement.sql.includes('INSERT OR IGNORE INTO order_files')
      );
      expect(fileStatements).toHaveLength(1);
      expect(fileStatements[0].params.slice(1, 4)).toEqual(['o_bound_images', 'img-main', 0]);
    });

    it('keeps uploaded fileIds as the sole order_files source when attachments exist', async () => {
      const batchDb = createBatchAwareDb();

      await create(batchDb, timelineRepo, {
        id: 'o_uploaded_files',
        orderNo: 'no_uploaded_files',
        salespersonId: 's_sales',
        data: { name: 'Uploaded Item' },
        status: 'pending',
        quantity: 1,
        mainImageId: 'img-uploaded',
        fileIds: ['img-uploaded'],
        lines: [
          {
            productId: 'p_bound',
            variantId: 'v_bound',
            quantity: 1,
            mainImageId: 'img-bound',
            data: { name: 'Uploaded Item' },
          },
        ],
      });

      const fileStatements = batchDb.batchCalls[0].filter((statement) =>
        statement.sql.includes('INSERT OR IGNORE INTO order_files')
      );
      expect(fileStatements).toHaveLength(1);
      expect(fileStatements[0].params.slice(1, 4)).toEqual(['o_uploaded_files', 'img-uploaded', 0]);
    });

    it('creates multiple order_lines rows and rolls total quantity into the order header when lines are provided', async () => {
      const batchDb = createBatchAwareDb();

      await create(batchDb, timelineRepo, {
        id: 'o_multi',
        orderNo: 'no_multi',
        salespersonId: 's_multi',
        data: {
          name: 'Header Placeholder',
          lines: [
            { name: 'Line A', sku: 'SKU-A', quantity: 2, color: 'Red' },
            { name: 'Line B', sku: 'SKU-B', quantity: 3, size: 'L' },
          ],
        },
        status: 'pending',
        quantity: 999,
      });

      const orderBindArgs = batchDb.batchCalls[0][0].params;
      expect(orderBindArgs[8]).toBe(5);

      const lineInsertStatements = batchDb.batchCalls[0].filter((statement) =>
        statement.sql.includes('INSERT INTO order_lines')
      );

      expect(lineInsertStatements).toHaveLength(2);
      // params 索引后移 1：unit_price 快照占位插在 variant_id（索引 3）之后
      expect(lineInsertStatements[0].params[6]).toBe('Line A');
      expect(lineInsertStatements[0].params[7]).toBe('SKU-A');
      expect(lineInsertStatements[0].params[10]).toBe(2);
      expect(lineInsertStatements[1].params[6]).toBe('Line B');
      expect(lineInsertStatements[1].params[7]).toBe('SKU-B');
      expect(lineInsertStatements[1].params[10]).toBe(3);
    });
  });

  describe('compatibility line sync', () => {
    it('updateComposite keeps the compatibility order_line snapshot in sync with edited order data', async () => {
      const inventoryService = {
        assertSufficient: vi.fn(),
        applyMutation: vi.fn(),
      };
      db.all.mockResolvedValueOnce({
        results: [
          {
            order_id: 'o-sync',
            id: 'line-1',
            product_id: 'prod-1',
            variant_id: 'var-1',
            ordered_qty: 3,
            procured_qty: 0,
            received_qty: 0,
            reserved_qty: 0,
            shipped_qty: 0,
            cancelled_qty: 0,
            line_count: 1,
            total_ordered_qty: 3,
            total_shipped_qty: 0,
            total_cancelled_qty: 0,
            row_num: 1,
          },
        ],
      });

      await updateComposite(db, {
        id: 'o-sync',
        actorType: 'admin',
        newData: {
          name: 'Updated Item',
          sku: 'SKU-2',
          category: 'Archive Outerwear',
          quantity: 4,
          size: 'XL',
          color: 'Black',
          material: 'Leather',
        },
        productId: 'prod-2',
        variantId: 'var-2',
        fileIds: ['img-2'],
        inventoryService,
      });

      const lineUpdateIndex = db.prepare.mock.calls.findIndex(([sql]) =>
        sql.includes('UPDATE order_lines')
      );
      expect(lineUpdateIndex).toBeGreaterThanOrEqual(0);

      const orderUpdateIndex = db.prepare.mock.calls.findIndex(
        ([sql]) => sql.includes('UPDATE orders') && sql.includes('current_data = ?')
      );
      expect(orderUpdateIndex).toBeGreaterThanOrEqual(0);
      expect(db.prepare.mock.calls[orderUpdateIndex][0]).toContain('archived_at IS NULL');

      // R3（F3）：数量下限守卫在 id/orderId 之后追加绑定数量（末位），
      // 谓词为 `? >= MAX(shipped, reserved, received)`
      const bindArgs = db.bind.mock.calls.find(
        (args) =>
          args.includes('prod-2') &&
          args.includes('var-2') &&
          args.includes('Updated Item') &&
          args.includes('SKU-2') &&
          args[args.length - 3] === 'line-1' &&
          args[args.length - 2] === 'o-sync' &&
          args[args.length - 1] === 4
      );
      expect(bindArgs).toBeTruthy();
      expect(bindArgs).toContain('prod-2');
      expect(bindArgs).toContain('var-2');
      expect(bindArgs).toContain('Updated Item');
      expect(bindArgs).toContain('SKU-2');
      expect(bindArgs).toContain('img-2');
      expect(bindArgs).toContain(4);
      expect(bindArgs[bindArgs.length - 1]).toBe(4);

      const snapshotSpecsArg = bindArgs.find(
        (value) =>
          typeof value === 'string' &&
          value.includes('"size":"XL"') &&
          !value.includes('"name":"Updated Item"')
      );
      expect(JSON.parse(snapshotSpecsArg)).toEqual({
        category: 'Archive Outerwear',
        size: 'XL',
        color: 'Black',
        material: 'Leather',
      });
    });

    it('rejects archived orders before updateComposite writes sidecars', async () => {
      db.first.mockResolvedValueOnce({ archived_at: 1710000000000 });

      await expect(
        updateComposite(db, {
          id: 'o-archived',
          actorType: 'admin',
          newData: { name: 'Blocked' },
        })
      ).rejects.toThrow('订单已归档');

      expect(db.batch).not.toHaveBeenCalled();
    });

    it('aborts before updateComposite sidecars when the active order update changes no rows', async () => {
      const guardedDb = createSequentialGuardDb({ orderUpdateChanges: 0 });

      await expect(
        updateComposite(guardedDb, {
          id: 'o-raced-archive',
          actorType: 'admin',
          newData: { name: 'Blocked', quantity: 2 },
          fileIds: ['file-1'],
        })
      ).rejects.toThrow();

      expect(
        guardedDb.executedSql.some((sql) => sql.includes('INSERT INTO order_payloads'))
      ).toBe(false);
      expect(
        guardedDb.executedSql.some((sql) => sql.includes('DELETE FROM order_files'))
      ).toBe(false);
      expect(
        guardedDb.executedSql.some((sql) => sql.includes('INSERT INTO order_files'))
      ).toBe(false);
    });

    it('updateComposite batches order_payloads upsert with header updates', async () => {
      const inventoryService = {
        assertSufficient: vi.fn(),
        applyMutation: vi.fn(),
      };
      db.all.mockResolvedValueOnce({
        results: [
          {
            order_id: 'o-sidecar-sync',
            id: 'line-1',
            ordered_qty: 1,
            procured_qty: 0,
            received_qty: 0,
            reserved_qty: 0,
            shipped_qty: 0,
            cancelled_qty: 0,
            line_count: 1,
            total_ordered_qty: 1,
            total_shipped_qty: 0,
            total_cancelled_qty: 0,
            row_num: 1,
          },
        ],
      });

      await updateComposite(db, {
        id: 'o-sidecar-sync',
        actorType: 'admin',
        newData: {
          name: 'Updated Item',
          brand: 'KK',
          sku: 'SKU-9',
        },
        inventoryService,
      });

      const payloadInsertIndex = db.prepare.mock.calls.findIndex(([sql]) =>
        sql.includes('INSERT INTO order_payloads')
      );
      expect(payloadInsertIndex).toBeGreaterThanOrEqual(0);

      const orderUpdateIndex = db.prepare.mock.calls.findIndex(([sql]) =>
        sql.includes('UPDATE orders SET')
      );
      expect(orderUpdateIndex).toBeGreaterThanOrEqual(0);
      expect(db.prepare.mock.calls[orderUpdateIndex][0]).toContain('summary_name = ?');
      expect(db.prepare.mock.calls[orderUpdateIndex][0]).toContain('summary_brand = ?');
      expect(db.prepare.mock.calls[orderUpdateIndex][0]).toContain('summary_sku = ?');
    });

    it('updateComposite keeps single-line current_data.lines quantity and binding aligned during ordinary edits', async () => {
      const inventoryService = {
        assertSufficient: vi.fn(),
        applyMutation: vi.fn(),
      };
      db.all.mockResolvedValueOnce({
        results: [
          {
            order_id: 'o-json-sync',
            id: 'line-1',
            product_id: 'prod-1',
            variant_id: 'var-1',
            ordered_qty: 1,
            procured_qty: 0,
            received_qty: 0,
            reserved_qty: 0,
            shipped_qty: 0,
            cancelled_qty: 0,
            line_count: 1,
            total_ordered_qty: 1,
            total_shipped_qty: 0,
            total_cancelled_qty: 0,
            row_num: 1,
          },
        ],
      });

      await updateComposite(db, {
        id: 'o-json-sync',
        actorType: 'admin',
        newData: {
          name: 'Updated Item',
          brand: 'KK',
          sku: 'SKU-2',
          quantity: 2,
          lines: [
            {
              name: 'Updated Item',
              quantity: 1,
              productId: 'prod-1',
              variantId: 'var-1',
            },
          ],
        },
        productId: 'prod-1',
        variantId: 'var-1',
        inventoryService,
        explicitLineMutation: false,
      });

      const orderUpdateIndex = db.prepare.mock.calls.findIndex(([sql]) =>
        sql.includes('UPDATE orders SET')
      );
      expect(orderUpdateIndex).toBeGreaterThanOrEqual(0);

      const orderBindArgs = db.bind.mock.calls[orderUpdateIndex];
      const persistedData = JSON.parse(orderBindArgs[0]);
      expect(persistedData.quantity).toBe(2);
      expect(persistedData.lines).toEqual([
        expect.objectContaining({
          quantity: 2,
          productId: 'prod-1',
          variantId: 'var-1',
        }),
      ]);
    });

    it('updateComposite rewrites order_lines and rolls up header quantity when multiple lines are provided', async () => {
      const batchDb = createBatchAwareDb({
        allHandler: async (statement) => ({
          results: isOrderLinePrefetchSql(statement.sql)
            ? [
                {
                  order_id: 'o-multi-update',
                  id: 'line-existing',
                  product_id: null,
                  variant_id: null,
                  ordered_qty: 1,
                  procured_qty: 0,
                  received_qty: 0,
                  reserved_qty: 0,
                  shipped_qty: 0,
                  cancelled_qty: 0,
                  line_count: 1,
                  total_ordered_qty: 1,
                  total_shipped_qty: 0,
                  total_cancelled_qty: 0,
                  row_num: 1,
                },
              ]
            : [],
        }),
      });

      await updateComposite(batchDb, {
        id: 'o-multi-update',
        actorType: 'admin',
        newData: {
          lines: [
            { name: 'Line A', sku: 'SKU-A', quantity: 2, color: 'Red' },
            { name: 'Line B', sku: 'SKU-B', quantity: 3, size: 'L' },
          ],
        },
      });

      const statements = batchDb.batchCalls.flat();
      const orderUpdateStatement = statements.find((statement) =>
        statement.sql.includes('UPDATE orders SET')
      );
      const deleteLineStatement = statements.find((statement) =>
        statement.sql.includes('DELETE FROM order_lines WHERE order_id = ?')
      );
      const lineInsertStatements = statements.filter((statement) =>
        statement.sql.includes('INSERT INTO order_lines')
      );

      expect(orderUpdateStatement).toBeTruthy();
      expect(orderUpdateStatement.params).toContain(5);
      expect(deleteLineStatement).toBeTruthy();
      expect(deleteLineStatement.params).toEqual(['o-multi-update']);
      expect(lineInsertStatements).toHaveLength(2);
      // params 索引后移 1：unit_price 快照占位插在 variant_id（索引 3）之后
      expect(lineInsertStatements[0].params[6]).toBe('Line A');
      expect(lineInsertStatements[0].params[7]).toBe('SKU-A');
      expect(lineInsertStatements[0].params[10]).toBe(2);
      expect(lineInsertStatements[1].params[6]).toBe('Line B');
      expect(lineInsertStatements[1].params[7]).toBe('SKU-B');
      expect(lineInsertStatements[1].params[10]).toBe(3);
    });

    it('updateComposite rejects a structural rewrite up front when prefetched lines carry fulfillment progress', async () => {
      const guardDb = createBatchAwareDb({
        allHandler: async (statement) => ({
          results: isOrderLinePrefetchSql(statement.sql)
            ? [
                {
                  order_id: 'o-progress',
                  id: 'line-1',
                  ordered_qty: 1,
                  procured_qty: 0,
                  received_qty: 0,
                  reserved_qty: 1,
                  shipped_qty: 0,
                  cancelled_qty: 0,
                  line_count: 1,
                  total_ordered_qty: 1,
                  total_shipped_qty: 0,
                  total_reserved_qty: 1,
                  total_received_qty: 0,
                  total_cancelled_qty: 0,
                  row_num: 1,
                },
              ]
            : [],
        }),
      });

      await expect(
        updateComposite(guardDb, {
          id: 'o-progress',
          actorType: 'admin',
          newData: { lines: [{ name: 'Line A', sku: 'SKU-A', quantity: 2 }] },
        })
      ).rejects.toMatchObject({ statusCode: 409 });

      expect(guardDb.batch).not.toHaveBeenCalled();
    });

    it('updateComposite keeps the no-progress assertion in the batch before rewriting lines', async () => {
      const guardDb = createLineRewriteGuardDb({ shippedAtExecution: 0 });

      await updateComposite(guardDb, {
        id: 'o-progress',
        actorType: 'admin',
        newData: { lines: [{ name: 'Line A', sku: 'SKU-A', quantity: 2 }] },
      });

      const assertionIndex = guardDb.executedSql.findIndex(
        (sql) => sql.includes('NOT EXISTS') && sql.includes('shipped_qty > 0')
      );
      const deleteIndex = guardDb.executedSql.findIndex((sql) =>
        sql.includes('DELETE FROM order_lines')
      );
      expect(assertionIndex).toBeGreaterThanOrEqual(0);
      expect(deleteIndex).toBeGreaterThanOrEqual(0);
      expect(assertionIndex).toBeLessThan(deleteIndex);
    });

    it('updateComposite rolls back and reports a conflict when fulfillment progress lands between prefetch and batch execution', async () => {
      // 预读时进度为 0（通过校验），batch 执行时并发的 shipLine 已提交
      // shipped_qty=2：断言语句解析 'not-json' 抛错，整个 batch 回滚——
      // DELETE FROM order_lines 不会执行，shipped_qty 不会被无声清零
      const guardDb = createLineRewriteGuardDb({ shippedAtExecution: 2 });

      await expect(
        updateComposite(guardDb, {
          id: 'o-progress',
          actorType: 'admin',
          newData: { lines: [{ name: 'Line A', sku: 'SKU-A', quantity: 2 }] },
        })
      ).rejects.toMatchObject({ statusCode: 409 });

      expect(
        guardDb.executedSql.some((sql) => sql.includes('DELETE FROM order_lines'))
      ).toBe(false);
      expect(
        guardDb.executedSql.some((sql) => sql.includes('INSERT INTO order_lines'))
      ).toBe(false);
    });

    it('updateComposite persists salesperson reassignment on the order header', async () => {
      const inventoryService = {
        assertSufficient: vi.fn(),
        applyMutation: vi.fn(),
      };
      db.all.mockResolvedValueOnce({
        results: [
          {
            order_id: 'o-salesperson',
            id: 'line-1',
            ordered_qty: 1,
            procured_qty: 0,
            received_qty: 0,
            reserved_qty: 0,
            shipped_qty: 0,
            cancelled_qty: 0,
            line_count: 1,
            total_ordered_qty: 1,
            total_shipped_qty: 0,
            total_cancelled_qty: 0,
            row_num: 1,
          },
        ],
      });

      await updateComposite(db, {
        id: 'o-salesperson',
        actorType: 'admin',
        newData: {
          name: 'Updated Item',
        },
        salespersonId: 'sp-2',
        inventoryService,
      });

      const orderUpdateIndex = db.prepare.mock.calls.findIndex(([sql]) =>
        sql.includes('UPDATE orders SET')
      );
      expect(orderUpdateIndex).toBeGreaterThanOrEqual(0);
      expect(db.prepare.mock.calls[orderUpdateIndex][0]).toContain('salesperson_id = ?');

      const bindArgs = db.bind.mock.calls[orderUpdateIndex];
      expect(bindArgs).toContain('sp-2');
      expect(bindArgs[bindArgs.length - 1]).toBe('o-salesperson');
    });

    it('updateStatus also persists compatibility progress back into order_lines', async () => {
      const inventoryService = {
        assertSufficient: vi.fn(async () => true),
        applyMutation: vi.fn(async () => true),
      };
      db.all.mockResolvedValueOnce({
        results: [
          {
            order_id: 'o-1',
            id: 'line-1',
            ordered_qty: 3,
            procured_qty: 3,
            received_qty: 3,
            reserved_qty: 0,
            shipped_qty: 3,
            cancelled_qty: 0,
            line_count: 1,
            total_ordered_qty: 3,
            total_shipped_qty: 3,
            total_cancelled_qty: 0,
            row_num: 1,
          },
        ],
      });
      db.first
        .mockResolvedValueOnce({ status: 'arrived', variant_id: 'v-1', quantity: 3 })
        .mockResolvedValueOnce(null);
      db.run.mockResolvedValueOnce({ meta: { changes: 1 } });

      await updateStatus(db, 'o-1', 'delivered', 'admin', { inventoryService });

      const lineUpdateIndex = db.prepare.mock.calls.findIndex(([sql]) =>
        sql.includes('UPDATE order_lines')
      );
      expect(lineUpdateIndex).toBeGreaterThanOrEqual(0);

      const orderUpdateIndex = db.prepare.mock.calls.findIndex(
        ([sql]) => sql.includes('UPDATE orders') && sql.includes('SET status = ?')
      );
      expect(orderUpdateIndex).toBeGreaterThanOrEqual(0);
      expect(db.bind.mock.calls[orderUpdateIndex][0]).toBe('fulfilled');

      const bindArgs = db.bind.mock.calls[lineUpdateIndex];
      expect(bindArgs).toContain(3);
      expect(bindArgs).toContain('completed');
      const lineUpdateSql = db.prepare.mock.calls[lineUpdateIndex][0];
      expect(lineUpdateSql).toContain('WHERE id = ?');
      expect(lineUpdateSql).toContain('AND order_id = ?');
      expect(lineUpdateSql).toContain('AND COALESCE(shipped_qty, 0) = ?');
      expect(bindArgs.slice(-5)).toEqual(['line-1', 'o-1', 3, 0, 3]);
    });

    it('updateStatus guards the order write with the previously read status', async () => {
      db.all.mockResolvedValueOnce({
        results: [
          {
            order_id: 'o-cas',
            id: 'line-cas',
            ordered_qty: 1,
            procured_qty: 0,
            received_qty: 0,
            reserved_qty: 0,
            shipped_qty: 0,
            cancelled_qty: 0,
            line_count: 1,
            total_ordered_qty: 1,
            total_shipped_qty: 0,
            total_cancelled_qty: 0,
            row_num: 1,
          },
        ],
      });
      db.first.mockResolvedValueOnce({ status: 'pending', variant_id: null, quantity: 1 });
      db.run.mockResolvedValueOnce({ meta: { changes: 1 } });

      await updateStatus(db, 'o-cas', 'confirmed', 'admin');

      const orderUpdateIndex = db.prepare.mock.calls.findIndex(
        ([sql]) => sql.includes('UPDATE orders') && sql.includes('SET status = ?')
      );
      expect(orderUpdateIndex).toBeGreaterThanOrEqual(0);
      expect(db.prepare.mock.calls[orderUpdateIndex][0]).toContain('WHERE id = ? AND status = ?');
      expect(db.prepare.mock.calls[orderUpdateIndex][0]).toContain('archived_at IS NULL');
      expect(db.bind.mock.calls[orderUpdateIndex]).toEqual(
        expect.arrayContaining(['confirmed', 'o-cas', 'pending'])
      );
    });

    it('updateStatus rejects archived orders before issuing status writes', async () => {
      db.all.mockResolvedValueOnce({ results: [] });
      db.first.mockResolvedValueOnce({
        status: 'pending',
        variant_id: null,
        quantity: 1,
        archived_at: 1710000000000,
      });

      await expect(updateStatus(db, 'o-archived', 'confirmed', 'admin')).rejects.toThrow(
        '订单已归档'
      );

      const orderUpdateIndex = db.prepare.mock.calls.findIndex(
        ([sql]) => sql.includes('UPDATE orders') && sql.includes('SET status = ?')
      );
      expect(orderUpdateIndex).toBe(-1);
      expect(db.batch).not.toHaveBeenCalled();
    });

    it('updateStatus stops before compatibility side effects when the status CAS fails', async () => {
      // 状态更新与行进度重写现已合并到单个原子批次：
      // 使用顺序守卫 mock 模拟 D1 批次内 changes() 断言语句，CAS 失败时整批回滚
      const guardDb = createSequentialGuardDb({
        orderUpdateChanges: 0,
        allHandler: async () => ({
          results: [
            {
              order_id: 'o-stale',
              id: 'line-stale',
              ordered_qty: 1,
              procured_qty: 0,
              received_qty: 0,
              reserved_qty: 0,
              shipped_qty: 0,
              cancelled_qty: 0,
              line_count: 1,
              total_ordered_qty: 1,
              total_shipped_qty: 0,
              total_cancelled_qty: 0,
              row_num: 1,
            },
          ],
        }),
        firstHandler: async () => ({ status: 'pending', variant_id: null, quantity: 1 }),
      });

      await expect(updateStatus(guardDb, 'o-stale', 'confirmed', 'admin')).rejects.toMatchObject({
        statusCode: 409,
      });

      // 批次因断言失败而抛错：order_lines 的兼容性写入与状态更新同批，随批次原子回滚
      expect(guardDb.batch).toHaveBeenCalledTimes(1);
      const batchStatements = guardDb.batch.mock.calls[0][0];
      expect(
        batchStatements.some((stmt) => String(stmt?.sql || '').includes('UPDATE order_lines'))
      ).toBe(true);
    });

    it('batchUpdateStatus persists fulfilled when legacy delivered input is requested', async () => {
      const batchDb = createBatchAwareDb({
        allHandler: async (statement) => ({
          results: isOrderLinePrefetchSql(statement.sql)
            ? [
                {
                  order_id: 'o-legacy',
                  id: 'line-legacy',
                  ordered_qty: 2,
                  procured_qty: 2,
                  received_qty: 2,
                  reserved_qty: 0,
                  shipped_qty: 2,
                  cancelled_qty: 0,
                  line_count: 1,
                  total_ordered_qty: 2,
                  total_shipped_qty: 2,
                  total_cancelled_qty: 0,
                  row_num: 1,
                },
              ]
            : [
                {
                  id: 'o-legacy',
                  status: 'shipping',
                  variant_id: null,
                  quantity: 2,
                },
              ],
        }),
      });

      await batchUpdateStatus(batchDb, timelineRepo, ['o-legacy'], 'delivered', null);

      const orderUpdateStatement = batchDb.batchCalls
        .flat()
        .find(
          (statement) =>
            statement.sql.includes('UPDATE orders') && statement.sql.includes('SET status = ?')
        );

      expect(orderUpdateStatement).toBeTruthy();
      expect(orderUpdateStatement.params[0]).toBe('fulfilled');
      expect(orderUpdateStatement.sql).toContain('archived_at IS NULL');
    });

    it('batchUpdateStatus rejects archived orders before issuing updates', async () => {
      const batchDb = createBatchAwareDb({
        allHandler: async () => ({
          results: [
            {
              id: 'o-archived',
              status: 'pending',
              variant_id: null,
              quantity: 1,
              archived_at: 1710000000000,
            },
          ],
        }),
      });

      await expect(
        batchUpdateStatus(batchDb, timelineRepo, ['o-archived'], 'confirmed', null)
      ).rejects.toThrow('订单已归档');

      expect(batchDb.batch).not.toHaveBeenCalled();
    });

    it('aborts before batchUpdateStatus line and timeline sidecars when an active order update changes no rows', async () => {
      const guardedDb = createSequentialGuardDb({
        orderUpdateChanges: 0,
        allHandler: async (statement) => ({
          results: isOrderLinePrefetchSql(statement.sql)
            ? [
                {
                  order_id: 'o-raced-archive',
                  id: 'line-raced-archive',
                  ordered_qty: 1,
                  procured_qty: 0,
                  received_qty: 0,
                  reserved_qty: 0,
                  shipped_qty: 0,
                  cancelled_qty: 0,
                  line_count: 1,
                  total_ordered_qty: 1,
                  total_shipped_qty: 0,
                  total_cancelled_qty: 0,
                  row_num: 1,
                },
              ]
            : [
                {
                  id: 'o-raced-archive',
                  status: 'pending',
                  variant_id: null,
                  quantity: 1,
                  archived_at: null,
                },
              ],
        }),
      });
      const guardedTimelineRepo = {
        createInsertStatement: vi.fn((id) =>
          guardedDb
            .prepare('INSERT INTO order_timeline (order_id, action_type) VALUES (?, ?)')
            .bind(id, 'status_changed')
        ),
      };

      await expect(
        batchUpdateStatus(
          guardedDb,
          guardedTimelineRepo,
          ['o-raced-archive'],
          'confirmed',
          { actionType: 'status_changed' }
        )
      ).rejects.toThrow();

      expect(
        guardedDb.executedSql.some((sql) => sql.includes('UPDATE order_lines'))
      ).toBe(false);
      expect(
        guardedDb.executedSql.some((sql) => sql.includes('INSERT INTO order_timeline'))
      ).toBe(false);
    });

    it('keeps batchUpdateStatus guarded order updates and assertions in one single atomic D1 batch', async () => {
      const ids = Array.from({ length: 20 }, (_, index) => `o-${index + 1}`);
      const batchDb = createBatchAwareDb({
        allHandler: async (statement) => ({
          results: isOrderLinePrefetchSql(statement.sql)
            ? ids.map((id) => ({
                order_id: id,
                id: `line-${id}`,
                ordered_qty: 1,
                procured_qty: 0,
                received_qty: 0,
                reserved_qty: 0,
                shipped_qty: 0,
                cancelled_qty: 0,
                line_count: 1,
                total_ordered_qty: 1,
                total_shipped_qty: 0,
                total_cancelled_qty: 0,
                row_num: 1,
              }))
            : ids.map((id) => ({
                id,
                status: 'pending',
                variant_id: null,
                quantity: 1,
                archived_at: null,
              })),
        }),
      });

      await batchUpdateStatus(batchDb, timelineRepo, ids, 'confirmed', { actionType: 'status_changed' });

      expect(batchDb.batchCalls).toHaveLength(1);
      expect(batchDb.batchCalls[0].length).toBeLessThanOrEqual(100);
      for (const batch of batchDb.batchCalls) {
        batch.forEach((statement, index) => {
          const sql = String(statement?.sql || '');
          if (!sql.includes('UPDATE orders SET status = ?')) return;

          expect(String(batch[index + 1]?.sql || '')).toContain(
            "json_extract(CASE WHEN changes() = 1 THEN '{}' ELSE 'not-json' END"
          );
        });
      }
    });

    it('updateStatus reuses one prefetched order-line state instead of separate totals and primary-line scans', async () => {
      const batchDb = createBatchAwareDb({
        allHandler: async (statement) => ({
          results: isOrderLinePrefetchSql(statement.sql)
            ? [
                {
                  order_id: 'o-prefetch',
                  id: 'line-prefetch',
                  ordered_qty: 3,
                  procured_qty: 3,
                  received_qty: 3,
                  reserved_qty: 0,
                  shipped_qty: 3,
                  cancelled_qty: 0,
                  line_count: 1,
                  total_ordered_qty: 3,
                  total_shipped_qty: 3,
                  total_cancelled_qty: 0,
                  row_num: 1,
                },
              ]
            : [],
        }),
        firstHandler: async (statement) => {
          if (
            statement.sql.includes(
              'SELECT status, variant_id, quantity, archived_at FROM orders WHERE id = ?'
            )
          ) {
            return { status: 'arrived', variant_id: null, quantity: 3 };
          }
          return null;
        },
      });

      await updateStatus(batchDb, 'o-prefetch', 'delivered', 'admin');

      expect(
        batchDb.sqlCalls.some((sql) => sql.includes('COALESCE(SUM(ordered_qty), 0) AS ordered_qty'))
      ).toBe(false);
      expect(
        batchDb.sqlCalls.some((sql) =>
          sql.includes('SELECT id FROM order_lines WHERE order_id = ?')
        )
      ).toBe(false);
      expect(batchDb.sqlCalls.filter((sql) => isOrderLinePrefetchSql(sql))).toHaveLength(1);
    });

    it('batchUpdateStatus prefetches line totals and primary snapshots once per chunk instead of per order', async () => {
      const ids = ['o-1', 'o-2', 'o-3'];
      const batchDb = createBatchAwareDb({
        allHandler: async (statement) => ({
          results: isOrderLinePrefetchSql(statement.sql)
            ? statement.params.map((orderId) => ({
                order_id: orderId,
                id: `line-${orderId}`,
                ordered_qty: 1,
                procured_qty: 1,
                received_qty: 0,
                reserved_qty: 0,
                shipped_qty: 0,
                cancelled_qty: 0,
                line_count: 1,
                total_ordered_qty: 1,
                total_shipped_qty: 0,
                total_cancelled_qty: 0,
                row_num: 1,
              }))
            : statement.params.map((id) => ({
                id,
                status: 'pending',
                variant_id: null,
                quantity: 1,
              })),
        }),
      });

      await batchUpdateStatus(batchDb, timelineRepo, ids, 'confirmed', null);

      expect(
        batchDb.sqlCalls.some((sql) => sql.includes('COALESCE(SUM(ordered_qty), 0) AS ordered_qty'))
      ).toBe(false);
      expect(
        batchDb.sqlCalls.some((sql) =>
          sql.includes('SELECT id FROM order_lines WHERE order_id = ?')
        )
      ).toBe(false);
      expect(batchDb.sqlCalls.filter((sql) => isOrderLinePrefetchSql(sql))).toHaveLength(1);
    });
  });

  describe('cutover guardrails', () => {
    it('rejects oversized batch status updates upfront to guarantee single-batch atomicity', async () => {
      const ids = Array.from({ length: 34 }, (_, index) => `o-${index + 1}`);
      const batchDb = createBatchAwareDb();

      await expect(
        batchUpdateStatus(batchDb, timelineRepo, ids, 'confirmed', null)
      ).rejects.toThrow(/单次批量更新订单数量过多/);

      expect(batchDb.batch).not.toHaveBeenCalled();
    });

    it('enforces SQL NOT EXISTS guards on void status transition, archive, and deleteWithRelations', async () => {
      const { DatabaseSync } = await import('node:sqlite');
      const { archive, deleteWithRelations } = await import('../order/mutations-lifecycle.js');
      const sqlite = new DatabaseSync(':memory:');
      sqlite.exec(`
        CREATE TABLE orders (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          unread_by_admin INTEGER DEFAULT 0,
          unread_by_sales INTEGER DEFAULT 0,
          archived_at INTEGER,
          archived_by TEXT,
          variant_id TEXT,
          quantity INTEGER DEFAULT 1,
          updated_at INTEGER
        );
        CREATE TABLE order_lines (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          ordered_qty INTEGER DEFAULT 1,
          procured_qty INTEGER DEFAULT 0,
          received_qty INTEGER DEFAULT 0,
          reserved_qty INTEGER DEFAULT 0,
          shipped_qty INTEGER DEFAULT 0,
          cancelled_qty INTEGER DEFAULT 0,
          display_status TEXT DEFAULT 'open',
          created_at INTEGER DEFAULT 0,
          updated_at INTEGER DEFAULT 0
        );
        CREATE TABLE order_line_allocations (
          id TEXT PRIMARY KEY,
          order_line_id TEXT NOT NULL,
          allocated_qty INTEGER DEFAULT 0,
          released_qty INTEGER DEFAULT 0,
          status TEXT DEFAULT 'active'
        );
        CREATE TABLE payments (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          amount REAL NOT NULL
        );
        CREATE TABLE order_timeline (id TEXT PRIMARY KEY, order_id TEXT);
        CREATE TABLE order_files (id TEXT PRIMARY KEY, order_id TEXT);
        CREATE TABLE order_payloads (order_id TEXT PRIMARY KEY);
        CREATE TABLE order_shipments (id TEXT PRIMARY KEY, order_id TEXT);
        CREATE TABLE order_returns (id TEXT PRIMARY KEY, order_id TEXT);
        CREATE TABLE purchase_orders (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'draft');
        CREATE TABLE purchase_order_items (
          id TEXT PRIMARY KEY,
          po_id TEXT NOT NULL,
          pre_order_id TEXT,
          order_line_id TEXT,
          received_qty INTEGER DEFAULT 0,
          display_status TEXT DEFAULT 'open'
        );
      `);
      const realDb = {
        prepare(sql) {
          const stmt = {
            sql,
            params: [],
            bind(...params) {
              stmt.params = params;
              return stmt;
            },
            async first() {
              return sqlite.prepare(sql).get(...stmt.params) ?? null;
            },
            async all() {
              return { results: sqlite.prepare(sql).all(...stmt.params) };
            },
            async run() {
              const info = sqlite.prepare(sql).run(...stmt.params);
              return { meta: { changes: Number(info.changes || 0) } };
            },
          };
          return stmt;
        },
        async batch(statements = []) {
          sqlite.exec('BEGIN IMMEDIATE');
          try {
            const results = [];
            for (const s of statements) {
              const upper = s.sql.trim().toUpperCase();
              if (upper.startsWith('SELECT')) {
                results.push({ results: sqlite.prepare(s.sql).all(...s.params), meta: { changes: 0 } });
              } else {
                const info = sqlite.prepare(s.sql).run(...s.params);
                results.push({ meta: { changes: Number(info.changes || 0) } });
              }
            }
            sqlite.exec('COMMIT');
            return results;
          } catch (err) {
            try {
              sqlite.exec('ROLLBACK');
            } catch {
              // ignore
            }
            throw err;
          }
        },
      };

      // 1. Archive blocked by SQL when order is in active reservation status or has active allocation
      sqlite.exec(`
        INSERT INTO orders (id, status, archived_at, updated_at) VALUES ('o-conf', 'confirmed', NULL, 100);
        INSERT INTO orders (id, status, archived_at, updated_at) VALUES ('o-paid', 'void', NULL, 100);
        INSERT INTO payments (id, order_id, amount) VALUES ('pay-1', 'o-paid', 50);
        INSERT INTO orders (id, status, archived_at, updated_at) VALUES ('o-clean', 'void', NULL, 100);
      `);

      await expect(archive(realDb, 'o-conf', 'admin-1')).rejects.toMatchObject({ statusCode: 409 });
      expect(sqlite.prepare("SELECT archived_at FROM orders WHERE id = 'o-conf'").get().archived_at).toBeNull();

      // 2. deleteWithRelations blocked by SQL when payments exist (no child tables deleted)
      await expect(deleteWithRelations(realDb, 'o-paid')).rejects.toMatchObject({ statusCode: 409 });
      expect(sqlite.prepare("SELECT id FROM orders WHERE id = 'o-paid'").get()).toBeTruthy();

      // 3. Clean void order can be archived and deleted
      await expect(archive(realDb, 'o-clean', 'admin-1')).resolves.toMatchObject({ id: 'o-clean' });
      await expect(deleteWithRelations(realDb, 'o-clean')).resolves.toBeUndefined();
      expect(sqlite.prepare("SELECT id FROM orders WHERE id = 'o-clean'").get()).toBeUndefined();

      sqlite.close();
    });

    it('does not keep direct product_variants stock update SQL in order mutations', () => {
      const filePath = path.resolve(process.cwd(), 'functions/repositories/order/mutations.js');
      const source = fs.readFileSync(filePath, 'utf8');

      expect(source).not.toContain('UPDATE product_variants');
      expect(source).not.toContain('SET stock_quantity = MAX(0, stock_quantity + ?)');
    });
  });
});
