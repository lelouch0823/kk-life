import { describe, expect, it, vi } from 'vitest';
import { ProductProjectionRepository } from '../ProductProjectionRepository.js';

function createStatement(sql, results = []) {
  const statement = {
    sql,
    params: [],
    bind: vi.fn((...params) => {
      statement.params = params;
      return statement;
    }),
    all: vi.fn(async () => ({ results })),
    first: vi.fn(async () => results[0] || null),
  };
  return statement;
}

describe('ProductProjectionRepository atomicity and D1 chunking', () => {
  it('rebuilds full product_projection atomically in one db.batch([DELETE, INSERT])', async () => {
    const db = {
      exec: vi.fn(),
      prepare: vi.fn((sql) => createStatement(sql)),
      batch: vi.fn(async (statements = []) => statements.map(() => ({ success: true }))),
    };
    const repo = new ProductProjectionRepository(db);

    await repo.refreshAll();

    expect(db.exec).not.toHaveBeenCalled();
    expect(db.batch).toHaveBeenCalledTimes(1);
    const statements = db.batch.mock.calls[0][0];
    expect(statements).toHaveLength(2);
    expect(statements[0].sql).toContain('DELETE FROM product_projection');
    expect(statements[1].sql).toContain('INSERT INTO product_projection');
  });

  it('chunks refreshByProductIds and refreshByVariantIds at <= 90 ids per query', async () => {
    const selectBindLengths = [];
    const db = {
      prepare: vi.fn((sql) => {
        const stmt = createStatement(sql);
        const origBind = stmt.bind;
        stmt.bind = vi.fn((...params) => {
          if (sql.includes('SELECT DISTINCT product_id')) {
            selectBindLengths.push(params.length);
            stmt.all.mockResolvedValue({
              results: params.map((id) => ({ product_id: `prod-of-${id}` })),
            });
          }
          return origBind(...params);
        });
        return stmt;
      }),
      batch: vi.fn(async (statements = []) => statements.map(() => ({ success: true }))),
    };

    const repo = new ProductProjectionRepository(db);
    const variantIds = Array.from({ length: 105 }, (_, index) => `var-${index + 1}`);

    await repo.refreshByVariantIds(variantIds);

    expect(selectBindLengths).toEqual([90, 15]);
    expect(db.batch).toHaveBeenCalledTimes(2);
    expect(db.batch.mock.calls.map(([stmts]) => stmts[0].params.length)).toEqual([90, 15]);
    expect(db.batch.mock.calls.map(([stmts]) => stmts[1].params.length)).toEqual([90, 15]);
  });

  it('computes is_boutique_vm and recommended_weight accurately across category hierarchy', async () => {
    const {
      buildCategoryLookupContext,
      computeProductSalesFacets,
    } = await import('../ProductProjectionRepository.js');

    const ctx = buildCategoryLookupContext([
      { id: 'cat_tableware', name: '餐具与茶具', parent_id: null },
      { id: 'cat_deep_plate', name: '深盘与汤盘', parent_id: 'cat_tableware' },
      { id: 'cat_homedecor', name: '家居陈设', parent_id: null },
      { id: 'cat_stationery', name: '文具与书刊', parent_id: null },
      { id: 'cat_boutique_vm', name: '专柜道具与VM', parent_id: null },
      { id: 'cat_vm_child', name: '陈列亚克力架', parent_id: 'cat_boutique_vm' },
    ]);

    expect(computeProductSalesFacets({ primaryCategory: '深盘与汤盘', categoryIds: [] }, ctx)).toEqual({
      isBoutiqueVm: 0,
      recommendedWeight: 100,
    });
    expect(computeProductSalesFacets({ primaryCategory: '家居陈设', categoryIds: [] }, ctx)).toEqual({
      isBoutiqueVm: 0,
      recommendedWeight: 80,
    });
    expect(computeProductSalesFacets({ primaryCategory: '杂志与书刊', categoryIds: [] }, ctx)).toEqual({
      isBoutiqueVm: 0,
      recommendedWeight: 10,
    });
    expect(computeProductSalesFacets({ primaryCategory: '陈列亚克力架', categoryIds: [] }, ctx)).toEqual({
      isBoutiqueVm: 1,
      recommendedWeight: 30,
    });
    expect(
      computeProductSalesFacets({ primaryCategory: '深盘与汤盘', categoryIds: ['cat_vm_child'] }, ctx)
    ).toEqual({
      isBoutiqueVm: 1,
      recommendedWeight: 100,
    });
  });
});
