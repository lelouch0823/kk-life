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
  fullText: string;
}

/**
 * 格式化 Editorial 零售标价（仅面向公开零售价：千分位分隔、整数去 .00、带角分保留两位）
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
  let symbol = '¥';
  try {
    const parts = new Intl.NumberFormat(locale, { style: 'currency', currency }).formatToParts(1);
    symbol = parts.find((part) => part.type === 'currency')?.value ?? '¥';
  } catch {
    symbol = '¥';
  }

  const isWhole = Math.abs(value - Math.round(value)) < 1e-6;
  if (isWhole) {
    const intPart = Math.round(value).toLocaleString(locale);
    return { symbol, int: intPart, dec: '', fullText: `${symbol}${intPart}` };
  }

  const fixed = value.toLocaleString(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const dotIdx = fixed.lastIndexOf('.');
  const intPart = dotIdx < 0 ? fixed : fixed.slice(0, dotIdx);
  const decPart = dotIdx < 0 ? '' : fixed.slice(dotIdx + 1);
  return {
    symbol,
    int: intPart,
    dec: decPart,
    fullText: decPart ? `${symbol}${intPart}.${decPart}` : `${symbol}${intPart}`,
  };
}

export interface HighlightSegment {
  text: string;
  highlighted: boolean;
}

/**
 * 纯文本切分高亮（不拼接 HTML，彻底规避 XSS 风险）
 */
export function splitHighlightSegments(text: string, query: string): HighlightSegment[] {
  const source = String(text || '');
  const keyword = String(query || '').trim();
  if (!source) return [];
  if (!keyword) return [{ text: source, highlighted: false }];

  const lowerSource = source.toLowerCase();
  const lowerKeyword = keyword.toLowerCase();
  const segments: HighlightSegment[] = [];
  let cursor = 0;

  while (cursor < source.length) {
    const matchIndex = lowerSource.indexOf(lowerKeyword, cursor);
    if (matchIndex === -1) {
      segments.push({ text: source.slice(cursor), highlighted: false });
      break;
    }
    if (matchIndex > cursor) {
      segments.push({ text: source.slice(cursor, matchIndex), highlighted: false });
    }
    segments.push({
      text: source.slice(matchIndex, matchIndex + keyword.length),
      highlighted: true,
    });
    cursor = matchIndex + keyword.length;
  }

  return segments;
}
