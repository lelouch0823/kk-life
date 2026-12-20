/**
 * B1OCK Index 销售端 Editorial 设计契约与纯格式工具（单一真源）
 * 严格遵循 docs/design-system/status-tone-contract.md 与 minisales-token-contract.md：
 * 仅输出语义 tone / swatchKey / 文案，绝不产出任何 hex/rgba 颜色字符串。
 */

export type SemanticTone = 'primary' | 'success' | 'warning' | 'danger' | 'info' | 'neutral';

export type SwatchKey =
  | 'obsidian'
  | 'caramel'
  | 'ivory'
  | 'apricot'
  | 'oat'
  | 'khaki'
  | 'champagne'
  | 'terracotta'
  | 'charcoal'
  | 'plum'
  | 'burgundy'
  | 'navy'
  | 'forest'
  | 'blush'
  | 'taupe';

export interface SwatchMeta {
  key: SwatchKey;
  lightBorder: boolean;
}

const SWATCH_RULES: Array<{ keywords: string[]; key: SwatchKey; lightBorder?: boolean }> = [
  { keywords: ['黑', 'black', 'obsidian', 'noir', '玄'], key: 'obsidian' },
  { keywords: ['棕', '焦糖', '驼', '咖', 'brown', 'camel', 'cognac', 'tan'], key: 'caramel' },
  { keywords: ['白', '象牙', '米白', 'white', 'ivory', 'cream', 'ecru'], key: 'ivory', lightBorder: true },
  { keywords: ['杏', '蜜桃', 'apricot', 'peach'], key: 'apricot', lightBorder: true },
  { keywords: ['燕麦', '亚麻', '米', '浅卡其', 'oat', 'beige', 'linen', 'sand'], key: 'oat', lightBorder: true },
  { keywords: ['卡其', 'khaki'], key: 'khaki' },
  { keywords: ['金', '香槟', '黄', 'gold', 'champagne', 'amber'], key: 'champagne' },
  { keywords: ['橙', '橘', '砖红', '脏橘', 'orange', 'terracotta', 'coral', 'rust'], key: 'terracotta' },
  { keywords: ['灰', '炭', '银', 'gray', 'grey', 'charcoal', 'slate', 'silver'], key: 'charcoal' },
  { keywords: ['紫', '梅', '薰衣草', 'purple', 'plum', 'lavender', 'violet'], key: 'plum' },
  { keywords: ['红', '酒红', '枣', 'red', 'burgundy', 'wine', 'crimson'], key: 'burgundy' },
  { keywords: ['蓝', '藏青', '靛', 'blue', 'navy', 'indigo'], key: 'navy' },
  { keywords: ['绿', '墨绿', '橄榄', 'green', 'forest', 'olive', 'sage'], key: 'forest' },
  { keywords: ['粉', '裸', '玫瑰', 'pink', 'blush', 'rose', 'nude'], key: 'blush' },
];

export function resolveSwatchMeta(label?: string | null): SwatchMeta {
  const normalized = String(label || '').trim().toLowerCase();
  if (!normalized) {
    return { key: 'taupe', lightBorder: false };
  }
  for (const rule of SWATCH_RULES) {
    if (rule.keywords.some((kw) => normalized.includes(kw))) {
      return { key: rule.key, lightBorder: Boolean(rule.lightBorder) };
    }
  }
  return { key: 'taupe', lightBorder: false };
}

export interface StatusMeta {
  key: string;
  label: string;
  tone: SemanticTone;
}

export const ORDER_STATUS_CONTRACT: Record<string, { label: string; tone: SemanticTone }> = {
  pending: { label: '待审核', tone: 'warning' },
  confirmed: { label: '已确认', tone: 'info' },
  production: { label: '备货中', tone: 'primary' },
  shipping: { label: '运输中', tone: 'info' },
  arrived: { label: '已到店', tone: 'success' },
  fulfilled: { label: '已完成', tone: 'success' },
  delivered: { label: '已完成', tone: 'success' },
  completed: { label: '已完成', tone: 'success' },
  rejected: { label: '已驳回', tone: 'danger' },
  void: { label: '已作废', tone: 'neutral' },
  cancelled: { label: '已作废', tone: 'neutral' },
};

export const PROCUREMENT_STATUS_CONTRACT: Record<string, { label: string; tone: SemanticTone }> = {
  none: { label: '未采购', tone: 'neutral' },
  unprocured: { label: '未采购', tone: 'neutral' },
  planned: { label: '已规划', tone: 'info' },
  ordered: { label: '已下单', tone: 'info' },
  partially_procured: { label: '部分采购', tone: 'warning' },
  fully_procured: { label: '已齐采', tone: 'info' },
  partially_received: { label: '部分到货', tone: 'warning' },
  partially_arrived: { label: '部分到货', tone: 'warning' },
  arrived: { label: '全部到货', tone: 'success' },
  ready: { label: '待发货', tone: 'primary' },
  partially_shipped: { label: '部分出货', tone: 'info' },
  completed: { label: '已完成', tone: 'success' },
  cancelled: { label: '已取消', tone: 'neutral' },
  // 兼容历史别名
  pending_procurement: { label: '待采购', tone: 'warning' },
  in_procurement: { label: '采购中', tone: 'info' },
  received: { label: '已到齐', tone: 'success' },
  in_stock: { label: '现货直出', tone: 'success' },
};

