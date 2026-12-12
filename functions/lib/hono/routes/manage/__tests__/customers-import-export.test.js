import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  scheduleAuditEvent: vi.fn(),
  scheduleCacheInvalidation: vi.fn(),
  customerList: vi.fn(),
  customerFindByIds: vi.fn(),
  customerGetBatchRfmSegments: vi.fn(),
}));

vi.mock('../../../middleware/auth.js', () => ({
  requirePermission: () => async (_c, next) => next(),
}));

vi.mock('../../../middleware/cache.js', () => ({
  withCache: () => async (_c, next) => next(),
}));

vi.mock('../../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../../_shared/audit-helpers.js');
  return {
    ...actual,
    scheduleAuditEvent: mocks.scheduleAuditEvent,
  };
});

vi.mock('../../../_shared/route-helpers.js', async () => {
  const actual = await vi.importActual('../../../_shared/route-helpers.js');
  return {
    ...actual,
    scheduleCacheInvalidation: mocks.scheduleCacheInvalidation,
  };
});

vi.mock('../../../../../repositories/CustomerRepository.js', async () => {
  const actual = await vi.importActual('../../../../../repositories/CustomerRepository.js');
  return {
    CustomerRepository: vi.fn((db) => {
      const realRepo = new actual.CustomerRepository(db);
      return {
        list: mocks.customerList,
        findByIds: mocks.customerFindByIds,
        getBatchRfmSegments: mocks.customerGetBatchRfmSegments,
        addTagBatch: (...args) => realRepo.addTagBatch(...args),
      };
    }),
  };
});

import customersApp from '../customers.js';

function createApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.use('/api/manage/customers/*', async (c, next) => {
    c.set('user', { id: 'admin-1', name: 'Admin', role: 'admin' });
    await next();
  });
  app.route('/api/manage/customers', customersApp);
  return app;
}

