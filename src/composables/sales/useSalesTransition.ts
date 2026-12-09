import { nextTick, ref } from 'vue';
import type { RouteLocationRaw, Router } from 'vue-router';
import type { SalesProduct } from '@/composables/useSalesProducts';

export type SalesTransitionType =
  | 'hero-forward'
  | 'hero-back'
  | 'forward'
  | 'backward'
  | 'tab';

export const SALES_HERO_TRANSITION_NAME = 'sales-product-hero';

interface ViewTransitionLike {
  finished?: Promise<void>;
  ready?: Promise<void>;
  updateCallbackDone?: Promise<void>;
}

interface StartViewTransitionOptions {
  update: () => void | Promise<void>;
  types?: string[];
}

type StartViewTransitionFn = (
  callbackOrOptions: (() => void | Promise<void>) | StartViewTransitionOptions
) => ViewTransitionLike;

// 模块级单例状态：保证同一时刻全局最多只有 1 个源元素与 1 个目标元素持有 sales-product-hero
const activeHeroProductId = ref<string | null>(null);
const seedProduct = ref<SalesProduct | null>(null);
const lastProductSourcePath = ref<string | null>(null);
const savedSourceScrollY = ref<number | null>(null);
const isTransitioning = ref<boolean>(false);

let transitionEpoch = 0;

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function canRunSalesViewTransition(): boolean {
  if (typeof document === 'undefined') return false;
  if (prefersReducedMotion()) return false;
  return typeof (document as Document & { startViewTransition?: StartViewTransitionFn })
    .startViewTransition === 'function';
}

function invokeNativeViewTransition(
  update: () => void | Promise<void>,
  type: SalesTransitionType
): ViewTransitionLike {
  const doc = document as Document & { startViewTransition: StartViewTransitionFn };
  try {
    // 现代浏览器（Chrome 125+ / Safari 18.2+ / Firefox 147+）原生支持 types 路由方向匹配
    return doc.startViewTransition({
      update,
      types: [type],
    });
  } catch {
    // 兼容仅支持函数入参的 View Transitions 版本（Chrome 111–124 / Safari 18.0–18.1）
    return doc.startViewTransition(update);
  }
}

async function waitForHeroImageDecode(timeoutMs = 70): Promise<void> {
  if (typeof document === 'undefined') return;
  const img = document.querySelector<HTMLImageElement>('[data-sales-hero-img="true"]');
  if (!img || (img.complete && img.naturalWidth > 0)) return;
  if (typeof img.decode !== 'function') return;
  try {
    await Promise.race([
      img.decode().catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  } catch {
    /* 图片解码超时时不阻塞主转场 */
  }
}

function routeAccessibilityFocus(selector?: string): void {
  if (!selector || typeof document === 'undefined') return;
  const target = document.querySelector<HTMLElement>(selector);
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: true });
    } catch {
      target.focus();
    }
  }
}

function waitForHistoryBack(router: Router, timeoutMs = 280): Promise<void> {
  if (typeof router.afterEach !== 'function') {
    router.back();
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    let removeHook: (() => void) | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      removeHook?.();
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    removeHook = router.afterEach(() => {
      finish();
    });
    router.back();
  });
}

export interface RunSalesTransitionOptions {
  type?: SalesTransitionType;
  heroProductId?: string | null;
  focusSelector?: string;
  waitForHeroImage?: boolean;
}

export async function runSalesViewTransition(
  updateFn: () => void | Promise<void>,
  options: RunSalesTransitionOptions = {}
): Promise<void> {
  const {
    type = 'forward',
    heroProductId = null,
    focusSelector,
    waitForHeroImage = false,
  } = options;

  if (!canRunSalesViewTransition()) {
    await updateFn();
    await nextTick();
    routeAccessibilityFocus(focusSelector);
    return;
  }

  const epoch = ++transitionEpoch;
  isTransitioning.value = true;

  if (heroProductId) {
    activeHeroProductId.value = heroProductId;
    // 确保旧快照捕获前，发起转场的源元素已挂上唯一 view-transition-name
    await nextTick();
  }

  const transition = invokeNativeViewTransition(async () => {
    await updateFn();
    await nextTick();
    if (waitForHeroImage) {
      await waitForHeroImageDecode();
    }
  }, type);

  const cleanup = () => {
    if (epoch !== transitionEpoch) return;
    activeHeroProductId.value = null;
    isTransitioning.value = false;
    routeAccessibilityFocus(focusSelector);
  };

  if (transition?.finished && typeof transition.finished.finally === 'function') {
    await transition.finished.catch(() => {}).finally(cleanup);
  } else {
    cleanup();
  }
}

