import { describe, expect, it, vi } from 'vitest';

import { chunkArray, runBatched } from '../batch';

describe('chunkArray', () => {
  it('splits into max-size chunks with a shorter tail', () => {
    expect(chunkArray([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunkArray([1, 2], 2)).toEqual([[1, 2]]);
    expect(chunkArray([], 2)).toEqual([]);
  });

  it('rejects non-positive sizes', () => {
    expect(() => chunkArray([1], 0)).toThrow(RangeError);
  });
});

describe('runBatched', () => {
  it('serializes batches and stops at the first failure', async () => {
    const seen = [];
    const handler = vi.fn(async (batch) => {
      seen.push(batch);
      return batch[0] !== 'b3'; // 第二批失败
    });

    const ok = await runBatched(['a1', 'a2', 'b1', 'b2', 'b3', 'c1'], 2, handler);
    expect(ok).toBe(false);
    // 失败批（b3 批）自身也会执行一次，但 c1 批不再执行
    expect(seen).toEqual([['a1', 'a2'], ['b1', 'b2'], ['b3', 'c1']]);
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it('returns true for an empty set without invoking the handler', async () => {
    const handler = vi.fn();
    expect(await runBatched([], 100, handler)).toBe(true);
    expect(handler).not.toHaveBeenCalled();
  });

  it('returns true when all batches succeed', async () => {
    const ok = await runBatched([1, 2, 3], 2, async () => true);
    expect(ok).toBe(true);
  });
});
