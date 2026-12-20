/**
 * 同步拼音匹配入口（供 Cloudflare Workers / Node 后端及同步单测使用）
 * ==================================================================
 *
 * 浏览器构建时由 `vite.config.js` 自动重定向至 `shared/utils/pinyin-match-browser.js`，
 * 使 `pinyin-pro`（186.85 kB）彻底脱离 `/sales` 与 `/admin/products` 首屏静态依赖链，
 * 同时保持服务端同步 API 100% 向后兼容。
 */

import { match as pinyinMatch } from 'pinyin-pro';
import {
  buildHighlightSegmentsFromIndices,
  createPinyinMatcher,
  isPinyinCandidateQuery,
  sanitizePinyinInput,
} from './pinyin-query-utils.js';

export { buildHighlightSegmentsFromIndices, isPinyinCandidateQuery, sanitizePinyinInput };

export const matchTextWithPinyin = createPinyinMatcher(() => pinyinMatch);

export function isPinyinLoaded() {
  return true;
}

export async function ensurePinyinLoaded() {
  return true;
}

export function onPinyinLoaded() {
  return () => {};
}

export async function matchTextWithPinyinAsync(text, rawQuery) {
  return matchTextWithPinyin(text, rawQuery);
}
