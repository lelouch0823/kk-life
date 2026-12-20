import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const mocks = vi.hoisted(() => ({
  fileFindById: vi.fn(),
  fileFindByIds: vi.fn(),
  fileFindByOriginalHash: vi.fn(),
  fileFindByNameInFolder: vi.fn(),
  fileCreate: vi.fn(),
  fileUpdate: vi.fn(),
  fileSoftDelete: vi.fn(),
  fileSoftDeleteBatch: vi.fn(),
  fileMoveBatch: vi.fn(),
  fileCheckNameConflict: vi.fn(),
  fileFindConflictingNames: vi.fn(),
  folderFindById: vi.fn(),
  claimActiveBlobReturning: vi.fn(),
  decrementRefCount: vi.fn(),
  scheduleAuditEvent: vi.fn(),
  publishSingleDomainEventAndPoll: vi.fn(async () => []),
}));

vi.mock('../../../../../repositories/FileRepository.js', () => ({
  FileRepository: vi.fn(() => ({
    findById: mocks.fileFindById,
    findActiveById: mocks.fileFindById,
    findByIds: mocks.fileFindByIds,
    findActiveByIds: mocks.fileFindByIds,
    findByOriginalHash: mocks.fileFindByOriginalHash,
    findByNameInFolder: mocks.fileFindByNameInFolder,
    create: mocks.fileCreate,
    update: mocks.fileUpdate,
    softDelete: mocks.fileSoftDelete,
    softDeleteBatch: mocks.fileSoftDeleteBatch,
    moveBatch: mocks.fileMoveBatch,
    checkNameConflict: mocks.fileCheckNameConflict,
    findConflictingNames: mocks.fileFindConflictingNames,
    findAll: vi.fn(async () => ({ items: [], page: 1, limit: 50, total: 0, totalPages: 0 })),
  })),
}));

vi.mock('../../../../../repositories/FolderRepository.js', () => ({
  FolderRepository: vi.fn(() => ({
    findById: mocks.folderFindById,
    findActiveById: async (id) => {
      const folder = await mocks.folderFindById(id);
      if (!folder || Number(folder.is_deleted) === 1) return null;
      return folder;
    },
  })),
}));

vi.mock('../../../../../api/utils/blob-utils.js', () => ({
  claimActiveBlobReturning: mocks.claimActiveBlobReturning,
  decrementRefCount: mocks.decrementRefCount,
}));

