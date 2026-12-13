// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  findById: vi.fn(),
  softDelete: vi.fn(),
  updateFolder: vi.fn(),
  scheduleAuditEvent: vi.fn(),
  storeFile: vi.fn(),
  scheduleCacheInvalidation: vi.fn(),
  publish: vi.fn(async () => []),
  runOutboxPoller: vi.fn(async () => ({ claimed: 0, published: 0, failed: 0 })),
}));

vi.mock('../../../../../repositories/FolderRepository.js', () => ({
  FolderRepository: vi.fn(() => ({
    findById: mocks.findById,
    findActiveById: mocks.findById,
    softDelete: mocks.softDelete,
    findTopLevel: vi.fn(async () => []),
    findAllMinimal: vi.fn(async () => []),
    findByParent: vi.fn(async () => []),
    getBreadcrumbs: vi.fn(async () => []),
    checkNameConflict: vi.fn(async () => false),
    create: vi.fn(),
    isDescendantOrSelf: vi.fn(async () => false),
    update: mocks.updateFolder,
    updateShareSettings: vi.fn(async () => null),
  })),
}));

vi.mock('../../../../../repositories/FileRepository.js', () => ({
  FileRepository: vi.fn(() => ({
    findByFolder: vi.fn(async () => []),
  })),
}));

vi.mock('../../../middleware/auth.js', () => ({
  requirePermission: () => async (c, next) => {
    c.set('user', { id: 'admin-1', name: 'Admin' });
    await next();
  },
}));

vi.mock('../../_shared/cache-urls.js', () => ({
  getManageShareCacheUrls: vi.fn(() => ['http://localhost/api/manage/folders']),
}));

vi.mock('../../../_shared/route-helpers.js', async () => {
  const actual = await vi.importActual('../../../_shared/route-helpers.js');
  return {
    ...actual,
    scheduleCacheInvalidation: mocks.scheduleCacheInvalidation,
    requireEntity: async (promise, onNotFound) => {
      const entity = await promise;
      if (!entity) throw onNotFound();
      return entity;
    },
  };
});

vi.mock('../../../_shared/audit-helpers.js', async () => {
  const actual = await vi.importActual('../../../_shared/audit-helpers.js');
  return {
    ...actual,
    scheduleAuditEvent: mocks.scheduleAuditEvent,
  };
});

vi.mock('../../../_shared/utils.js', async () => {
  const actual = await vi.importActual('../../../_shared/utils.js');
  return {
    ...actual,
    MSG: {
      FOLDER: {
        NOT_FOUND: 'NOT_FOUND',
        DELETE_SUCCESS: 'DELETE_SUCCESS',
      },
      COMMON: {
        UPLOAD_NO_FILE: 'UPLOAD_NO_FILE',
      },
      FILE: {
        UPLOAD_SUCCESS: 'UPLOAD_SUCCESS',
        INSTANT_UPLOAD: 'INSTANT_UPLOAD',
      },
    },
    getFileUrl: vi.fn((key) => `/file/${key}`),
    getShareUrl: vi.fn(() => null),
  };
});

vi.mock('../../../../../api/utils/file-utils.js', () => ({
  storeFile: mocks.storeFile,
}));

vi.mock('../../../../../services/DomainOutboxPublisher.js', () => ({
  DomainOutboxPublisher: vi.fn(() => ({
    publish: mocks.publish,
  })),
}));

vi.mock('../../../../../api/cron/outbox.js', () => ({
  runOutboxPoller: mocks.runOutboxPoller,
}));

import foldersApp from '../folders.js';

function createApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.route('/api/manage/folders', foldersApp);
  return app;
}

