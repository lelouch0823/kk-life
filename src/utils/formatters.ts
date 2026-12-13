// No hardcoded default messages here
import { IMAGE_EXTENSIONS } from './constants';
import { DateUtils } from './date';
import { useI18n } from '@/composables/useI18n';

/** i18n 翻译函数类型 */
type TranslateFn = (key: string, ...args: unknown[]) => string;

/** 可识别的文件对象 (包含 name/originalName 属性) */
interface FileLike {
  name?: string;
  originalName?: string;
}

/**
 * 获取当前活跃语言区域（响应式同步 useI18n().locale，无环境时回退 zh-CN）
 */
function resolveActiveLocale(explicitLocale?: string): string {
  if (explicitLocale) return explicitLocale;
  try {
    const { locale } = useI18n();
    return locale?.value || 'zh-CN';
  } catch {
    return 'zh-CN';
  }
}

/**
 * 格式化文件大小（防护负数、NaN、非有限值与 <1 字节小数，避免产出 NaN undefined）
 */
export const formatSize = (bytes: number, t?: TranslateFn): string => {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) {
    return t ? `0 ${t('formatters.units.B')}` : '0 B';
  }
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const rawIndex = Math.floor(Math.log(num) / Math.log(k));
  const i = Math.max(0, Math.min(rawIndex, sizes.length - 1));

  const value = parseFloat((num / Math.pow(k, i)).toFixed(2));
  const unit = t ? t(`formatters.units.${sizes[i]}`) : sizes[i];

  return `${value} ${unit}`;
};

/**
 * 格式化时长 (秒 -> 时:分:秒)
 */
export const formatDuration = (seconds: number, t?: TranslateFn): string => {
  if (!t) return `${seconds}s`;
  if (seconds < 60) return `${seconds}${t('formatters.seconds')}`;
  if (seconds < 3600)
    return `${Math.floor(seconds / 60)}${t('formatters.minutes')}${seconds % 60}${t('formatters.seconds')}`;
  return `${Math.floor(seconds / 3600)}${t('formatters.hours')}${Math.floor((seconds % 3600) / 60)}${t('formatters.minutes')}`;
};

/**
 * 格式化日期时间（自动感知当前应用语言 Locale）
 */
export const formatDate = (
  timestamp: number | string | null | undefined,
  options: Intl.DateTimeFormatOptions & { locale?: string } = {},
): string => {
  if (!timestamp) return '-';
  const { locale, ...restOptions } = options;
  const date = new Date(Number(timestamp));
  if (Number.isNaN(date.getTime())) return '-';
  return date.toLocaleString(resolveActiveLocale(locale), {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    ...restOptions,
  });
};

/**
 * 格式化过期时间
 */
export const formatExpiry = (ts: number | null | undefined, t?: TranslateFn): string => {
  const activeLocale = resolveActiveLocale();
  if (!t) {
    if (!ts) return '-';
    return new Date(Number(ts)).toLocaleDateString(activeLocale);
  }

  if (!ts) return t('formatters.forever', '永久有效');
  const date = new Date(Number(ts));
  const now = Date.now();
  const days = Math.ceil((ts - now) / (1000 * 60 * 60 * 24));

  if (ts < now) return t('formatters.expired', '已过期');
  const dateStr = date.toLocaleDateString(activeLocale);
  return t('formatters.daysLeft', { days, date: dateStr });
};

/**
 * 获取文件扩展名
 */
export const getFileExtension = (filename: string): string => {
  if (!filename) return '';
  return filename.slice(((filename.lastIndexOf('.') - 1) >>> 0) + 2).toUpperCase();
};

/**
 * 判断是否为图片文件
 */
export const isImage = (file: string | FileLike | null | undefined): boolean => {
  if (!file) return false;

  const filename = typeof file === 'string' ? file : file.name || file.originalName || '';
  if (!filename) return false;

  const ext = getFileExtension(filename).toLowerCase();
  return IMAGE_EXTENSIONS.includes(ext);
};

/**
 * 判断是否为 PDF 文件
 */
export const isPdf = (file: string | FileLike | null | undefined): boolean => {
  if (!file) return false;
  const filename = typeof file === 'string' ? file : file.name || file.originalName || '';
  if (!filename) return false;
  return getFileExtension(filename).toLowerCase() === 'pdf';
};

/**
 * 格式化纯日期（无时分秒，自动感知当前 Locale）
 */
