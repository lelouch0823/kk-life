// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildHighlightSegmentsFromIndices,
  isPinyinCandidateQuery,
  sanitizePinyinInput,
} from '../pinyin-query-utils.js';
import {
  __resetPinyinEngineForTests,
  __setPinyinImporterForTests,
  ensurePinyinLoaded,
  isPinyinLoaded,
  matchTextWithPinyin,
  matchTextWithPinyinAsync,
  onPinyinLoaded,
} from '../pinyin-match-browser.js';

describe('shared/utils/pinyin-match-browser (lazy browser engine)', () => {
  afterEach(() => {
    __resetPinyinEngineForTests();
  });

  it('keeps pure string utilities synchronous without touching pinyin-pro', () => {
    expect(sanitizePinyinInput("m'g  ")).toBe('mg');
    expect(isPinyinCandidateQuery('migong')).toBe(true);
    expect(isPinyinCandidateQuery('迷宫碟')).toBe(false);
    expect(isPinyinCandidateQuery('SKU-100')).toBe(false);
    expect(buildHighlightSegmentsFromIndices('小号迷宫碟', [2, 3])).toEqual([
      { text: '小号', highlighted: false },
      { text: '迷宫', highlighted: true },
      { text: '碟', highlighted: false },
    ]);
  });

  it('never loads pinyin-pro on empty, Chinese, or SKU queries while keeping direct matching synchronous', async () => {
    const importer = vi.fn(async () => ({ match: vi.fn() }));
    __setPinyinImporterForTests(importer);

    expect(isPinyinLoaded()).toBe(false);
    expect(matchTextWithPinyin('小号迷宫碟', '')).toEqual({
      matched: false,
      score: 0,
      kind: 'none',
      indices: [],
    });
    expect(matchTextWithPinyin('小号迷宫碟', '迷宫')).toMatchObject({
      matched: true,
      kind: 'direct',
      indices: [2, 3],
    });
    expect(matchTextWithPinyin('SKU-001 迷宫碟', 'SKU-001')).toMatchObject({
      matched: true,
      kind: 'direct',
    });

    await matchTextWithPinyinAsync('小号迷宫碟', '迷宫');
    await matchTextWithPinyinAsync('小号迷宫碟', 'ASCCLD1');

    expect(importer).not.toHaveBeenCalled();
    expect(isPinyinLoaded()).toBe(false);
  });

  it('lazy-loads pinyin-pro once via single-flight on Latin pinyin query, notifies listeners, and caches subsequent matches', async () => {
    const realPinyin = await import('pinyin-pro');
    let resolveImport;
    const importer = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveImport = () => resolve({ match: realPinyin.match });
        })
    );
    __setPinyinImporterForTests(importer);

    const readySpy = vi.fn();
    const unsubscribe = onPinyinLoaded(readySpy);

    // 并发多次触发仅执行一次动态导入（Single-Flight）
    const p1 = ensurePinyinLoaded();
    const p2 = matchTextWithPinyinAsync('小号迷宫碟', 'mg');
    expect(importer).toHaveBeenCalledTimes(1);

    resolveImport();
    const [loaded, hit] = await Promise.all([p1, p2]);

    expect(loaded).toBe(true);
    expect(isPinyinLoaded()).toBe(true);
    expect(readySpy).toHaveBeenCalledTimes(1);
    expect(hit).toMatchObject({
      matched: true,
      kind: 'pinyin',
      indices: [2, 3],
    });

    // 后续同步调用直接命中模块缓存，不再重复导入
    const cachedHit = matchTextWithPinyin('大号克劳丁汤盘', 'kld tp');
    expect(cachedHit.matched).toBe(true);
    expect(cachedHit.indices).toEqual([2, 3, 4, 5, 6]);
    expect(importer).toHaveBeenCalledTimes(1);

    unsubscribe();
  });

  it('recovers from transient dynamic import failures without permanently poisoning retries', async () => {
    const realPinyin = await import('pinyin-pro');
    const warnSpy = vi.spyOn(globalThis.console, 'warn').mockImplementation(() => {});
    const importer = vi
      .fn()
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce({ match: realPinyin.match });
    __setPinyinImporterForTests(importer);

    expect(await ensurePinyinLoaded()).toBe(false);
    expect(isPinyinLoaded()).toBe(false);

    // 再次重试应成功恢复
    expect(await ensurePinyinLoaded()).toBe(true);
    expect(isPinyinLoaded()).toBe(true);
    expect(matchTextWithPinyin('小号迷宫碟', "m'g").matched).toBe(true);
    expect(importer).toHaveBeenCalledTimes(2);

    warnSpy.mockRestore();
  });
});
