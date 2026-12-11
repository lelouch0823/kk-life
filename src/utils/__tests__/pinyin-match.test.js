import { describe, expect, it } from 'vitest';
import {
  buildHighlightSegmentsFromIndices,
  isPinyinCandidateQuery,
  matchTextWithPinyin,
  sanitizePinyinInput,
} from '../../../shared/utils/pinyin-match.js';

describe('shared/utils/pinyin-match', () => {
  it('sanitizes IME apostrophes and classifies pinyin candidates accurately', () => {
    expect(sanitizePinyinInput("h'h's")).toBe('hhs');
    expect(sanitizePinyinInput('m’g  ')).toBe('mg');
    expect(sanitizePinyinInput("ke'lao'ding")).toBe('kelaoding');

    expect(isPinyinCandidateQuery('mg')).toBe(true);
    expect(isPinyinCandidateQuery("m'g")).toBe(true);
    expect(isPinyinCandidateQuery('migong')).toBe(true);
    expect(isPinyinCandidateQuery('小号 mg')).toBe(true);
    expect(isPinyinCandidateQuery('迷宫')).toBe(false);
    expect(isPinyinCandidateQuery('ASCCLD1')).toBe(false);
    expect(isPinyinCandidateQuery('SKU-001')).toBe(false);
    expect(isPinyinCandidateQuery('')).toBe(false);
  });

  it('matches full pinyin, partial prefix, initials, IME apostrophes, and multi-token CJK+pinyin', () => {
    const mgHit = matchTextWithPinyin('小号迷宫碟', 'mg');
    expect(mgHit.matched).toBe(true);
    expect(mgHit.kind).toBe('pinyin');
    expect(mgHit.indices).toEqual([2, 3]);

    const imeHit = matchTextWithPinyin('小号迷宫碟', "m'g");
    expect(imeHit.matched).toBe(true);
    expect(imeHit.indices).toEqual([2, 3]);

    const partialHit = matchTextWithPinyin('小号迷宫碟', 'migo');
    expect(partialHit.matched).toBe(true);
    expect(partialHit.indices).toEqual([2, 3]);

    const fullHit = matchTextWithPinyin('大号克劳丁汤盘', 'kelaoding');
    expect(fullHit.matched).toBe(true);
    expect(fullHit.indices).toEqual([2, 3, 4]);

    const initialHit = matchTextWithPinyin('大号克劳丁汤盘', 'kld');
    expect(initialHit.matched).toBe(true);
    expect(initialHit.indices).toEqual([2, 3, 4]);

    const multiTokenHit = matchTextWithPinyin('大号克劳丁汤盘', 'kld tp');
    expect(multiTokenHit.matched).toBe(true);
    expect(multiTokenHit.indices).toEqual([2, 3, 4, 5, 6]);

    const mixedHit = matchTextWithPinyin('小号迷宫托盘', '小号 mg');
    expect(mixedHit.matched).toBe(true);
    expect(mixedHit.indices).toEqual([0, 1, 2, 3]);

    const categoryHit = matchTextWithPinyin('深盘与汤盘', 'tp');
    expect(categoryHit.matched).toBe(true);
    expect(categoryHit.indices).toEqual([3, 4]);

    const vHit = matchTextWithPinyin('绿茶香氛蜡烛', 'lvcha');
    expect(vHit.matched).toBe(true);
    expect(vHit.indices).toEqual([0, 1]);
  });

  it('ranks exact/direct matches above pinyin matches and builds clean highlight segments', () => {
    const direct = matchTextWithPinyin('迷宫碟', '迷宫');
    const pinyinPrefix = matchTextWithPinyin('迷宫碟', 'migong');
    const pinyinMid = matchTextWithPinyin('小号迷宫碟', 'migong');

    expect(direct.score).toBeGreaterThan(pinyinPrefix.score);
    expect(pinyinPrefix.score).toBeGreaterThan(pinyinMid.score);

    expect(buildHighlightSegmentsFromIndices('小号迷宫碟', pinyinMid.indices)).toEqual([
      { text: '小号', highlighted: false },
      { text: '迷宫', highlighted: true },
      { text: '碟', highlighted: false },
    ]);
  });
});
