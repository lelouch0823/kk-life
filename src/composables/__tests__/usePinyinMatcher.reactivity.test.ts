import { afterEach, describe, expect, it, vi } from 'vitest';
import { computed, nextTick, ref } from 'vue';

// 模拟生产 Vite 构建中 browserPinyinAliasPlugin 将 usePinyinMatcher -> pinyin-match.js 分流至浏览器懒加载引擎
vi.mock('../../../shared/utils/pinyin-match.js', async () => {
  return import('../../../shared/utils/pinyin-match-browser.js');
});

import * as browserPinyinEngine from '../../../shared/utils/pinyin-match-browser.js';
import {
  isPinyinLoaded,
  matchTextWithPinyin,
  matchTextWithPinyinAsync,
  onPinyinLoaded,
  pinyinEngineVersion,
} from '../usePinyinMatcher';

describe('usePinyinMatcher reactive recomputation (production browser alias parity)', () => {
  afterEach(() => {
    browserPinyinEngine.__resetPinyinEngineForTests();
  });

  it('re-evaluates Vue computed properties automatically when lazy pinyin-vendor finishes loading without mutating query', async () => {
    const realPinyin = await import('pinyin-pro');
    let resolveLoad: (() => void) | null = null;
    const importer = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveLoad = () => resolve({ match: realPinyin.match });
        })
    );
    browserPinyinEngine.__setPinyinImporterForTests(importer);

    const query = ref('mg');
    const items = ['香氛蜡烛', '小号迷宫碟', '陶瓷平盘'];
    const filtered = computed(() =>
      items.filter((name) => matchTextWithPinyin(name, query.value).matched)
    );

    // 冷启动阶段同步返回空匹配，但后台自动触发一次 pinyin-pro 动态导入
    expect(isPinyinLoaded()).toBe(false);
    expect(filtered.value).toEqual([]);
    expect(importer).toHaveBeenCalledTimes(1);

    const versionBefore = pinyinEngineVersion.value;

    // 模拟 pinyin-vendor 异步到达：无需用户再改 query，computed 立即自动刷新命中结果
    resolveLoad?.();
    await nextTick();
    // 等待 promise 微任务完成并触发通知
    await new Promise((resolve) => setTimeout(resolve, 0));
    await nextTick();

    expect(isPinyinLoaded()).toBe(true);
    expect(pinyinEngineVersion.value).toBeGreaterThan(versionBefore);
    expect(filtered.value).toEqual(['小号迷宫碟']);
  });

  it('exposes full isomorphic API surface (matchTextWithPinyinAsync, onPinyinLoaded)', async () => {
    const realPinyin = await import('pinyin-pro');
    browserPinyinEngine.__setPinyinImporterForTests(async () => ({ match: realPinyin.match }));

    const readySpy = vi.fn();
    const unsub = onPinyinLoaded(readySpy);

    const hit = await matchTextWithPinyinAsync('大号克劳丁汤盘', 'kld');
    expect(hit.matched).toBe(true);
    expect(hit.indices).toEqual([2, 3, 4]);
    expect(readySpy).toHaveBeenCalledTimes(1);

    unsub();
  });
});
