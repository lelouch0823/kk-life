import { computed, nextTick, onUnmounted, ref } from 'vue';

export const GALLERY_SHARED_TRANSITION_NAME = 'gallery-shared-image';

type GalleryTransitionDirection = 'open' | 'close';
type GalleryTransitionPhase = 'idle' | 'source' | 'target';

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

// 模块级单例状态：确保同一快照中全局最多只有 1 个元素持有 gallery-shared-image
const activeInstanceId = ref<string | null>(null);
const activePhase = ref<GalleryTransitionPhase>('idle');
const activeDirection = ref<GalleryTransitionDirection | null>(null);
const isTransitioning = ref<boolean>(false);

let instanceCounter = 0;
let transitionEpoch = 0;
let activeViewTransition: ViewTransitionLike | null = null;
const transitionPreemptors = new Set<() => void>();

/**
 * 注册画廊转场前置互斥回调（例如取消进行中的销售路由 hero 转场，避免嵌套撞名）
 */
export function registerGalleryTransitionPreemptor(fn: () => void): () => void {
  transitionPreemptors.add(fn);
  return () => {
    transitionPreemptors.delete(fn);
  };
}

function runPreemptors(): void {
  for (const fn of transitionPreemptors) {
    try {
      fn();
    } catch {
      /* 忽略互斥钩子异常，保障主转场继续 */
    }
  }
}

function skipActiveNativeTransition(): void {
  const current = activeViewTransition;
  activeViewTransition = null;
  if (!current || typeof current.skipTransition !== 'function') return;
  try {
    current.skipTransition();
  } catch {
    /* 浏览器已结束该转场时安全忽略 */
  }
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function canRunGallerySharedTransition(): boolean {
  if (typeof document === 'undefined') return false;
  if (prefersReducedMotion()) return false;
  return (
    typeof (document as Document & { startViewTransition?: StartViewTransitionFn })
      .startViewTransition === 'function'
  );
}

function invokeNativeGalleryTransition(
  update: () => void | Promise<void>,
  direction: GalleryTransitionDirection
): ViewTransitionLike {
  const doc = document as Document & { startViewTransition: StartViewTransitionFn };
  const transitionType = direction === 'open' ? 'gallery-open' : 'gallery-close';
  try {
    return doc.startViewTransition({
      update,
      types: [transitionType],
    });
  } catch {
    // 兼容仅支持回调参数的早期 View Transitions 版本（Chrome 111-124 / Safari 18.0-18.1）
    return doc.startViewTransition(update);
  }
}

function setDocumentTransitionAttr(direction: GalleryTransitionDirection | null): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  if (direction) {
    document.documentElement.setAttribute('data-gallery-transition', direction);
  } else {
    document.documentElement.removeAttribute('data-gallery-transition');
  }
}

async function waitForImageDecode(selector: string, timeoutMs = 80): Promise<void> {
  if (typeof document === 'undefined' || !selector) return;
  const img = document.querySelector<HTMLImageElement>(selector);
  if (!img || (img.complete && img.naturalWidth > 0)) return;
  if (typeof img.decode !== 'function') return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      img.decode().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } catch {
    /* 解码超时不阻塞转场 */
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
}

export function resetGallerySharedTransitionState(): void {
  transitionEpoch += 1;
  skipActiveNativeTransition();
  activeInstanceId.value = null;
  activePhase.value = 'idle';
  activeDirection.value = null;
  isTransitioning.value = false;
  setDocumentTransitionAttr(null);
}

export interface GallerySharedTransitionOptions {
  /** 开启画廊时等待解码的目标图选择器（默认匹配 Lightbox 舞台图片） */
  targetImageSelector?: string;
  /** 关闭画廊时等待解码的源图选择器 */
  sourceImageSelector?: string;
}

