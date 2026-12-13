import {
  onActivated,
  onDeactivated,
  onMounted,
  onUnmounted,
  ref,
  toValue,
  watch,
  type MaybeRefOrGetter,
} from 'vue';

export interface SalesScrollChromeOptions {
  /** 触发吸顶磨砂与阴影的滚动阈值（px） */
  stuckThreshold?: number;
  /** 详情页主图收起并显现顶栏标题的滚动阈值（px） */
  heroThreshold?: number;
  /** 吸顶临界回退滞回宽度（px，避免在阈值附近微滚抖动） */
  stuckHysteresis?: number;
  /** 主图折叠回退滞回宽度（px） */
  heroHysteresis?: number;
  /** 动态启停开关（隐藏壳层顶栏时不挂全局 scroll 监听） */
  enabled?: MaybeRefOrGetter<boolean>;
  /** 是否在阈值计算中叠加安全区顶部高度偏移（默认 false 保持精确像素契约） */
  includeSafeAreaTop?: boolean;
}

function readSafeAreaTopPx(): number {
  if (typeof window === 'undefined' || typeof document === 'undefined') return 0;
  try {
    const raw = window
      .getComputedStyle(document.documentElement)
      .getPropertyValue('--sales-safe-area-top');
    const parsed = Number.parseFloat(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

/**
 * 销售端滚动状态感知 Composable：
 * - 成对挂载/卸载（含 keep-alive onActivated / onDeactivated），零泄漏；
 * - 支持 enabled 动态开关，避免父壳层在隐藏顶栏的页面重复监听；
 * - 使用 passive scroll + rAF 合并帧更新 + 滞回防抖，且仅在布尔态变化时写入；
 * - keep-alive 激活后延迟一帧复测，避免路由滚动恢复滞后导致顶栏态抖动。
 */
export function useSalesScrollChrome(options: SalesScrollChromeOptions = {}) {
  const {
    stuckThreshold = 12,
    heroThreshold = 220,
    stuckHysteresis = Math.min(6, Math.max(2, Math.floor(stuckThreshold / 2))),
    heroHysteresis = 16,
    enabled = true,
    includeSafeAreaTop = false,
  } = options;

  const isScrolled = ref(false);
  const heroCollapsed = ref(false);

  let rafId: number | null = null;
  let activateSyncRafId: number | null = null;
  let pendingFrame = false;
  let listening = false;
  let active = false;

  const isEnabled = () => Boolean(toValue(enabled));

  const measure = () => {
    pendingFrame = false;
    rafId = null;
    if (typeof window === 'undefined' || !isEnabled()) return;
    const y = Math.max(0, window.scrollY || window.pageYOffset || 0);
    const safeTopOffset = includeSafeAreaTop ? readSafeAreaTopPx() : 0;
    const effectiveStuck = stuckThreshold + safeTopOffset;
    const effectiveHero = heroThreshold + safeTopOffset;

    const nextScrolled = isScrolled.value
      ? y > Math.max(0, effectiveStuck - stuckHysteresis)
      : y > effectiveStuck;
    if (nextScrolled !== isScrolled.value) {
      isScrolled.value = nextScrolled;
    }

    const nextHeroCollapsed = heroCollapsed.value
      ? y > Math.max(0, effectiveHero - heroHysteresis)
      : y > effectiveHero;
    if (nextHeroCollapsed !== heroCollapsed.value) {
      heroCollapsed.value = nextHeroCollapsed;
    }
  };

  const handleScroll = () => {
    if (pendingFrame || typeof window === 'undefined') return;
    pendingFrame = true;
    rafId = window.requestAnimationFrame(measure);
  };

  const attach = () => {
    if (listening || !active || !isEnabled() || typeof window === 'undefined') return;
    listening = true;
    measure();
    window.addEventListener('scroll', handleScroll, { passive: true });
  };

  const detach = (resetState = false) => {
    pendingFrame = false;
    if (rafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (activateSyncRafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(activateSyncRafId);
      activateSyncRafId = null;
    }
    if (listening && typeof window !== 'undefined') {
      listening = false;
      window.removeEventListener('scroll', handleScroll);
    }
    if (resetState) {
      isScrolled.value = false;
      heroCollapsed.value = false;
    }
  };

  const activate = () => {
    active = true;
    attach();
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      activateSyncRafId = window.requestAnimationFrame(() => {
        activateSyncRafId = null;
        if (active && isEnabled()) {
          measure();
        }
      });
    }
  };

  const deactivate = () => {
    active = false;
    detach(false);
  };

  watch(
    () => isEnabled(),
    (on) => {
      if (on) {
        attach();
      } else {
        detach(true);
      }
    }
  );

  onMounted(activate);
  onActivated(activate);
  onDeactivated(deactivate);
  onUnmounted(deactivate);

  return {
    isScrolled,
    heroCollapsed,
    measure,
  };
}
