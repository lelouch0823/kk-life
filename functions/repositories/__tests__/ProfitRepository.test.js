import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('../../lib/db/query.js', () => ({
  query: (...args) => mocks.query(...args),
  queryFirst: vi.fn(async () => ({})),
}));

import { ProfitRepository } from '../ProfitRepository.js';

describe('ProfitRepository purchase-order item joins', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.query.mockResolvedValue({ results: [] });
  });

  it('splits deduplicated poi_by_line and poi_legacy CTEs to prevent 1:N JOIN fanout', async () => {
    const repo = new ProfitRepository({});

    await repo.findOrderLinesForProfit('order-1');

    const [, sql, params, options] = mocks.query.mock.calls[0];
    expect(params).toEqual(['order-1']);
    expect(options).toEqual({ label: 'profit.order.lines' });
    expect(sql).toContain('poi_by_line AS (');
    expect(sql).toContain('GROUP BY poi_raw.order_line_id');
    expect(sql).toContain('poi_legacy AS (');
    expect(sql).toContain("GROUP BY poi_raw.pre_order_id, poi_raw.product_id, COALESCE(poi_raw.variant_id, '')");
    expect(sql).toContain('LEFT JOIN poi_by_line pbl ON pbl.order_line_id = ol.id');
    expect(sql).toContain('LEFT JOIN poi_legacy pl ON pbl.order_line_id IS NULL');
    expect(sql).toContain('order_returns');
  });

  it('uses the same deduplicated CTEs for summary, product, and trend profit queries', async () => {
    const repo = new ProfitRepository({});

    await repo.findOrderLinesForProfitSummary();
    await repo.findOrderLinesForProfitByProduct();
    await repo.findOrderLinesForProfitTrend(1000);

    for (const call of mocks.query.mock.calls) {
      const sql = call[1];
      expect(sql).toContain('poi_by_line AS (');
      expect(sql).toContain('poi_legacy AS (');
      expect(sql).toContain('LEFT JOIN poi_by_line pbl ON pbl.order_line_id = ol.id');
      expect(sql).toContain('LIMIT ?');
    }
  });

  it('enforces default and max hard LIMIT caps on cross-order profit queries', async () => {
    const repo = new ProfitRepository({});

    await repo.findOrderLinesForProfit('order-1');
    await repo.findOrderLinesForProfitSummary();
    await repo.findOrderLinesForProfitSummary({ limit: 999999 });
    await repo.findOrderLinesForProfitByProduct({ limit: 250 });
    await repo.findOrderLinesForProfitTrend(1000, { limit: 120000 });

    // 单订单查询保持 params 不变并带硬上限
    expect(mocks.query.mock.calls[0][1]).toContain('LIMIT 5000');
    expect(mocks.query.mock.calls[0][2]).toEqual(['order-1']);

    // 跨订单统计查询默认上限 10000、硬顶 50000
    expect(mocks.query.mock.calls[1][2]).toEqual([10000]);
    expect(mocks.query.mock.calls[2][2]).toEqual([50000]);
    expect(mocks.query.mock.calls[3][2]).toEqual([250]);
    expect(mocks.query.mock.calls[4][2]).toEqual([1000, 50000]);
  });

  it('excludes draft and cancelled purchase orders from cost aggregation SQL (H-10)', async () => {
    const repo = new ProfitRepository({});
    await repo.findOrderLinesForProfit('order-1');
    const [, sql] = mocks.query.mock.calls[0];
    expect(sql).toContain('INNER JOIN purchase_orders po ON po.id = poi_raw.po_id');
    expect(sql).toContain("po.status NOT IN ('draft', 'cancelled')");
    expect(sql).toContain('poi_by_line');
    expect(sql).toContain('poi_legacy');
  });
});
