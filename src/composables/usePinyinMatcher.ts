/**
 * 前端响应式拼音匹配桥接层
 * ============================================================
 *
 * - 纯字符串工具（清洗 / 候选判定 / 高亮分段）直接来自 < 2 kB 的 `pinyin-query-utils.js`；
 * - 拼音引擎通过 `pinyin-match.js` 导入（浏览器 Vite 构建自动映射为按需懒加载的
 *   `pinyin-match-browser.js`，彻底将 186.85 kB `pinyin-vendor` 移出 `/sales` 与
 *   `/admin/products` 首屏同步链路）；
 * - 首次命中拉丁拼音查询时动态加载引擎，完成后递增 `pinyinEngineVersion` 驱动 Vue
 *   模板与 computed 自动重算高亮与筛选列表。
 */

import { ref } from 'vue';
import {
  buildHighlightSegmentsFromIndices,
  isPinyinCandidateQuery,
  sanitizePinyinInput,
} from '../../shared/utils/pinyin-query-utils.js';
import {
  ensurePinyinLoaded,
  isPinyinLoaded,
  matchTextWithPinyin,
  onPinyinLoaded,
} from '../../shared/utils/pinyin-match.js';

export {
  buildHighlightSegmentsFromIndices,
  ensurePinyinLoaded,
  isPinyinCandidateQuery,
  isPinyinLoaded,
  sanitizePinyinInput,
};

export const pinyinEngineVersion = ref(0);

onPinyinLoaded(() => {
  pinyinEngineVersion.value += 1;
});

/**
 * 仅当查询词属于拉丁拼音候选时，按需触发 `pinyin-vendor` 动态加载并模块级缓存
 */
export async function ensurePinyinForQuery(rawQuery: string): Promise<boolean> {
  if (!isPinyinCandidateQuery(rawQuery)) {
    return false;
  }
  return ensurePinyinLoaded();
}

/**
 * 响应式包装的 `matchTextWithPinyin`：读取 `pinyinEngineVersion` 建立 Vue 依赖，
 * 确保首次异步拉取 `pinyin-vendor` 完成后自动刷新高亮与筛选计算属性。
 */
export function matchTextWithPinyinReactive(text: string, rawQuery: string) {
  void pinyinEngineVersion.value;
  return matchTextWithPinyin(text, rawQuery);
}
