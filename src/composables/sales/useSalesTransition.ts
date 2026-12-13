import { nextTick, ref } from 'vue';
import type { RouteLocationRaw, Router } from 'vue-router';
import type { SalesProduct } from '@/composables/useSalesProducts';
import {
  registerGalleryTransitionPreemptor,
  resetGallerySharedTransitionState,
} from '@/composables/useGallerySharedTransition';
import { registerSessionCleanup } from '@/utils/session-cleanup';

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
  skipTransition?: () => void;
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
let activeViewTransition: ViewTransitionLike | null = null;

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function setDocumentSalesTransitionAttr(type: SalesTransitionType | null): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  if (type) {
    document.documentElement.setAttribute('data-sales-transition', type);
  } else {
    document.documentElement.removeAttribute('data-sales-transition');
  }
}

function skipActiveNativeTransition(): void {
  const current = activeViewTransition;
  activeViewTransition = null;
  if (!current || typeof current.skipTransition !== 'function') return;
  try {
    current.skipTransition();
  } catch {
    /* 已结束转场安全忽略 */
  }
}

/**
 * 取消进行中的销售端路由转场（例如画廊灯箱抢占时，防止 sales-product-hero 与 gallery-shared-image 嵌套冲突）
 */
export function cancelActiveSalesTransition(): void {
  transitionEpoch += 1;
  skipActiveNativeTransition();
  activeHeroProductId.value = null;
  isTransitioning.value = false;
  setDocumentSalesTransitionAttr(null);
}

registerGalleryTransitionPreemptor(cancelActiveSalesTransition);

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function canRunSalesViewTransition(): boolean {
  if (typeof document === 'undefined') return false;
  if (prefersReducedMotion()) return false;
  return (
    typeof (document as Document & { startViewTransition?: StartViewTransitionFn })
      .startViewTransition === 'function'
  );
}

function hasInAppHistoryBack(): boolean {
  if (typeof window === 'undefined' || !window.history) return false;
  const state = window.history.state;
  // Vue Router 4 始终在 history.state 写入 back 字段（站外直达时为 null，避免 router.back() 跳出站外）
  if (state && typeof state === 'object' && 'back' in state) {
    return Boolean((state as { back?: unknown }).back);
  }
  return window.history.length > 1;
}

/**
 * 在启动原生 ViewTransition 冻结旧快照之前，预先加载目标路由懒加载 chunk（限时 120ms），
 * 防止在截屏冻结窗口内慢网等待 JS chunk 造成页面假死。
 */
