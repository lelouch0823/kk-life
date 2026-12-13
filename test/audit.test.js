import { describe, it, expect, vi } from 'vitest';
import {
  getRequestAuditContext,
  recordAuditEvent,
} from '../functions/lib/hono/_shared/audit-helpers.js';
import { app } from '../functions/lib/hono/app.js';
import { mockEnv } from './utils/mocks.js';
import { generateJWT } from '../functions/api/utils/auth.js';
import { errorHandler } from '../functions/lib/hono/middleware/errorHandler.js';
import { declareAuditRoute } from '../functions/lib/hono/_shared/audit-route-contract.js';

describe('Audit Log Utility', () => {
  it('getRequestAuditContext should extract user and IP correctly', () => {
    const mockContext = {
      get: (key) => {
        if (key === 'user') return { id: 'user_123', name: 'Alice', type: 'user', role: 'admin' };
        return null;
      },
      req: {
        header: (name) => {
          if (name === 'CF-Connecting-IP') return '1.2.3.4';
          return null;
        },
      },
    };

    const context = getRequestAuditContext(mockContext);
    expect(context.actor_id).toBe('user_123');
    expect(context.ip_address).toBe('1.2.3.4');
  });

  it('getRequestAuditContext should handle anonymous users and missing headers', () => {
    const mockContext = {
      get: () => null,
      req: {
        header: () => null,
      },
    };

    const context = getRequestAuditContext(mockContext);
    expect(context.actor_id).toBe('anonymous');
    expect(context.ip_address).toBe('unknown');
  });

  it('getRequestAuditContext should prefer trusted server context over forgeable headers', () => {
    const mockContext = {
      get: (key) => {
        if (key === 'user') {
          return { id: 'admin_1', type: 'admin', role: 'admin', name: 'Admin' };
        }
        return null;
      },
      req: {
        header: (name) => {
          if (name === 'CF-Connecting-IP') return '203.0.113.1';
          if (name === 'CF-Ray') return 'cf-ray-1';
          if (name === 'X-Source-App') return 'evil-client';
          if (name === 'X-Forwarded-For') return '1.1.1.1, 2.2.2.2';
          if (name === 'X-Request-Id') return 'forged-id';
          if (name === 'X-Trace-Id') return 'forged-trace';
          return null;
        },
      },
    };

    const context = getRequestAuditContext(mockContext);

    expect(context.source_app).toBe('admin-web');
    expect(context.ip_address).toBe('203.0.113.1');
    expect(context.request_id).toBe('cf-ray-1');
    expect(context.trace_id).toBe(null);
  });

  it('recordAuditEvent should prepare and write normalized unified audit fields', async () => {
    const bind = vi.fn().mockReturnValue({
      run: vi.fn().mockResolvedValue({ success: true }),
    });
    const mockDb = {
      prepare: vi.fn().mockReturnValue({ bind }),
    };

    await recordAuditEvent(mockDb, {
      actor_type: 'admin',
      actor_id: 'op_user',
      actor_name: 'Operator',
      action: 'order.update',
      domain: 'orders',
      result: 'success',
      severity: 'high',
      target_type: 'order',
      target_id: 'order_123',
      changes_json: { before: { status: 'pending' }, after: { status: 'done' } },
      metadata_json: { key: 'value' },
      ip_address: '127.0.0.1',
    });

    expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO audit_logs'));
    expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining('actor_type'));
    expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining('domain'));
    expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining('changes_json'));
  });
});

describe('Audit Logs API (Hono Route)', () => {
  it('GET /api/manage/audit-logs should accept valid admin token', async () => {
    const token = await generateJWT(
      { id: 'admin1', name: 'Admin', type: 'admin', permissions: ['admin:full'] },
      mockEnv
    );
    const executionCtx = { waitUntil: vi.fn() };
    const res = await app.request(
      '/api/manage/audit-logs',
      {
        headers: { Authorization: `Bearer ${token}` },
      },
      mockEnv,
      executionCtx
    );

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
  });

  it('GET /api/manage/audit-logs should reject non-admin users', async () => {
    const token = await generateJWT(
      { id: 'user1', name: 'User', type: 'user', permissions: ['read'] },
      mockEnv
    );
    const executionCtx = { waitUntil: vi.fn() };
    const res = await app.request(
      '/api/manage/audit-logs',
      {
        headers: { Authorization: `Bearer ${token}` },
      },
      mockEnv,
      executionCtx
    );

    expect(res.status).toBe(403); // Forbidden due to missing admin:full
  });
});

describe('Audit failure recording', () => {
  it('records failed write operations in the global error handler', async () => {
    const bind = vi.fn().mockReturnValue({
      run: vi.fn().mockResolvedValue({ success: true }),
    });
    const prepare = vi.fn().mockReturnValue({ bind });
    const c = {
      env: { DB: { prepare } },
      req: {
        method: 'POST',
        path: '/api/manage/orders/order-1/status',
        header: vi.fn(() => null),
      },
      get: vi.fn((key) => {
        if (key === 'user') {
          return { id: 'u-1', type: 'admin', role: 'admin', name: 'Admin' };
        }
        return undefined;
      }),
      set: vi.fn(),
      json: vi.fn((body, status) => ({ body, status })),
    };

    const result = errorHandler(new Error('write failed'), c);

    expect(prepare).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO audit_logs'));
    expect(result.status).toBe(500);
  });
});

describe('Audit route declaration contract', () => {
  it('normalizes route audit declarations', () => {
    const declaration = declareAuditRoute({
      method: 'patch',
      path: '/api/manage/orders/:id/status',
      domain: 'orders',
      action: 'order.status.change',
      severity: 'high',
      targetType: 'order',
    });

    expect(declaration.method).toBe('PATCH');
    expect(declaration.domain).toBe('orders');
    expect(declaration.action).toBe('order.status.change');
    expect(declaration.severity).toBe('high');
    expect(declaration.targetType).toBe('order');
  });
});
