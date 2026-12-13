import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();

function readSource(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

function countOccurrences(source, pattern) {
  return (source.match(pattern) || []).length;
}

describe('procurement architecture guards', () => {
  it('routes procurement command locking through the shared global lock-hierarchy helper', () => {
    const receiptSource = readSource('functions/services/OrderProcurementDomainService.js');
    const reversalSource = readSource(
      'functions/services/OrderProcurementReceiptReversalService.js'
    );
    const shortageSource = readSource('functions/services/PurchaseOrderShortageClosureService.js');
    const poServiceSource = readSource('functions/services/PurchaseOrderService.js');

    for (const source of [receiptSource, reversalSource, shortageSource]) {
      expect(source).toContain("from './order-procurement-resource-locks.js'");
      expect(source).toContain('acquireProcurementLockHierarchy({');
    }
    expect(receiptSource).not.toContain('purchase_receipt_item_lock');
    expect(reversalSource).not.toContain('purchase_receipt_reversal_lock');
    expect(poServiceSource).toContain('withPurchaseOrderLock');
  });

  it('refreshes demand projections through the shared refresh service instead of direct repo writes', () => {
    const fulfillmentSource = readSource('functions/services/OrderLineFulfillmentService/index.js');
    const receiptSource = readSource('functions/services/OrderProcurementDomainService.js');
    const reversalSource = readSource(
      'functions/services/OrderProcurementReceiptReversalService.js'
    );
    const shortageSource = readSource('functions/services/PurchaseOrderShortageClosureService.js');

    for (const source of [fulfillmentSource, receiptSource, reversalSource, shortageSource]) {
      expect(source).toContain('VariantDemandProjectionRefreshService');
      expect(source).toContain('refreshByVariantIds(');
      expect(source).not.toContain('VariantDemandProjectionRepository');
    }
  });

  it('enforces reversal success guards atomically via SQLite previous-write assertions without post-batch throws', () => {
    const reversalSource = readSource(
      'functions/services/OrderProcurementReceiptReversalService.js'
    );

    // 所有核心源事实写均紧跟 buildPreviousWriteAssertionStatement，在事务提交前由 SQLite 原子回滚，
    // 禁止在 executeAtomicBatch 返回后再基于 guardedStatementIndexes 抛错破坏已提交幂等记录
    expect(countOccurrences(reversalSource, /buildPreviousWriteAssertionStatement\(/g)).toBeGreaterThanOrEqual(6);
    expect(reversalSource).toContain('executeAtomicBatch(');
    expect(reversalSource).toContain('buildPurchaseOrderItemReceivedQtyStatement');
    expect(reversalSource).toContain('buildOrderLineProjectionStatement');
    expect(reversalSource).toContain('buildCompatibilityOrderProcurementStatusStatement');
    expect(reversalSource).not.toContain('guardedStatementIndexes');
    expect(reversalSource).not.toContain('notificationGuardResultIndexes');
    expect(reversalSource).not.toContain('cacheGuardResultIndexes');
  });
});
