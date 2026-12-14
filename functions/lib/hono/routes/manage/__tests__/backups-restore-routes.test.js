import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  scheduleAuditEvent: vi.fn(),
  requiredPermissions: [],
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

import backupsApp from '../backups.js';

function createOwnerStubDb(isOwner = true) {
  return {
    prepare: () => ({
      bind: () => ({
        first: async () => ({
          is_owner: isOwner ? 1 : 0,
          is_active: 1,
          has_global_admin: 1,
        }),
      }),
    }),
  };
}

function createApp(
  user = { id: 'admin-1', name: 'Admin', role: 'admin', type: 'user', isOwner: true }
) {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.use('/api/manage/backups/*', async (c, next) => {
    c.set('user', user);
    await next();
  });
  app.route('/api/manage/backups', backupsApp);
  return app;
}

function createEnv({
  environment = 'development',
  branch = 'feature/restore',
  isOwner = true,
  object = {
    key: 'backup-2026-04-18.zip',
    size: 4096,
    uploaded: new Date('2026-04-18T12:00:00.000Z'),
    httpEtag: 'etag-1',
  },
} = {}) {
  return {
    ENVIRONMENT: environment,
    CF_PAGES_BRANCH: branch,
    DB: createOwnerStubDb(isOwner),
    R2_BACKUP_BUCKET: {
      head: vi.fn(async () => object),
    },
  };
}

