<template>
  <Teleport to="body">
    <transition
      :css="!disableTransition"
      enter-active-class="transition ease-out-expo duration-200"
      enter-from-class="opacity-0"
      enter-to-class="opacity-100"
      leave-active-class="transition duration-150"
      leave-from-class="opacity-100"
      leave-to-class="opacity-0"
    >
      <div
        v-if="visible"
        ref="rootRef"
        role="dialog"
        aria-modal="true"
        tabindex="-1"
        :aria-label="currentFile?.name || t('gallery.preview')"
        class="fixed inset-0 flex flex-col overscroll-contain focus:outline-none"
        :style="zIndexStyle"
        @click.self="$emit('close')"
        @wheel="handleWheel"
        @touchstart="handleTouchStart"
        @touchmove="handleTouchMove"
        @touchend="handleTouchEnd"
        @touchcancel="handleTouchCancel"
      >
        <!-- 独立暗幕背景层：恒定高对比暗幕语义 Token，下拉关闭时仅调节合成层 opacity -->
        <div
          aria-hidden="true"
          class="pointer-events-none absolute inset-0 backdrop-blur-md"
          :class="isGestureActive ? 'transition-none' : 'transition-opacity duration-200'"
          :style="backdropLayerStyle"
        />

        <!-- Visually hidden polite status announcement for screen readers -->
        <p class="sr-only" role="status" aria-live="polite">
          {{ statusAnnouncement }}
        </p>

        <!-- Top Toolbar (Safe-Area Aware, 恒定亮字暗底语义 Token + >=44px 触控热区) -->
        <div
          class="relative z-10 flex shrink-0 items-center justify-between gap-3 px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-3"
          :class="isGestureActive ? 'transition-none' : 'transition-opacity duration-200'"
          :style="chromeBarStyle"
        >
          <div class="flex min-w-0 items-center gap-3">
            <span
              class="shrink-0 rounded-full border border-(--lightbox-border) bg-(--lightbox-pill-bg) px-3 py-1.5 font-mono text-xs font-medium text-(--lightbox-ink) backdrop-blur-md"
            >
              {{ currentIndex + 1 }} / {{ Math.max(total, 1) }}
            </span>
            <p
              v-if="displayCaption"
              class="hidden truncate text-sm font-medium text-(--lightbox-ink) sm:block"
              :title="displayCaption"
            >
              {{ displayCaption }}
            </p>
          </div>

          <div class="flex shrink-0 items-center gap-2 sm:gap-2.5">
            <!-- Zoom / Rotate / Reset Toolbar (Only for images) -->
            <div
              v-if="isImage"
              data-lightbox-desktop-only="true"
              class="hidden items-center gap-1.5 border-r border-(--lightbox-border) pr-3 sm:flex"
            >
              <AppButton
                variant="ghost"
                class="!size-11 min-h-11 min-w-11 !rounded-full border border-(--lightbox-border) !bg-(--lightbox-pill-bg) !p-0 !text-(--lightbox-ink) backdrop-blur-md hover:!bg-(--lightbox-pill-hover) focus-visible:!ring-(--lightbox-ink)/70"
                :aria-label="t('gallery.rotate')"
                :title="t('gallery.rotate')"
                @click.stop="rotate"
              >
                <AppIcon name="arrow-path" class="size-5" />
              </AppButton>

              <AppButton
                variant="ghost"
                class="!size-11 min-h-11 min-w-11 !rounded-full border border-(--lightbox-border) !bg-(--lightbox-pill-bg) !p-0 !text-(--lightbox-ink) backdrop-blur-md hover:!bg-(--lightbox-pill-hover) focus-visible:!ring-(--lightbox-ink)/70"
                :aria-label="t('gallery.zoomIn')"
                :title="t('gallery.zoomIn')"
                @click.stop="zoomIn"
              >
                <AppIcon name="magnifying-glass-plus" class="size-5" />
              </AppButton>

              <AppButton
                variant="ghost"
                class="!size-11 min-h-11 min-w-11 !rounded-full border border-(--lightbox-border) !bg-(--lightbox-pill-bg) !p-0 !text-(--lightbox-ink) backdrop-blur-md hover:!bg-(--lightbox-pill-hover) focus-visible:!ring-(--lightbox-ink)/70"
                :aria-label="t('gallery.zoomOut')"
                :title="t('gallery.zoomOut')"
                @click.stop="zoomOut"
              >
                <AppIcon name="magnifying-glass-minus" class="size-5" />
              </AppButton>

              <AppButton
                v-if="isTransformed"
                variant="ghost"
                size="sm"
                class="!h-11 min-h-11 !rounded-full border border-(--lightbox-border) !bg-(--lightbox-pill-bg) !px-3 font-mono text-xs !text-(--lightbox-ink) backdrop-blur-md hover:!bg-(--lightbox-pill-hover) focus-visible:!ring-(--lightbox-ink)/70"
                :aria-label="t('gallery.resetView', '重置视图')"
                :title="t('gallery.resetView', '重置视图')"
                @click.stop="resetTransform"
              >
                {{ Math.round(scale * 100) }}%
              </AppButton>
              <span
                v-else
                class="min-w-12 text-center font-mono text-xs font-medium text-(--lightbox-ink-muted)"
              >
                {{ Math.round(scale * 100) }}%
              </span>
            </div>

            <!-- Mobile Reset View Pill when zoomed -->
            <AppButton
              v-if="isImage && isTransformed"
              variant="ghost"
              size="sm"
              class="!h-11 min-h-11 !rounded-full border border-(--lightbox-border) !bg-(--lightbox-pill-bg) !px-3 font-mono text-xs !text-(--lightbox-ink) backdrop-blur-md hover:!bg-(--lightbox-pill-hover) focus-visible:!ring-(--lightbox-ink)/70 sm:hidden"
              :aria-label="t('gallery.resetView', '重置视图')"
              @click.stop="resetTransform"
            >
              {{ Math.round(scale * 100) }}%
            </AppButton>

            <!-- Download Button -->
            <a
              v-if="showDownload && currentFile?.url"
              ref="downloadLinkRef"
              :href="currentFile.url"
              download
              class="flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-full border border-(--lightbox-border) bg-(--lightbox-pill-bg) px-3.5 text-sm font-medium text-(--lightbox-ink) backdrop-blur-md transition-colors hover:bg-(--lightbox-pill-hover) focus-visible:ring-2 focus-visible:ring-(--lightbox-ink)/70 focus-visible:outline-none"
              :aria-label="t('gallery.download')"
            >
              <AppIcon name="arrow-down-tray" class="size-4" />
              <span class="hidden sm:inline">{{ t('gallery.download') }}</span>
            </a>

            <!-- Close Button (>=44px 触控热区) -->
            <AppButton
              ref="closeButtonRef"
              variant="ghost"
              class="!size-11 min-h-11 min-w-11 !rounded-full border border-(--lightbox-border) !bg-(--lightbox-pill-bg) !p-0 !text-(--lightbox-ink) backdrop-blur-md hover:!bg-(--lightbox-pill-hover) focus-visible:!ring-(--lightbox-ink)/70"
              :aria-label="t('gallery.close')"
              @click.stop="$emit('close')"
            >
              <AppIcon name="x-mark" class="size-6" />
            </AppButton>
          </div>
        </div>

        <!-- Stage Area -->
        <div
          ref="stageRef"
          class="relative z-10 flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4 sm:p-8 md:p-10"
          @click.self="$emit('close')"
        >
          <!-- Previous / Next Navigation Arrows (桌面端可见) -->
          <AppButton
            v-if="currentIndex > 0"
            ref="prevButtonRef"
            variant="ghost"
            data-lightbox-desktop-only="true"
            class="absolute top-1/2 left-4 z-10 hidden !size-12 min-h-11 min-w-11 -translate-y-1/2 !rounded-full border border-(--lightbox-border) !bg-(--lightbox-pill-bg) !p-0 !text-(--lightbox-ink) backdrop-blur-md hover:!bg-(--lightbox-pill-hover) focus-visible:!ring-(--lightbox-ink)/70 sm:flex"
            :aria-label="t('gallery.prev')"
            @click.stop="handlePrevClick"
          >
            <AppIcon name="chevron-left" class="size-6" />
          </AppButton>
          <AppButton
            v-if="currentIndex < total - 1"
            ref="nextButtonRef"
            variant="ghost"
            data-lightbox-desktop-only="true"
            class="absolute top-1/2 right-4 z-10 hidden !size-12 min-h-11 min-w-11 -translate-y-1/2 !rounded-full border border-(--lightbox-border) !bg-(--lightbox-pill-bg) !p-0 !text-(--lightbox-ink) backdrop-blur-md hover:!bg-(--lightbox-pill-hover) focus-visible:!ring-(--lightbox-ink)/70 sm:flex"
            :aria-label="t('gallery.next')"
            @click.stop="handleNextClick"
          >
            <AppIcon name="chevron-right" class="size-6" />
          </AppButton>

          <!-- Image (支持双指捏合、双击去重缩放、touch-action:none 单指拖拽回弹、跟手滑动切图与下滑关闭) -->
          <template v-if="isImage">
            <!-- 切换原图加载态微指示（共享转场期间不显示，避免污染快照） -->
            <div
              v-if="imageLoading && !imageError && !disableTransition"
              aria-hidden="true"
              class="pointer-events-none absolute inset-0 flex items-center justify-center"
            >
              <AppIcon
                name="spinner"
                class="size-7 text-(--lightbox-ink-muted) motion-safe:animate-spin"
              />
            </div>

            <!-- 图片破图错误态与一键重试 -->
            <div
              v-if="imageError"
              data-testid="lightbox-image-error"
              class="flex flex-col items-center justify-center gap-3 rounded-xl border border-(--lightbox-border) bg-(--lightbox-pill-bg) px-6 py-8 text-center text-(--lightbox-ink) backdrop-blur-md"
            >
              <AppIcon name="exclamation-circle" class="size-10 text-(--lightbox-ink-muted)" />
              <p class="text-sm font-medium">
                {{ t('gallery.imageLoadFailed', '图片加载失败') }}
              </p>
              <AppButton
                variant="ghost"
                size="sm"
                class="min-h-11 !rounded-full border border-(--lightbox-border) !bg-(--lightbox-pill-bg) !px-4 !text-(--lightbox-ink) hover:!bg-(--lightbox-pill-hover)"
                @click.stop="retryCurrentImage"
              >
                {{ t('common.retry', '重试') }}
              </AppButton>
            </div>

            <img
              v-else
              ref="stageImgRef"
              :key="`${currentFile?.url || ''}:${imageRetryCount}`"
              :src="currentFile.url"
              :alt="currentFile.alt || currentFile.name || t('gallery.preview')"
              data-gallery-lightbox-img="true"
              draggable="false"
              class="max-h-full max-w-full touch-none rounded-lg object-contain shadow-2xl select-none"
              :class="[
                isDragging || isGestureActive || disableTransition
                  ? 'transition-none'
                  : 'transition-transform duration-200 ease-out-expo',
                isDragging ? 'cursor-grabbing' : scale === 1 ? 'cursor-zoom-in' : 'cursor-grab',
                imageLoading && !disableTransition ? 'opacity-0' : 'opacity-100',
              ]"
              :style="imageTransformStyle"
              @load="handleImageLoad"
              @error="handleImageError"
              @dblclick.stop="handleImageDblClick"
              @pointerdown="handleImagePointerDown"
              @pointermove="handleImagePointerMove"
              @pointerup="handleImagePointerUp"
              @pointercancel="handleImagePointerUp"
            />
          </template>

          <!-- PDF Viewer -->
          <div
            v-else-if="isPdf"
            class="flex size-full max-w-5xl flex-col overflow-hidden rounded-lg bg-(--bg-card) shadow-2xl"
          >
            <iframe :src="currentFile.url" class="w-full flex-1 border-none"></iframe>
          </div>

          <!-- Other Files -->
          <div v-else class="text-center text-(--lightbox-ink)">
            <div
              class="mx-auto mb-6 flex size-24 items-center justify-center rounded-2xl border border-(--lightbox-border) bg-(--lightbox-pill-bg) backdrop-blur-md"
            >
              <AppIcon name="document" class="size-12" />
            </div>
            <h3 class="mb-4 text-lg font-medium">{{ currentFile?.name }}</h3>
            <p class="mb-6 text-sm text-(--lightbox-ink-muted)">
              {{ t('gallery.previewNotSupported') }}
            </p>
          </div>
        </div>

        <!-- Bottom Chrome: Gallery Mode Thumbnail Filmstrip + Interaction Hint -->
        <div
          class="relative z-10 shrink-0 px-4 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]"
          :class="isGestureActive ? 'transition-none' : 'transition-opacity duration-200'"
          :style="chromeBottomStyle"
          @click.self="$emit('close')"
        >
          <!-- Interactive Thumbnail Filmstrip (when files list has > 1 item) -->
          <nav
            v-if="hasFilmstrip"
            ref="filmstripRef"
            :aria-label="t('gallery.thumbnailsNav', '画廊缩略图导航')"
            class="scrollbar-hide mx-auto mb-2.5 flex max-w-3xl items-center justify-start gap-2 overflow-x-auto overscroll-x-contain py-1 sm:justify-center"
            @click.stop
          >
            <AppButton
              v-for="(item, idx) in filmstripItems"
              :key="item.id || `${item.url}-${idx}`"
              :ref="(el) => setFilmstripItemRef(el, idx)"
              variant="ghost"
              size="sm"
              :aria-label="t('gallery.jumpToImage', { index: idx + 1, total: filmstripItems.length })"
              :aria-current="idx === currentIndex ? 'true' : undefined"
              class="relative !size-14 shrink-0 overflow-hidden !rounded-lg !border-2 !p-0 transition-all duration-150 focus-visible:!ring-2 focus-visible:!ring-(--lightbox-ink)/75 [&_span]:contents"
              :class="
                idx === currentIndex
                  ? 'scale-105 !border-(--lightbox-ink) opacity-100 ring-2 ring-(--lightbox-ink)/35'
                  : '!border-transparent opacity-60 hover:opacity-95'
              "
              @click.stop="$emit('jump', idx)"
            >
              <img
                v-if="isItemImage(item)"
                :src="item.url"
                :alt="item.alt || item.name || `${idx + 1}`"
                loading="lazy"
                class="size-full object-cover"
              />
              <div
                v-else
                class="flex size-full items-center justify-center bg-(--lightbox-pill-bg) text-(--lightbox-ink)"
              >
                <AppIcon name="document" class="size-5" />
              </div>
            </AppButton>
          </nav>

          <!-- Gesture / Keyboard Hint Pill -->
          <div class="flex justify-center">
            <div
              class="rounded-full border border-(--lightbox-border) bg-(--lightbox-pill-bg) px-3.5 py-1 text-xs text-(--lightbox-ink-muted) backdrop-blur-md"
            >
              <span class="hidden sm:inline">{{
                t('gallery.galleryDesktopHint', '双击缩放 • 滚轮/方向键切换 • ESC 关闭')
              }}</span>
              <span class="sm:hidden">{{
                t('gallery.pinchOrDoubleTapHint', '双指缩放 / 双击放大 • 左右滑动 • 下滑关闭')
              }}</span>
            </div>
          </div>
        </div>
      </div>
    </transition>
  </Teleport>
