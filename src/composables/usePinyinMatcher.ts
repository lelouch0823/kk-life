/**
 * 前端响应式拼音匹配桥接层（与 `shared/utils/pinyin-match-browser.js` 100% 导出同构）
 * ==============================================================================
 *
 * - 纯字符串工具（清洗 / 候选判定 / 高亮分段）直接来自 < 2 kB 的 `pinyin-query-utils.js`；
 * - 生产 Vite 构建下，`browserPinyinAliasPlugin()` 会把 `src/**`（含 `SalesFilterDrawer`、
 *   `ProductSearchBar` 等存量组件）对 `shared/utils/pinyin-match.js` 的导入统一分流到本模块，
 *   而本模块与 `shared/**` 对 `pinyin-match.js` 的导入分流到 `shared/utils/pinyin-match-browser.js`，
 *   做到零循环、零 `shared/ -> vue` 反向依赖，同时让所有前端 `computed`/模板自动订阅 `pinyinEngineVersion`；
 * - 首次命中拉丁拼音查询时异步加载 `pinyin-vendor`（186.86 kB），完成后递增 `pinyinEngineVersion`
 *   驱动未改动输入词的 `computed` 自动重算高亮与筛选结果。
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
  matchTextWithPinyin as baseMatchTextWithPinyin,
  matchTextWithPinyinAsync,
  onPinyinLoaded,
} from '../../shared/utils/pinyin-match.js';

export {
  buildHighlightSegmentsFromIndices,
  ensurePinyinLoaded,
  isPinyinCandidateQuery,
  isPinyinLoaded,
  matchTextWithPinyinAsync,
  onPinyinLoaded,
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
  return baseMatchTextWithPinyin(text, rawQuery);
}

// 与 shared/utils/pinyin-match.js 保持同名主导出，确保经 Vite 分流后的存量调用方零改动获得响应式重算
export const matchTextWithPinyin = matchTextWithPinyinReactive;
