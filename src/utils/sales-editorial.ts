/**
 * 销售端 Editorial Ivory 辅助工具（纯函数，无框架耦合）
 */

const SWATCH_RULES: Array<{ keywords: string[]; cssVar: string; lightBorder?: boolean }> = [
  { keywords: ['黑', 'black', 'obsidian', 'noir', '玄'], cssVar: 'var(--swatch-obsidian)' },
  { keywords: ['棕', '焦糖', '驼', '咖', 'brown', 'camel', 'cognac', 'tan'], cssVar: 'var(--swatch-caramel)' },
  { keywords: ['白', '象牙', '米白', 'white', 'ivory', 'cream', 'ecru'], cssVar: 'var(--swatch-ivory)', lightBorder: true },
  { keywords: ['燕麦', '亚麻', '米', '浅卡其', 'oat', 'beige', 'linen', 'sand'], cssVar: 'var(--swatch-oat)', lightBorder: true },
  { keywords: ['金', '香槟', '黄', 'gold', 'champagne', 'amber'], cssVar: 'var(--swatch-champagne)' },
  { keywords: ['灰', '炭', '银', 'gray', 'grey', 'charcoal', 'slate', 'silver'], cssVar: 'var(--swatch-charcoal)' },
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