export const formatDateOnly = (
  timestamp: number | string | null | undefined,
  locale?: string,
): string => {
  if (!timestamp) return '-';
  const date = new Date(Number(timestamp));
  if (Number.isNaN(date.getTime())) return '-';
  return date.toLocaleDateString(resolveActiveLocale(locale), {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
};

/**
 * 获取北京时间 (UTC+8) 的 YYYY-MM-DD 日期字符串（用于文件名、默认筛选日期等场景）
 */
export const toDateShort = (timestamp: number = Date.now()): string => {
  return DateUtils.getBeijingDateStr(timestamp);
};

/**
 * 格式化相对时间 (刚刚, x分钟前, x小时前, 或日期)
 */
export const formatRelativeTime = (
  timestamp: number | string | null | undefined,
  t?: TranslateFn
): string => {
  if (!timestamp) return t ? t('common.unknown') : '';
  const date = new Date(Number(timestamp));
  const now = new Date();
  const diff: number = now.getTime() - date.getTime();

  if (!t) return '';

  if (diff < 60000) return t('common.justNow');
  if (diff < 3600000) {
    const count = Math.floor(diff / 60000);
    return t('common.minutesAgo', { count });
  }
  if (diff < 86400000) {
    const count = Math.floor(diff / 3600000);
    return t('common.hoursAgo', { count });
  }

  return `${date.getMonth() + 1}/${date.getDate()}`;
};

/**
 * 格式化详细时间 (MM/DD HH:mm) - 用于时间轴
 */
export const formatTimelineTime = (timestamp: number | string | null | undefined): string => {
  if (!timestamp) return '';
  const date = new Date(Number(timestamp));
  const now = new Date();
  const isToday = date.toDateString() === now.toDateString();

  const timeStr = `${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`;
  if (isToday) {
    return timeStr;
  }
  return `${date.getMonth() + 1}/${date.getDate()} ${timeStr}`;
};

/**
 * formatTime 别名 - 用于排序列表的时间显示
 */
export const formatTime = formatTimelineTime;

/**
 * 获取 CSS 变量值
 */
export const getCssVar = (varName: string): string => {
  if (typeof document === 'undefined') return '';
  return getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
};

/**
 * 获取图表颜色数组
 */
export const getChartColors = (count: number = 6): string[] => {
  const colors: string[] = [];
  for (let i = 1; i <= Math.min(count, 6); i++) {
    colors.push(getCssVar(`--color-chart-${i}`));
  }
  return colors;
};

/**
 * 将颜色值转为带透明度的 RGBA / color-mix（兼容 3/6/8 位 hex、rgb/rgba、oklch/hsl 等现代 CSS 颜色）
 */
export const hexToRgba = (color: string, alpha: number = 1): string => {
  const clampedAlpha = Math.max(0, Math.min(1, Number.isFinite(alpha) ? alpha : 1));
  if (!color || typeof color !== 'string') return `rgba(0, 0, 0, ${clampedAlpha})`;
  const trimmed = color.trim();
  if (!trimmed) return `rgba(0, 0, 0, ${clampedAlpha})`;

  // 兼容 3/6/8 位 Hex
  if (trimmed.startsWith('#')) {
    const raw = trimmed.slice(1);
    if (/^[0-9a-f]{3}$/i.test(raw)) {
      const r = parseInt(raw[0] + raw[0], 16);
      const g = parseInt(raw[1] + raw[1], 16);
      const b = parseInt(raw[2] + raw[2], 16);
      return `rgba(${r}, ${g}, ${b}, ${clampedAlpha})`;
    }
    if (/^[0-9a-f]{6,8}$/i.test(raw)) {
      const r = parseInt(raw.substring(0, 2), 16);
      const g = parseInt(raw.substring(2, 4), 16);
      const b = parseInt(raw.substring(4, 6), 16);
      return `rgba(${r}, ${g}, ${b}, ${clampedAlpha})`;
    }
  }

  // 兼容 rgb(r, g, b) / rgba(r, g, b, a)
  const rgbMatch = trimmed.match(/^rgba?\(\s*(\d+)\s*[,\s]\s*(\d+)\s*[,\s]\s*(\d+)/i);
  if (rgbMatch) {
    return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${clampedAlpha})`;
  }

  // 兼容现代 CSS 颜色空间（oklch / hsl / lab 等）
  if (/^(?:oklch|oklab|lch|lab|hsl|hsla|color)\(/i.test(trimmed)) {
    const pct = Math.round(clampedAlpha * 100);
    return `color-mix(in srgb, ${trimmed} ${pct}%, transparent)`;
  }

  return `rgba(0, 0, 0, ${clampedAlpha})`;
};

/**
 * 获取图表背景色 (带透明度)
 */
export const getChartBgColor = (index: number = 1, alpha: number = 0.1): string => {
  const hex = getCssVar(`--color-chart-${index}`);
  return hexToRgba(hex, alpha);
};

/**
 * 格式化日期+星期
 */
export function formatDateWithWeekday(dateString: string, t?: TranslateFn): string {
  if (!dateString) return '-';
  const date = new Date(`${dateString}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return dateString;

  if (!t) {
    return dateString;
  }

  const dayStr = t(`common.weekdays.${date.getUTCDay()}`);
  return `${dateString} (${dayStr})`;
}

/**
 * 格式化金额（感知当前 Locale，默认 CNY）
 */
export const formatCurrency = (
  amount: number | string | null | undefined,
  currency: string = 'CNY',
  locale?: string
): string => {
  if (amount === undefined || amount === null || amount === '') return '-';

  const num = Number(amount);
  if (Number.isNaN(num)) return String(amount);

  return new Intl.NumberFormat(resolveActiveLocale(locale), {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(num);
};

/**
 * 格式化金额（无货币符号，0-2 位小数，感知当前 Locale）
 */
export const formatAmount = (
  value: number | string | null | undefined,
  locale?: string
): string => {
  if (value == null) return '-';
  const num = Number(value);
  if (!Number.isFinite(num)) return '-';
  return num.toLocaleString(resolveActiveLocale(locale), {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
};

/**
 * 格式化压缩金额（中文使用“万”，英文使用“K / M”压缩单位）
 */
export const formatCurrencyCompact = (
  value: number | string | null | undefined,
  prefix: string = '',
  locale?: string
): string => {
  if (value == null) return '-';
  const num = Number(value);
  if (!Number.isFinite(num)) return '-';
  const activeLocale = resolveActiveLocale(locale);
  const isEnglish = activeLocale.toLowerCase().startsWith('en');

  if (isEnglish) {
    if (Math.abs(num) >= 1_000_000) return `${prefix}${(num / 1_000_000).toFixed(1)}M`;
    if (Math.abs(num) >= 1_000) return `${prefix}${(num / 1_000).toFixed(1)}K`;
    return `${prefix}${num.toLocaleString(activeLocale, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
  }

  if (Math.abs(num) >= 10000) return `${prefix}${(num / 10000).toFixed(1)}万`;
  return `${prefix}${num.toLocaleString(activeLocale, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
};
