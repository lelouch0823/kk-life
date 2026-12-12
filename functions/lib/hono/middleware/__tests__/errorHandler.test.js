import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  recordAuditEvent: vi.fn(async () => {}),
}));

vi.mock('../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../_shared/audit-helpers.js');
  return {
    ...actual,
    recordAuditEvent: mocks.recordAuditEvent,
  };
});

import { errorHandler } from '../errorHandler.js';

describe('errorHandler audit coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('records failed audit events for high-risk export GET paths', async () => {
    const app = new Hono();
    app.onError(errorHandler);
    app.get('/api/manage/audit-logs/export', () => {
      throw new Error('export failed');
    });

    const response = await app.request(
      'http://localhost/api/manage/audit-logs/export',
      {},
      { DB: {} }
    );

    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error).toBe('Internal Server Error');
    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        result: 'failed',
        action: 'audit-logs.get.failed',
        metadata: expect.objectContaining({
          path: '/api/manage/audit-logs/export',
          method: 'GET',
          error_name: 'Error',
          error_detail: 'export failed',
        }),
      })
    );
  });

  it('maps Cloudflare D1 quota exceeded errors to 503 D1_QUOTA_EXCEEDED with actionable copy', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = new Hono();
    app.onError(errorHandler);
    app.patch('/api/manage/salespersons/:id', () => {
      throw new Error(
        "D1_ERROR: Your account has exceeded D1's free tier daily row write limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue."
      );
    });

    const response = await app.request(
      'http://localhost/api/manage/salespersons/sp-1',
      { method: 'PATCH' },
      { DB: {} }
    );

    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toEqual(
      expect.objectContaining({
        success: false,
        code: 'D1_QUOTA_EXCEEDED',
      })
    );
    expect(body.error).toContain('00:00 UTC');
    expect(body.error).not.toContain('D1_ERROR');
    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        result: 'failed',
        severity: 'critical',
        metadata: expect.objectContaining({
          error_code: 'D1_QUOTA_EXCEEDED',
          status: 503,
          error_detail: expect.stringContaining('daily row write limit'),
        }),
      })
    );
    errorSpy.mockRestore();
  });
});
