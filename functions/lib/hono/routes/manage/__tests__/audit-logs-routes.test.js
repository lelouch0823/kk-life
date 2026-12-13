import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  scheduleAuditEvent: vi.fn(),
  requiredPermissions: [],
  createAuditAlert: vi.fn(),
}));

vi.mock('../../../middleware/auth.js', () => ({
  requirePermission: (permission) => async (_c, next) => {
    mocks.requiredPermissions.push(permission);
    await next();
  },
}));

vi.mock('../../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../../_shared/audit-helpers.js');
  return {
    ...actual,
    scheduleAuditEvent: mocks.scheduleAuditEvent,
  };
});

vi.mock('../../../../../services/AuditAlertService.js', () => ({
  AuditAlertService: vi.fn(() => ({
    createAlert: mocks.createAuditAlert,
  })),
}));

import auditLogsApp from '../audit-logs.js';

function createDb() {
  return {
    prepare: vi.fn((sql) => {
      const all = vi.fn(async () => {
        if (sql.includes('SELECT DISTINCT action')) {
          return { results: [{ action: 'order.create' }] };
        }
        if (sql.includes('SELECT id, user_id')) {
          return {
            results: [
              {
                id: 'audit-1',
                actor_id: 'admin-1',
                actor_name: 'Admin',
                action: 'order.create',
                domain: 'orders',
                result: 'success',
                severity: 'high',
                target_type: 'order',
                target_id: 'order-1',
                target_label: 'SO-1',
                summary: 'Created order SO-1',
                metadata_json: '{"reason":"manual"}',
                created_at: 123,
              },
            ],
          };
        }
        return { results: [] };
      });

      return {
        all,
        bind: vi.fn(() => ({
          first: vi.fn(async () => {
            if (sql.includes('COUNT(*) as total')) return { total: 1 };
            return null;
          }),
          all,
        })),
      };
    }),
  };
}

