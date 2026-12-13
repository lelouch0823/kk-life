export type CanonicalTone = 'neutral' | 'primary' | 'success' | 'warning' | 'danger' | 'info';

export interface ToneClassSet {
  badge: string;
  badgeOutline: string;
  surface: string;
  accentText: string;
  iconSurface: string;
  dot: string;
  blob: string;
}

export const CANONICAL_TONES: readonly CanonicalTone[] = Object.freeze([
  'neutral',
  'primary',
  'success',
  'warning',
  'danger',
  'info',
]);

const LEGACY_TONE_ALIASES: Readonly<Record<string, CanonicalTone>> = Object.freeze({
  default: 'neutral',
  slate: 'neutral',
  blue: 'info',
  teal: 'info',
  cyan: 'info',
  purple: 'primary',
  indigo: 'primary',
  orange: 'warning',
  amber: 'warning',
  pink: 'danger',
  rose: 'danger',
});

// 全部 badge / badgeOutline / accentText 均使用经过 WCAG 2.1 AA (>=4.5:1) 验证的 --color-*-text 语义前景
const TONE_CLASS_SETS: Readonly<Record<CanonicalTone, ToneClassSet>> = Object.freeze({
  neutral: {
    badge: 'bg-(--bg-muted) text-(--text-secondary) border-(--border-color)',
    badgeOutline: 'bg-transparent text-(--text-secondary) border-(--border-control)',
    surface: 'border-(--border-color) bg-(--bg-card)',
    accentText: 'text-(--text-secondary)',
    iconSurface: 'bg-(--bg-muted) text-(--text-secondary)',
    dot: 'bg-(--text-muted)',
    blob: 'bg-(--bg-muted)',
  },
  primary: {
    badge: 'bg-(--color-primary-bg) text-(--color-primary-text) border-primary/25',
    badgeOutline: 'bg-transparent text-(--color-primary-text) border-primary/40',
    surface: 'border-primary/25 bg-(--color-primary-bg)',
    accentText: 'text-(--color-primary-text)',
    iconSurface: 'bg-(--color-primary-bg) text-(--color-primary-text)',
    dot: 'bg-primary',
    blob: 'bg-(--color-primary-bg)',
  },
  success: {
    badge: 'bg-(--color-success-bg) text-(--color-success-text) border-(--border-success)',
    badgeOutline: 'bg-transparent text-(--color-success-text) border-success/40',
    surface: 'border-(--border-success) bg-(--color-success-bg)',
    accentText: 'text-(--color-success-text)',
    iconSurface: 'bg-(--color-success-bg) text-(--color-success-text)',
    dot: 'bg-success',
    blob: 'bg-(--color-success-bg)',
  },
  warning: {
    badge: 'bg-(--color-warning-bg) text-(--color-warning-text) border-(--border-warning)',
    badgeOutline: 'bg-transparent text-(--color-warning-text) border-warning/40',
    surface: 'border-(--border-warning) bg-(--color-warning-bg)',
    accentText: 'text-(--color-warning-text)',
    iconSurface: 'bg-(--color-warning-bg) text-(--color-warning-text)',
    dot: 'bg-warning',
    blob: 'bg-(--color-warning-bg)',
  },
  danger: {
    badge: 'bg-(--color-danger-bg) text-(--color-danger-text) border-(--border-danger)',
    badgeOutline: 'bg-transparent text-(--color-danger-text) border-danger/40',
    surface: 'border-(--border-danger) bg-(--color-danger-bg)',
    accentText: 'text-(--color-danger-text)',
    iconSurface: 'bg-(--color-danger-bg) text-(--color-danger-text)',
    dot: 'bg-danger',
    blob: 'bg-(--color-danger-bg)',
  },
  info: {
    badge: 'bg-(--color-info-bg) text-(--color-info-text) border-(--border-info)',
    badgeOutline: 'bg-transparent text-(--color-info-text) border-info/40',
    surface: 'border-(--border-info) bg-(--color-info-bg)',
    accentText: 'text-(--color-info-text)',
    iconSurface: 'bg-(--color-info-bg) text-(--color-info-text)',
    dot: 'bg-info',
    blob: 'bg-(--color-info-bg)',
  },
});

const STATUS_TONE_MAP: Readonly<Record<string, CanonicalTone>> = Object.freeze({
  pending: 'warning',
  confirmed: 'info',
  production: 'primary',
  shipping: 'info',
  arrived: 'success',
  fulfilled: 'success',
  completed: 'success',
  delivered: 'success',
  rejected: 'danger',
  void: 'neutral',
  cancelled: 'neutral',
});

export function normalizeTone(tone: string = 'neutral'): CanonicalTone {
  if (!tone) return 'neutral';
  if ((CANONICAL_TONES as readonly string[]).includes(tone)) {
    return tone as CanonicalTone;
  }
  return LEGACY_TONE_ALIASES[tone] || 'neutral';
}

export function getToneClasses(tone: string = 'neutral'): ToneClassSet {
  return TONE_CLASS_SETS[normalizeTone(tone)] || TONE_CLASS_SETS.neutral;
}

export function getStatusTone(status: string): CanonicalTone {
  return normalizeTone(STATUS_TONE_MAP[status] || 'neutral');
}

export function getStatusDotClass(status: string): string {
  return getToneClasses(getStatusTone(status)).dot;
}