export const DELIVERY_STATUS_CONTRACT: Record<string, { label: string; tone: SemanticTone }> = {
  not_shipped: { label: '未发货', tone: 'neutral' },
  in_transit: { label: '运输中', tone: 'info' },
  delivered: { label: '已送达', tone: 'success' },
  partially_returned: { label: '部分退货', tone: 'warning' },
  returned: { label: '已退货', tone: 'danger' },
};

export const SPACE_TEMPLATE_CONTRACT: Record<string, { label: string; tone: SemanticTone }> = {
  gallery: { label: '画廊', tone: 'neutral' },
  product: { label: '商品', tone: 'primary' },
  portfolio: { label: '作品集', tone: 'info' },
  document: { label: '文档库', tone: 'warning' },
  collection: { label: '合集', tone: 'success' },
};

export function resolveOrderStatus(status?: string | null): StatusMeta {
  const key = String(status || '').trim().toLowerCase();
  const hit = ORDER_STATUS_CONTRACT[key];
  if (hit) {
    return { key, label: hit.label, tone: hit.tone };
  }
  return { key: key || 'pending', label: key || '处理中', tone: 'neutral' };
}

export function resolveProcurementStatus(status?: string | null): StatusMeta | null {
  const key = String(status || '').trim().toLowerCase();
  if (!key || key === 'none' || key === 'unprocured') return null;
  const hit = PROCUREMENT_STATUS_CONTRACT[key];
  return hit ? { key, label: hit.label, tone: hit.tone } : null;
}

export function resolveDeliveryStatus(status?: string | null): StatusMeta | null {
  const key = String(status || '').trim().toLowerCase();
  if (!key || key === 'not_shipped') return null;
  const hit = DELIVERY_STATUS_CONTRACT[key];
  return hit ? { key, label: hit.label, tone: hit.tone } : null;
}

export function resolveSpaceTemplate(template?: string | null): StatusMeta {
  const key = String(template || 'gallery').trim().toLowerCase();
  const hit = SPACE_TEMPLATE_CONTRACT[key];
  return hit ? { key, label: hit.label, tone: hit.tone } : { key: 'gallery', label: '画廊', tone: 'neutral' };
}

export function resolveStockBadge(availableQuantity: number, lowStockThreshold = 3): StatusMeta {
  const qty = Number(availableQuantity || 0);
  if (qty <= 0) {
    return { key: 'out_of_stock', label: '缺货 · 可预订', tone: 'warning' };
  }
  if (qty <= lowStockThreshold) {
    return { key: 'low_stock', label: `低库存 · 仅剩 ${qty} 件`, tone: 'warning' };
  }
  return { key: 'in_stock', label: `现货 ${qty} 件`, tone: 'success' };
}

export function resolveVisualMatchBadge(tier?: string | null, similarity?: number | null): StatusMeta {
  const normalized = String(tier || '').trim().toLowerCase();
  if (normalized === 'exact' || normalized === 'high' || (typeof similarity === 'number' && similarity >= 0.85)) {
    return { key: 'high', label: '高度相似', tone: 'success' };
  }
  if (normalized === 'medium' || normalized === 'shape' || (typeof similarity === 'number' && similarity >= 0.72)) {
    return { key: 'medium', label: '同器型相似', tone: 'info' };
  }
  return { key: 'related', label: '关联参考', tone: 'neutral' };
}

export interface FormattedPrice {
  symbol: string;
  intPart: string;
  decPart: string;
  fullText: string;
  currency: string;
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  CNY: '¥',
  RMB: '¥',
  USD: '$',
  EUR: '€',
  GBP: '£',
  HKD: 'HK$',
  JPY: '¥',
};

export function formatEditorialPrice(
  rawPrice: unknown,
  rawCurrency: unknown = 'CNY'
): FormattedPrice | null {
  if (rawPrice === null || rawPrice === undefined || rawPrice === '') return null;
  const value = Number(rawPrice);
  if (!Number.isFinite(value) || value <= 0) return null;

  const currency = String(rawCurrency || 'CNY').trim().toUpperCase() || 'CNY';
  const symbol = CURRENCY_SYMBOLS[currency] || `${currency} `;
  const isWhole = Math.abs(value - Math.round(value)) < 1e-6;
  const fixed = isWhole ? String(Math.round(value)) : value.toFixed(2);
  const [rawInt, rawDec = ''] = fixed.split('.');
  const intPart = rawInt.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const decPart = rawDec ? `.${rawDec}` : '';

  return {
    symbol,
    intPart,
    decPart,
    fullText: `${symbol}${intPart}${decPart}`,
    currency,
  };
}

export function formatCurrencyAmount(amount: number, currency = 'CNY'): string {
  const formatted = formatEditorialPrice(amount, currency);
  if (formatted) return formatted.fullText;
  const code = String(currency || 'CNY').trim().toUpperCase();
  const symbol = CURRENCY_SYMBOLS[code] || '¥';
  return `${symbol}0`;
}

export function formatRelativeTime(timestamp?: number | string | null): string {
  if (!timestamp) return '';
  const ts = typeof timestamp === 'string' ? Date.parse(timestamp) : Number(timestamp);
  if (!Number.isFinite(ts) || ts <= 0) return '';

  const diffMs = Date.now() - ts;
  if (diffMs < 60 * 1000) return '刚刚';
  const mins = Math.floor(diffMs / (60 * 1000));
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;

  const d = new Date(ts);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function formatDateTime(timestamp?: number | string | null): string {
  if (!timestamp) return '';
  const ts = typeof timestamp === 'string' ? Date.parse(timestamp) : Number(timestamp);
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

export function getTodayDateStr(): string {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function formatFileSize(bytes?: number | null): string {
  const value = Number(bytes || 0);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}
