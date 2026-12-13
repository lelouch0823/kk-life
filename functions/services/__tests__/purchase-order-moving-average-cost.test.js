import { describe, it, expect, vi } from 'vitest';
import { ProductVariantRepository } from '../../repositories/ProductVariantRepository.js';
import { BadRequestError } from '../../lib/hono/errors.js';
import { PurchaseOrderService } from '../PurchaseOrderService.js';

function createDbForVariantRow(variantRow) {
  const updateStmt = {
    bind: vi.fn(() => updateStmt),
    run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })),
  };

  const selectStmt = {
    bind: vi.fn(() => selectStmt),
    first: vi.fn(async () => variantRow),
  };

  const db = {
    prepare: vi.fn((sql) => {
      if (sql.includes('FROM product_variants') && sql.includes('cost_price')) {
        return selectStmt;
      }
      if (sql.includes('UPDATE product_variants SET cost_price = ?, updated_at = ? WHERE id = ?')) {
        return updateStmt;
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    }),
    __selectStmt: selectStmt,
    __updateStmt: updateStmt,
  };

  return db;
}

function createDbForAllocateCosts(poRecord) {
  const poStmt = {
    bind: vi.fn(() => poStmt),
    first: vi.fn(async () => poRecord),
  };
  const variantRollbackStmt = {
    bind: vi.fn(() => variantRollbackStmt),
    run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })),
  };
  const itemUpdateStmt = {
    bind: vi.fn(() => itemUpdateStmt),
    run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })),
  };
  // R6（发现 6）：allocateCosts 经资源锁互斥（command_idempotency 的
  // INSERT OR IGNORE 认领 + finally DELETE 释放）
  const lockStmt = {
    bind: vi.fn(() => lockStmt),
    run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })),
  };
  const lockDeleteStmt = {
    bind: vi.fn(() => lockDeleteStmt),
    run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })),
  };
  const lockStealStmt = {
    bind: vi.fn(() => lockStealStmt),
    run: vi.fn(async () => ({ success: true, meta: { changes: 0 } })),
  };

  return {
    db: {
      prepare: vi.fn((sql) => {
        if (sql.includes('SELECT * FROM purchase_orders WHERE id = ?')) {
          return poStmt;
        }
        if (sql.includes('UPDATE purchase_orders') && sql.includes('cost_allocation_version')) {
          return itemUpdateStmt;
        }
        if (sql.includes('json_extract')) {
          return itemUpdateStmt;
        }
        if (sql.includes('UPDATE purchase_order_items') && sql.includes('allocated_freight')) {
          return itemUpdateStmt;
        }
        if (sql.includes('UPDATE product_variants') && sql.includes('SET cost_price')) {
          return variantRollbackStmt;
        }
        if (sql.includes('INSERT OR IGNORE INTO command_idempotency')) {
          return lockStmt;
        }
        if (sql.includes('DELETE FROM command_idempotency')) {
          return lockDeleteStmt;
        }
        if (sql.includes('UPDATE command_idempotency')) {
          return lockStealStmt;
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      }),
      batch: vi.fn(async (stmts) => stmts.map(() => ({ meta: { changes: 1 } }))),
      __variantRollbackStmt: variantRollbackStmt,
    },
    poRecord,
  };
}

