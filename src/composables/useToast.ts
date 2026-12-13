import { ref, type Ref } from 'vue';
import { generateRandomId } from '@/utils/common';

export type ToastType = 'success' | 'error' | 'warning' | 'info';

export interface Toast {
  id: string;
  message: string;
  type: ToastType;
  duration: number;
}

export interface ShowToastOptions {
  message: string;
  type?: string;
  duration?: number;
}

interface ToastTimerRecord {
  timerId: ReturnType<typeof setTimeout> | null;
  remainingMs: number;
  startedAt: number;
  paused: boolean;
}

const toasts: Ref<Toast[]> = ref([]);
const timerMap = new Map<string, ToastTimerRecord>();

// 同时展示的 toast 上限：批量操作失败风暴时避免无限堆叠遮挡屏幕
const MAX_VISIBLE_TOASTS = 5;

// 同 message+type 去重窗口：循环里连发的同一错误只提示一次，
// 窗口过后允许再次提示（可能是新一次的真实失败）
const DUPLICATE_SUPPRESS_MS = 1500;
const recentToastAt = new Map<string, number>();

// 非法/遗留类型归一化，保证 ToastContainer 的图标与语义色始终命中
const VALID_TYPES = new Set<ToastType>(['success', 'error', 'warning', 'info']);
const TYPE_ALIASES: Record<string, ToastType> = {
  danger: 'error',
  alert: 'error',
  failure: 'error',
  fail: 'error',
  ok: 'success',
  message: 'info',
};

const normalizeType = (type: string): ToastType => {
  if (VALID_TYPES.has(type as ToastType)) return type as ToastType;
  return TYPE_ALIASES[type] || 'info';
};

// 错误/警告类信息阅读成本更高，默认停留更久（成功类 3s 不变）
const TYPE_DEFAULT_DURATIONS: Record<ToastType, number> = {
  error: 6000,
  warning: 4000,
  success: 3000,
  info: 3000,
};

const clearToastTimer = (id: string): void => {
  const rec = timerMap.get(id);
  if (rec?.timerId != null) {
    clearTimeout(rec.timerId);
  }
  timerMap.delete(id);
};

const removeToastById = (id: string): void => {
  clearToastTimer(id);
  toasts.value = toasts.value.filter((t) => t.id !== id);
};

const scheduleDismiss = (id: string, ms: number): void => {
  if (ms <= 0) return;
  const existing = timerMap.get(id);
  if (existing?.timerId != null) {
    clearTimeout(existing.timerId);
  }
  const record: ToastTimerRecord = {
    timerId: setTimeout(() => {
      removeToastById(id);
    }, ms),
    remainingMs: ms,
    startedAt: Date.now(),
    paused: false,
  };
  timerMap.set(id, record);
};

const pauseToastById = (id: string): void => {
  const rec = timerMap.get(id);
  if (!rec || rec.paused) return;
  if (rec.timerId != null) {
    clearTimeout(rec.timerId);
    rec.timerId = null;
  }
  const elapsed = Math.max(0, Date.now() - rec.startedAt);
  rec.remainingMs = Math.max(200, rec.remainingMs - elapsed);
  rec.paused = true;
};

const resumeToastById = (id: string): void => {
  const rec = timerMap.get(id);
  if (!rec || !rec.paused) return;
  if (!toasts.value.some((t) => t.id === id)) {
    timerMap.delete(id);
    return;
  }
  scheduleDismiss(id, rec.remainingMs);
};

const clearAllToasts = (): void => {
  for (const id of Array.from(timerMap.keys())) {
    clearToastTimer(id);
  }
  toasts.value = [];
  recentToastAt.clear();
};

export function useToast() {
  const showToast = (
    message: string | ShowToastOptions,
    type: string = 'success',
    duration?: number
  ): string => {
    let msg: string;
    let rawType: string;
    let d: number;

    // 支持对象传参 ({ message, type, duration })
    if (typeof message === 'object' && message !== null) {
      const opts = message as ShowToastOptions;
      msg = opts.message;
      rawType = opts.type || type;
      d = opts.duration ?? duration ?? TYPE_DEFAULT_DURATIONS[normalizeType(rawType)] ?? 3000;
    } else {
      msg = message as string;
      rawType = type;
      d = duration ?? TYPE_DEFAULT_DURATIONS[normalizeType(type)] ?? 3000;
    }
    const normalizedType = normalizeType(rawType);

    // 短窗口内相同 message+type 去重，避免同一错误在循环里刷满整个面板
    const dedupeKey = `${normalizedType}:${msg}`;
    const now = Date.now();
    const lastShownAt = recentToastAt.get(dedupeKey) ?? 0;
    if (now - lastShownAt < DUPLICATE_SUPPRESS_MS) {
      return '';
    }
    // 定期清理过期记录，防止 Map 无界增长
    if (recentToastAt.size > 100) {
      for (const [key, shownAt] of recentToastAt) {
        if (now - shownAt >= DUPLICATE_SUPPRESS_MS) recentToastAt.delete(key);
      }
    }
    recentToastAt.set(dedupeKey, now);

    const id = generateRandomId('toast');
    toasts.value.push({ id, message: msg, type: normalizedType, duration: d });

    // 超出最大展示数量时淘汰最旧项，同时清理其挂起 timer 防泄漏
    if (toasts.value.length > MAX_VISIBLE_TOASTS) {
      const overflowCount = toasts.value.length - MAX_VISIBLE_TOASTS;
      const evicted = toasts.value.slice(0, overflowCount);
      for (const item of evicted) {
        clearToastTimer(item.id);
      }
      toasts.value = toasts.value.slice(overflowCount);
    }

    if (d > 0) {
      scheduleDismiss(id, d);
    }

    return id;
  };

  const removeToast = (id: string): void => {
    removeToastById(id);
  };

  const pauseToast = (id: string): void => {
    pauseToastById(id);
  };

  const resumeToast = (id: string): void => {
    resumeToastById(id);
  };

  const success = (message: string, duration?: number): string =>
    showToast(message, 'success', duration);
  const error = (message: string, duration?: number): string =>
    showToast(message, 'error', duration);
  const warning = (message: string, duration?: number): string =>
    showToast(message, 'warning', duration);
  const info = (message: string, duration?: number): string =>
    showToast(message, 'info', duration);

  return {
    toasts,
    showToast,
    addToast: showToast,
    removeToast,
    pauseToast,
    resumeToast,
    clearAllToasts,
    success,
    error,
    warning,
    info,
  };
}