describe('manage backup restore routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requiredPermissions.length = 0;
  });

  it('validates one backup and returns restore safety metadata', async () => {
    const app = createApp();
    const env = createEnv();

    const res = await app.request(
      'http://localhost/api/manage/backups/backup-2026-04-18.zip/validate',
      { method: 'POST' },
      env,
      { waitUntil: vi.fn() }
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(mocks.requiredPermissions).toContain('admin:full');
    expect(body).toEqual(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          name: 'backup-2026-04-18.zip',
          size: 4096,
          uploadedAt: '2026-04-18T12:00:00.000Z',
          mode: 'validate',
          allowed: true,
        }),
      })
    );
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'backup.restore.validate',
        result: 'success',
        severity: 'high',
        targetId: 'backup-2026-04-18.zip',
        metadata: expect.objectContaining({
          allowed: true,
          environment: 'development',
        }),
      })
    );
  });

  it('returns a dry-run restore summary without mutating data', async () => {
    const app = createApp();
    const env = createEnv({ environment: 'preview', branch: 'preview' });

    const res = await app.request(
      'http://localhost/api/manage/backups/backup-2026-04-18.zip/dry-run',
      { method: 'POST' },
      env,
      { waitUntil: vi.fn() }
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          name: 'backup-2026-04-18.zip',
          mode: 'dry-run',
          allowed: true,
          dryRun: true,
          steps: expect.arrayContaining([expect.stringContaining('Verify backup object')]),
        }),
      })
    );
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'backup.restore.dry_run',
        result: 'success',
      })
    );
  });

  it('blocks restore execution in production environments', async () => {
    const app = createApp();
    const env = createEnv({ environment: 'production', branch: 'main' });

    const res = await app.request(
      'http://localhost/api/manage/backups/backup-2026-04-18.zip/restore',
      { method: 'POST' },
      env,
      { waitUntil: vi.fn() }
    );
    const body = await res.json();

    expect(res.status).toBe(403);
    expect(body).toEqual(
      expect.objectContaining({
        success: false,
        error: expect.stringContaining('Restore execution is disabled'),
      })
    );
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'backup.restore.execute',
        result: 'denied',
        severity: 'critical',
        targetId: 'backup-2026-04-18.zip',
      })
    );
  });

  it('returns an audit-only restore execution summary outside production', async () => {
    const app = createApp();
    const env = createEnv({ environment: 'preview', branch: 'preview' });

    const res = await app.request(
      'http://localhost/api/manage/backups/backup-2026-04-18.zip/restore',
      { method: 'POST' },
      env,
      { waitUntil: vi.fn() }
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual(
      expect.objectContaining({
        success: true,
        data: expect.objectContaining({
          name: 'backup-2026-04-18.zip',
          mode: 'restore',
          allowed: true,
          dryRun: false,
          executed: false,
          restoreMode: 'audit-summary-only',
        }),
      })
    );
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'backup.restore.execute',
        result: 'success',
        metadata: expect.objectContaining({
          restoreMode: 'audit-summary-only',
        }),
      })
    );
  });

  it('lists backups with backup_ prefix and pagination traversal', async () => {
    const app = createApp();
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        objects: [
          { key: 'backup_2026-04-17.json.gz', size: 100, uploaded: new Date('2026-04-17T00:00:00.000Z') },
        ],
        truncated: true,
        cursor: 'cur-2',
      })
      .mockResolvedValueOnce({
        objects: [
          { key: 'backup_2026-04-18.json.gz', size: 256, uploaded: new Date('2026-04-18T00:00:00.000Z') },
        ],
        truncated: false,
      });

    const res = await app.request(
      'http://localhost/api/manage/backups',
      { method: 'GET' },
      { R2_BACKUP_BUCKET: { list } },
      { waitUntil: vi.fn() }
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(list).toHaveBeenNthCalledWith(1, { prefix: 'backup_' });
    expect(list).toHaveBeenNthCalledWith(2, { prefix: 'backup_', cursor: 'cur-2' });
    expect(body.data.map((item) => item.name)).toEqual([
      'backup_2026-04-18.json.gz',
      'backup_2026-04-17.json.gz',
    ]);
  });

  it('rejects path traversal filenames on DELETE and restore validation routes', async () => {
    const app = createApp();
    const deleteSpy = vi.fn();
    const headSpy = vi.fn();
    const env = { R2_BACKUP_BUCKET: { delete: deleteSpy, head: headSpy } };

    const deleteTraversal = await app.request(
      'http://localhost/api/manage/backups/..%2Fsecret.txt',
      { method: 'DELETE' },
      env,
      { waitUntil: vi.fn() }
    );
    expect(deleteTraversal.status).toBe(400);
    expect(deleteSpy).not.toHaveBeenCalled();

    const deleteDoubleDot = await app.request(
      'http://localhost/api/manage/backups/backup..evil.gz',
      { method: 'DELETE' },
      env,
      { waitUntil: vi.fn() }
    );
    expect(deleteDoubleDot.status).toBe(400);
    expect(deleteSpy).not.toHaveBeenCalled();

    const validateBad = await app.request(
      'http://localhost/api/manage/backups/bad..name/validate',
      { method: 'POST' },
      env,
      { waitUntil: vi.fn() }
    );
    expect(validateBad.status).toBe(400);
    expect(headSpy).not.toHaveBeenCalled();
  });

  it('blocks non-owner ordinary admin on restore and delete while allowing validate, dry-run, and list', async () => {
    const ordinaryAdmin = {
      id: 'admin-2',
      name: 'Ordinary Admin',
      role: 'admin',
      type: 'user',
      isOwner: false,
    };
    const app = createApp(ordinaryAdmin);
    const deleteSpy = vi.fn();
    const env = {
      ...createEnv({ environment: 'preview', branch: 'preview', isOwner: false }),
      R2_BACKUP_BUCKET: {
        head: vi.fn(async () => ({
          key: 'backup-2026-04-18.zip',
          size: 4096,
          uploaded: new Date('2026-04-18T12:00:00.000Z'),
          httpEtag: 'etag-1',
        })),
        delete: deleteSpy,
      },
    };

    const validateRes = await app.request(
      'http://localhost/api/manage/backups/backup-2026-04-18.zip/validate',
      { method: 'POST' },
      env,
      { waitUntil: vi.fn() }
    );
    expect(validateRes.status).toBe(200);

    const dryRunRes = await app.request(
      'http://localhost/api/manage/backups/backup-2026-04-18.zip/dry-run',
      { method: 'POST' },
      env,
      { waitUntil: vi.fn() }
    );
    expect(dryRunRes.status).toBe(200);

    const restoreRes = await app.request(
      'http://localhost/api/manage/backups/backup-2026-04-18.zip/restore',
      { method: 'POST' },
      env,
      { waitUntil: vi.fn() }
    );
    expect(restoreRes.status).toBe(403);

    const deleteRes = await app.request(
      'http://localhost/api/manage/backups/backup-2026-04-18.zip',
      { method: 'DELETE' },
      env,
      { waitUntil: vi.fn() }
    );
    expect(deleteRes.status).toBe(403);
    expect(deleteSpy).not.toHaveBeenCalled();

    // 即使在远端环境下 API Key 拥有与主理人相同 ID 与 admin:full，也绝不可通过主理人守卫
    const apiKeyApp = createApp({
      id: 'admin-1',
      name: 'CI Key',
      type: 'api_key',
      permissions: ['admin:full'],
      isOwner: true,
    });
    const apiKeyRestoreRes = await apiKeyApp.request(
      'http://localhost/api/manage/backups/backup-2026-04-18.zip/restore',
      { method: 'POST' },
      createEnv({ environment: 'preview', branch: 'preview', isOwner: true }),
      { waitUntil: vi.fn() }
    );
    expect(apiKeyRestoreRes.status).toBe(403);
  });
});
