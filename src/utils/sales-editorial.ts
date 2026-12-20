import {
  buildHighlightSegmentsFromIndices,
  isPinyinCandidateQuery,
  matchTextWithPinyinReactive,
} from '@/composables/usePinyinMatcher';

/**
 * 销售端 Editorial Ivory / Obsidian 辅助工具（纯函数，无框架耦合）
 */

const SWATCH_RULES: Array<{ keywords: string[]; cssVar: string; lightBorder?: boolean }> = [
  { keywords: ['黑', 'black', 'obsidian', 'noir', '玄'], cssVar: 'var(--swatch-obsidian)' },
  { keywords: ['棕', '焦糖', '驼', '咖', 'brown', 'camel', 'cognac', 'tan'], cssVar: 'var(--swatch-caramel)' },
  { keywords: ['白', '象牙', '米白', 'white', 'ivory', 'cream', 'ecru'], cssVar: 'var(--swatch-ivory)', lightBorder: true },
  { keywords: ['杏', '蜜桃', 'apricot', 'peach'], cssVar: 'var(--swatch-apricot)', lightBorder: true },
  { keywords: ['燕麦', '亚麻', '米', '浅卡其', 'oat', 'beige', 'linen', 'sand'], cssVar: 'var(--swatch-oat)', lightBorder: true },
  { keywords: ['卡其', 'khaki'], cssVar: 'var(--swatch-khaki)' },
  { keywords: ['金', '香槟', '黄', 'gold', 'champagne', 'amber'], cssVar: 'var(--swatch-champagne)' },
  { keywords: ['橙', '橘', '砖红', '脏橘', 'orange', 'terracotta', 'coral', 'rust'], cssVar: 'var(--swatch-terracotta)' },
  { keywords: ['灰', '炭', '银', 'gray', 'grey', 'charcoal', 'slate', 'silver'], cssVar: 'var(--swatch-charcoal)' },
  { keywords: ['紫', '梅', '薰衣草', 'purple', 'plum', 'lavender', 'violet'], cssVar: 'var(--swatch-plum)' },
  { keywords: ['红', '酒红', '枣', 'red', 'burgundy', 'wine', 'crimson'], cssVar: 'var(--swatch-burgundy)' },
  { keywords: ['蓝', '藏青', '靛', 'blue', 'navy', 'indigo'], cssVar: 'var(--swatch-navy)' },
  { keywords: ['绿', '墨绿', '橄榄', 'green', 'forest', 'olive', 'sage'], cssVar: 'var(--swatch-forest)' },
  { keywords: ['粉', '裸', '玫瑰', 'pink', 'blush', 'rose', 'nude'], cssVar: 'var(--swatch-blush)' },
];

export interface SwatchStyle {
  backgroundColor: string;
  lightBorder: boolean;
}

export function resolveSwatchStyle(label: string): SwatchStyle {
  const normalized = String(label || '').trim().toLowerCase();
  if (!normalized) {
    return { backgroundColor: 'var(--swatch-taupe)', lightBorder: false };
  }
  for (const rule of SWATCH_RULES) {
    if (rule.keywords.some((kw) => normalized.includes(kw))) {
      return { backgroundColor: rule.cssVar, lightBorder: Boolean(rule.lightBorder) };
    }
  }
  return { backgroundColor: 'var(--swatch-taupe)', lightBorder: false };
}

export function resolveSalesImageUrl(raw: unknown): string {
  const val = String(raw || '').trim();
  if (!val) return '';
  if (val.startsWith('http://') || val.startsWith('https://') || val.startsWith('/file/') || val.startsWith('data:')) {
    return val;
  }
  return `/file/${val}`;
}

export interface FormattedEditorialPrice {
  symbol: string;
  int: string;
  dec: string;
  decimalSeparator: string;
  fullText: string;
}

// 有界 Intl.NumberFormat 缓存（避免高频列表渲染重复构造 Intl 实例，硬上限 32 条防内存膨胀）
const CURRENCY_FORMATTER_CACHE_LIMIT = 32;
const currencyFormatterCache = new Map<string, Intl.NumberFormat>();

function getCachedCurrencyFormatter(
  locale: string,
  currency: string,
  fractionDigits: number
): Intl.NumberFormat | null {
  const cacheKey = `${locale}|${currency}|${fractionDigits}`;
  const existing = currencyFormatterCache.get(cacheKey);
  if (existing) {
    return existing;
  }
  try {
    const formatter = new Intl.NumberFormat(locale, {
      style: 'currency',
      currency,
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits,
    });
    if (currencyFormatterCache.size >= CURRENCY_FORMATTER_CACHE_LIMIT) {
      const oldestKey = currencyFormatterCache.keys().next().value;
      if (oldestKey !== undefined) {
        currencyFormatterCache.delete(oldestKey);
      }
    }
    currencyFormatterCache.set(cacheKey, formatter);
    return formatter;
  } catch {
    return null;
  }
}