vi.mock('../../../middleware/auth.js', () => ({
  requirePermission: () => async (c, next) => {
    c.set('user', { id: 'admin-1', name: 'Admin', role: 'admin', permissions: ['admin:full'] });
    await next();
  },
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

vi.mock('../../../_shared/domain-outbox.js', () => ({
  publishSingleDomainEventAndPoll: mocks.publishSingleDomainEventAndPoll,
}));

import filesApp from '../files.js';

function createApp() {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.route('/api/manage/files', filesApp);
  return app;
}

describe('manage files outbox routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fileFindById.mockResolvedValue({
      id: 'file-1',
      name: 'hero.jpg',
      folder_id: 'folder-a',
      storage_key: 'hero-key',
      created_at: 1,
      updated_at: 1,
    });
    mocks.fileFindByIds.mockResolvedValue([
      { id: 'file-1', name: 'hero.jpg', folder_id: 'folder-a' },
      { id: 'file-2', name: 'detail.jpg', folder_id: 'folder-b' },
    ]);
    mocks.fileUpdate.mockResolvedValue(undefined);
    mocks.fileSoftDelete.mockResolvedValue(undefined);
    mocks.fileSoftDeleteBatch.mockResolvedValue(undefined);
    mocks.fileMoveBatch.mockResolvedValue(undefined);
    mocks.fileCheckNameConflict.mockResolvedValue(false);
    mocks.fileFindConflictingNames.mockResolvedValue([]);
    mocks.fileFindByOriginalHash.mockResolvedValue({
      id: 'source-file-1',
      name: 'hero.jpg',
      storage_key: 'hash-hero',
      mime_type: 'image/jpeg',
      size: 1024,
    });
    mocks.fileFindByNameInFolder.mockResolvedValue(null);
    mocks.fileCreate.mockResolvedValue({ id: 'new-file-1' });
    mocks.claimActiveBlobReturning.mockResolvedValue({
      content_hash: 'hash-hero',
      storage_key: 'cas/hash-hero/active-uuid',
      size: 1024,
      mime_type: 'image/jpeg',
      ref_count: 2,
    });
    mocks.decrementRefCount.mockResolvedValue(false);
    mocks.folderFindById.mockResolvedValue({
      id: 'folder-target',
      name: 'Target Folder',
      is_deleted: 0,
    });
  });

  it('publishes file-updated outbox events when renaming through manage files', async () => {
    const app = createApp();

    const res = await app.request(
      'http://localhost/api/manage/files/file-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'hero-renamed.jpg' }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(mocks.publishSingleDomainEventAndPoll).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        event_type: 'file_updated',
        aggregate_type: 'file',
        aggregate_id: 'file-1',
        payload: expect.objectContaining({
          file_id: 'file-1',
          folder_ids: ['folder-a'],
        }),
      }),
      expect.any(String)
    );
  });

  it('publishes file-deleted outbox events when soft deleting through manage files', async () => {
    const app = createApp();

    const res = await app.request(
      'http://localhost/api/manage/files/file-1',
      { method: 'DELETE' },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(mocks.publishSingleDomainEventAndPoll).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        event_type: 'file_deleted',
        aggregate_type: 'file',
        aggregate_id: 'file-1',
        payload: expect.objectContaining({
          file_id: 'file-1',
          folder_ids: ['folder-a'],
        }),
      }),
      expect.any(String)
    );
  });

  it('publishes batch-delete outbox events when manage files deletes multiple records', async () => {
    const app = createApp();

    const res = await app.request(
      'http://localhost/api/manage/files/batch/delete',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['file-1', 'file-2'] }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(mocks.publishSingleDomainEventAndPoll).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        event_type: 'file_batch_deleted',
        aggregate_type: 'file',
        payload: expect.objectContaining({
          file_ids: ['file-1', 'file-2'],
          folder_ids: ['folder-a', 'folder-b'],
        }),
      }),
      expect.any(String)
    );
  });

  it('publishes batch-move outbox events when manage files moves records between folders', async () => {
    const app = createApp();

    const res = await app.request(
      'http://localhost/api/manage/files/batch/move',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['file-1', 'file-2'], targetFolderId: 'folder-target' }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(mocks.publishSingleDomainEventAndPoll).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        event_type: 'file_batch_moved',
        aggregate_type: 'file',
        payload: expect.objectContaining({
          file_ids: ['file-1', 'file-2'],
          folder_ids: ['folder-a', 'folder-b', 'folder-target'],
        }),
      }),
      expect.any(String)
    );
  });

  it('rejects instant-upload with 404 when folderId does not exist or is soft-deleted without touching blob ref_count', async () => {
    const app = createApp();

    mocks.folderFindById.mockResolvedValueOnce(null);
    const missingRes = await app.request(
      'http://localhost/api/manage/files/instant-upload',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          original_hash: 'orig-hash-1',
          folderId: 'folder-missing',
          name: 'hero.jpg',
        }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );
    expect(missingRes.status).toBe(404);
    expect(mocks.claimActiveBlobReturning).not.toHaveBeenCalled();
    expect(mocks.fileCreate).not.toHaveBeenCalled();

    mocks.folderFindById.mockResolvedValueOnce({
      id: 'folder-trashed',
      name: 'Trashed',
      is_deleted: 1,
    });
    const trashedRes = await app.request(
      'http://localhost/api/manage/files/instant-upload',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          original_hash: 'orig-hash-1',
          folderId: 'folder-trashed',
          name: 'hero.jpg',
        }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );
    expect(trashedRes.status).toBe(404);
    expect(mocks.claimActiveBlobReturning).not.toHaveBeenCalled();
    expect(mocks.fileCreate).not.toHaveBeenCalled();
  });

  it('claims active blob atomically via RETURNING and emits only safe { id, name } actor in file_uploaded', async () => {
    const app = createApp();
    const env = { DB: {} };

    const res = await app.request(
      'http://localhost/api/manage/files/instant-upload',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          original_hash: 'orig-hash-1',
          folderId: 'folder-target',
          name: 'hero.jpg',
        }),
      },
      env,
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(200);
    expect(mocks.claimActiveBlobReturning).toHaveBeenCalledWith(env, 'hash-hero');
    expect(mocks.fileCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        storageKey: 'cas/hash-hero/active-uuid',
      })
    );
    expect(mocks.publishSingleDomainEventAndPoll).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        event_type: 'file_uploaded',
        payload: expect.objectContaining({
          user: { id: 'admin-1', name: 'Admin' },
        }),
      }),
      expect.any(String)
    );
  });

  it('compensates blob ref_count via decrementRefCount when instant-upload fails during fileRepo.create', async () => {
    const app = createApp();
    const env = { DB: {} };
    mocks.fileCreate.mockRejectedValueOnce(new Error('D1 insert failure'));

    const res = await app.request(
      'http://localhost/api/manage/files/instant-upload',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          original_hash: 'orig-hash-1',
          folderId: 'folder-target',
          name: 'hero.jpg',
        }),
      },
      env,
      { waitUntil: vi.fn() }
    );

    expect(res.status).toBe(500);
    expect(mocks.claimActiveBlobReturning).toHaveBeenCalledWith(env, 'hash-hero');
    expect(mocks.decrementRefCount).toHaveBeenCalledTimes(1);
    expect(mocks.decrementRefCount).toHaveBeenCalledWith(env, 'hash-hero');
  });

  it('forwards is_public updates to FileRepository.update and blocks moving into soft-deleted folders', async () => {
    const app = createApp();

    const updateRes = await app.request(
      'http://localhost/api/manage/files/file-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isPublic: true }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );
    expect(updateRes.status).toBe(200);
    expect(mocks.fileUpdate).toHaveBeenCalledWith('file-1', { is_public: 1 });

    mocks.folderFindById.mockResolvedValueOnce({
      id: 'folder-trashed',
      name: 'Trashed',
      is_deleted: 1,
    });
    const moveRes = await app.request(
      'http://localhost/api/manage/files/file-1',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderId: 'folder-trashed' }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );
    expect(moveRes.status).toBe(404);
  });

  it('validates target folderId on POST / and rejects empty string or deleted folder', async () => {
    const app = createApp();

    const emptyFolderRes = await app.request(
      'http://localhost/api/manage/files',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'doc.png',
          storageKey: 'key-1',
          folderId: '',
        }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );
    expect(emptyFolderRes.status).toBe(400);
    expect(mocks.fileCreate).not.toHaveBeenCalled();

    mocks.folderFindById.mockResolvedValueOnce({
      id: 'folder-trashed',
      name: 'Trashed',
      is_deleted: 1,
    });
    const trashedFolderRes = await app.request(
      'http://localhost/api/manage/files',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'doc.png',
          storageKey: 'key-1',
          folderId: 'folder-trashed',
        }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );
    expect(trashedFolderRes.status).toBe(404);
    expect(mocks.fileCreate).not.toHaveBeenCalled();
  });

  it('passes moving file ids to findConflictingNames to exclude self on batch move', async () => {
    const app = createApp();
    const res = await app.request(
      'http://localhost/api/manage/files/batch/move',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['file-1', 'file-2'], targetFolderId: 'folder-target' }),
      },
      { DB: {} },
      { waitUntil: vi.fn() }
    );
    expect(res.status).toBe(200);
    expect(mocks.fileFindConflictingNames).toHaveBeenCalledWith(
      'folder-target',
      ['hero.jpg', 'detail.jpg'],
      ['file-1', 'file-2']
    );
  });
});