</template>

<script setup>
import { ref, computed, onUnmounted, watch, nextTick } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useModalStack } from '@/composables/useModalStack';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  visible: {
    type: Boolean,
    default: false,
  },
  currentFile: {
    type: Object,
    default: null,
  },
  currentIndex: {
    type: Number,
    default: 0,
  },
  total: {
    type: Number,
    default: 0,
  },
  /** 可选完整画廊文件列表：>1 项时在底部渲染可直达跳转的缩略图胶片条 */
  files: {
    type: Array,
    default: () => [],
  },
  /** 是否显示下载按钮（默认保留向后兼容） */
  showDownload: {
    type: Boolean,
    default: true,
  },
  /** 共享元素 View Transition 名称（仅在转场快照帧动态挂载，避免与缩放/拖拽冲突） */
  sharedTransitionName: {
    type: String,
    default: '',
  },
  /** 由原生 View Transition 接管开合动效时临时禁用 Vue <transition> 淡入淡出，避免双动画/快照捕获 opacity:0 */
  disableTransition: {
    type: Boolean,
    default: false,
  },
});

const emit = defineEmits(['close', 'prev', 'next', 'jump']);

const { t } = useI18n();

const rootRef = ref(null);
const stageRef = ref(null);
const stageImgRef = ref(null);
const downloadLinkRef = ref(null);
const closeButtonRef = ref(null);
const prevButtonRef = ref(null);
const nextButtonRef = ref(null);
const filmstripRef = ref(null);
const filmstripItemRefs = new Map();

