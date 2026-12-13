import { computed, ref } from 'vue';
import { registerSessionCleanup } from '@/utils/session-cleanup';

export interface FlyToBagFlight {
  id: number;
  startX: number;
  startY: number;
  ctrlX: number;
  ctrlY: number;
  endX: number;
  endY: number;
  imageUrl: string | null;
  qty: number;
  duration: number;
  startedAt: number;
}

export interface LaunchFlyToBagOptions {
  sourceEl?: Element | null;
  sourceEvent?: Event | MouseEvent | null;
  imageUrl?: string | null;
  qty?: number;
}

const MAX_CONCURRENT_FLIGHTS = 8;

// 模块级单例状态
const flights = ref<FlyToBagFlight[]>([]);
const pendingQty = ref(0);
const bagCatching = ref(false);
const bagCatchPulse = ref(0);

let flightSeq = 0;
let catchTimer: ReturnType<typeof setTimeout> | null = null;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)
  );
}

function isElementVisuallyRendered(el: HTMLElement): boolean {
  // 兼容 position: fixed 元素（标准浏览器中 fixed 元素的 offsetParent 恒为 null，绝不可用 offsetParent 判隐）
  if (!el.isConnected) return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function resolveVisibleBagTargetRect(): DOMRect | null {
  if (typeof document === 'undefined') return null;
  const candidates = document.querySelectorAll('[data-sales-bag-target="true"]');
  let fallback: DOMRect | null = null;
  for (const el of candidates) {
    if (!(el instanceof HTMLElement)) continue;
    if (!isElementVisuallyRendered(el)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.top >= -16 && rect.left >= 0 && rect.right <= window.innerWidth + 16) {
      return rect;
    }
    if (!fallback) fallback = rect;
  }
  return fallback;
}

function resolveSourcePoint(options: LaunchFlyToBagOptions): { x: number; y: number } | null {
  const el =
    options.sourceEl ||
    (options.sourceEvent?.currentTarget instanceof Element ? options.sourceEvent.currentTarget : null) ||
    (options.sourceEvent?.target instanceof Element ? options.sourceEvent.target : null);

  if (el) {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      return {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
      };
    }
  }

  const mouseEvt = options.sourceEvent as MouseEvent | null | undefined;
  if (
    mouseEvt &&
    typeof mouseEvt.clientX === 'number' &&
    typeof mouseEvt.clientY === 'number' &&
    (mouseEvt.clientX > 0 || mouseEvt.clientY > 0)
  ) {
    return { x: mouseEvt.clientX, y: mouseEvt.clientY };
  }

  return null;
}

function triggerBagCatch() {
  bagCatchPulse.value += 1;
  bagCatching.value = false;
  const trigger = () => {
    bagCatching.value = true;
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(trigger);
  } else {
    trigger();
  }
  if (catchTimer) clearTimeout(catchTimer);
  catchTimer = setTimeout(() => {
    bagCatching.value = false;
    catchTimer = null;
  }, 420);
}

/**
 * 兜底清空所有在途飞行（如登出或极端卸载时），避免视觉数字与真实数量脱节
 */
export function flushSalesFlyToBagState(): void {
  flights.value = [];
  pendingQty.value = 0;
  bagCatching.value = false;
  if (catchTimer) {
    clearTimeout(catchTimer);
    catchTimer = null;
  }
}

registerSessionCleanup(flushSalesFlyToBagState);

export function useSalesFlyToBag() {
  const hasActiveFlights = computed(() => flights.value.length > 0);

  /**
   * 计算展示给用户的预订袋数字：飞行中暂扣在途件数，落袋瞬间释放并触发跳涨；
   * 若期间用户清空或删减袋内商品导致真实总数小于在途数，安全钳制至 0 防止数字跳变异常。
   */
  const resolveDisplayBagQty = (realTotalQty: number): number => {
    const safeTotal = Math.max(0, Number(realTotalQty || 0));
    if (safeTotal === 0) return 0;
    return Math.max(0, safeTotal - Math.min(safeTotal, pendingQty.value));
  };

  /**
   * 发射一颗抛物线微缩商品胶囊飞向预订袋目标
   */
  const launchFlyToBag = (options: LaunchFlyToBagOptions = {}): boolean => {
    const qty = Math.max(1, Math.trunc(Number(options.qty || 1)));

    if (prefersReducedMotion()) {
      triggerBagCatch();
      return false;
    }

    const start = resolveSourcePoint(options);
    const targetRect = resolveVisibleBagTargetRect();
    if (!start || !targetRect) {
      triggerBagCatch();
      return false;
    }

    const endX = targetRect.left + targetRect.width / 2;
    const endY = targetRect.top + targetRect.height / 2;
    const distance = Math.hypot(endX - start.x, endY - start.y);
    if (distance < 24) {
      triggerBagCatch();
      return false;
    }

    const lift = Math.min(140, Math.max(64, distance * 0.28));
    const ctrlX = start.x + (endX - start.x) * 0.36;
    const ctrlY = Math.min(start.y, endY) - lift;
    const duration = Math.round(Math.min(620, Math.max(460, 420 + distance * 0.28)));
    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();

    if (flights.value.length >= MAX_CONCURRENT_FLIGHTS) {
      const oldest = flights.value[0];
      if (oldest) {
        completeFlight(oldest.id);
      }
    }

    pendingQty.value += qty;
    flights.value = [
      ...flights.value,
      {
        id: ++flightSeq,
        startX: start.x,
        startY: start.y,
        ctrlX,
        ctrlY,
        endX,
        endY,
        imageUrl: options.imageUrl ? String(options.imageUrl) : null,
        qty,
        duration,
        startedAt,
      },
    ];
    return true;
  };

  /**
   * 飞行胶囊落袋结算：移除飞行体、释放暂存数量、触发袋子接球反弹与数字弹跳
   */
  const completeFlight = (flightId: number) => {
    const target = flights.value.find((item) => item.id === flightId);
    if (!target) return;
    flights.value = flights.value.filter((item) => item.id !== flightId);
    pendingQty.value = Math.max(0, pendingQty.value - target.qty);
    triggerBagCatch();
  };

  return {
    flights,
    pendingQty,
    bagCatching,
    bagCatchPulse,
    hasActiveFlights,
    resolveDisplayBagQty,
    launchFlyToBag,
    completeFlight,
    flushFlights: flushSalesFlyToBagState,
  };
}