/**
 * 列表卡片 → 商品详情：
 * 写入首帧预热种子并在支持 View Transitions 时触发 3:4 共享主图展开转场
 */
export function navigateToProductDetail(
  router: Router,
  product: SalesProduct,
  sourcePath?: string
): Promise<void> | void {
  if (!product?.id) return;

  seedProduct.value = { ...product };
  if (sourcePath) {
    lastProductSourcePath.value = sourcePath;
  }
  if (typeof window !== 'undefined') {
    savedSourceScrollY.value = window.scrollY;
  }

  const target: RouteLocationRaw = {
    name: 'SalesProductDetail',
    params: { id: product.id },
  };

  // 不支持 View Transitions 或用户关闭动态效果时同步直推，保持零开销与单测兼容
  if (!canRunSalesViewTransition()) {
    router.push(target);
    return;
  }

  return runSalesViewTransition(
    async () => {
      await router.push(target);
    },
    {
      type: 'hero-forward',
      heroProductId: product.id,
      waitForHeroImage: true,
      focusSelector: '[data-sales-detail-heading="true"]',
    }
  );
}

/**
 * 商品详情 → 列表卡片：
 * 反向将详情主图平滑缩回原卡片槽位，并恢复滚动位置与焦点
 */
export function navigateBackFromProductDetail(
  router: Router,
  productId: string | null | undefined,
  fallbackPath = '/sales'
): Promise<void> | void {
  const canHistoryBack = typeof window !== 'undefined' && window.history.length > 1;
  const preferredPath = lastProductSourcePath.value || fallbackPath;
  const restoreY = savedSourceScrollY.value;

  if (!canRunSalesViewTransition()) {
    if (canHistoryBack) {
      router.back();
    } else {
      router.push(preferredPath);
    }
    return;
  }

  return runSalesViewTransition(
    async () => {
      if (canHistoryBack) {
        await waitForHistoryBack(router);
      } else {
        await router.push(preferredPath);
      }
      await nextTick();
      if (typeof window !== 'undefined' && restoreY !== null && window.scrollY === 0 && restoreY > 0) {
        window.scrollTo({ top: restoreY, behavior: 'instant' as ScrollBehavior });
      }
    },
    {
      type: 'hero-back',
      heroProductId: productId || null,
      focusSelector: productId
        ? `[data-sales-card-id="${productId}"]`
        : '[data-sales-list-heading="true"]',
    }
  );
}

/**
 * 方向性视图切换（例如：详情 → 创建预订单、底部 Tab 切换、列表 → 订单详情）
 */
export function navigateSalesWithMotion(
  router: Router,
  to: RouteLocationRaw,
  type: SalesTransitionType = 'forward',
  focusSelector?: string
): Promise<void> | void {
  if (!canRunSalesViewTransition()) {
    router.push(to);
    return;
  }

  return runSalesViewTransition(
    async () => {
      await router.push(to);
    },
    {
      type,
      focusSelector,
    }
  );
}

export function getSeedProduct(productId: string): SalesProduct | null {
  if (!productId || !seedProduct.value) return null;
  return seedProduct.value.id === productId ? seedProduct.value : null;
}

export function clearSalesTransitionState(): void {
  activeHeroProductId.value = null;
  seedProduct.value = null;
  lastProductSourcePath.value = null;
  savedSourceScrollY.value = null;
  isTransitioning.value = false;
}

export function useSalesTransition() {
  return {
    activeHeroProductId,
    seedProduct,
    isTransitioning,
    getSeedProduct,
    navigateToProductDetail,
    navigateBackFromProductDetail,
    navigateSalesWithMotion,
    runSalesViewTransition,
    canRunSalesViewTransition,
  };
}