const setFilmstripItemRef = (el, idx) => {
  if (el) {
    filmstripItemRefs.set(idx, el?.$el || el);
  } else {
    filmstripItemRefs.delete(idx);
  }
};

// SOTA: 使用 Modal 堆叠管理器，确保 Lightbox 始终显示在所有 Modal 之上
const { generateModalId, register, unregister, isTopModal, getZIndex } = useModalStack();
const lightboxId = ref(generateModalId());

const zIndexStyle = computed(() => ({
  zIndex: getZIndex(lightboxId.value),
}));

watch(
  () => props.visible,
  (visible) => {
    if (visible) {
      register(lightboxId.value);
    } else {
      unregister(lightboxId.value);
    }
  },
  { immediate: true }
);

onUnmounted(() => {
  unregister(lightboxId.value);
});

const isItemImage = (item) => {
  if (!item) return false;
  return (
    item.type === 'image' ||
    item.mimeType?.startsWith('image/') ||
    /\.(jpg|jpeg|png|gif|webp|avif|svg|bmp|ico)(\?.*)?$/i.test(item.url || '')
  );
};

// 类型识别
const isImage = computed(() => isItemImage(props.currentFile));

const isPdf = computed(() => {
  if (!props.currentFile) return false;
  const f = props.currentFile;
  return f.type === 'pdf' || f.mimeType === 'application/pdf' || /\.pdf(\?.*)?$/i.test(f.url || '');
});

