import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isCronAuthorizedAsync: vi.fn(),
  performStreamingBackup: vi.fn(),
  cleanupOldBackups: vi.fn(),
  enqueueMissingSellableImages: vi.fn(),
  syncPendingBatch: vi.fn(),
}));

vi.mock('../../utils/cron-auth.js', async () => {
  const actual = await vi.importActual('../../utils/cron-auth.js');
  return {
    ...actual,
    isCronAuthorizedAsync: (...args) => mocks.isCronAuthorizedAsync(...args),
  };
});

vi.mock('../../utils/backup-utils.js', () => ({
  performStreamingBackup: (...args) => mocks.performStreamingBackup(...args),
  cleanupOldBackups: (...args) => mocks.cleanupOldBackups(...args),
}));

vi.mock('../../../services/visual-search/VisualSearchService.js', () => ({
  VisualSearchService: vi.fn(() => ({
    enqueueMissingSellableImages: (...args) => mocks.enqueueMissingSellableImages(...args),
    syncPendingBatch: (...args) => mocks.syncPendingBatch(...args),
  })),
}));

import { onRequest as backupOnRequest } from '../backup.js';
import { onRequest as visualIndexOnRequest } from '../visual-index.js';
import { createRealSqliteD1 } from '../../../../test/helpers/real-sqlite-d1.js';

describe('cron backup & visual-index guardCronRoute enforcement (OUT-09)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isCronAuthorizedAsync.mockResolvedValue(true);
    mocks.performStreamingBackup.mockResolvedValue({
      filename: 'backup-2026.sql.gz',
      compressedSize: 1024,
      originalSize: 4096,
      tables: 12,
    });
    mocks.cleanupOldBackups.mockResolvedValue(1);
    mocks.enqueueMissingSellableImages.mockResolvedValue({ enqueued: 2, pruned: 0, invalidated: 0 });
    mocks.syncPendingBatch.mockResolvedValue({ synced: 2, quotaExhausted: false });
  });

  it('enforces 405, 401, security headers, 500 sanitization, and reentrancy lease lock on /api/cron/backup', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      // 405
      const res405 = await backupOnRequest({
        env: { DB: db },
        request: new Request('https://kk.example.com/api/cron/backup', { method: 'PUT' }),
      });
      expect(res405.status).toBe(405);
      expect(res405.headers.get('Cache-Control')).toContain('no-store');

      // 401
      mocks.isCronAuthorizedAsync.mockResolvedValueOnce(false);
      const res401 = await backupOnRequest({
        env: { DB: db },
        request: new Request('https://kk.example.com/api/cron/backup', { method: 'POST' }),
      });
      expect(res401.status).toBe(401);

      // 并发重入锁：第一个备份阻塞时，第二个必须直接跳过不重入执行
      let releaseFirst;
      let startedFirst;
      const firstStarted = new Promise((r) => {
        startedFirst = r;
      });
      mocks.performStreamingBackup.mockImplementationOnce(async () => {
        startedFirst();
        await new Promise((r) => {
          releaseFirst = r;
        });
        return { filename: 'b.gz', compressedSize: 10, originalSize: 20, tables: 1 };
      });

      const run1Promise = backupOnRequest({
        env: { DB: db },
        request: new Request('https://kk.example.com/api/cron/backup', { method: 'POST' }),
      });
      await firstStarted;

      const run2Res = await backupOnRequest({
        env: { DB: db },
        request: new Request('https://kk.example.com/api/cron/backup', { method: 'POST' }),
      });
      expect(run2Res.status).toBe(200);
      const run2Json = await run2Res.json();
      expect(run2Json.skipped).toBe(true);
      expect(run2Json.reason).toBe('lease_held');

      releaseFirst();
      const run1Res = await run1Promise;
      expect(run1Res.status).toBe(200);
      expect(mocks.performStreamingBackup).toHaveBeenCalledTimes(1);

      // 500 脱敏
      mocks.performStreamingBackup.mockRejectedValueOnce(new Error('R2 secret=leak999 failed'));
      const res500 = await backupOnRequest({
        env: { DB: db },
        request: new Request('https://kk.example.com/api/cron/backup', { method: 'POST' }),
      });
      expect(res500.status).toBe(500);
      const errJson = await res500.json();
      expect(errJson.error).toBe('Internal Server Error');
      expect(JSON.stringify(errJson)).not.toContain('leak999');
    } finally {
      db.close();
    }
  });

  it('enforces 405, security headers, 500 sanitization, and reentrancy lease lock on /api/cron/visual-index', async () => {
    const db = createRealSqliteD1({ applyMigrations: true, foreignKeys: true });
    try {
      const res405 = await visualIndexOnRequest({
        env: { DB: db },
        request: new Request('https://kk.example.com/api/cron/visual-index', { method: 'DELETE' }),
      });
      expect(res405.status).toBe(405);

      let releaseFirst;
      let startedFirst;
      const firstStarted = new Promise((r) => {
        startedFirst = r;
      });
      mocks.syncPendingBatch.mockImplementationOnce(async () => {
        startedFirst();
        await new Promise((r) => {
          releaseFirst = r;
        });
        return { synced: 3, quotaExhausted: false };
      });

      const run1Promise = visualIndexOnRequest({
        env: { DB: db },
        request: new Request('https://kk.example.com/api/cron/visual-index?maxItems=5', { method: 'POST' }),
      });
      await firstStarted;

      const run2Res = await visualIndexOnRequest({
        env: { DB: db },
        request: new Request('https://kk.example.com/api/cron/visual-index', { method: 'POST' }),
      });
      expect(run2Res.status).toBe(200);
      const run2Json = await run2Res.json();
      expect(run2Json.skipped).toBe(true);
      expect(run2Json.reason).toBe('lease_held');

      releaseFirst();
      const run1Res = await run1Promise;
      expect(run1Res.status).toBe(200);
      expect(run1Res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(run1Res.headers.get('X-Trace-Id')).toBeTruthy();
      expect(mocks.syncPendingBatch).toHaveBeenCalledTimes(1);

      mocks.syncPendingBatch.mockRejectedValueOnce(new Error('AI_API_KEY=sk-secret12345678901234567'));
      const res500 = await visualIndexOnRequest({
        env: { DB: db },
        request: new Request('https://kk.example.com/api/cron/visual-index', { method: 'POST' }),
      });
      expect(res500.status).toBe(500);
      const errJson = await res500.json();
      expect(errJson.error).toBe('Internal Server Error');
      expect(JSON.stringify(errJson)).not.toContain('sk-secret');
    } finally {
      db.close();
    }
  });
});
