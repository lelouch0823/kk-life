import { describe, expect, it, vi } from 'vitest';
import { AIReportService } from '../AIReportService.js';

function createTelemetryDbMock() {
  const runs = [];
  const makeStmt = (sql) => {
    let params = [];
    const stmt = {
      sql,
      bind(...args) {
        params = args;
        return stmt;
      },
      async run() {
        runs.push({ sql, params });
        return { success: true };
      },
    };
    return stmt;
  };
  return {
    runs,
    prepare: vi.fn((sql) => makeStmt(sql)),
    batch: vi.fn(async (stmts) => {
      for (const s of stmts) {
        await s.run();
      }
      return [];
    }),
  };
}

function createBaseRepos() {
  return {
    orderStatsRepo: {
      getAdminStats: vi.fn(async () => ({ today: 3, week: 12, month: 45, pending: 2 })),
      getRecentPending: vi.fn(async () => [
        {
          id: 'ord-1',
          order_no: 'ORD-001',
          summary_name: '<script>alert("xss")</script>Runner',
          salesperson_name: 'Alice',
          status: 'pending',
        },
      ]),
    },
    systemStatsRepo: {
      getCustomerStats: vi.fn(async () => ({ total: 80, newThisWeek: 5 })),
      getSpaceStats: vi.fn(async () => ({ total: 12, totalViews: 320, totalDownloads: 44 })),
      getSalespersonStats: vi.fn(async () => ({
        total: 4,
        topSalespersons: [{ name: 'Alice', store: '深圳店', orderCount: 18 }],
      })),
      getFileStats: vi.fn(async () => ({
        total: 200,
        totalSize: 1024 * 1024 * 50,
        byType: [{ type: 'image/png', count: 140 }],
      })),
    },
  };
}

describe('AIReportService security, RBAC, static SVG HTML, and telemetry', () => {
  it('omits pending orders when authorized global caller lacks orders:manage permission', async () => {
    const db = createTelemetryDbMock();
    const repos = createBaseRepos();
    const callAIAuto = vi.fn(async () => ({
      model: 'model-a',
      content: JSON.stringify({
        summary: '整体运行稳定',
        highlights: ['近30日订单达到45单'],
        risks: [],
        recommendations: ['持续关注客户复购'],
      }),
    }));

    const service = new AIReportService(db, {
      ...repos,
      evaluatePermission: vi.fn(async ({ permission }) => permission === 'stats:read'),
      callAIAuto,
    });

    const html = await service.generateReport(
      { AI_API_URL: 'https://api.example.com/v1', AI_API_KEY: 'sk-1', AI_MODELS: 'model-a' },
      { user: { id: 'manager-stats-only', role: 'manager' } }
    );

    expect(repos.orderStatsRepo.getRecentPending).not.toHaveBeenCalled();
    expect(html).not.toContain('待处理订单明细');
    expect(html).not.toContain('ORD-001');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('chart.js');
    expect(html).not.toContain('<canvas');
    expect(html).toContain('<svg');
  });

  it('rejects null, viewer, and store_manager callers at service layer (Fail-Closed)', async () => {
    const db = createTelemetryDbMock();
    const repos = createBaseRepos();
    const callAIAuto = vi.fn();

    const service = new AIReportService(db, {
      ...repos,
      evaluatePermission: vi.fn(async () => true),
      callAIAuto,
    });

    const runtimeEnv = {
      AI_API_URL: 'https://api.example.com/v1',
      AI_API_KEY: 'sk-1',
      AI_MODELS: 'model-a',
    };

    await expect(service.generateReport(runtimeEnv, { user: null })).rejects.toMatchObject({
      statusCode: 403,
    });
    await expect(
      service.generateReport(runtimeEnv, { user: { id: 'viewer-1', role: 'viewer' } })
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      service.generateReport(runtimeEnv, {
        user: {
          id: 'sm-1',
          role: 'store_manager',
          assignments: [{ role: 'store_manager', scopeType: 'store', scopeId: 'store-1' }],
        },
      })
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(callAIAuto).not.toHaveBeenCalled();
  });

  it('includes escaped pending orders for authorized users and strips/escapes script injection', async () => {
    const db = createTelemetryDbMock();
    const repos = createBaseRepos();
    const controller = new AbortController();
    let capturedSignal = null;

    const callAIAuto = vi.fn(async ({ env }) => {
      capturedSignal = env?.AI_REQUEST_SIGNAL;
      return {
        model: 'model-a',
        content: JSON.stringify({
          summary: '报告摘要 <script>alert(1)</script> 正常内容',
          highlights: ['<img src=x onerror=alert(2)> 高增长'],
          risks: ['存在待处理订单'],
          recommendations: ['优先履约'],
        }),
      };
    });

    const service = new AIReportService(db, {
      ...repos,
      evaluatePermission: vi.fn(
        async ({ permission }) => permission === 'stats:read' || permission === 'orders:manage'
      ),
      callAIAuto,
    });

    const html = await service.generateReport(
      { AI_API_URL: 'https://api.example.com/v1', AI_API_KEY: 'sk-1', AI_MODELS: 'model-a' },
      {
        user: { id: 'manager-1', role: 'manager' },
        c: { req: { raw: { signal: controller.signal } } },
        quotaDecision: { reason: 'allowed' },
      }
    );

    expect(repos.orderStatsRepo.getRecentPending).toHaveBeenCalledWith(5);
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(html).toContain('待处理订单明细');
    expect(html).toContain('ORD-001');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;Runner');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onerror=');
    expect(html).toContain('<svg');

    const traceRun = db.runs.find((r) => r.sql.includes('INSERT INTO ai_request_traces'));
    const spanRuns = db.runs.filter((r) => r.sql.includes('INSERT INTO ai_request_spans'));
    const usageRun = db.runs.find((r) => r.sql.includes('INSERT INTO ai_request_usage_daily'));
    expect(traceRun).toBeDefined();
    expect(spanRuns.length).toBeGreaterThanOrEqual(2);
    expect(usageRun).toBeDefined();
    // 确认 trace 与 spans 的 request_id 100% 关联
    expect(spanRuns.every((s) => s.params[1] === traceRun.params[0])).toBe(true);
  });
});
