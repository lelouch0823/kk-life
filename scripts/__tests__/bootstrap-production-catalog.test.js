import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isRemoteTargetNonEmpty,
  packGroups,
  resolvePlanPath,
} from '../upstream-import/bootstrap-production-catalog.mjs';

describe('bootstrap-production-catalog hardening', () => {
  it('removes hardcoded local absolute DEFAULT_PLAN_PATH and requires --plan or BOOTSTRAP_PLAN_PATH', () => {
    const source = fs.readFileSync(
      path.resolve(process.cwd(), 'scripts/upstream-import/bootstrap-production-catalog.mjs'),
      'utf8'
    );
    expect(source).not.toContain('/Users/bjw/');
    expect(source).not.toContain('DEFAULT_PLAN_PATH');

    expect(() => resolvePlanPath('', {})).toThrow(/BOOTSTRAP_PLAN_PATH/);
    expect(resolvePlanPath('/tmp/explicit-plan.json', {})).toBe(
      path.resolve('/tmp/explicit-plan.json')
    );
    expect(resolvePlanPath('', { BOOTSTRAP_PLAN_PATH: '/tmp/env-plan.json' })).toBe(
      path.resolve('/tmp/env-plan.json')
    );
  });

  it('splits single-product groups exceeding 80 statements into <= 80 chunks preserving order, cost, and product count', () => {
    const oversizedStatements = Array.from({ length: 195 }, (_, idx) => `INSERT INTO t VALUES (${idx});`);
    const groups = [
      { kind: 'global', statements: ['INSERT INTO categories VALUES (1);'], cost: 2 },
      { kind: 'product', productId: 'p-huge', statements: oversizedStatements, cost: 390 },
      { kind: 'product', productId: 'p-small', statements: ['INSERT INTO products VALUES (2);', 'INSERT INTO product_variants VALUES (2);'], cost: 4 },
    ];

    const chunks = packGroups(groups, 80);

    // 1 global (1 stmt) + p-huge split into [80, 80, 35] + p-small (2 stmts) = 5 chunks
    expect(chunks.map((c) => c.statements.length)).toEqual([1, 80, 80, 35, 2]);
    expect(Math.max(...chunks.map((c) => c.statements.length))).toBeLessThanOrEqual(80);

    // 语句顺序完全保留
    const flattened = chunks.flatMap((c) => c.statements);
    expect(flattened).toEqual([
      'INSERT INTO categories VALUES (1);',
      ...oversizedStatements,
      'INSERT INTO products VALUES (2);',
      'INSERT INTO product_variants VALUES (2);',
    ]);

    // 商品数与总估算成本守恒
    expect(chunks.reduce((sum, c) => sum + c.products, 0)).toBe(2);
    expect(Math.round(chunks.reduce((sum, c) => sum + c.cost, 0))).toBe(396);
  });

  it('treats remote target as non-empty when categories > 0 even if products and files are 0', () => {
    expect(isRemoteTargetNonEmpty({ products: 0, files: 0, categories: 0 })).toBe(false);
    expect(isRemoteTargetNonEmpty({ products: 1, files: 0, categories: 0 })).toBe(true);
    expect(isRemoteTargetNonEmpty({ products: 0, files: 1, categories: 0 })).toBe(true);
    expect(isRemoteTargetNonEmpty({ products: 0, files: 0, categories: 41 })).toBe(true);
  });
});