/**
 * 商品详情主图 ↔ 全屏画廊（Lightbox）双向共享元素转场控制
 *
 * 严格遵循单快照唯一 view-transition-name 约束：
 * - 开启时：旧快照仅源图持有名称 → update 回调移除源图名称、挂载 Lightbox 并为目标图挂上名称 → finished 清理
 * - 关闭时：旧快照仅目标图持有名称 → update 回调卸载 Lightbox 并为当前同步的源图挂上名称 → finished 清理
 * - 并发/中断保护：启动前取消旧转场与互斥路由转场，try/finally 保障异常不死锁
 * - 不支持 View Transitions 或 prefers-reduced-motion 时同步直切，零额外延迟
 */
export function useGallerySharedTransition(options: GallerySharedTransitionOptions = {}) {
  const instanceId = `gallery-vt-${++instanceCounter}`;
  const targetImageSelector =
    options.targetImageSelector || '[data-gallery-lightbox-img="true"]';
  const sourceImageSelector =
    options.sourceImageSelector || `[data-gallery-source-img="${instanceId}"]`;

  const isOwnedTransition = computed(
    () => isTransitioning.value && activeInstanceId.value === instanceId
  );

  const isSourceActive = computed(
    () => isOwnedTransition.value && activePhase.value === 'source'
  );

  const isTargetActive = computed(
    () => isOwnedTransition.value && activePhase.value === 'target'
  );

  const sourceTransitionName = computed(() =>
    isSourceActive.value ? GALLERY_SHARED_TRANSITION_NAME : ''
  );

  const targetTransitionName = computed(() =>
    isTargetActive.value ? GALLERY_SHARED_TRANSITION_NAME : ''
  );

  const cancelTransition = (): void => {
    if (activeInstanceId.value !== instanceId) return;
    resetGallerySharedTransitionState();
  };

  const runTransition = async (
    direction: GalleryTransitionDirection,
    updateFn: () => void | Promise<void>
  ): Promise<void> => {
    if (!canRunGallerySharedTransition()) {
      updateFn();
      return;
    }

    runPreemptors();
    skipActiveNativeTransition();

    const epoch = ++transitionEpoch;
    activeInstanceId.value = instanceId;
    activeDirection.value = direction;
    isTransitioning.value = true;
    // 旧快照阶段：open 时仅源图持有名，close 时仅 Lightbox 目标图持有名
    activePhase.value = direction === 'open' ? 'source' : 'target';
    setDocumentTransitionAttr(direction);

    const cleanup = () => {
      if (epoch !== transitionEpoch) return;
      activeViewTransition = null;
      activeInstanceId.value = null;
      activePhase.value = 'idle';
      activeDirection.value = null;
      isTransitioning.value = false;
      setDocumentTransitionAttr(null);
    };

    let updateExecuted = false;
    try {
      await nextTick();
      if (epoch !== transitionEpoch) return;

      const transition = invokeNativeGalleryTransition(async () => {
        if (epoch !== transitionEpoch) return;
        // 新快照阶段：先切换持有者再变更 DOM，杜绝同帧双节点撞名导致浏览器静默放弃转场
        activePhase.value = direction === 'open' ? 'target' : 'source';
        updateExecuted = true;
        await updateFn();
        await nextTick();
        await waitForImageDecode(
          direction === 'open' ? targetImageSelector : sourceImageSelector
        );
      }, direction);

      activeViewTransition = transition;

      if (transition?.finished && typeof transition.finished.catch === 'function') {
        await transition.finished.catch(() => {});
      }
    } catch {
      if (!updateExecuted && epoch === transitionEpoch) {
        await updateFn();
      }
    } finally {
      cleanup();
    }
  };

  const runOpenTransition = (updateFn: () => void | Promise<void>): Promise<void> | void => {
    if (!canRunGallerySharedTransition()) {
      updateFn();
      return;
    }
    return runTransition('open', updateFn);
  };

  const runCloseTransition = (updateFn: () => void | Promise<void>): Promise<void> | void => {
    if (!canRunGallerySharedTransition()) {
      updateFn();
      return;
    }
    return runTransition('close', updateFn);
  };

  onUnmounted(() => {
    cancelTransition();
  });

  return {
    instanceId,
    isSharedTransitioning: isOwnedTransition,
    isSourceActive,
    isTargetActive,
    sourceTransitionName,
    targetTransitionName,
    runOpenTransition,
    runCloseTransition,
    cancelTransition,
  };
}