/**
 * 格式化 Editorial 零售标价（面向公开零售价）：
 * - 基于有界缓存 Intl.NumberFormat.formatToParts，准确适配多语种千分位与小数分隔符（含欧洲逗号小数）；
 * - 整数去 .00，带角分保留两位。
 */
export function formatEditorialPrice(
  rawPrice: unknown,
  rawCurrency: unknown = 'CNY',
  rawLocale: string = 'zh-CN'
): FormattedEditorialPrice | null {
  if (rawPrice === null || rawPrice === undefined || rawPrice === '') return null;
  const value = Number(rawPrice);
  if (!Number.isFinite(value) || value <= 0) return null;

  const currency = String(rawCurrency || 'CNY').trim().toUpperCase() || 'CNY';
  const locale = String(rawLocale || 'zh-CN').trim() || 'zh-CN';
  const isWhole = Math.abs(value - Math.round(value)) < 1e-6;
  const normalizedValue = isWhole ? Math.round(value) : value;
  const fractionDigits = isWhole ? 0 : 2;

  const formatter = getCachedCurrencyFormatter(locale, currency, fractionDigits);
  if (formatter) {
    const parts = formatter.formatToParts(normalizedValue);
    const symbol = parts.find((part) => part.type === 'currency')?.value ?? '¥';
    const intPart = parts
      .filter((part) => part.type === 'integer' || part.type === 'group')
      .map((part) => part.value)
      .join('');
    const decimalSeparator = parts.find((part) => part.type === 'decimal')?.value ?? '.';
    const decPart = isWhole
      ? ''
      : parts
          .filter((part) => part.type === 'fraction')
          .map((part) => part.value)
          .join('');

    return {
      symbol,
      int: intPart || String(normalizedValue),
      dec: decPart,
      decimalSeparator,
      fullText: decPart ? `${symbol}${intPart}${decimalSeparator}${decPart}` : `${symbol}${intPart}`,
    };
  }

  // 非标准货币码回退格式化
  const fallbackSymbol = currency === 'CNY' ? '¥' : `${currency} `;
  if (isWhole) {
    const intPart = Math.round(value).toLocaleString(locale);
    return {
      symbol: fallbackSymbol,
      int: intPart,
      dec: '',
      decimalSeparator: '.',
      fullText: `${fallbackSymbol}${intPart}`,
    };
  }
  const fixed = normalizedValue.toFixed(2);
  const [rawInt, rawDec = ''] = fixed.split('.');
  const intPart = Number(rawInt).toLocaleString(locale);
  return {
    symbol: fallbackSymbol,
    int: intPart,
    dec: rawDec,
    decimalSeparator: '.',
    fullText: rawDec ? `${fallbackSymbol}${intPart}.${rawDec}` : `${fallbackSymbol}${intPart}`,
  };
}

export interface HighlightSegment {
  text: string;
  highlighted: boolean;
}

/**
 * 纯文本切分高亮（支持中文多词子串 + 拼音全拼/首字母自动高亮，不拼接 HTML 彻底规避 XSS 风险）
 */
export function splitHighlightSegments(
  text: string,
  query: string,
  explicitIndices?: number[]
): HighlightSegment[] {
  const source = String(text || '');
  if (!source) return [];
  if (Array.isArray(explicitIndices) && explicitIndices.length > 0) {
    return buildHighlightSegmentsFromIndices(source, explicitIndices);
  }

  const keyword = String(query || '').trim();
  if (!keyword) return [{ text: source, highlighted: false }];

  const lowerSource = source.toLowerCase();
  const tokens = [
    ...new Set(
      keyword
        .split(/\s+/)
        .map((tk) => tk.trim().toLowerCase())
        .filter(Boolean)
    ),
  ].toSorted((a, b) => b.length - a.length);
  const patterns = tokens.length > 1 ? [keyword.toLowerCase(), ...tokens] : [keyword.toLowerCase()];

  const segments: HighlightSegment[] = [];
  let cursor = 0;
  let anyDirectHit = false;

  while (cursor < source.length) {
    let bestIdx = -1;
    let bestLen = 0;
    for (const pat of patterns) {
      const idx = lowerSource.indexOf(pat, cursor);
      if (idx !== -1 && (bestIdx === -1 || idx < bestIdx || (idx === bestIdx && pat.length > bestLen))) {
        bestIdx = idx;
        bestLen = pat.length;
      }
    }
    if (bestIdx === -1) {
      segments.push({ text: source.slice(cursor), highlighted: false });
      break;
    }
    anyDirectHit = true;
    if (bestIdx > cursor) {
      segments.push({ text: source.slice(cursor, bestIdx), highlighted: false });
    }
    segments.push({
      text: source.slice(bestIdx, bestIdx + bestLen),
      highlighted: true,
    });
    cursor = bestIdx + bestLen;
  }

  if (!anyDirectHit && isPinyinCandidateQuery(keyword)) {
    const pyHit = matchTextWithPinyinReactive(source, keyword);
    if (pyHit.matched && pyHit.indices.length > 0) {
      return buildHighlightSegmentsFromIndices(source, pyHit.indices);
    }
  }

  return segments;
}