describe('manage audit log routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requiredPermissions.length = 0;
  });

  it('exports filtered audit logs as csv with no-store headers, records export audit, and schedules alert fault-tolerantly', async () => {
    const waitUntilPromises = [];
    const app = new Hono();
    app.route('/api/manage/audit-logs', auditLogsApp);
    const res = await app.request(
      'http://localhost/api/manage/audit-logs/export?format=csv&domain=orders',
      { method: 'GET' },
      { DB: createDb() },
      { waitUntil: (promise) => waitUntilPromises.push(promise) }
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    expect(res.headers.get('content-disposition')).toContain('audit-logs-export');
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.text()).toContain('order.create');
    expect(mocks.requiredPermissions).toContain('audit:export');
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'audit.export',
        domain: 'audit-logs',
        metadata: expect.objectContaining({ format: 'csv', domain: 'orders', count: 1 }),
      })
    );
    await Promise.all(waitUntilPromises);
    expect(mocks.createAuditAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        alertType: 'audit.export',
        severity: 'high',
        summary: expect.stringContaining('Exported 1 audit logs'),
      })
    );
  });

  it('still succeeds exporting audit logs even when alert side-effect fails', async () => {
    mocks.createAuditAlert.mockRejectedValueOnce(new Error('notification db busy'));
    const waitUntilPromises = [];
    const app = new Hono();
    app.route('/api/manage/audit-logs', auditLogsApp);

    const res = await app.request(
      'http://localhost/api/manage/audit-logs/export?format=json',
      { method: 'GET' },
      { DB: createDb() },
      { waitUntil: (promise) => waitUntilPromises.push(promise) }
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    await expect(Promise.all(waitUntilPromises)).resolves.toBeDefined();
  });

  it('neutralizes spreadsheet formula prefixes in csv exports', async () => {
    const db = {
      prepare: vi.fn((sql) => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => (sql.includes('COUNT(*) as total') ? { total: 1 } : null)),
          all: vi.fn(async () => {
            if (!sql.includes('SELECT id, user_id')) return { results: [] };
            return {
              results: [
                {
                  id: 'audit-2',
                  actor_id: 'admin-2',
                  actor_name: '=cmd|calc',
                  action: 'order.update',
                  domain: 'orders',
                  result: 'success',
                  severity: 'normal',
                  target_type: 'order',
                  target_id: 'order-2',
                  target_label: '+SUM(1,2)',
                  summary: '@danger',
                  created_at: 456,
                },
              ],
            };
          }),
        })),
      })),
    };
    const app = new Hono();
    app.route('/api/manage/audit-logs', auditLogsApp);

    const res = await app.request(
      'http://localhost/api/manage/audit-logs/export?format=csv',
      { method: 'GET' },
      { DB: db },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    const csv = await res.text();
    expect(csv).toContain('"\'=cmd|calc"');
    expect(csv).toContain('"\'+SUM(1,2)"');
    expect(csv).toContain('"\'@danger"');
  });

  it('does not self-amplify audit_logs on routine list reads', async () => {
    const app = new Hono();
    app.route('/api/manage/audit-logs', auditLogsApp);

    const res = await app.request(
      'http://localhost/api/manage/audit-logs?page=2&limit=25&result=denied',
      { method: 'GET' },
      { DB: createDb() },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(mocks.requiredPermissions).toContain('audit:read');
    expect(mocks.scheduleAuditEvent).not.toHaveBeenCalled();
  });

  it('normalizes invalid changes_json and metadata_json fields to null', async () => {
    const db = {
      prepare: vi.fn((sql) => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => (sql.includes('COUNT(*) as total') ? { total: 1 } : null)),
          all: vi.fn(async () => {
            if (!sql.includes('SELECT id, user_id')) return { results: [] };
            return {
              results: [
                {
                  id: 'audit-invalid-1',
                  actor_id: 'admin-3',
                  actor_name: 'Admin 3',
                  action: 'order.update',
                  domain: 'orders',
                  result: 'success',
                  severity: 'normal',
                  target_type: 'order',
                  target_id: 'order-3',
                  target_label: 'SO-3',
                  summary: 'Updated order SO-3',
                  changes_json: '{',
                  metadata_json: '{',
                  created_at: 789,
                },
              ],
            };
          }),
        })),
      })),
    };
    const app = new Hono();
    app.route('/api/manage/audit-logs', auditLogsApp);

    const res = await app.request(
      'http://localhost/api/manage/audit-logs',
      { method: 'GET' },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data[0]).toEqual(
      expect.objectContaining({
        changes_json: null,
        metadata_json: null,
      })
    );
  });

  it('does not self-amplify audit_logs on action catalog reads', async () => {
    const app = new Hono();
    app.route('/api/manage/audit-logs', auditLogsApp);

    const res = await app.request(
      'http://localhost/api/manage/audit-logs/actions',
      { method: 'GET' },
      { DB: createDb() },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(mocks.requiredPermissions).toContain('audit:read');
    expect(mocks.scheduleAuditEvent).not.toHaveBeenCalled();
  });

  it('rejects non-numeric start or end timestamps with 400 before hitting D1', async () => {
    const db = createDb();
    const app = new Hono();
    app.onError((err, c) =>
      c.json({ success: false, error: err.message }, Number(err?.statusCode || 500))
    );
    app.route('/api/manage/audit-logs', auditLogsApp);

    const resStart = await app.request(
      'http://localhost/api/manage/audit-logs?start=not-a-timestamp',
      { method: 'GET' },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(resStart.status).toBe(400);

    const resEnd = await app.request(
      'http://localhost/api/manage/audit-logs/export?end=NaN',
      { method: 'GET' },
      { DB: db },
      { waitUntil: vi.fn() }
    );
    expect(resEnd.status).toBe(400);
    expect(db.prepare).not.toHaveBeenCalled();
  });
});
