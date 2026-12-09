import { describe, it, expect, vi, beforeEach } from 'vitest';
import { storeFile } from '../file-utils.js';

const mocks = vi.hoisted(() => ({
  computedHash: 'a'.repeat(64),
  spoofedHash: 'b'.repeat(64),
  sha256Hex: vi.fn(async () => 'a'.repeat(64)),
  getBlobByHash: vi.fn(),
  createBlob: vi.fn(),
  incrementRefCount: vi.fn(),
  decrementRefCount: vi.fn(),
}));

// Mock dependencies
vi.mock('../id.js', () => ({
  generateId: () => 'file-id-123',
  now: () => 1000,
  sha256Hex: mocks.sha256Hex,
}));

vi.mock('../blob-utils.js', () => ({
  getBlobByHash: mocks.getBlobByHash,
  createBlob: mocks.createBlob,
  incrementRefCount: mocks.incrementRefCount,
  decrementRefCount: mocks.decrementRefCount,
}));

// Mock FileRepository
const mockFindByNameInFolder = vi.fn();
const mockCreate = vi.fn();

// Mock the module used by file-utils.js
vi.mock('../../../repositories/FileRepository.js', () => ({
  FileRepository: class {
    constructor(db) {
      this.db = db;
    }
    findByNameInFolder = mockFindByNameInFolder;
    create = mockCreate;
  },
}));