describe('manage customers export pagination & import deduplication', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.customerGetBatchRfmSegments.mockResolvedValue(new Map());
  });

  it('exports all > 100 customers across multiple pages without silent truncation at 100 (CSV)', async () => {
    const allRecords = Array.from({ length: 230 }, (_, index) => ({
      id: `cust-${index + 1}`,
      name: `客户${index + 1}`,
      phone: `1380000${String(index + 1).padStart(4, '0')}`,
      company: `公司${index + 1}`,
      email: `c${index + 1}@example.com`,
      address: '',
      tags: ['vip'],
      remark: '',
    }));

    // 模拟 CustomerRepository.list 的 maxLimit = 100 真实行为
    mocks.customerList.mockImplementation(async ({ page = 1, limit = 20 }) => {
      const safeLimit = Math.min(limit, 100);
      const start = (page - 1) * safeLimit;
      const results = allRecords.slice(start, start + safeLimit);
      return {
        results,
        total: allRecords.length,
        pages: Math.ceil(allRecords.length / safeLimit),
      };
    });

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/customers/export?format=csv',
      { method: 'GET' },
      { DB: {} }
    );

    expect(res.status).toBe(200);
    expect(mocks.customerList).toHaveBeenCalledTimes(3);
    expect(mocks.customerList.mock.calls.map(([arg]) => [arg.page, arg.limit])).toEqual([
      [1, 100],
      [2, 100],
      [3, 100],
    ]);

    const csvText = await res.text();
    const lines = csvText.replace(/^\uFEFF/, '').split('\n');
    // 1 行表头 + 230 行客户数据
    expect(lines).toHaveLength(231);
    expect(lines[230]).toContain('客户230');
  });

  it('exports > 100 customers as XLSX using write-excel-file without truncation', async () => {
    const allRecords = Array.from({ length: 125 }, (_, index) => ({
      id: `cust-${index + 1}`,
      name: `XlsxCustomer-${index + 1}`,
      phone: `1390000${String(index + 1).padStart(4, '0')}`,
      company: `Co-${index + 1}`,
      email: '',
      address: '',
      tags: [],
      remark: '',
    }));

    mocks.customerList.mockImplementation(async ({ page = 1, limit = 20 }) => {
      const safeLimit = Math.min(limit, 100);
      const start = (page - 1) * safeLimit;
      return {
        results: allRecords.slice(start, start + safeLimit),
        total: allRecords.length,
        pages: Math.ceil(allRecords.length / safeLimit),
      };
    });

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/customers/export?format=xlsx',
      { method: 'GET' },
      { DB: {} }
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    expect(mocks.customerList).toHaveBeenCalledTimes(2);
    const buffer = await res.arrayBuffer();
    // ZIP/XLSX 文件头 "PK"
    const header = new Uint8Array(buffer.slice(0, 2));
    expect(Array.from(header)).toEqual([0x50, 0x4b]);
  });

  it('deduplicates intra-batch duplicate phones and (name, company) pairs during import confirm', async () => {
    const insertedParams = [];
    const db = {
      prepare: vi.fn((sql) => {
        const stmt = {
          sql,
          params: [],
          bind: vi.fn((...params) => {
            stmt.params = params;
            return stmt;
          }),
          all: vi.fn(async () => {
            if (sql.includes('SELECT phone FROM customers')) {
              return { results: [{ phone: '13800009999' }] };
            }
            if (sql.includes('SELECT name, company FROM customers')) {
              return { results: [{ name: '库内已有', company: '老公司' }] };
            }
            return { results: [] };
          }),
        };
        return stmt;
      }),
      batch: vi.fn(async (statements = []) => {
        for (const stmt of statements) {
          insertedParams.push(stmt.params);
        }
        return statements.map(() => ({ success: true, meta: { changes: 1 } }));
      }),
    };

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/customers/import/confirm',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rows: [
            { name: '张三', phone: '13800001111', company: '甲公司' },
            // 同批重复手机号（含首尾空格）
            { name: '张三重复手机', phone: ' 13800001111 ', company: '乙公司' },
            // 同批重复 (name, company)（无手机号）
            { name: '李四', phone: '', company: '丙公司' },
            { name: ' 李四 ', phone: '', company: ' 丙公司 ' },
            // 命中库内既有手机号
            { name: '王五', phone: '13800009999', company: '丁公司' },
            // 命中库内既有 (name, company)
            { name: '库内已有', phone: '', company: '老公司' },
            // 正常新客户
            { name: '赵六', phone: '13800002222', company: '戊公司' },
          ],
        }),
      },
      { DB: db }
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ imported: 3, skipped: 4, total: 7 });
    expect(insertedParams.map((params) => params[1])).toEqual(['张三', '李四', '赵六']);
  });

  it('chunks import duplicate lookup pairs at <= 45 (<= 90 bind params) and phones at <= 90', async () => {
    const phoneBindLengths = [];
    const pairBindLengths = [];
    const db = {
      prepare: vi.fn((sql) => {
        const stmt = {
          sql,
          params: [],
          bind: vi.fn((...params) => {
            stmt.params = params;
            if (sql.includes('SELECT phone FROM customers')) {
              phoneBindLengths.push(params.length);
            } else if (sql.includes('SELECT name, company FROM customers')) {
              pairBindLengths.push(params.length);
            }
            return stmt;
          }),
          all: vi.fn(async () => ({ results: [] })),
        };
        return stmt;
      }),
      batch: vi.fn(async (statements = []) =>
        statements.map(() => ({ success: true, meta: { changes: 1 } }))
      ),
    };

    const rows = Array.from({ length: 105 }, (_, index) => ({
      name: `客户-${index + 1}`,
      phone: `1370000${String(index + 1).padStart(4, '0')}`,
      company: `公司-${index + 1}`,
    }));

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/customers/import/confirm',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows }),
      },
      { DB: db }
    );

    expect(res.status).toBe(200);
    expect(phoneBindLengths).toEqual([90, 15]);
    // 105 对 (name, company) -> 按 45 对分块 => [90, 90, 30] 参数，严格 <= 90 < D1 100 上限
    expect(pairBindLengths).toEqual([90, 90, 30]);
    expect(Math.max(...pairBindLengths)).toBeLessThanOrEqual(90);
  });

  it('chunks POST /batch/tags updates into <= 100 D1 batch statements', async () => {
    const ids = Array.from({ length: 150 }, (_, index) => `cust-${index + 1}`);

    const db = {
      prepare: vi.fn((sql) => {
        const stmt = {
          sql,
          params: [],
          bind: vi.fn((...params) => {
            stmt.params = params;
            return stmt;
          }),
          all: vi.fn(async () => {
            if (sql.includes('SELECT id FROM customers WHERE id IN')) {
              return { results: stmt.params.map((id) => ({ id })) };
            }
            return { results: [] };
          }),
        };
        return stmt;
      }),
      batch: vi.fn(async (statements = []) =>
        statements.map(() => ({ success: true, meta: { changes: 1 } }))
      ),
    };

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/customers/batch/tags',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids, tag: 'VIP' }),
      },
      { DB: db }
    );

    expect(res.status).toBe(200);
    // 150 客户 × 2 语句（INSERT OR IGNORE customer_tags + 同步 customers.tags）= 300 语句 -> 3 批各 100 语句
    expect(db.batch).toHaveBeenCalledTimes(3);
    expect(db.batch.mock.calls.map(([batch]) => batch.length)).toEqual([100, 100, 100]);
    const body = await res.json();
    expect(body.data).toEqual({ count: 150 });
  });
});
