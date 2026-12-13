import { describe, expect, it, vi } from 'vitest';
import { createAITelemetryWriter } from '../telemetry-writer.js';

function createStatement(sql, runs) {
  const statement = {
    sql,
    params: [],
    bind: vi.fn((...params) => {
      statement.params = params;
      return statement;
    }),
    run: vi.fn(async () => {
      runs.push({ sql, params: statement.params });
      return { success: true };
    }),
  };
  return statement;
}

describe('ai telemetry writer', () => {
  it('writes request trace, spans and daily usage records to D1', async () => {
    const runs = [];
    const db = {
      prepare: vi.fn((sql) => createStatement(sql, runs)),
    };
    const writer = createAITelemetryWriter({ db });

    await writer.writeAll({
      trace: {
        requestId: 'req-1',
        traceId: 'trace-1',
        routeType: 'stream',
        finalStatus: 'completed',
      },
      spans: [
        { requestId: 'req-1', spanType: 'provider_call', status: 'completed' },
        { requestId: 'req-1', spanType: 'tool_round', status: 'completed' },
      ],
      usageDaily: { userId: 'u-1', usageDate: '2026-03-16', requestCount: 1, estimatedTokens: 120 },
    });

    expect(runs.some((entry) => entry.sql.includes('INSERT INTO ai_request_traces'))).toBe(true);
    expect(runs.some((entry) => entry.sql.includes('INSERT INTO ai_request_spans'))).toBe(true);
    expect(runs.some((entry) => entry.sql.includes('INSERT INTO ai_request_usage_daily'))).toBe(
      true
    );
  });

  it('batches trace + spans + usageDaily in chunks <= 100 and falls back to usageDaily if batch fails', async () => {
    const batchSizes = [];
    const usageRuns = [];
    let shouldFailBatch = false;
    const db = {
      prepare: vi.fn((sql) => {
        const stmt = {
          sql,
          params: [],
          bind: vi.fn((...params) => {
            stmt.params = params;
            return stmt;
          }),
          run: vi.fn(async () => {
            if (sql.includes('INSERT INTO ai_request_usage_daily')) {
              usageRuns.push(stmt.params);
            }
            return { success: true };
          }),
        };
        return stmt;
      }),
      batch: vi.fn(async (statements = []) => {
        batchSizes.push(statements.length);
        if (shouldFailBatch) {
          throw new Error('batch insert failed');
        }
        return statements.map(() => ({ success: true }));
      }),
    };

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const writer = createAITelemetryWriter({ db });
    const spans = Array.from({ length: 135 }, (_, index) => ({
      requestId: 'req-chunk',
      spanType: `step_${index}`,
      status: 'completed',
    }));

    // 正常单批合写：1 trace + 135 spans + 1 usageDaily = 137 -> [100, 37]
    await writer.writeAll({
      trace: { requestId: 'req-chunk', traceId: 'trace-chunk' },
      spans,
      usageDaily: { userId: 'u-2', usageDate: '2026-12-12', requestCount: 1, estimatedTokens: 256 },
    });

    expect(batchSizes).toEqual([100, 37]);
    expect(errorSpy).not.toHaveBeenCalled();

    // 批写失败时，兜底单独补写 usageDaily 确保用量统计不丢失
    shouldFailBatch = true;
    await writer.writeAll({
      trace: { requestId: 'req-fail', traceId: 'trace-fail' },
      spans: [{ requestId: 'req-fail', spanType: 'step_0', status: 'failed' }],
      usageDaily: { userId: 'u-3', usageDate: '2026-12-12', requestCount: 1, estimatedTokens: 128 },
    });

    expect(usageRuns).toEqual([['2026-12-12', 'u-3', 1, 128]]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });
});