describe('storeFile - Duplicate Handling', () => {
  const env = {
    DB: {
      prepare: vi.fn(), // Fallback
    },
    R2_BUCKET: { put: vi.fn(), delete: vi.fn() },
    MAX_UPLOAD_SIZE: 1024 * 1024 * 10, // 10MB
  };

  const file = new File(['content'], 'test.png', { type: 'image/png' });
  // Polyfill arrayBuffer
  if (!file.arrayBuffer) {
    file.arrayBuffer = async () => new TextEncoder().encode('content').buffer;
  }
  // Polyfill stream
  if (!file.stream) {
    file.stream = () => 'mock-stream';
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sha256Hex.mockResolvedValue(mocks.computedHash);
    mocks.getBlobByHash.mockResolvedValue(null);
    mocks.createBlob.mockResolvedValue(true);
    mocks.incrementRefCount.mockResolvedValue(true);
    mocks.decrementRefCount.mockResolvedValue(false);
    mockCreate.mockResolvedValue({ id: 'file-id-123' });
  });

  it('Scenario A: Same Name + Same Hash -> Instant Upload (Duplicate)', async () => {
    // Mock existing file with same name and hash
    mockFindByNameInFolder.mockResolvedValueOnce({
      id: 'existing-id',
      name: 'test.png',
      content_hash: mocks.computedHash,
      storage_key: 'existing-key',
      size: 7,
      mime_type: 'image/png',
    });

    const result = await storeFile(env, file, { folderId: 'root' });

    expect(result.instantUpload).toBe(true);
    expect(result.isDuplicate).toBe(true);
    expect(result.id).toBe('existing-id');
    expect(mockCreate).not.toHaveBeenCalled(); // No new DB record
    expect(env.R2_BUCKET.put).not.toHaveBeenCalled(); // No R2 upload
  });

  it('Scenario B: Same Name + Diff Hash -> Auto Rename', async () => {
    const existingFile = {
      id: 'existing-id',
      name: 'test.png',
      content_hash: 'diff-hash', // Different hash
    };

    // 1. storeFile checking 'test.png' -> Found
    mockFindByNameInFolder.mockResolvedValueOnce(existingFile);

    // 2. generateUniqueName checking 'test.png' -> Found (enter loop)
    mockFindByNameInFolder.mockResolvedValueOnce(existingFile);

    // 3. generateUniqueName checking 'test (1).png' -> Not Found (exit loop)
    mockFindByNameInFolder.mockResolvedValueOnce(null);

    // Mock blob utils (new blob)
    mocks.getBlobByHash.mockResolvedValue(null);

    const result = await storeFile(env, file, { folderId: 'root' });

    expect(result.name).toBe('test (1).png'); // Renamed
    expect(result.isDuplicate).toBeUndefined();
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'test (1).png',
        originalName: 'test.png',
      })
    );
    expect(env.R2_BUCKET.put).toHaveBeenCalled();
  });

  it('Scenario C: New File -> Normal Upload', async () => {
    mockFindByNameInFolder.mockResolvedValue(null);
    mocks.getBlobByHash.mockResolvedValue(null);

    const result = await storeFile(env, file, { folderId: 'root' });

    expect(result.name).toBe('test.png');
    expect(mockCreate).toHaveBeenCalled();
    expect(env.R2_BUCKET.put).toHaveBeenCalled();
    const putBody = env.R2_BUCKET.put.mock.calls[0][1];
    expect(putBody.byteLength).toBe(file.size);
  });

  it('rejects caller-provided contentHash values that are not SHA-256 hex', async () => {
    await expect(
      storeFile(env, file, {
        folderId: 'root',
        contentHash: 'https://attacker.example/payload.html',
      })
    ).rejects.toThrow('Invalid contentHash');

    expect(env.R2_BUCKET.put).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('rejects caller-provided contentHash values that do not match uploaded bytes', async () => {
    mockFindByNameInFolder.mockResolvedValue(null);

    await expect(
      storeFile(env, file, {
        folderId: 'root',
        contentHash: mocks.spoofedHash,
      })
    ).rejects.toThrow('contentHash does not match file content');

    expect(mocks.getBlobByHash).not.toHaveBeenCalled();
    expect(env.R2_BUCKET.put).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('rejects caller-provided originalHash values that are not SHA-256 hex', async () => {
    await expect(
      storeFile(env, file, {
        folderId: 'root',
        originalHash: 'not-a-sha256',
      })
    ).rejects.toThrow('Invalid originalHash');

    expect(env.R2_BUCKET.put).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('re-uploads to R2 and recreates blob when createBlob conflicts and incrementRefCount loses to concurrent delete', async () => {
    mockFindByNameInFolder.mockResolvedValue(null);
    mocks.getBlobByHash.mockResolvedValueOnce(null);
    mocks.createBlob
      .mockResolvedValueOnce(false) // conflict with about-to-be-deleted blob
      .mockResolvedValueOnce(true); // re-created after re-upload
    mocks.incrementRefCount.mockResolvedValueOnce(false); // concurrently deleted before increment

    const result = await storeFile(env, file, { folderId: 'root' });

    expect(result.id).toBe('file-id-123');
    expect(result.storageKey).toBe(mocks.computedHash);
    expect(env.R2_BUCKET.put).toHaveBeenCalledTimes(2);
    expect(mocks.createBlob).toHaveBeenCalledTimes(2);
    expect(mocks.incrementRefCount).toHaveBeenCalledTimes(1);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('compensates blob ref_count via decrementRefCount when fileRepo.create fails on CAS upload', async () => {
    mockFindByNameInFolder.mockResolvedValue(null);
    mocks.getBlobByHash.mockResolvedValueOnce({ content_hash: mocks.computedHash });
    mocks.incrementRefCount.mockResolvedValueOnce(true);
    mockCreate.mockRejectedValueOnce(new Error('D1 constraint error'));

    await expect(storeFile(env, file, { folderId: 'root' })).rejects.toThrow('D1 constraint error');

    expect(mocks.decrementRefCount).toHaveBeenCalledTimes(1);
    expect(mocks.decrementRefCount).toHaveBeenCalledWith(env, mocks.computedHash);
  });

  it('cleans up uploaded fallback R2 object when fileRepo.create fails without contentHash', async () => {
    mockFindByNameInFolder.mockResolvedValue(null);
    mocks.sha256Hex.mockRejectedValueOnce(new Error('crypto unavailable'));
    mockCreate.mockRejectedValueOnce(new Error('D1 insert failed'));

    await expect(storeFile(env, file, { folderId: 'root' })).rejects.toThrow('D1 insert failed');

    expect(env.R2_BUCKET.put).toHaveBeenCalledTimes(1);
    const uploadedKey = env.R2_BUCKET.put.mock.calls[0][0];
    expect(uploadedKey).toMatch(/^fallback-/);
    expect(env.R2_BUCKET.delete).toHaveBeenCalledTimes(1);
    expect(env.R2_BUCKET.delete).toHaveBeenCalledWith(uploadedKey);
    expect(mocks.decrementRefCount).not.toHaveBeenCalled();
  });
});
