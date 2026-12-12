import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  getBlobByHash,
  createBlob,
  incrementRefCount,
  decrementRefCount,
  createFileReference,
  uploadToBlobStorage,
} from '../blob-utils';

describe('Blob Utils', () => {
  const env = {
    DB: {
      prepare: vi.fn().mockReturnThis(),
      bind: vi.fn().mockReturnThis(),
      run: vi.fn().mockResolvedValue({ success: true }),
      first: vi.fn(),
      all: vi.fn().mockResolvedValue({ results: [] }),
      batch: vi.fn(),
    },
    R2_BUCKET: {
      get: vi.fn(),
      put: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // 重置链式调用 mock
    env.DB.prepare.mockReturnThis();
    env.DB.bind.mockReturnThis();
  });

  describe('createBlob', () => {
    it('should create a blob record and return true when inserted', async () => {
      env.DB.run.mockResolvedValueOnce({ success: true, meta: { changes: 1 } });
      await expect(createBlob(env, 'hash1', 100, 'image/png')).resolves.toBe(true);
      expect(env.DB.prepare).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO blobs'));
    });

    it('returns false when hash is empty', async () => {
      await expect(createBlob(env, '', 100, 'image/png')).resolves.toBe(false);
      expect(env.DB.prepare).not.toHaveBeenCalled();
    });
  });

  describe('getBlobByHash', () => {
    it('should fetch blob info from DB', async () => {
      env.DB.first.mockResolvedValueOnce({ content_hash: 'h1' });
      const blob = await getBlobByHash(env, 'h1');
      expect(blob.content_hash).toBe('h1');
    });

    it('should return null if no hash provided', async () => {
      expect(await getBlobByHash(env, null)).toBeNull();
    });
  });

  describe('incrementRefCount', () => {
    it('should atomically increment ref_count and clear gc_eligible_at', async () => {
      env.DB.run.mockResolvedValueOnce({ meta: { changes: 1 } });
      await expect(incrementRefCount(env, 'h1')).resolves.toBe(true);
      expect(env.DB.prepare).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE blobs SET ref_count = ref_count + 1, gc_eligible_at = NULL')
      );
    });

    it('returns false when the blob row was concurrently deleted (claim failed)', async () => {
      // 认领失败（changes()=0）：调用方必须放弃秒传、走完整上传兜底（审查 B4）
      env.DB.run.mockResolvedValueOnce({ meta: { changes: 0 } });
      await expect(incrementRefCount(env, 'h1')).resolves.toBe(false);
    });

    it('returns false without querying DB when hash is empty', async () => {
      await expect(incrementRefCount(env, null)).resolves.toBe(false);
      expect(env.DB.prepare).not.toHaveBeenCalled();
    });
  });

  describe('decrementRefCount', () => {
    it('should mark gc_eligible_at instead of inline deleting R2 when ref_count reaches zero', async () => {
      // P1-17 延迟 GC 契约：batch 返回 [updateResult, selectResult] 后，仅标记 gc_eligible_at，不内联删除 R2
      env.DB.batch.mockResolvedValueOnce([
        { success: true },
        { results: [{ ref_count: 0 }] },
      ]);
      env.DB.run.mockResolvedValueOnce({ meta: { changes: 1 } });

      const marked = await decrementRefCount(env, 'hash1');

      expect(marked).toBe(true);
      expect(env.DB.batch).toHaveBeenCalled();
      expect(env.DB.prepare).toHaveBeenCalledWith(
        expect.stringContaining(
          'UPDATE blobs SET gc_eligible_at = ? WHERE content_hash = ? AND ref_count <= 0 AND gc_eligible_at IS NULL'
        )
      );
      expect(env.R2_BUCKET.delete).not.toHaveBeenCalled();
    });

    it('should skip gc_eligible_at marking when a concurrent upload revived the row (changes=0)', async () => {
      // SELECT 观察到 ref_count=0 后、标记前被并发秒传复活（0→1）：WHERE ref_count <= 0 命中 0 行
      env.DB.batch.mockResolvedValueOnce([
        { success: true },
        { results: [{ ref_count: 0 }] },
      ]);
      env.DB.run.mockResolvedValueOnce({ meta: { changes: 0 } });

      const marked = await decrementRefCount(env, 'hash1');

      expect(marked).toBe(false);
      expect(env.R2_BUCKET.delete).not.toHaveBeenCalled();
    });

    it('should return false when already marked gc_eligible_at (idempotent)', async () => {
      env.DB.batch.mockResolvedValueOnce([
        { success: true, meta: { changes: 0 } },
        { results: [{ ref_count: 0 }] },
      ]);
      env.DB.run.mockResolvedValueOnce({ meta: { changes: 0 } });

      const marked = await decrementRefCount(env, 'hash1');

      expect(marked).toBe(false);
      expect(env.R2_BUCKET.delete).not.toHaveBeenCalled();
    });

    it('should just decrement ref_count if not last reference', async () => {
      env.DB.batch.mockResolvedValueOnce([{ success: true }, { results: [{ ref_count: 1 }] }]);

      const marked = await decrementRefCount(env, 'hash1');

      expect(marked).toBe(false);
      expect(env.DB.batch).toHaveBeenCalled();
      expect(env.DB.run).not.toHaveBeenCalled();
      expect(env.R2_BUCKET.delete).not.toHaveBeenCalled();
    });

    it('should return false if hash not found after update', async () => {
      env.DB.batch.mockResolvedValueOnce([{ success: true }, { results: [] }]);
      expect(await decrementRefCount(env, 'h1')).toBe(false);
    });

    it('should return false if no hash provided', async () => {
      expect(await decrementRefCount(env, null)).toBe(false);
    });

    it('guards decrement SQL with ref_count > 0 so tombstones never go negative', async () => {
      env.DB.batch.mockResolvedValueOnce([
        { success: true, meta: { changes: 0 } },
        { results: [{ ref_count: 0 }] },
      ]);
      env.DB.run.mockResolvedValueOnce({ meta: { changes: 1 } });

      await expect(decrementRefCount(env, 'hash-tombstone')).resolves.toBe(true);
      expect(env.DB.prepare).toHaveBeenCalledWith(
        expect.stringContaining('WHERE content_hash = ? AND ref_count > 0')
      );
      expect(env.R2_BUCKET.delete).not.toHaveBeenCalled();
    });
  });

  describe('createFileReference', () => {
    it('should insert into files table', async () => {
      const options = {
        id: 'f1',
        hash: 'h1',
        name: 'n',
        folderId: 'root',
        mimeType: 'm',
        size: 10,
      };
      await createFileReference(env, options);
      expect(env.DB.prepare).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO files'));
    });
  });

  describe('uploadToBlobStorage', () => {
    it('should put to R2 and create blob', async () => {
      env.DB.run.mockResolvedValueOnce({ success: true, meta: { changes: 1 } });
      await uploadToBlobStorage(env, 'h1', 'stream', 'm', 10);
      expect(env.R2_BUCKET.put).toHaveBeenCalledWith('h1', 'stream', expect.anything());
      expect(env.DB.prepare).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO blobs'));
    });

    it('increments ref_count when createBlob hits primary key conflict', async () => {
      env.DB.run
        .mockResolvedValueOnce({ success: true, meta: { changes: 0 } })
        .mockResolvedValueOnce({ success: true, meta: { changes: 1 } });

      await uploadToBlobStorage(env, 'h1', 'stream', 'm', 10);
      expect(env.DB.prepare).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE blobs SET ref_count = ref_count + 1, gc_eligible_at = NULL')
      );
    });

    it('throws when blob cannot be created or claimed even after retry', async () => {
      env.DB.run
        .mockResolvedValueOnce({ success: true, meta: { changes: 0 } })
        .mockResolvedValueOnce({ success: true, meta: { changes: 0 } })
        .mockResolvedValueOnce({ success: true, meta: { changes: 0 } })
        .mockResolvedValueOnce({ success: true, meta: { changes: 0 } });

      await expect(uploadToBlobStorage(env, 'h1', 'stream', 'm', 10)).rejects.toThrow(
        'Failed to claim CAS blob reference'
      );
    });
  });
});
