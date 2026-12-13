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
    env.DB.first.mockResolvedValue(null);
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
    it('should atomically increment ref_count, restore active state, and reject deleting rows', async () => {
      env.DB.run.mockResolvedValueOnce({ meta: { changes: 1 } });
      await expect(incrementRefCount(env, 'h1')).resolves.toBe(true);
      const sql = env.DB.prepare.mock.calls[0][0];
      expect(sql).toContain('ref_count = ref_count + 1');
      expect(sql).toContain('gc_eligible_at = NULL');
      expect(sql).toContain("gc_state = 'active'");
      expect(sql).toContain("gc_state != 'deleting'");
    });

    it('returns false when the blob row was concurrently deleted or in deleting state', async () => {
      env.DB.run.mockResolvedValueOnce({ meta: { changes: 0 } });
      await expect(incrementRefCount(env, 'h1')).resolves.toBe(false);
    });

    it('returns false without querying DB when hash is empty', async () => {
      await expect(incrementRefCount(env, null)).resolves.toBe(false);
      expect(env.DB.prepare).not.toHaveBeenCalled();
    });
  });

  describe('decrementRefCount', () => {
    it('should mark pending_gc and gc_eligible_at instead of inline deleting R2 when ref_count reaches zero', async () => {
      env.DB.batch.mockResolvedValueOnce([
        { success: true },
        { results: [{ ref_count: 0 }] },
      ]);
      env.DB.run.mockResolvedValueOnce({ meta: { changes: 1 } });

      const marked = await decrementRefCount(env, 'hash1');

      expect(marked).toBe(true);
      expect(env.DB.batch).toHaveBeenCalled();
      const markSql = env.DB.prepare.mock.calls[2][0];
      expect(markSql).toContain('gc_eligible_at = ?');
      expect(markSql).toContain("gc_state = 'pending_gc'");
      expect(markSql).toContain('ref_count <= 0');
      expect(markSql).toContain("gc_state != 'deleting'");
      expect(env.R2_BUCKET.delete).not.toHaveBeenCalled();
    });

    it('should skip gc_eligible_at marking when a concurrent upload revived the row (changes=0)', async () => {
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
    it('should insert into files table using storageKey override or hash fallback', async () => {
      const options = {
        id: 'f1',
        hash: 'h1',
        storageKey: 'cas/h1/u1',
        name: 'n',
        folderId: 'root',
        mimeType: 'm',
        size: 10,
      };
      await createFileReference(env, options);
      expect(env.DB.prepare).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO files'));
      expect(env.DB.bind).toHaveBeenCalledWith(
        'f1',
        'n',
        'cas/h1/u1',
        'n',
        'm',
        10,
        'root',
        'h1',
        expect.any(Number),
        expect.any(Number)
      );
    });
  });

  describe('uploadToBlobStorage', () => {
    it('should put to R2 and create blob', async () => {
      env.DB.run.mockResolvedValueOnce({ success: true, meta: { changes: 1 } });
      const res = await uploadToBlobStorage(env, 'h1', 'stream', 'm', 10);
      expect(res).toEqual({ storageKey: 'h1' });
      expect(env.R2_BUCKET.put).toHaveBeenCalledWith('h1', 'stream', expect.anything());
      expect(env.DB.prepare).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO blobs'));
    });

    it('increments ref_count when createBlob hits primary key conflict', async () => {
      env.DB.run
        .mockResolvedValueOnce({ success: true, meta: { changes: 0 } })
        .mockResolvedValueOnce({ success: true, meta: { changes: 1 } });

      await uploadToBlobStorage(env, 'h1', 'stream', 'm', 10);
      const incrementSql = env.DB.prepare.mock.calls
        .map((call) => call[0])
        .find((sql) => sql.includes('ref_count = ref_count + 1'));
      expect(incrementSql).toContain('gc_eligible_at = NULL');
      expect(incrementSql).toContain("gc_state != 'deleting'");
    });

    it('allocates an immutable physical key and replaces deleting tombstone row', async () => {
      env.DB.first.mockResolvedValueOnce({ content_hash: 'h1', gc_state: 'deleting' });
      env.DB.run.mockResolvedValueOnce({ success: true, meta: { changes: 1 } });

      const result = await uploadToBlobStorage(env, 'h1', 'stream', 'image/png', 10);
      expect(result.storageKey).toMatch(/^cas\/h1\/.+$/);
      expect(env.R2_BUCKET.put).toHaveBeenCalledWith(
        result.storageKey,
        'stream',
        expect.anything()
      );
      expect(env.DB.prepare).toHaveBeenCalledWith(
        expect.stringContaining("WHERE content_hash = ?\n           AND gc_state = 'deleting'")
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