const filmstripItems = computed(() => (Array.isArray(props.files) ? props.files : []));
const hasFilmstrip = computed(() => filmstripItems.value.length > 1);
const displayCaption = computed(
  () => props.currentFile?.caption || props.currentFile?.name || ''
);
const statusAnnouncement = computed(() => {
  if (!props.visible || props.total <= 0) return '';
  return t('gallery.slideStatus', {
    index: props.currentIndex + 1,
    total: props.total,
  });
});

// 图片加载与错误状态
const imageLoading = ref(false);
const imageError = ref(false);
const imageRetryCount = ref(0);

const syncImageReadyState = () => {
  if (!isImage.value || !props.currentFile?.url) {
    imageLoading.value = false;
    imageError.value = false;
    return;
  }
  const el = stageImgRef.value;
  if (el && el.complete && el.naturalWidth > 0) {
    imageLoading.value = false;
    imageError.value = false;
  }
};

const handleImageLoad = () => {
  imageLoading.value = false;
  imageError.value = false;
};

const handleImageError = () => {
  imageLoading.value = false;
  imageError.value = true;
};

const retryCurrentImage = () => {
  imageError.value = false;
  imageLoading.value = true;
  imageRetryCount.value += 1;
};

// Zoom, Rotate, Pan & Swipe Dismiss state
const MIN_SCALE = 0.5;
const MAX_SCALE = 4;
const scale = ref(1);
const rotation = ref(0);
const panX = ref(0);
const panY = ref(0);
const isDragging = ref(false);
let dragStartX = 0;
let dragStartY = 0;
let dragOriginPanX = 0;
let dragOriginPanY = 0;
let activePointerId = null;