async function preloadTargetRouteChunks(
  router: Router,
  target: RouteLocationRaw,
  timeoutMs = 120
): Promise<void> {
  if (typeof router.resolve !== 'function') return;
  try {
    const resolved = router.resolve(target);
    const loaders: Array<Promise<unknown>> = [];
    for (const record of resolved.matched || []) {
      const comps = record.components ? Object.values(record.components) : [];
      for (const comp of comps) {
        if (typeof comp === 'function') {
          try {
            const maybePromise = (comp as () => unknown)();
            if (maybePromise && typeof (maybePromise as Promise<unknown>).then === 'function') {
              loaders.push((maybePromise as Promise<unknown>).catch(() => {}));
            }
          } catch {
            // 同步构造组件安全忽略
          }
        }
      }
    }
    if (loaders.length === 0) return;
    await Promise.race([
      Promise.all(loaders),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  } catch {
    // 预加载失败不阻断导航
  }
}

function invokeNativeViewTransition(
  update: () => void | Promise<void>,
  type: SalesTransitionType
): ViewTransitionLike {
  const doc = document as Document & { startViewTransition: StartViewTransitionFn };
  try {
    return doc.startViewTransition({
      update,
      types: [type],
    });
  } catch {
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
  try {
    const target = document.querySelector<HTMLElement>(selector);
    if (target && typeof target.focus === 'function') {
      try {
        target.focus({ preventScroll: true });
      } catch {
        target.focus();
      }
    }
  } catch {
    // 防御极端非法选择器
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
    const onPopState = () => {
      // 给 Vue Router 一拍时间完成导航提交
      queueMicrotask(finish);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      removeHook?.();
      if (typeof window !== 'undefined') {
        window.removeEventListener('popstate', onPopState);
      }
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    if (typeof window !== 'undefined') {
      window.addEventListener('popstate', onPopState, { once: true });
    }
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

  resetGallerySharedTransitionState();
  skipActiveNativeTransition();

  const epoch = ++transitionEpoch;
  isTransitioning.value = true;
  setDocumentSalesTransitionAttr(type);

  const cleanup = () => {
    if (epoch !== transitionEpoch) return;
    activeViewTransition = null;
    activeHeroProductId.value = null;
    isTransitioning.value = false;
    setDocumentSalesTransitionAttr(null);
    routeAccessibilityFocus(focusSelector);
  };

  let updateExecuted = false;
  try {
    if (heroProductId) {
      activeHeroProductId.value = heroProductId;
      await nextTick();
      if (epoch !== transitionEpoch) return;
    }

    const transition = invokeNativeViewTransition(async () => {
      if (epoch !== transitionEpoch) return;
      updateExecuted = true;
      await updateFn();
      await nextTick();
      if (waitForHeroImage) {
        await waitForHeroImageDecode();
      }
    }, type);

    activeViewTransition = transition;

    if (transition?.finished && typeof transition.finished.catch === 'function') {
      await transition.finished.catch(() => {});
    }
  } catch {
    if (!updateExecuted && epoch === transitionEpoch) {
      await updateFn();
      await nextTick();
    }
  } finally {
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
  sourcePath?: string,
  extraQuery?: Record<string, string | undefined>
): Promise<void> | void {
  if (!product?.id) return;

  seedProduct.value = { ...product };
  if (sourcePath) {
    lastProductSourcePath.value = sourcePath;
  }
  if (typeof window !== 'undefined') {
    savedSourceScrollY.value = window.scrollY;
  }

  const matchedCode =
    extraQuery?.matchedCode ||
    (product?.matchedUpstreamCode?.code ? String(product.matchedUpstreamCode.code) : undefined);

  const queryPayload: Record<string, string> = {};
  if (matchedCode) {
    queryPayload.matchedCode = matchedCode;
  }
  if (extraQuery) {
    for (const [k, v] of Object.entries(extraQuery)) {
      if (v) queryPayload[k] = v;
    }
  }

  const target: RouteLocationRaw =
    Object.keys(queryPayload).length > 0
      ? {
          name: 'SalesProductDetail',
          params: { id: product.id },
          query: queryPayload,
        }
      : {
          name: 'SalesProductDetail',
          params: { id: product.id },
        };

  if (!canRunSalesViewTransition()) {
    router.push(target);
    return;
  }

  return (async () => {
    await preloadTargetRouteChunks(router, target);
    await runSalesViewTransition(
      async () => {
        await router.push(target);
        await nextTick();
        if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
          window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
        }
      },
      {
        type: 'hero-forward',
        heroProductId: product.id,
        waitForHeroImage: true,
        focusSelector: '[data-sales-detail-heading="true"]',
      }
    );
  })();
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
  const canHistoryBack = hasInAppHistoryBack();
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
      if (
        typeof window !== 'undefined' &&
        typeof window.scrollTo === 'function' &&
        restoreY !== null
      ) {
        window.scrollTo({ top: restoreY, behavior: 'instant' as ScrollBehavior });
      }
      await nextTick();
    },
    {
      type: 'hero-back',
      heroProductId: productId || null,
      focusSelector: productId
        ? `[data-sales-card-id="${escapeAttrValue(productId)}"]`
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

  return (async () => {
    await preloadTargetRouteChunks(router, to);
    await runSalesViewTransition(
      async () => {
        await router.push(to);
      },
      {
        type,
        focusSelector,
      }
    );
  })();
}

export function getSeedProduct(productId: string): SalesProduct | null {
  if (!productId || !seedProduct.value) return null;
  return seedProduct.value.id === productId ? seedProduct.value : null;
}

export function clearSalesTransitionState(): void {
  cancelActiveSalesTransition();
  seedProduct.value = null;
  lastProductSourcePath.value = null;
  savedSourceScrollY.value = null;
}

registerSessionCleanup(clearSalesTransitionState);

export function useSalesTransition() {
  return {
    activeHeroProductId,
    seedProduct,
    isTransitioning,
    getSeedProduct,
    cancelActiveSalesTransition,
    navigateToProductDetail,
    navigateBackFromProductDetail,
    navigateSalesWithMotion,
    runSalesViewTransition,
    canRunSalesViewTransition,
  };
}
