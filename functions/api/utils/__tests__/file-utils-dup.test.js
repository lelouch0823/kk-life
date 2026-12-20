import { describe, it, expect, vi, beforeEach } from 'vitest';
import { storeFile } from '../file-utils.js';

const mocks = vi.hoisted(() => ({
  computedHash: 'a'.repeat(64),
  spoofedHash: 'b'.repeat(64),
  sha256Hex: vi.fn(async () => 'a'.repeat(64)),
  claimOrUploadCasBlob: vi.fn(),
  decrementRefCount: vi.fn(),
}));

// Mock dependencies
vi.mock('../id.js', () => ({
  generateId: () => 'file-id-123',
  now: () => 1000,
  sha256Hex: mocks.sha256Hex,
}));

vi.mock('../blob-utils.js', () => ({
  claimOrUploadCasBlob: mocks.claimOrUploadCasBlob,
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
    mocks.claimOrUploadCasBlob.mockImplementation(async (_env, { hash, size, mimeType }) => ({
      storageKey: `cas/${hash}/unit-uuid`,
      size,
      mimeType,
      instantUpload: false,
      claimedBlobRef: true,
    }));
    mocks.decrementRefCount.mockResolvedValue(false);
    mockCreate.mockResolvedValue({ id: 'file-id-123' });
  });

  it('Scenario A: Same Name + Same Hash -> Instant Upload (Duplicate)', async () => {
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
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mocks.claimOrUploadCasBlob).not.toHaveBeenCalled();
  });

  it('Scenario B: Same Name + Diff Hash -> Auto Rename', async () => {
    const existingFile = {
      id: 'existing-id',
      name: 'test.png',
      content_hash: 'diff-hash',
    };

    mockFindByNameInFolder.mockResolvedValueOnce(existingFile);
    mockFindByNameInFolder.mockResolvedValueOnce(existingFile);
    mockFindByNameInFolder.mockResolvedValueOnce(null);

    const result = await storeFile(env, file, { folderId: 'root' });

    expect(result.name).toBe('test (1).png');
    expect(result.isDuplicate).toBeUndefined();
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'test (1).png',
        originalName: 'test.png',
        storageKey: `cas/${mocks.computedHash}/unit-uuid`,
      })
    );
    expect(mocks.claimOrUploadCasBlob).toHaveBeenCalledTimes(1);
  });

  it('Scenario C: New File -> Delegates to unified CAS state machine with immutable key', async () => {
    mockFindByNameInFolder.mockResolvedValue(null);

    const result = await storeFile(env, file, { folderId: 'root' });

    expect(result.name).toBe('test.png');
    expect(result.storageKey).toBe(`cas/${mocks.computedHash}/unit-uuid`);
    expect(mockCreate).toHaveBeenCalled();
    expect(mocks.claimOrUploadCasBlob).toHaveBeenCalledWith(
      env,
      expect.objectContaining({
        hash: mocks.computedHash,
        mimeType: 'image/png',
        size: file.size,
        tryClaimFirst: true,
      })
    );
    const callArg = mocks.claimOrUploadCasBlob.mock.calls[0][1];
    expect(callArg.body.byteLength).toBe(file.size);
  });

  it('rejects caller-provided contentHash values that are not SHA-256 hex', async () => {
    await expect(
      storeFile(env, file, {
        folderId: 'root',
        contentHash: 'https://attacker.example/payload.html',
      })
    ).rejects.toThrow('Invalid contentHash');

    expect(mocks.claimOrUploadCasBlob).not.toHaveBeenCalled();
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

    expect(mocks.claimOrUploadCasBlob).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('rejects caller-provided originalHash values that are not SHA-256 hex', async () => {
    await expect(
      storeFile(env, file, {
        folderId: 'root',
        originalHash: 'not-a-sha256',
      })
    ).rejects.toThrow('Invalid originalHash');

    expect(mocks.claimOrUploadCasBlob).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('propagates instantUpload flag returned by atomic CAS claim', async () => {
    mockFindByNameInFolder.mockResolvedValue(null);
    mocks.claimOrUploadCasBlob.mockResolvedValueOnce({
      storageKey: `cas/${mocks.computedHash}/claimed-uuid`,
      size: 7,
      mimeType: 'image/png',
      instantUpload: true,
      claimedBlobRef: true,
    });

    const result = await storeFile(env, file, { folderId: 'root' });

    expect(result.instantUpload).toBe(true);
    expect(result.storageKey).toBe(`cas/${mocks.computedHash}/claimed-uuid`);
  });

  it('compensates blob ref_count via decrementRefCount when fileRepo.create fails on CAS upload', async () => {
    mockFindByNameInFolder.mockResolvedValue(null);
    mocks.claimOrUploadCasBlob.mockResolvedValueOnce({
      storageKey: `cas/${mocks.computedHash}/claimed-uuid`,
      size: 7,
      mimeType: 'image/png',
      instantUpload: true,
      claimedBlobRef: true,
    });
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

  it('propagates CAS claim failure errors without creating file row', async () => {
    mockFindByNameInFolder.mockResolvedValue(null);
    mocks.claimOrUploadCasBlob.mockRejectedValueOnce(
      new Error('Failed to claim CAS blob reference')
    );

    await expect(storeFile(env, file, { folderId: 'root' })).rejects.toThrow(
      /Failed to claim CAS blob reference/
    );
    expect(mockCreate).not.toHaveBeenCalled();
  });
});
