/**
 * useChartTheme - 图表主题联动（共享单例 MutationObserver + 引用计数 + 变更去重）
 * ========================================================================
 *
 * 监听 `<html>` 的主题签名（`.dark` / `data-theme`）实际变化并合并同一帧内多次突变，
 * 避免与主题无关的 class 变更误触 Chart.js 重建。
 *
 * 组件可在 mounted/activated 时 start，deactivated/unmounted 时 stop；
 * 实例级 start/stop 幂等，内部以全局订阅集合实现真实引用计数（最后一个订阅者 stop 时断开 observer）。
 */

type ThemeChangeCallback = () => void;

const subscribers = new Set<ThemeChangeCallback>();
let sharedObserver: MutationObserver | null = null;
let lastThemeSignature = '';
let notifyScheduled = false;

function readThemeSignature(): string {
  if (typeof document === 'undefined') return '';
  const el = document.documentElement;
  const isDark = el.classList.contains('dark') ? 'dark' : 'light';
  const dataTheme = el.getAttribute('data-theme') || '';
  return `${isDark}:${dataTheme}`;
}

function flushThemeNotifications(): void {
  notifyScheduled = false;
  const current = readThemeSignature();
  if (current === lastThemeSignature) return;
  lastThemeSignature = current;

  for (const cb of Array.from(subscribers)) {
    try {
      cb();
    } catch (err) {
      console.error('[useChartTheme] subscriber error:', err);
    }
  }
}

function handleRootMutations(mutations: MutationRecord[]): void {
  const relevant = mutations.some(
    (m) => m.attributeName === 'class' || m.attributeName === 'data-theme'
  );
  if (!relevant) return;
  if (readThemeSignature() === lastThemeSignature) return;
  if (notifyScheduled) return;
  notifyScheduled = true;
  if (typeof queueMicrotask === 'function') {
    queueMicrotask(flushThemeNotifications);
  } else {
    Promise.resolve().then(flushThemeNotifications);
  }
}

function attachSharedObserver(): void {
  if (sharedObserver || typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
    return;
  }
  lastThemeSignature = readThemeSignature();
  sharedObserver = new MutationObserver(handleRootMutations);
  sharedObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'data-theme'],
  });
}

function detachSharedObserverIfIdle(): void {
  if (subscribers.size > 0 || !sharedObserver) return;
  sharedObserver.disconnect();
  sharedObserver = null;
  notifyScheduled = false;
}

export function useChartTheme(onThemeChange: ThemeChangeCallback) {
  let active = false;
  // 记录本消费者实例最近一次已应用的主题签名：Keep-Alive 失活期间若他页切换主题，
  // 再次 start() 时可立即感知签名漂移并自动触发一次重绘
  let lastAppliedSignature = readThemeSignature();

  const notifyConsumer = (): void => {
    lastAppliedSignature = readThemeSignature();
    onThemeChange();
  };

  const start = (): void => {
    if (active || typeof document === 'undefined') return;
    active = true;
    subscribers.add(notifyConsumer);
    attachSharedObserver();
    const currentSignature = readThemeSignature();
    if (currentSignature !== lastAppliedSignature) {
      lastAppliedSignature = currentSignature;
      try {
        onThemeChange();
      } catch (err) {
        console.error('[useChartTheme] subscriber error on start:', err);
      }
    }
  };

  const stop = (): void => {
    if (!active) return;
    active = false;
    subscribers.delete(notifyConsumer);
    detachSharedObserverIfIdle();
  };

  return { start, stop };
}

/** 仅供测试诊断当前活跃监听数 */
export function getActiveChartThemeSubscriberCount(): number {
  return subscribers.size;
}

/**
 * 解析 CSS 颜色变量或颜色字符串为 Canvas 2D 可直接消费的 rgba/hex 字符串，
 * 并支持在保留原始 alpha 的基础上按倍率叠加透明度（例如 rgba(..., 0.2) * 0.5 -> 0.1），
 * 避免直接替换 alpha 导致设计层半透明语义失真。
 */
function parseColorToRgba(input: string): { r: number; g: number; b: number; a: number } | null {
  const raw = input.trim();
  if (!raw) return null;

  // #rgb / #rgba / #rrggbb / #rrggbbaa
  if (raw.startsWith('#')) {
    const hex = raw.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
      if ([r, g, b, a].every(Number.isFinite)) return { r, g, b, a };
    } else if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      if ([r, g, b, a].every(Number.isFinite)) return { r, g, b, a };
    }
    return null;
  }

  // rgb(r, g, b) / rgba(r, g, b, a) / rgb(r g b / a)
  const rgbMatch = raw.match(
    /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i
  );
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    let a = 1;
    if (rgbMatch[4] !== undefined) {
      a = rgbMatch[4].endsWith('%') ? Number(rgbMatch[4].slice(0, -1)) / 100 : Number(rgbMatch[4]);
    }
    if ([r, g, b, a].every(Number.isFinite)) {
      return {
        r: Math.max(0, Math.min(255, Math.round(r))),
        g: Math.max(0, Math.min(255, Math.round(g))),
        b: Math.max(0, Math.min(255, Math.round(b))),
        a: Math.max(0, Math.min(1, a)),
      };
    }
  }

  return null;
}

function readCssTokenValue(token: string, root?: Element | null): string {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return '';
  const target = root || document.documentElement;
  if (!target) return '';
  return getComputedStyle(target).getPropertyValue(token).trim();
}

export function resolveCanvasColor(
  colorOrToken: string,
  alphaMultiplier?: number,
  fallback: string = 'rgba(120, 113, 108, 1)',
  root?: Element | null
): string {
  let resolved = String(colorOrToken || '').trim();

  // 解包 var(--token, fallback) 或裸 --token
  const varMatch = resolved.match(/^var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,\s*([^)]+))?\)$/);
  if (varMatch) {
    const tokenVal = readCssTokenValue(varMatch[1], root);
    resolved = tokenVal || (varMatch[2] ? varMatch[2].trim() : '') || fallback;
  } else if (resolved.startsWith('--')) {
    const tokenVal = readCssTokenValue(resolved, root);
    resolved = tokenVal || fallback;
  }

  if (!resolved) {
    resolved = fallback;
  }

  if (alphaMultiplier === undefined || !Number.isFinite(alphaMultiplier)) {
    return resolved;
  }

  const clampedAlpha = Math.max(0, Math.min(1, alphaMultiplier));
  const parsed = parseColorToRgba(resolved) || parseColorToRgba(fallback);
  if (!parsed) return resolved;

  const combinedAlpha = Number((parsed.a * clampedAlpha).toFixed(4));
  return `rgba(${parsed.r}, ${parsed.g}, ${parsed.b}, ${combinedAlpha})`;
}