// 跟手滑动（左右切图 / 下滑关闭）与双指捏合状态
const swipeOffsetX = ref(0);
const swipeOffsetY = ref(0);
const isPinching = ref(false);
const isSwiping = ref(false);
const isGestureActive = computed(() => isPinching.value || isSwiping.value);

const isTransformed = computed(
  () => scale.value !== 1 || rotation.value !== 0 || panX.value !== 0 || panY.value !== 0
);

const clamp = (val, min, max) => Math.max(min, Math.min(max, val));

const getPanBounds = (targetScale = scale.value) => {
  const stage = stageRef.value;
  const img = stageImgRef.value;
  if (!stage || !img || targetScale <= 1) {
    return { maxX: 0, maxY: 0 };
  }
  const stageRect = stage.getBoundingClientRect();
  const baseW = img.clientWidth || img.naturalWidth || 0;
  const baseH = img.clientHeight || img.naturalHeight || 0;
  if (!baseW || !baseH || !stageRect.width || !stageRect.height) {
    return { maxX: stageRect.width * 0.5, maxY: stageRect.height * 0.5 };
  }
  const rotated = Math.abs(rotation.value) % 180 === 90;
  const effectiveW = (rotated ? baseH : baseW) * targetScale;
  const effectiveH = (rotated ? baseW : baseH) * targetScale;
  return {
    maxX: Math.max(0, (effectiveW - stageRect.width) / 2),
    maxY: Math.max(0, (effectiveH - stageRect.height) / 2),
  };
};

const applyRubberBand = (val, limit) => {
  if (val > limit) return limit + (val - limit) * 0.32;
  if (val < -limit) return -limit + (val + limit) * 0.32;
  return val;
};

const clampPanToBounds = () => {
  if (scale.value <= 1) {
    panX.value = 0;
    panY.value = 0;
    return;
  }
  const { maxX, maxY } = getPanBounds(scale.value);
  panX.value = clamp(panX.value, -maxX, maxX);
  panY.value = clamp(panY.value, -maxY, maxY);
};

const dismissProgress = computed(() => {
  if (swipeOffsetY.value <= 0) return 0;
  return clamp(swipeOffsetY.value / 320, 0, 1);
});

const backdropLayerStyle = computed(() => ({
  backgroundColor: 'var(--lightbox-backdrop)',
  opacity: Number((1 - dismissProgress.value * 0.72).toFixed(3)),
}));

const chromeBarStyle = computed(() => ({
  background: 'var(--lightbox-chrome-bg)',
  opacity: Number((1 - dismissProgress.value * 0.85).toFixed(3)),
}));

const chromeBottomStyle = computed(() => ({
  opacity: Number((1 - dismissProgress.value * 0.85).toFixed(3)),
}));

const imageTransformStyle = computed(() => {
  const tx = panX.value + swipeOffsetX.value;
  const ty = panY.value + swipeOffsetY.value;
  const dismissScale = swipeOffsetY.value > 0 ? Number((1 - dismissProgress.value * 0.14).toFixed(3)) : 1;
  const effectiveScale = dismissScale === 1 ? scale.value : Number((scale.value * dismissScale).toFixed(3));
  const style = {
    transform: `translate3d(${tx}px, ${ty}px, 0) scale(${effectiveScale}) rotate(${rotation.value}deg)`,
  };
  if (props.sharedTransitionName) {
    style.viewTransitionName = props.sharedTransitionName;
  }
  return style;
});

const resetSwipeOffsets = () => {
  swipeOffsetX.value = 0;
  swipeOffsetY.value = 0;
  isSwiping.value = false;
  isPinching.value = false;
};

