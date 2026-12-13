import { describe, expect, it, vi } from 'vitest';
import {
  acquireProcurementLockHierarchy,
  acquireProcurementResourceLocks,
  releaseProcurementResourceLocks,
  withPurchaseOrderLock,
} from '../order-procurement-resource-locks.js';

function createCommandIdempotencyRepo({ insertResults = [] } = {}) {
  const calls = {
    insertRecords: [],
    deletedCommandIds: [],
    stolenLocks: [],
  };

  const repo = {
    buildInsertStatement: vi.fn((record) => {
      calls.insertRecords.push(record);
      return {
        run: vi.fn(async () => insertResults.shift() || { meta: { changes: 1 } }),
      };
    }),
    buildDeleteStatement: vi.fn((commandId) => ({
      run: vi.fn(async () => {
        calls.deletedCommandIds.push(commandId);
        return { meta: { changes: 1 } };
      }),
    })),
    // stale 接管：默认无可接管的过期锁（changes: 0）
    buildStealStaleLockStatement: vi.fn(({ scopeKey } = {}) => ({
      run: vi.fn(async () => {
        calls.stolenLocks.push(scopeKey);
        return { meta: { changes: 0 } };
      }),
    })),
  };

  return { repo, calls };
}

describe('order procurement resource locks', () => {
  it('acquires purchase order item resource locks with a stable lock shape', async () => {
    const harness = createCommandIdempotencyRepo();

    const lockRecords = await acquireProcurementResourceLocks({
      commandIdempotencyRepo: harness.repo,
      resourceType: 'purchase_order_item',
      resourceIds: ['poi-2', 'poi-1', 'poi-2'],
      timestamp: 1710000000000,
      commandId: 'cmd-1',
      uuid: () => 'lock-row-1',
    });

    expect(lockRecords).toHaveLength(2);
    expect(harness.calls.insertRecords).toEqual([
      expect.objectContaining({
        id: 'lock-row-1',
        command_type: 'purchase_receipt_item_lock',
        scope_key: 'poi-1',
        idempotency_key: '__resource_lock__',
        command_id: 'cmd-1:purchase_order_item-lock:1',
      }),
      expect.objectContaining({
        id: 'lock-row-1',
        command_type: 'purchase_receipt_item_lock',
        scope_key: 'poi-2',
        idempotency_key: '__resource_lock__',
        command_id: 'cmd-1:purchase_order_item-lock:2',
      }),
    ]);
  });

  it('acquires receipt resource locks and releases them explicitly', async () => {
    const harness = createCommandIdempotencyRepo();

    const lockRecords = await acquireProcurementResourceLocks({
      commandIdempotencyRepo: harness.repo,
      resourceType: 'receipt',
      resourceIds: ['receipt-1'],
      timestamp: 1710000000000,
      commandId: 'cmd-2',
      uuid: () => 'lock-row-2',
    });

    await releaseProcurementResourceLocks({
      commandIdempotencyRepo: harness.repo,
      lockRecords,
    });

    expect(harness.calls.insertRecords).toEqual([
      expect.objectContaining({
        command_type: 'purchase_receipt_reversal_lock',
        scope_key: 'receipt-1',
        command_id: 'cmd-2:receipt-lock:1',
      }),
    ]);
    expect(harness.calls.deletedCommandIds).toEqual(['cmd-2:receipt-lock:1']);
  });

  it('releases already acquired locks when a later resource lock collides', async () => {
    const harness = createCommandIdempotencyRepo({
      insertResults: [{ meta: { changes: 1 } }, { meta: { changes: 0 } }],
    });

    await expect(
      acquireProcurementResourceLocks({
        commandIdempotencyRepo: harness.repo,
        resourceType: 'purchase_order_item',
        resourceIds: ['poi-1', 'poi-2'],
        timestamp: 1710000000000,
        commandId: 'cmd-3',
        uuid: () => 'lock-row-3',
      })
    ).rejects.toThrow(/刷新后重试/);

    expect(harness.calls.deletedCommandIds).toEqual(['cmd-3:purchase_order_item-lock:1']);
  });

  it('acquires locks strictly in global hierarchy order (purchase_order -> purchase_order_item -> pre_order) and uses buildReleaseResourceLockStatement when available', async () => {
    const releasedResourceLockIds = [];
    const harness = createCommandIdempotencyRepo();
    harness.repo.buildReleaseResourceLockStatement = vi.fn((commandId) => ({
      run: vi.fn(async () => {
        releasedResourceLockIds.push(commandId);
        return { meta: { changes: 1 } };
      }),
    }));

    const lockRecords = await acquireProcurementLockHierarchy({
      commandIdempotencyRepo: harness.repo,
      locks: [
        { resourceType: 'pre_order', resourceIds: ['ord-2', 'ord-1'] },
        { resourceType: 'purchase_order_item', resourceIds: ['poi-2', 'poi-1'] },
        { resourceType: 'purchase_order', resourceIds: ['po-1'] },
      ],
      timestamp: 1710000000000,
      commandId: 'cmd-h1',
      uuid: () => 'lock-h',
    });

    expect(harness.calls.insertRecords.map((r) => `${r.command_type}:${r.scope_key}`)).toEqual([
      'purchase_order_lock:po-1',
      'purchase_receipt_item_lock:poi-1',
      'purchase_receipt_item_lock:poi-2',
      'purchase_pre_order_lock:ord-1',
      'purchase_pre_order_lock:ord-2',
    ]);

    await releaseProcurementResourceLocks({
      commandIdempotencyRepo: harness.repo,
      lockRecords,
    });
    expect(releasedResourceLockIds).toHaveLength(5);
    expect(harness.calls.deletedCommandIds).toEqual([]);
  });

  it('withPurchaseOrderLock always releases locks on failure and skips redundant release when committed in batch', async () => {
    const harnessFail = createCommandIdempotencyRepo();
    await expect(
      withPurchaseOrderLock({
        commandIdempotencyRepo: harnessFail.repo,
        poId: 'po-1',
        commandId: 'cmd-fail',
        fn: async () => {
          throw new Error('boom');
        },
      })
    ).rejects.toThrow('boom');
    expect(harnessFail.calls.deletedCommandIds).toEqual(['cmd-fail:purchase_order-lock:1']);

    const harnessBatch = createCommandIdempotencyRepo();
    const res = await withPurchaseOrderLock({
      commandIdempotencyRepo: harnessBatch.repo,
      poId: 'po-1',
      commandId: 'cmd-ok',
      fn: async ({ lockReleaseStatements, markReleasedInBatch }) => {
        expect(lockReleaseStatements).toHaveLength(1);
        markReleasedInBatch();
        return 'ok';
      },
    });
    expect(res).toBe('ok');
    expect(harnessBatch.calls.deletedCommandIds).toEqual([]);
  });
});
