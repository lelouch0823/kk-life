import { describe, expect, it, vi } from 'vitest';

import { chunkArray, executeBatchChunks } from '../batch.js';

describe('db batch helpers', () => {
  it('chunks arrays with a caller-provided chunk size', () => {
    expect(chunkArray([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunkArray([], 2)).toEqual([]);
    expect(chunkArray([1, 2, 3], 2.9)).toEqual([[1, 2], [3]]);
  });

  it('rejects non-finite or < 1 chunk sizes to prevent NaN infinite loops', () => {
    expect(() => chunkArray([1, 2], Number.NaN)).toThrow(RangeError);
    expect(() => chunkArray([1, 2], Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => chunkArray([1, 2], 0)).toThrow(RangeError);
    expect(() => chunkArray([1, 2], -3)).toThrow(RangeError);
    expect(() => chunkArray([1, 2], 0.5)).toThrow(RangeError);
  });

  it('flattens all D1 batch results across chunk boundaries', async () => {
    const db = {
      batch: vi
        .fn()
        .mockResolvedValueOnce([{ meta: { changes: 1 } }, { meta: { changes: 1 } }])
        .mockResolvedValueOnce([{ meta: { changes: 1 } }]),
    };
    const statements = [{ id: 1 }, { id: 2 }, { id: 3 }];

    const results = await executeBatchChunks(db, statements, 2);

    expect(db.batch).toHaveBeenCalledTimes(2);
    expect(db.batch.mock.calls).toEqual([[[{ id: 1 }, { id: 2 }]], [[{ id: 3 }]]]);
    expect(results).toEqual([
      { meta: { changes: 1 } },
      { meta: { changes: 1 } },
      { meta: { changes: 1 } },
    ]);
  });

  it('clamps executeBatchChunks chunkSize to D1_MAX_BATCH_SIZE (100)', async () => {
    const db = {
      batch: vi.fn(async (chunk) => chunk.map(() => ({ meta: { changes: 1 } }))),
    };
    const statements = Array.from({ length: 125 }, (_, i) => ({ id: i + 1 }));

    const results = await executeBatchChunks(db, statements, 250);

    expect(db.batch).toHaveBeenCalledTimes(2);
    expect(db.batch.mock.calls[0][0]).toHaveLength(100);
    expect(db.batch.mock.calls[1][0]).toHaveLength(25);
    expect(results).toHaveLength(125);
  });

  it('returns empty array on empty statements and rejects invalid chunkSize for non-empty batches', async () => {
    const db = { batch: vi.fn() };
    expect(await executeBatchChunks(db, [], 100)).toEqual([]);
    expect(db.batch).not.toHaveBeenCalled();
    await expect(executeBatchChunks(db, [{ id: 1 }], Number.NaN)).rejects.toThrow(RangeError);
  });
});