const resetTransform = () => {
  scale.value = 1;
  rotation.value = 0;
  panX.value = 0;
  panY.value = 0;
  isDragging.value = false;
  activePointerId = null;
  resetSwipeOffsets();
};

const zoomIn = () => {
  if (scale.value < MAX_SCALE) {
    scale.value = Math.min(MAX_SCALE, Number((scale.value + 0.5).toFixed(2)));
    clampPanToBounds();
  }
};

const zoomOut = () => {
  if (scale.value > MIN_SCALE) {
    scale.value = Math.max(MIN_SCALE, Number((scale.value - 0.5).toFixed(2)));
    clampPanToBounds();
  }
};

const rotate = () => {
  rotation.value = (rotation.value + 90) % 360;
  clampPanToBounds();
};

const toggleDoubleZoom = () => {
  if (!isImage.value) return;
  if (scale.value > 1) {
    scale.value = 1;
    panX.value = 0;
    panY.value = 0;
  } else {
    scale.value = 2;
  }
};

// 触控双击与浏览器合成 dblclick 去重，避免 1x -> 2x -> 1x 瞬弹回
let lastTouchDoubleTapAt = 0;

const handleImageDblClick = () => {
  if (Date.now() - lastTouchDoubleTapAt < 450) return;
  toggleDoubleZoom();
};

const handleImagePointerDown = (e) => {
  if (!isImage.value || scale.value <= 1 || isPinching.value) return;
  if (e.button !== undefined && e.button !== 0) return;
  activePointerId = e.pointerId;
  isDragging.value = true;
  dragStartX = e.clientX;
  dragStartY = e.clientY;
  dragOriginPanX = panX.value;
  dragOriginPanY = panY.value;
  e.currentTarget?.setPointerCapture?.(e.pointerId);
};

const handleImagePointerMove = (e) => {
  if (!isDragging.value || activePointerId !== e.pointerId || isPinching.value) return;
  const { maxX, maxY } = getPanBounds(scale.value);
  const rawX = dragOriginPanX + (e.clientX - dragStartX);
  const rawY = dragOriginPanY + (e.clientY - dragStartY);
  panX.value = applyRubberBand(rawX, maxX);
  panY.value = applyRubberBand(rawY, maxY);
};

const handleImagePointerUp = (e) => {
  if (activePointerId !== null && e.pointerId !== activePointerId) return;
  isDragging.value = false;
  activePointerId = null;
  clampPanToBounds();
};

// Reset transform & image state when file changes or lightbox closes
watch(
  () => props.currentFile?.url,
  (nextUrl) => {
    resetTransform();
    imageError.value = false;
    imageRetryCount.value = 0;
    imageLoading.value = Boolean(nextUrl && isImage.value && !props.disableTransition);
    nextTick(syncImageReadyState);
  },
  { immediate: true }
);

watch(
  () => props.visible,
  (open) => {
    if (!open) {
      resetTransform();
    } else {
      nextTick(syncImageReadyState);
    }
  }
);

// Keep active filmstrip thumbnail centered when index changes
watch(
  () => [props.visible, props.currentIndex],
  async ([open, idx]) => {
    if (!open || !hasFilmstrip.value) return;
    await nextTick();
    const targetEl = filmstripItemRefs.get(idx);
    if (targetEl && typeof targetEl.scrollIntoView === 'function') {
      const reduced =
        typeof window !== 'undefined' &&
        window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      targetEl.scrollIntoView({
        behavior: reduced ? 'auto' : 'smooth',
        inline: 'center',
        block: 'nearest',
      });
    }
  }
);

// Prev/Next buttons redirect focus gracefully when reaching start/end boundary
const handlePrevClick = () => {
  const reachingStart = props.currentIndex <= 1;
  emit('prev');
  if (reachingStart) {
    nextTick(() => {
      (nextButtonRef.value?.$el || closeButtonRef.value?.$el)?.focus?.();
    });
  }
};

const handleNextClick = () => {
  const reachingEnd = props.currentIndex >= props.total - 2;
  emit('next');
  if (reachingEnd) {
    nextTick(() => {
      (prevButtonRef.value?.$el || closeButtonRef.value?.$el)?.focus?.();
    });
  }
};

// 触控板一次惯性手势冷却防连跳（支持 deltaX 水平切图 + 放大态滚轮平移保护）
const WHEEL_COOLDOWN_MS = 220;
let lastWheelNavAt = 0;

