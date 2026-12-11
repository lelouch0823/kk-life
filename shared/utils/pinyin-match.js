import { match as pinyinMatch } from 'pinyin-pro';

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const ASCII_LETTER_RE = /[a-z]/i;
const IME_APOSTROPHE_RE = /['’‘`]/g;
const PURE_PINYIN_RE = /^[a-z'’‘`\s]+$/i;
const CODE_DIGIT_OR_SYMBOL_RE = /[0-9\-_/.:#]/;

const PINYIN_MATCH_OPTIONS = Object.freeze({
  continuous: true,
  precision: 'start',
  insensitive: true,
  v: true,
});

/**
 * 清理用户输入中的 IME 拼音分隔符（如 iOS/macOS 输入法未上屏时的 h'h's、m'g、ke'lao'ding）
 * @param {string} raw
 * @returns {string}
 */
export function sanitizePinyinInput(raw = '') {
  return String(raw ?? '')
    .replace(IME_APOSTROPHE_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 判断查询词是否适合走拼音匹配（纯英文字母/拼音，或中英混合无数字款号符号，且长度合理）
 * @param {string} raw
 * @returns {boolean}
 */
export function isPinyinCandidateQuery(raw = '') {
  const cleaned = sanitizePinyinInput(raw);
  if (!cleaned || cleaned.length > 40) return false;
  if (!ASCII_LETTER_RE.test(cleaned)) return false;
  if (PURE_PINYIN_RE.test(cleaned)) return true;
  // 中拼混合（如「小号 mg」「克劳 tp」），排除含数字/横杠的款号/SKU 查询
  if (CJK_CHAR_RE.test(cleaned) && !CODE_DIGIT_OR_SYMBOL_RE.test(cleaned)) {
    return true;
  }
  return false;
}

/**
 * 在目标字符串中做精确/子串直接匹配，返回命中的字符下标数组
 * @param {string} source
 * @param {string} needle
 * @returns {number[] | null}
 */
function findDirectSubstringIndices(source, needle) {
  if (!source || !needle) return null;
  const idx = source.toLowerCase().indexOf(needle.toLowerCase());
  if (idx < 0) return null;
  const indices = [];
  for (let i = idx; i < idx + needle.length; i += 1) {
    indices.push(i);
  }
  return indices;
}

/**
 * 对单个词元尝试直接子串匹配或连续拼音匹配
 * @param {string} source
 * @param {string} token
 * @returns {{ matched: boolean, indices: number[], kind: 'direct' | 'pinyin' | 'none', isPrefix: boolean }}
 */
function matchSingleToken(source, token) {
  if (!source || !token) {
    return { matched: false, indices: [], kind: 'none', isPrefix: false };
  }

  const directIndices = findDirectSubstringIndices(source, token);
  if (directIndices) {
    return {
      matched: true,
      indices: directIndices,
      kind: 'direct',
      isPrefix: directIndices[0] === 0,
    };
  }

  // 仅当目标文本包含汉字且词元具备拼音特征时，才调用 pinyin-pro 连续前缀匹配
  if (CJK_CHAR_RE.test(source) && ASCII_LETTER_RE.test(token) && !CODE_DIGIT_OR_SYMBOL_RE.test(token)) {
    const compactToken = token.replace(/\s+/g, '');
    if (compactToken) {
      const hit = pinyinMatch(source, compactToken, PINYIN_MATCH_OPTIONS);
      if (Array.isArray(hit) && hit.length > 0) {
        return {
          matched: true,
          indices: hit,
          kind: 'pinyin',
          isPrefix: hit[0] === 0,
        };
      }
    }
  }

  return { matched: false, indices: [], kind: 'none', isPrefix: false };
}

/**
 * 综合文本与拼音匹配（支持原文子串、全拼、首字母缩写、IME 未上屏带撇号拼音、中拼混输与空格多词）
 * 返回匹配类型、排序权重分以及精确命中的字符下标（供前端高亮渲染）
 *
 * @param {string} text
 * @param {string} rawQuery
 * @returns {{ matched: boolean, score: number, kind: 'exact' | 'direct' | 'pinyin' | 'none', indices: number[] }}
 */
export function matchTextWithPinyin(text, rawQuery) {
  const source = String(text ?? '');
  const trimmedRaw = String(rawQuery ?? '').trim();
  if (!source || !trimmedRaw) {
    return { matched: false, score: 0, kind: 'none', indices: [] };
  }

  const cleaned = sanitizePinyinInput(trimmedRaw);
  if (!cleaned) {
    return { matched: false, score: 0, kind: 'none', indices: [] };
  }

  const lowerSource = source.toLowerCase();
  const lowerRaw = trimmedRaw.toLowerCase();
  const lowerCleaned = cleaned.toLowerCase();

  // 1. 原文精确命中 / 直接子串命中（最高权重）
  if (lowerSource === lowerRaw || lowerSource === lowerCleaned) {
    return {
      matched: true,
      score: 120,
      kind: 'exact',
      indices: Array.from({ length: source.length }, (_, i) => i),
    };
  }

  const directRaw = findDirectSubstringIndices(source, trimmedRaw);
  if (directRaw) {
    return {
      matched: true,
      score: directRaw[0] === 0 ? 105 : 90,
      kind: 'direct',
      indices: directRaw,
    };
  }

  if (cleaned !== trimmedRaw) {
    const directCleaned = findDirectSubstringIndices(source, cleaned);
    if (directCleaned) {
      return {
        matched: true,
        score: directCleaned[0] === 0 ? 102 : 88,
        kind: 'direct',
        indices: directCleaned,
      };
    }
  }

  // 2. 整体去空格连续拼音匹配（如「mi gong」「m'g」「migong」「kelaoding」「kld」）
  const compactQuery = cleaned.replace(/\s+/g, '');
  if (
    compactQuery &&
    CJK_CHAR_RE.test(source) &&
    ASCII_LETTER_RE.test(compactQuery) &&
    !CODE_DIGIT_OR_SYMBOL_RE.test(compactQuery)
  ) {
    const wholePinyinHit = pinyinMatch(source, compactQuery, PINYIN_MATCH_OPTIONS);
    if (Array.isArray(wholePinyinHit) && wholePinyinHit.length > 0) {
      const isPrefix = wholePinyinHit[0] === 0;
      const isFullSyllableHint = compactQuery.length > wholePinyinHit.length;
      return {
        matched: true,
        score: (isPrefix ? 76 : 62) + (isFullSyllableHint ? 6 : 0),
        kind: 'pinyin',
        indices: wholePinyinHit,
      };
    }
  }

  // 3. 空格多词联合匹配（如「小号 迷宫」「xh mg」「kld tp」「小号 mg」）
  const tokens = cleaned.split(/\s+/).filter(Boolean).slice(0, 4);
  if (tokens.length >= 2) {
    const mergedIndices = new Set();
    let allDirect = true;
    let anyPrefix = false;

    for (const token of tokens) {
      const tokenResult = matchSingleToken(source, token);
      if (!tokenResult.matched) {
        return { matched: false, score: 0, kind: 'none', indices: [] };
      }
      if (tokenResult.kind !== 'direct') allDirect = false;
      if (tokenResult.isPrefix) anyPrefix = true;
      for (const idx of tokenResult.indices) {
        mergedIndices.add(idx);
      }
    }

    const sortedIndices = [...mergedIndices].sort((a, b) => a - b);
    return {
      matched: true,
      score: allDirect ? (anyPrefix ? 86 : 82) : anyPrefix ? 60 : 54,
      kind: allDirect ? 'direct' : 'pinyin',
      indices: sortedIndices,
    };
  }

  return { matched: false, score: 0, kind: 'none', indices: [] };
}

/**
 * 将字符下标数组合并为有序的高亮分段（无 HTML 拼接，供前端安全渲染 <mark>）
 * @param {string} text
 * @param {number[]} indices
 * @returns {Array<{ text: string, highlighted: boolean }>}
 */
export function buildHighlightSegmentsFromIndices(text, indices = []) {
  const source = String(text ?? '');
  if (!source) return [];
  if (!Array.isArray(indices) || indices.length === 0) {
    return [{ text: source, highlighted: false }];
  }

  const indexSet = new Set(
    indices.filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < source.length)
  );
  if (indexSet.size === 0) {
    return [{ text: source, highlighted: false }];
  }

  const segments = [];
  let cursor = 0;
  while (cursor < source.length) {
    const highlighted = indexSet.has(cursor);
    let end = cursor + 1;
    while (end < source.length && indexSet.has(end) === highlighted) {
      end += 1;
    }
    segments.push({
      text: source.slice(cursor, end),
      highlighted,
    });
    cursor = end;
  }

  return segments;
}