describe('manage folders routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findById.mockResolvedValue({
      id: 'folder-1',
      name: 'Folder One',
      is_system: 0,
      parent_id: 'root',
      share_token: null,
      is_public: 0,
    });
    mocks.softDelete.mockResolvedValue(undefined);
    mocks.updateFolder.mockResolvedValue(true);
    mocks.storeFile.mockResolvedValue({
      id: 'file-1',
      name: 'asset.png',
      size: 123,
      type: 'image/png',
      storageKey: 'storage-1',
      instantUpload: false,
    });
    mocks.scheduleCacheInvalidation.mockImplementation(() => {});
  });

  it('clears share_token on revoke so re-enabling generates a fresh token (C-R5/F-7)', async () => {
    // 撤销前文件夹已分享（持旧 token）
    mocks.findById.mockResolvedValue({
      id: 'folder-1',
      name: 'Folder One',
      is_system: 0,
      parent_id: 'root',
      share_token: 'legacy-token',
      is_public: 1,
    });
    const app = createApp();

    const res = await app.request(
      'http://localhost/api/manage/folders/folder-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isPublic: false, shareToken: null }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    const updates = mocks.updateFolder.mock.calls[0][1];
    // 旧 token 必须被清除——否则"再次开启分享"会重新激活旧 URL
    expect(updates.share_token).toBeNull();
    expect(updates.is_public).toBe(0);
  });

  it('rejects custom shareToken values (only null is accepted)', async () => {
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/folders/folder-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isPublic: true, shareToken: 'attacker-chosen-token' }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(400);
    expect(mocks.updateFolder).not.toHaveBeenCalled();
  });

  it('audits folder deletion with folder name', async () => {
    const app = createApp();
    const waitUntil = vi.fn();
    const res = await app.request(
      'http://localhost/api/manage/folders/folder-1',
      { method: 'DELETE' },
      { DB: {} },
      { waitUntil }
    );

    expect(res.status).toBe(200);
    expect(mocks.softDelete).toHaveBeenCalledWith('folder-1');
    const [publishedEvents, publishContext] = mocks.publish.mock.calls[0];
    expect(publishContext).toBeUndefined();
    expect(publishedEvents).toEqual([
      expect.objectContaining({
        event_type: 'folder_deleted',
        aggregate_type: 'folder',
        aggregate_id: 'folder-1',
        payload: { folder_id: 'folder-1' },
      }),
    ]);
    expect(mocks.runOutboxPoller).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'folder.delete',
        severity: 'critical',
        targetId: 'folder-1',
        target_label: 'Folder One',
        summary: 'Deleted folder Folder One',
      })
    );
  });

  it('audits folder upload with folder name and uploaded file id', async () => {
    const app = createApp();
    const formData = new FormData();
    formData.append('file', new Blob(['img'], { type: 'image/png' }), 'asset.png');
    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          first: vi.fn(async () => ({ id: 'folder-1' })),
        })),
      })),
    };

    const waitUntil = vi.fn();
    const res = await app.request(
      'http://localhost/api/manage/folders/folder-1/upload',
      { method: 'POST', body: formData },
      { DB: db },
      { waitUntil }
    );

    expect(res.status).toBe(200);
    const [publishedEvents, publishContext] = mocks.publish.mock.calls[0];
    expect(publishContext).toBeUndefined();
    expect(publishedEvents).toEqual([
      expect.objectContaining({
        event_type: 'file_uploaded',
        aggregate_type: 'file',
        aggregate_id: 'file-1',
        payload: expect.objectContaining({
          file: expect.objectContaining({
            id: 'file-1',
            filename: 'asset.png',
          }),
          user: expect.objectContaining({
            id: 'admin-1',
            name: 'Admin',
          }),
        }),
      }),
    ]);
    expect(mocks.runOutboxPoller).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalled();
    expect(mocks.scheduleAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'folder.upload',
        targetId: 'folder-1',
        target_label: 'Folder One',
        summary: 'Uploaded file into folder Folder One',
        metadata: { fileId: 'file-1' },
      })
    );
  }, 15000);

  it('passes repository update values without duplicating folder id binding', async () => {
    const app = createApp();
    const waitUntil = vi.fn();

    const res = await app.request(
      'http://localhost/api/manage/folders/folder-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated Folder' }),
      },
      { DB: {} },
      { waitUntil }
    );

    expect(res.status).toBe(200);
    expect(mocks.updateFolder).toHaveBeenCalledWith('folder-1', { name: 'Updated Folder' });
    const [publishedEvents, publishContext] = mocks.publish.mock.calls[0];
    expect(publishContext).toBeUndefined();
    expect(publishedEvents).toEqual([
      expect.objectContaining({
        event_type: 'folder_updated',
        aggregate_type: 'folder',
        aggregate_id: 'folder-1',
        payload: { folder_id: 'folder-1' },
      }),
    ]);
    expect(mocks.runOutboxPoller).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it('returns updated folder payload even when repository update itself does not return a row', async () => {
    mocks.updateFolder.mockResolvedValueOnce(undefined);
    mocks.findById
      .mockResolvedValueOnce({
        id: 'folder-1',
        name: 'Folder One',
        is_system: 0,
        parent_id: 'root',
        share_token: null,
        is_public: 0,
      })
      .mockResolvedValueOnce({
        id: 'folder-1',
        name: 'Folder Renamed',
        is_system: 0,
        parent_id: 'root',
        share_token: null,
        is_public: 0,
      });

    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/folders/folder-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Folder Renamed' }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual(
      expect.objectContaining({
        id: 'folder-1',
        name: 'Folder Renamed',
        isPublic: false,
      })
    );
  });

  it('never leaks password hash in folder list or PUT responses and sets hasPassword', async () => {
    mocks.findById
      .mockResolvedValueOnce({
        id: 'folder-1',
        name: 'Secret Folder',
        is_system: 0,
        parent_id: 'root',
        share_token: 'tok-1',
        is_public: 1,
        password: 'pbkdf2$sha256$100000$salt$hash',
      })
      .mockResolvedValueOnce({
        id: 'folder-1',
        name: 'Secret Folder Updated',
        is_system: 0,
        parent_id: 'root',
        share_token: 'tok-1',
        is_public: 1,
        password: 'pbkdf2$sha256$100000$salt$hash',
      });

    const app = createApp();
    const putRes = await app.request(
      'http://localhost/api/manage/folders/folder-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Secret Folder Updated' }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );
    expect(putRes.status).toBe(200);
    const putBody = await putRes.json();
    expect(putBody.data).not.toHaveProperty('password');
    expect(putBody.data.hasPassword).toBe(true);
  });

  it('derives hasPassword from safe projection has_password without raw password field', async () => {
    mocks.findById
      .mockResolvedValueOnce({
        id: 'folder-2',
        name: 'Safe Folder',
        is_system: 0,
        parent_id: 'root',
        share_token: 'tok-2',
        is_public: 1,
        has_password: 1,
      })
      .mockResolvedValueOnce({
        id: 'folder-2',
        name: 'Safe Folder Renamed',
        is_system: 0,
        parent_id: 'root',
        share_token: 'tok-2',
        is_public: 1,
        has_password: 1,
      });

    const app = createApp();
    const putRes = await app.request(
      'http://localhost/api/manage/folders/folder-2',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Safe Folder Renamed' }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );
    expect(putRes.status).toBe(200);
    const putBody = await putRes.json();
    expect(putBody.data).not.toHaveProperty('password');
    expect(putBody.data.hasPassword).toBe(true);
  });
});