const handleWheel = (e) => {
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    if (e.deltaY < 0) zoomIn();
    else zoomOut();
    return;
  }

  e.preventDefault();

  // 放大态禁止普通滚轮误切图，转为平滑平移
  if (scale.value > 1) {
    const { maxX, maxY } = getPanBounds(scale.value);
    panX.value = clamp(panX.value - e.deltaX, -maxX, maxX);
    panY.value = clamp(panY.value - e.deltaY, -maxY, maxY);
    return;
  }

  const now = Date.now();
  if (now - lastWheelNavAt < WHEEL_COOLDOWN_MS) return;

  const absX = Math.abs(e.deltaX);
  const absY = Math.abs(e.deltaY);
  const dominant = absX > absY ? e.deltaX : e.deltaY;
  if (Math.abs(dominant) < 6) return;

  lastWheelNavAt = now;
  if (dominant > 0) {
    emit('next');
  } else {
    emit('prev');
  }
};

const isEditableTarget = (target) => {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
  );
};

const isElementFocusableVisible = (el) => {
  if (!(el instanceof HTMLElement)) return false;
  if (el.hasAttribute('disabled') || el.getAttribute('aria-hidden') === 'true') return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  // 窄屏端桌面专属控件过滤（兼顾无真实布局计算的测试环境）
  if (
    typeof window !== 'undefined' &&
    window.innerWidth > 0 &&
    window.innerWidth < 640 &&
    el.closest('[data-lightbox-desktop-only="true"]')
  ) {
    return false;
  }
  return true;
};

