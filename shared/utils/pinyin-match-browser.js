/**
 * 浏览器按需懒加载拼音匹配引擎（零顶层 `pinyin-pro` 静态依赖，纯 WinterCG JS）
 * ==============================================================================
 *
 * - 首屏与中文/数字/款号检索永不下载 `pinyin-vendor`（186.85 kB / gzip 85 kB）；
 * - 仅当用户实际输入拉丁拼音候选查询词（或显式调用 `ensurePinyinLoaded()`）时，
 *   通过 Single-Flight `await import('pinyin-pro')` 按需加载并缓存，加载完毕后广播
 *   `onPinyinLoaded` 通知前端响应式计算属性自动重算高亮与筛选结果；
 * - 若动态导入遭遇瞬态网络故障，自动清理并发锁允许后续重试，绝不永久降级。
 */

import {
  buildHighlightSegmentsFromIndices,
  createPinyinMatcher,
  isPinyinCandidateQuery,
  sanitizePinyinInput,
} from './pinyin-query-utils.js';

export { buildHighlightSegmentsFromIndices, isPinyinCandidateQuery, sanitizePinyinInput };

const defaultPinyinImporter = () => import('./pinyin-pro-match-entry.js');

let pinyinImporter = defaultPinyinImporter;
let cachedPinyinMatch = null;
let inflightLoad = null;
const readyListeners = new Set();

function notifyPinyinLoaded() {
  for (const listener of [...readyListeners]) {
    try {
      listener();
    } catch {
      // 忽略单个订阅方异常，保障其他监听正常收到更新
    }
  }
}

export function isPinyinLoaded() {
  return typeof cachedPinyinMatch === 'function';
}

export function onPinyinLoaded(listener) {
  if (typeof listener !== 'function') {
    return () => {};
  }
  readyListeners.add(listener);
  return () => {
    readyListeners.delete(listener);
  };
}

/**
 * 按需动态加载并模块级缓存 `pinyin-pro` 引擎（Single-Flight 防并发重复请求）
 * @returns {Promise<boolean>}
 */
export async function ensurePinyinLoaded() {
  if (typeof cachedPinyinMatch === 'function') {
    return true;
  }
  if (inflightLoad) {
    return inflightLoad;
  }

  let importTask;
  try {
    importTask = Promise.resolve(pinyinImporter());
  } catch (err) {
    importTask = Promise.reject(err);
  }

  inflightLoad = importTask
    .then((mod) => {
      const fn = mod?.match || mod?.default?.match;
      if (typeof fn !== 'function') {
        throw new Error('pinyin-pro module did not expose match()');
      }
      cachedPinyinMatch = fn;
      notifyPinyinLoaded();
      return true;
    })
    .catch((err) => {
      globalThis.console?.warn?.('[pinyin] Failed to lazy-load pinyin-pro engine:', err);
      return false;
    })
    .finally(() => {
      inflightLoad = null;
    });

  return inflightLoad;
}

export const matchTextWithPinyin = createPinyinMatcher(() => cachedPinyinMatch, {
  onPinyinNeeded: () => {
    void ensurePinyinLoaded();
  },
});

/**
 * 异步拼音匹配：仅当查询词属于拼音候选且引擎未就绪时才按需下载 `pinyin-pro`
 */
export async function matchTextWithPinyinAsync(text, rawQuery) {
  if (!isPinyinLoaded() && isPinyinCandidateQuery(rawQuery)) {
    await ensurePinyinLoaded();
  }
  return matchTextWithPinyin(text, rawQuery);
}

/** 测试辅助：自定义动态导入器（用于验证单飞缓存、按需触发与失败可重试） */
export function __setPinyinImporterForTests(customImporter) {
  pinyinImporter = typeof customImporter === 'function' ? customImporter : defaultPinyinImporter;
}

/** 测试辅助：重置浏览器拼音懒加载缓存状态 */
export function __resetPinyinEngineForTests() {
  pinyinImporter = defaultPinyinImporter;
  cachedPinyinMatch = null;
  inflightLoad = null;
  readyListeners.clear();
}