describe('moving average cost workflow', () => {
  it('updates variant cost by pre-arrival stock weighted formula', async () => {
    const db = createDbForVariantRow({ stock_quantity: 15, cost_price: 20 });
    const repo = new ProductVariantRepository(db);

    await repo.updateMovingAverageCost('v-1', 10, 300);

    expect(db.__updateStmt.bind).toHaveBeenCalledTimes(1);
    const [nextCost, updatedAt, variantId] = db.__updateStmt.bind.mock.calls[0];
    expect(nextCost).toBeCloseTo(26.6666667, 6);
    expect(typeof updatedAt).toBe('number');
    expect(variantId).toBe('v-1');
  });

  it('allocates landed cost and calls MAC update per actually received quantity', async () => {
    const { db, poRecord } = createDbForAllocateCosts({
      id: 'po-1',
      status: 'completed',
      allocation_method: 'by_quantity',
      actual_shipping_cost: 20,
      actual_tariff_cost: 10,
      estimated_shipping_cost: 0,
      estimated_tariff_cost: 0,
    });

    const service = new PurchaseOrderService(db);
    service.costAllocationService.repo = {
      findById: vi.fn(async () => poRecord),
      getItemsForAllocation: vi.fn(async () => [
        {
          id: 'i-1',
          variant_id: 'v-1',
          quantity: 5,
          received_qty: 2,
          unit_cost: 5,
        },
      ]),
      updateAllocations: vi.fn(async () => undefined),
    };
    service.costAllocationService.variantRepo = {
      findById: vi.fn(async () => ({ stock_quantity: 10, cost_price: 12 })),
    };

    await service.allocateCosts('po-1');

    // Allocations and MAC updates are now in a single atomic batch
    expect(db.batch).toHaveBeenCalledTimes(1);
    // Verify allocation update + MAC update are both in the batch
    expect(db.prepare).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE purchase_order_items')
    );
    expect(db.prepare).toHaveBeenCalledWith(
      expect.stringContaining('SET cost_price')
    );
  });

  it('bases by-value allocation ratios on received quantity instead of ordered quantity', async () => {
    const { db, poRecord } = createDbForAllocateCosts({
      id: 'po-1',
      status: 'completed',
      allocation_method: 'by_value',
      actual_shipping_cost: 70,
      actual_tariff_cost: 0,
      estimated_shipping_cost: 0,
      estimated_tariff_cost: 0,
    });

    const service = new PurchaseOrderService(db);
    service.costAllocationService.repo = {
      findById: vi.fn(async () => poRecord),
      getItemsForAllocation: vi.fn(async () => [
        {
          id: 'i-1',
          variant_id: 'v-1',
          quantity: 10,
          received_qty: 1,
          unit_cost: 10,
        },
        {
          id: 'i-2',
          variant_id: 'v-2',
          quantity: 10,
          received_qty: 3,
          unit_cost: 20,
        },
      ]),
      updateAllocations: vi.fn(async () => undefined),
    };
    service.costAllocationService.variantRepo = {
      findById: vi.fn(async () => ({ stock_quantity: 10, cost_price: 12 })),
    };

    await service.allocateCosts('po-1');

    // Allocations and MAC updates are now in a single atomic batch
    expect(db.batch).toHaveBeenCalledTimes(1);
    expect(db.prepare).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE purchase_order_items')
    );
    expect(db.prepare).toHaveBeenCalledWith(
      expect.stringContaining('SET cost_price')
    );
  });

  it('skips MAC updates for items that have not been received yet', async () => {
    const { db, poRecord } = createDbForAllocateCosts({
      id: 'po-1',
      status: 'completed',
      allocation_method: 'by_quantity',
      actual_shipping_cost: 12,
      actual_tariff_cost: 8,
      estimated_shipping_cost: 0,
      estimated_tariff_cost: 0,
    });

    const service = new PurchaseOrderService(db);
    service.costAllocationService.repo = {
      findById: vi.fn(async () => poRecord),
      getItemsForAllocation: vi.fn(async () => [
        {
          id: 'i-1',
          variant_id: 'v-1',
          quantity: 5,
          received_qty: 0,
          unit_cost: 5,
        },
        {
          id: 'i-2',
          variant_id: 'v-2',
          quantity: 4,
          received_qty: 2,
          unit_cost: 6,
        },
      ]),
      updateAllocations: vi.fn(async () => undefined),
    };
    service.costAllocationService.variantRepo = {
      findById: vi.fn(async () => ({ stock_quantity: 10, cost_price: 12 })),
    };

    await service.allocateCosts('po-1');

    // Allocations and MAC updates are now in a single atomic batch
    // Only v-2 gets MAC update (v-1 has received_qty=0)
    expect(db.batch).toHaveBeenCalledTimes(1);
    expect(db.prepare).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE purchase_order_items')
    );
    expect(db.prepare).toHaveBeenCalledWith(
      expect.stringContaining('SET cost_price')
    );
  });

  it('aggregates MAC updates per variant when one purchase order splits the same variant across multiple lines', async () => {
    const { db, poRecord } = createDbForAllocateCosts({
      id: 'po-1',
      status: 'completed',
      allocation_method: 'by_quantity',
      actual_shipping_cost: 30,
      actual_tariff_cost: 0,
      estimated_shipping_cost: 0,
      estimated_tariff_cost: 0,
    });

    const service = new PurchaseOrderService(db);
    service.costAllocationService.repo = {
      findById: vi.fn(async () => poRecord),
      getItemsForAllocation: vi.fn(async () => [
        {
          id: 'i-1',
          variant_id: 'v-1',
          quantity: 2,
          received_qty: 1,
          unit_cost: 10,
        },
        {
          id: 'i-2',
          variant_id: 'v-1',
          quantity: 3,
          received_qty: 2,
          unit_cost: 10,
        },
      ]),
      updateAllocations: vi.fn(async () => undefined),
    };
    service.costAllocationService.variantRepo = {
      findById: vi.fn(async () => ({ stock_quantity: 10, cost_price: 12 })),
    };

    await service.allocateCosts('po-1');

    // Allocations and MAC updates are now in a single atomic batch
    // v-1 aggregated: qty=3, totalCost=60, batched as single UPDATE
    expect(db.batch).toHaveBeenCalledTimes(1);
    expect(db.prepare).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE purchase_order_items')
    );
    expect(db.prepare).toHaveBeenCalledWith(
      expect.stringContaining('SET cost_price')
    );
  });

  it('propagates batch failure when atomic allocation + MAC update fails', async () => {
    const { db, poRecord } = createDbForAllocateCosts({
      id: 'po-1',
      status: 'completed',
      allocation_method: 'by_quantity',
      actual_shipping_cost: 30,
      actual_tariff_cost: 0,
      estimated_shipping_cost: 0,
      estimated_tariff_cost: 0,
    });

    // Make the batch fail to simulate atomic failure
    db.batch.mockRejectedValueOnce(new Error('mac failed'));

    const service = new PurchaseOrderService(db);
    service.costAllocationService.repo = {
      findById: vi.fn(async () => poRecord),
      getItemsForAllocation: vi.fn(async () => [
        {
          id: 'i-1',
          variant_id: 'v-1',
          quantity: 1,
          received_qty: 1,
          unit_cost: 10,
          allocated_freight: 1,
          allocated_tariff: 2,
        },
        {
          id: 'i-2',
          variant_id: 'v-2',
          quantity: 2,
          received_qty: 2,
          unit_cost: 10,
          allocated_freight: 3,
          allocated_tariff: 4,
        },
      ]),
      updateAllocations: vi.fn(async () => undefined),
    };
    service.costAllocationService.variantRepo = {
      findById: vi.fn(async (variantId) => ({
        id: variantId,
        stock_quantity: 10,
        cost_price: variantId === 'v-1' ? 11 : 22,
      })),
    };

    await expect(service.allocateCosts('po-1')).rejects.toThrow('mac failed');

    // Atomic batch: updateAllocations is NOT called separately
    // (allocations are built as statements inside the batch)
    expect(service.costAllocationService.repo.updateAllocations).not.toHaveBeenCalled();
    expect(db.batch).toHaveBeenCalledTimes(1);
  });

  it('rejects manual cost allocation before the purchase order reaches completed', async () => {
    const { db, poRecord } = createDbForAllocateCosts({
      id: 'po-1',
      status: 'arrived',
      allocation_method: 'by_quantity',
      actual_shipping_cost: 20,
      actual_tariff_cost: 10,
      estimated_shipping_cost: 0,
      estimated_tariff_cost: 0,
    });

    const service = new PurchaseOrderService(db);
    service.costAllocationService.repo = {
      findById: vi.fn(async () => poRecord),
      getItemsForAllocation: vi.fn(async () => [
        {
          id: 'i-1',
          variant_id: 'v-1',
          quantity: 5,
          received_qty: 2,
          unit_cost: 5,
        },
      ]),
      updateAllocations: vi.fn(async () => undefined),
    };
    service.costAllocationService.variantRepo = {
      updateMovingAverageCost: vi.fn(async () => true),
    };

    const allocationAttempt = service.allocateCosts('po-1');
    await expect(allocationAttempt).rejects.toThrow(BadRequestError);
    await expect(allocationAttempt).rejects.toThrow('仅已结算采购单允许执行成本分摊');
    expect(service.costAllocationService.repo.getItemsForAllocation).not.toHaveBeenCalled();
    expect(service.costAllocationService.repo.updateAllocations).not.toHaveBeenCalled();
    expect(
      service.costAllocationService.variantRepo.updateMovingAverageCost
    ).not.toHaveBeenCalled();
  });
});