const handleKeydown = (e) => {
  if (!props.visible || !isTopModal(lightboxId.value)) return;
  if (e.defaultPrevented) return;

  if (e.key !== 'Escape' && isEditableTarget(e.target)) return;

  switch (e.key) {
    case 'Escape':
      e.preventDefault();
      e.stopPropagation();
      emit('close');
      break;
    case 'Tab': {
      const root = rootRef.value;
      if (!root) break;
      const focusableEls = Array.from(
        root.querySelectorAll(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter(isElementFocusableVisible);
      if (focusableEls.length === 0) {
        e.preventDefault();
        break;
      }
      const first = focusableEls[0];
      const last = focusableEls[focusableEls.length - 1];
      if (e.shiftKey && (document.activeElement === first || !focusableEls.includes(document.activeElement))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !focusableEls.includes(document.activeElement))) {
        e.preventDefault();
        first.focus();
      }
      break;
    }
    case 'ArrowLeft':
      emit('prev');
      break;
    case 'ArrowRight':
      emit('next');
      break;
    case '+':
    case '=':
      zoomIn();
      break;
    case '-':
    case '_':
      zoomOut();
      break;
    case '0':
      resetTransform();
      break;
    case 'r':
    case 'R':
      rotate();
      break;
  }
};

// 触摸手势：双指捏合缩放、双击去重缩放、跟手左右切图、跟手下滑关闭与弹性回弹
const touchStartX = ref(0);
const touchStartY = ref(0);
let touchStartTime = 0;
let lastTapTime = 0;
let gestureAxis = null; // 'x' | 'y' | null
let gestureIgnored = false;
let pinchStartDist = 0;
let pinchStartScale = 1;

const getTouchDistance = (touches) => {
  const dx = touches[0].clientX - touches[1].clientX;
  const dy = touches[0].clientY - touches[1].clientY;
  return Math.hypot(dx, dy);
};

const handleTouchStart = (e) => {
  if (!e.touches?.length) return;

  // 忽略底部缩略图胶片条或按钮上的触控，避免与胶片横向滚动冲突
  if (typeof e.target?.closest === 'function' && e.target.closest('nav, button, a')) {
    gestureIgnored = true;
    return;
  }
  gestureIgnored = false;

  // 双指捏合缩放开始
  if (isImage.value && e.touches.length === 2) {
    isPinching.value = true;
    isSwiping.value = false;
    isDragging.value = false;
    activePointerId = null;
    gestureAxis = null;
    swipeOffsetX.value = 0;
    swipeOffsetY.value = 0;
    pinchStartDist = Math.max(1, getTouchDistance(e.touches));
    pinchStartScale = scale.value;
    return;
  }

  if (e.touches.length === 1) {
    touchStartX.value = e.touches[0].clientX;
    touchStartY.value = e.touches[0].clientY;
    touchStartTime = Date.now();
    gestureAxis = null;
  }
};

const handleTouchMove = (e) => {
  if (gestureIgnored || !e.touches?.length) return;

  if (isPinching.value && e.touches.length === 2) {
    e.preventDefault();
    const dist = getTouchDistance(e.touches);
    const nextScale = clamp(pinchStartScale * (dist / pinchStartDist), 0.75, MAX_SCALE);
    scale.value = Number(nextScale.toFixed(3));
    if (scale.value <= 1) {
      panX.value = 0;
      panY.value = 0;
    }
    return;
  }

  // 放大态由 Pointer 拖拽处理，不触发跟手切图/下滑关闭
  if (scale.value > 1 || e.touches.length !== 1) return;

  const deltaX = e.touches[0].clientX - touchStartX.value;
  const deltaY = e.touches[0].clientY - touchStartY.value;

  if (!gestureAxis) {
    if (Math.abs(deltaX) < 10 && Math.abs(deltaY) < 10) return;
    gestureAxis = Math.abs(deltaX) >= Math.abs(deltaY) ? 'x' : 'y';
  }

  if (gestureAxis === 'y') {
    if (deltaY > 0) {
      e.preventDefault();
      isSwiping.value = true;
      swipeOffsetX.value = 0;
      swipeOffsetY.value = Number((deltaY * 0.85).toFixed(1));
    } else {
      swipeOffsetY.value = 0;
    }
    return;
  }

  if (gestureAxis === 'x') {
    e.preventDefault();
    isSwiping.value = true;
    swipeOffsetY.value = 0;
    const atStartEdge = deltaX > 0 && props.currentIndex <= 0;
    const atEndEdge = deltaX < 0 && props.currentIndex >= props.total - 1;
    const resistance = atStartEdge || atEndEdge ? 0.25 : 0.85;
    swipeOffsetX.value = Number((deltaX * resistance).toFixed(1));
  }
};

const handleTouchEnd = (e) => {
  if (gestureIgnored) {
    gestureIgnored = false;
    return;
  }

  // 结束双指捏合：小于 1x 弹回 1x，否则钳制平移边界
  if (isPinching.value) {
    if (e.touches.length < 2) {
      isPinching.value = false;
      if (scale.value < 1) {
        scale.value = 1;
        panX.value = 0;
        panY.value = 0;
      } else {
        clampPanToBounds();
      }
    }
    return;
  }

  const changed = e.changedTouches?.[0];
  if (!changed) {
    resetSwipeOffsets();
    return;
  }

  const deltaX = changed.clientX - touchStartX.value;
  const deltaY = changed.clientY - touchStartY.value;
  const elapsed = Math.max(1, Date.now() - touchStartTime);

  // 轻点双击缩放检测（仅针对图片节点，并抑制紧随其后的合成 dblclick）
  if (Math.abs(deltaX) < 12 && Math.abs(deltaY) < 12 && e.target?.tagName === 'IMG') {
    resetSwipeOffsets();
    const now = Date.now();
    if (now - lastTapTime < 280) {
      lastTapTime = 0;
      lastTouchDoubleTapAt = now;
      toggleDoubleZoom();
      return;
    }
    lastTapTime = now;
    return;
  }

  if (scale.value > 1) {
    resetSwipeOffsets();
    return;
  }

  // 下滑关闭画廊模式（距离 > 90px 或快速轻扫 > 55px）
  const velocityY = deltaY / elapsed;
  if (
    (gestureAxis === 'y' || (!gestureAxis && Math.abs(deltaX) < 60)) &&
    (deltaY > 90 || (deltaY > 55 && velocityY > 0.55))
  ) {
    isSwiping.value = false;
    gestureAxis = null;
    emit('close');
    return;
  }

  // 水平滑动切换 (阈值 50px)
  if (
    (gestureAxis === 'x' || (!gestureAxis && Math.abs(deltaY) < 100)) &&
    Math.abs(deltaX) > 50
  ) {
    resetSwipeOffsets();
    gestureAxis = null;
    if (deltaX > 0 && props.currentIndex > 0) {
      emit('prev');
    } else if (deltaX < 0 && props.currentIndex < props.total - 1) {
      emit('next');
    }
    return;
  }

  // 未达阈值：松手平滑弹性回弹归零
  gestureAxis = null;
  resetSwipeOffsets();
};

const handleTouchCancel = () => {
  gestureIgnored = false;
  gestureAxis = null;
  if (scale.value < 1) {
    scale.value = 1;
    panX.value = 0;
    panY.value = 0;
  }
  resetSwipeOffsets();
};

// 仅在可见期间监听键盘，并管理焦点进出
let previouslyFocusedElement = null;

const focusWithoutScroll = (el) => {
  if (!el || typeof el.focus !== 'function') return;
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
};

watch(
  () => props.visible,
  (visible) => {
    if (visible) {
      previouslyFocusedElement = document.activeElement;
      document.addEventListener('keydown', handleKeydown);
      nextTick(() => {
        focusWithoutScroll(downloadLinkRef.value || closeButtonRef.value?.$el || rootRef.value);
      });
    } else {
      document.removeEventListener('keydown', handleKeydown);
      focusWithoutScroll(previouslyFocusedElement);
      previouslyFocusedElement = null;
    }
  }
);

onUnmounted(() => {
  document.removeEventListener('keydown', handleKeydown);
});

defineExpose({
  isTransformed,
  resetTransform,
});
</script>
