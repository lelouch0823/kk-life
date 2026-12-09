import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { toNonNegativeInt, toNonNegativeNumber, toNumber } from '../../../../shared/utils/number.js';
import {
  isHighRiskOrderStatus,
  normalizeOrderStatus,
  canTransitionOrderStatus,
  hasForceStatusPermission,
} from '../../../../shared/utils/order-state-machine.js';
import {
  getSuggestedOrderQuantity,
  validateOrderQuantity,
  normalizeDecimal,
  normalizeNullableDecimal,
  normalizeReceiptQty,
} from '../../../../shared/utils/purchase-order-constraints.js';
import {
  toNonNegativeInt as projectionToNonNegativeInt,
  getPurchaseOrderOutstandingQty,
  projectPurchaseOrderItemStatus,
} from '../../../../shared/utils/purchase-order-projection.js';
import {
  buildVariantDisplayName,
  getVariantAvailabilityState,
  isVariantSelectable,
} from '../../../../shared/utils/variant-meta.js';

const ROOT = process.cwd();
const SHARED_DIR = path.join(ROOT, 'shared');

function walkFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      results.push(...walkFiles(fullPath));
    } else if (/\.(?:m?js|cjs|ts)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function extractImportSpecifiers(source) {
  const specifiers = [];
  const staticPattern = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  const dynamicPattern = /(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of source.matchAll(staticPattern)) {
    specifiers.push(match[1]);
  }
  for (const match of source.matchAll(dynamicPattern)) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

describe('shared/ layering purity audit', () => {
  it('forbids shared/ modules from importing functions/ or src/ or escaping shared/', () => {
    const files = walkFiles(SHARED_DIR);
    expect(files.length).toBeGreaterThanOrEqual(5);

    const offenders = [];
    for (const file of files) {
      const relFile = path.relative(ROOT, file);
      const source = fs.readFileSync(file, 'utf8');
      const specifiers = extractImportSpecifiers(source);
      for (const spec of specifiers) {
        if (spec.startsWith('@/') || spec.includes('/functions/') || spec.includes('/src/')) {
          offenders.push(`${relFile}: forbidden import "${spec}"`);
          continue;
        }
        if (spec.startsWith('.')) {
          const resolved = path.resolve(path.dirname(file), spec);
          const relToShared = path.relative(SHARED_DIR, resolved);
          if (relToShared.startsWith('..') || path.isAbsolute(relToShared)) {
            offenders.push(`${relFile}: import "${spec}" escapes shared/`);
          }
          if (file.endsWith('.js') && spec.endsWith('.ts')) {
            offenders.push(`${relFile}: .js module imports .ts specifier "${spec}"`);
          }
        }
      }
    }

    expect(offenders, `shared/ purity violations:\n${offenders.join('\n')}`).toEqual([]);
  });

  it('keeps pure ESM re-exports for backend compatibility wrappers', () => {
    const wrappers = [
      ['functions/api/utils/number.js', 'shared/utils/number.js'],
      ['functions/api/utils/order-state-machine.js', 'shared/utils/order-state-machine.js'],
      ['functions/services/purchase-order-constraints.js', 'shared/utils/purchase-order-constraints.js'],
      ['functions/services/purchase-order-projection.js', 'shared/utils/purchase-order-projection.js'],
      ['functions/lib/utils/variant-meta.js', 'shared/utils/variant-meta.js'],
    ];

    for (const [wrapperPath, targetSuffix] of wrappers) {
      const content = fs.readFileSync(path.join(ROOT, wrapperPath), 'utf8').trim();
      expect(content).toContain(targetSuffix);
    }
  });
});

describe('shared/utils unit coverage', () => {
  it('handles numeric conversions safely in shared/utils/number.js', () => {
    expect(toNumber('12.5')).toBe(12.5);
    expect(toNumber('bad', 7)).toBe(7);
    expect(toNonNegativeInt(-5)).toBe(0);
    expect(toNonNegativeInt(8.9)).toBe(8);
    expect(toNonNegativeNumber(-1, 3)).toBe(3);
    expect(toNonNegativeNumber('4.2')).toBe(4.2);
  });

  it('normalizes status before high-risk evaluation in shared/utils/order-state-machine.js', () => {
    expect(normalizeOrderStatus(' DELIVERED ')).toBe('fulfilled');
    expect(isHighRiskOrderStatus(' VOID ')).toBe(true);
    expect(isHighRiskOrderStatus('Fulfilled')).toBe(true);
    expect(isHighRiskOrderStatus('DELIVERED')).toBe(true);
    expect(isHighRiskOrderStatus('pending')).toBe(false);
    expect(canTransitionOrderStatus('PENDING', 'CONFIRMED')).toBe(true);
    expect(hasForceStatusPermission(['admin:full'])).toBe(true);
    expect(hasForceStatusPermission(['orders:manage'])).toBe(false);
  });

  it('validates purchase-order constraints and decimals in shared/utils/purchase-order-constraints.js', () => {
    expect(getSuggestedOrderQuantity(9, { moq: 5, orderStep: 3, packSize: 4 })).toBe(20);
    expect(validateOrderQuantity(20, { moq: 5, orderStep: 3, packSize: 4 }).valid).toBe(true);
    expect(normalizeDecimal('3.5')).toBe(3.5);
    expect(normalizeNullableDecimal('')).toBeNull();
    expect(normalizeNullableDecimal('12.25')).toBe(12.25);
    expect(normalizeReceiptQty(-3)).toBe(0);
    expect(normalizeReceiptQty('7.9')).toBe(7);
  });

  it('keeps purchase-order-projection and variant-meta exports intact', () => {
    expect(projectionToNonNegativeInt('9.7')).toBe(9);
    expect(getPurchaseOrderOutstandingQty({ quantity: 10, received_qty: 3, cancelled_qty: 2 })).toBe(5);
    expect(projectPurchaseOrderItemStatus({ quantity: 10, received_qty: 10, cancelled_qty: 0 })).toBe(
      'received'
    );
    expect(buildVariantDisplayName({ 颜色: '黑色', 尺码: '42' })).toBe('黑色 / 42');
    expect(getVariantAvailabilityState({ status: 'active', stock_quantity: 2, alert_threshold: 5 })).toBe(
      'low_stock'
    );
    expect(isVariantSelectable({ status: 'archived', stock_quantity: 10 })).toBe(false);
  });
});
