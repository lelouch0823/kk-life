import { getStatusTone, getToneClasses } from '@/utils/tone-contract';
import { resolveCanvasColor } from '@/composables/useChartTheme';

export const STATUS_OPTIONS: string[] = [
  'pending',
  'confirmed',
  'rejected',
  'production',
  'shipping',
  'arrived',
  'fulfilled',
  'delivered',
  'void',
];

const INTERACTIVE_TONE_CLASSES: Record<string, string> = {
  neutral: 'bg-(--bg-muted) text-(--text-secondary) border-(--border-color) hover:bg-(--bg-hover)',
  primary: 'bg-(--color-primary-bg) text-primary border-primary/20 hover:brightness-95',
  success:
    'bg-(--color-success-bg) text-(--color-success-text) border-success/20 hover:brightness-95',
  warning:
    'bg-(--color-warning-bg) text-(--color-warning-text) border-warning/20 hover:brightness-95',
  danger: 'bg-(--color-danger-bg) text-(--color-danger-text) border-danger/20 hover:brightness-95',
  info: 'bg-(--color-info-bg) text-(--color-info-text) border-info/20 hover:brightness-95',
};

const resolveStatusTone = (status: unknown): string => getStatusTone(status as string);

export const STATUS_STYLES: Record<string, string> = Object.fromEntries(
  STATUS_OPTIONS.map((status) => {
    const tone = resolveStatusTone(status);
    return [status, INTERACTIVE_TONE_CLASSES[tone] || INTERACTIVE_TONE_CLASSES.neutral];
  })
);

export const STATUS_DOTS: Record<string, string> = Object.fromEntries(
  STATUS_OPTIONS.map((status) => {
    const tone = resolveStatusTone(status);
    return [status, getToneClasses(tone).dot];
  })
);

export const getStatusVariant = (status: unknown): string => {
  return resolveStatusTone(status);
};

/**
 * 语义 Tone 对应的 CSS Token 与安全十六进制回退（供 Canvas 2D / Chart.js 消费真色，
 * 严禁向 Canvas 2D 传递未解析的 `var(--*)` 字符串）
 */
const TONE_CANVAS_COLOR_SPEC: Record<string, { token: string; fallback: string }> = {
  neutral: { token: '--text-muted', fallback: '#6b7280' },
  primary: { token: '--color-primary', fallback: '#c2410c' },
  success: { token: '--color-success', fallback: '#10b981' },
  warning: { token: '--color-warning', fallback: '#f59e0b' },
  danger: { token: '--color-danger', fallback: '#ef4444' },
  info: { token: '--color-info', fallback: '#3b82f6' },
};

/**
 * 获取状态对应的真实可绘制颜色值（已通过 resolveCanvasColor 解析 CSS Token 为 hex/rgb/rgba）
 */
export const getStatusHexColor = (status: unknown, alphaMultiplier?: number): string => {
  const spec = TONE_CANVAS_COLOR_SPEC[resolveStatusTone(status)] || {
    token: '--border-color',
    fallback: '#9ca3af',
  };
  return resolveCanvasColor(spec.token, alphaMultiplier, spec.fallback);
};

/**
 * 状态徽章样式类 (用于 Tailwind 类)
 */
export const getStatusBadgeClass = (status: unknown): string => {
  return getToneClasses(resolveStatusTone(status)).badge;
};
