<template>
  <section
    class="product-image-gallery"
    role="region"
    aria-roledescription="carousel"
    :aria-label="carouselAriaLabel"
    data-testid="product-image-gallery"
    @keydown="handleCarouselKeydown"
  >
    <!-- 屏幕阅读器无声播报当前页码 -->
    <p class="sr-only" role="status" aria-live="polite">
      {{ slideStatusText }}
    </p>

    <!-- 主图展示区（支持原生横向 scroll-snap 滑动切图、方向键切图，点击/回车进入全屏画廊模式） -->
    <div
      class="group relative w-full overflow-hidden"
      :class="[aspectClass, frameClass, surfaceBgClass]"
      :style="frameStyle || undefined"
    >
      <template v-if="normalizedImages.length > 0">
        <!-- 原生 scroll-snap 滑动轨道（仅单轴 overscroll-x-contain，绝不阻断页面纵向滚动） -->
        <div
          ref="trackRef"
          class="product-gallery-track scrollbar-hide flex size-full touch-manipulation overflow-x-auto snap-x snap-mandatory overscroll-x-contain"
          :class="disableTrackScrollAnim ? 'scroll-auto' : 'motion-safe:scroll-smooth'"
          @scroll="handleTrackScroll"
          @pointerdown="cancelProgrammaticScrollLock"
          @touchstart.passive="cancelProgrammaticScrollLock"
        >
          <div
            v-for="(item, idx) in normalizedImages"
            :key="item.id || `${item.url}-${idx}`"
            role="group"
            aria-roledescription="slide"
            :aria-label="t('gallery.slideStatus', { index: idx + 1, total: normalizedImages.length })"
            class="relative size-full shrink-0 snap-center"
          >
            <!-- 图片破图优雅占位态（避免浏览器破图图标） -->
            <div
              v-if="failedImageUrls[item.url]"
              data-testid="gallery-slide-error"
              class="flex size-full flex-col items-center justify-center gap-2.5 px-4 text-center text-(--text-muted)"
            >
              <AppIcon name="photo" class="size-10 opacity-45" />
              <span class="text-xs text-(--text-secondary)">
                {{ t('gallery.imageLoadFailed', '图片加载失败') }}
              </span>
              <AppButton
                variant="surface"
                size="sm"
                class="min-h-11 !rounded-full px-4"
                @click.stop="retryImageLoad(item.url)"
              >
                {{ t('common.retry', '重试') }}
              </AppButton>
            </div>

            <div
              v-else
              role="button"
              tabindex="0"
              :aria-label="t('gallery.openGalleryMode', '点击进入全屏画廊模式')"
              data-testid="gallery-slide-trigger"
              class="relative flex size-full cursor-zoom-in items-center justify-center focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-(--color-primary)"
              @click="openGallery(idx)"
              @keydown.enter.prevent="openGallery(idx)"
              @keydown.space.prevent="openGallery(idx)"
            >
              <!-- 加载中平滑微光占位层（已加载或共享转场时隐藏，避免闪烁/遮挡快照） -->
              <div
                v-if="shouldShowSlideSkeleton(item.url, idx)"
                aria-hidden="true"
                class="sales-skeleton-shimmer pointer-events-none absolute inset-0"
              />

              <img
                :ref="(el) => setSlideImgRef(el, item.url)"
                :key="`${item.url}:${retryCounts[item.url] || 0}`"
                :src="item.url"
                :alt="item.alt"
                :data-sales-hero-img="heroImgTestAttr && idx === activeIndex ? 'true' : undefined"
                :data-gallery-source-img="idx === activeIndex ? sharedTransitionId : undefined"
                :fetchpriority="idx === 0 ? 'high' : 'low'"
                :loading="idx === 0 ? undefined : 'lazy'"
                decoding="async"
                draggable="false"
                class="select-none"
                :class="[
                  isSharedTransitioning
                    ? 'transition-none'
                    : 'transition-[opacity,transform] duration-300 ease-out',
                  shouldHideSlideUntilLoaded(item.url, idx) ? 'opacity-0' : 'opacity-100',
                  fit === 'contain'
                    ? 'max-h-full max-w-full object-contain'
                    : 'size-full object-cover',
                  normalizedImages.length === 1 && !isSharedTransitioning
                    ? 'motion-safe:group-hover:scale-[1.02]'
                    : '',
                ]"
                :style="getSlideImageStyle(idx)"
                @load="markImageLoaded(item.url)"
                @error="markImageFailed(item.url)"
              />
            </div>
          </div>
        </div>

        <!-- 桌面端左右切换箭头（悬浮或键盘聚焦显现，触控热区 >=44px） -->
        <template v-if="showArrows && normalizedImages.length > 1">
          <AppButton
            v-if="activeIndex > 0"
            ref="prevArrowRef"
            variant="surface"
            size="sm"
            :aria-label="t('gallery.prevImage', '上一张')"
            class="pointer-events-auto absolute top-1/2 left-3 z-10 hidden !size-11 min-h-11 min-w-11 -translate-y-1/2 !rounded-full !border-(--border-color)/80 !p-0 opacity-0 shadow-sm backdrop-blur-md transition-opacity duration-200 group-focus-within:opacity-100 group-hover:opacity-100 sm:!inline-flex"
            style="background-color: var(--sales-frosted-pill, var(--bg-card))"
            @click.stop="goToSlide(activeIndex - 1, true)"
          >
            <template #icon-left>
              <AppIcon name="chevron-left" class="size-5 text-(--text-main)" />
            </template>
          </AppButton>

          <AppButton
            v-if="activeIndex < normalizedImages.length - 1"
            ref="nextArrowRef"
            variant="surface"
            size="sm"
            :aria-label="t('gallery.nextImage', '下一张')"
            class="pointer-events-auto absolute top-1/2 right-3 z-10 hidden !size-11 min-h-11 min-w-11 -translate-y-1/2 !rounded-full !border-(--border-color)/80 !p-0 opacity-0 shadow-sm backdrop-blur-md transition-opacity duration-200 group-focus-within:opacity-100 group-hover:opacity-100 sm:!inline-flex"
            style="background-color: var(--sales-frosted-pill, var(--bg-card))"
            @click.stop="goToSlide(activeIndex + 1, true)"
          >
            <template #icon-left>
              <AppIcon name="chevron-right" class="size-5 text-(--text-main)" />
            </template>
          </AppButton>
        </template>

        <!-- 左下角：进入画廊模式轻量操作钮（移动端紧凑纯图标圆钮减遮挡、桌面端显文案，触控热区 >=44px） -->
        <AppButton
          v-if="showExpandHint"
          variant="surface"
          size="sm"
          :aria-label="t('gallery.openGalleryMode', '点击进入全屏画廊模式')"
          data-testid="gallery-expand-btn"
          class="product-gallery-expand-btn sales-spring-press absolute bottom-2.5 left-2.5 z-10 !size-11 !min-h-11 !min-w-11 !rounded-full !border-(--border-color)/75 !px-0 text-xs font-medium text-(--text-main) shadow-xs backdrop-blur-md transition-opacity duration-200 sm:!w-auto sm:!px-3.5"
          style="background-color: var(--sales-frosted-pill, var(--bg-card))"
          @click.stop="openGallery(activeIndex)"
        >
          <template #icon-left>
            <AppIcon name="arrows-pointing-out" class="size-3.5" />
          </template>
          <span class="hidden sm:inline">{{ t('gallery.galleryModeBadge', '画廊') }}</span>
        </AppButton>

        <!-- 右下角：页码计数胶囊（仅多图时展示，避免单图出现无意义的 1 / 1） -->
        <div
          v-if="showCounter && normalizedImages.length > 1"
          class="pointer-events-none absolute right-2.5 bottom-2.5 z-10 rounded-full border border-(--border-color)/60 px-2.5 py-0.5 font-mono text-[11px] font-medium text-(--text-main) shadow-xs backdrop-blur-md"
          style="background-color: var(--sales-frosted-pill, var(--bg-card))"
          data-testid="gallery-counter"
        >
          {{ activeIndex + 1 }} / {{ normalizedImages.length }}
        </div>
      </template>

      <!-- 空图占位态（不渲染交互按钮，保持语义干净） -->
      <div
        v-else
        class="flex size-full flex-col items-center justify-center gap-2 text-(--text-muted)"
      >
        <AppIcon name="photo" class="size-10 opacity-40" />
        <span v-if="emptyText" class="text-xs text-(--text-secondary)">{{ emptyText }}</span>
      </div>
    </div>

    <!-- 缩略图导轨（多图时显示，预留充足内外边距防 scale/ring 被裁切，支持键盘与触控直达切换） -->
    <nav
      v-if="showThumbnails && normalizedImages.length > 1"
      v-scroll-fade-x
      :aria-label="t('gallery.thumbnailsNav', '画廊缩略图导航')"
      class="sales-scroll-fade-x sales-tab-scroll scrollbar-hide mt-3 flex items-center gap-2.5 overflow-x-auto overscroll-x-contain px-1.5 py-1.5"
      :class="thumbnailContainerClass"
    >
      <AppButton
        v-for="(item, idx) in normalizedImages"
        :key="`thumb-${item.id || item.url}-${idx}`"
        :ref="(el) => setThumbBtnRef(el, idx)"
        variant="ghost"
        size="sm"
        :aria-label="t('gallery.jumpToImage', { index: idx + 1, total: normalizedImages.length })"
        :aria-current="idx === activeIndex ? 'true' : undefined"
        data-testid="gallery-thumbnail-btn"
        class="sales-spring-press !size-16 shrink-0 overflow-hidden !rounded-lg !border-2 !p-0 transition-[transform,opacity,border-color] duration-150 [&_span]:contents"
        :class="
          idx === activeIndex
            ? 'scale-[1.03] !border-(--color-primary) opacity-100 ring-2 ring-(--color-primary)/25'
            : '!border-(--border-color) opacity-65 hover:opacity-100'
        "
        style="background-color: var(--sales-photo-bg, var(--bg-muted))"
        @click="goToSlide(idx)"
      >
        <img
          v-if="!failedImageUrls[item.url]"
          :src="item.url"
          :alt="item.alt"
          loading="lazy"
          decoding="async"
          class="size-full object-contain p-0.5"
          @error="markImageFailed(item.url)"
        />
        <span
          v-else
          class="flex size-full items-center justify-center bg-(--bg-muted) text-(--text-muted)"
        >
          <AppIcon name="photo" class="size-5 opacity-45" />
        </span>
      </AppButton>
    </nav>

    <!-- 全屏画廊模式灯箱（复用共享 Lightbox 原语：叠层管理 + 焦点陷阱 + 缩放/旋转/拖拽 + 底部缩略图胶片条 + 共享元素转场） -->
    <Lightbox
      ref="lightboxRef"
      :visible="galleryOpen"
      :current-file="activeLightboxFile"
      :current-index="activeIndex"
      :total="normalizedImages.length"
      :files="normalizedImages"
      :show-download="allowDownload"
      :shared-transition-name="targetTransitionName"
      :disable-transition="isSharedTransitioning"
      @close="closeGallery"
      @prev="handleGalleryPrev"
      @next="handleGalleryNext"
      @jump="handleGalleryJump"
    />
  </section>
</template>

<script setup>
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useGallerySharedTransition } from '@/composables/useGallerySharedTransition';
import { vScrollFadeX } from '@/composables/sales/useHorizontalScrollFade';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import Lightbox from '@/components/ui/Lightbox.vue';

const props = defineProps({
  /** 图片数组：支持 URL 字符串或 { id?, url, name?, alt?, caption?, blurhash? } */
  images: {
    type: Array,
    default: () => [],
  },
  /** 当前展示索引（支持 v-model 双向同步） */
  modelValue: {
    type: Number,
    default: 0,
  },
  /** 商品名称（用于 alt 与无障碍区域名称） */
  title: {
    type: String,
    default: '',
  },
  /** 画幅比例预设：portrait(3:4) | square(1:1) | landscape(自适应宽屏) | video(16:9) */
  aspect: {
    type: String,
    default: 'portrait',
    validator: (v) => ['portrait', 'square', 'landscape', 'video'].includes(v),
  },
  /** 图片裁剪模式：cover | contain */
  fit: {
    type: String,
    default: 'cover',
    validator: (v) => ['cover', 'contain'].includes(v),
  },
  frameClass: {
    type: String,
    default: 'sm:rounded-xl',
  },
  frameStyle: {
    type: Object,
    default: null,
  },
  surfaceBgClass: {
    type: String,
    default: 'bg-(--sales-photo-bg,var(--bg-muted))',
  },
  thumbnailContainerClass: {
    type: String,
    default: '',
  },
  showCounter: {
    type: Boolean,
    default: true,
  },
  showExpandHint: {
    type: Boolean,
    default: true,
  },
  showThumbnails: {
    type: Boolean,
    default: true,
  },
  showArrows: {
    type: Boolean,
    default: true,
  },
  allowDownload: {
    type: Boolean,
    default: true,
  },
  heroImgTestAttr: {
    type: Boolean,
    default: false,
  },
  disableTrackScrollAnim: {
    type: Boolean,
    default: false,
  },
  emptyText: {
    type: String,
    default: '',
  },
});

const emit = defineEmits(['update:modelValue', 'open-gallery', 'close-gallery']);

const { t } = useI18n();
const {
  instanceId: sharedTransitionId,
  isSharedTransitioning,
  sourceTransitionName,
  targetTransitionName,
  runOpenTransition,
  runCloseTransition,
  cancelTransition,
} = useGallerySharedTransition();

const trackRef = ref(null);
const lightboxRef = ref(null);
const prevArrowRef = ref(null);
const nextArrowRef = ref(null);
const activeIndex = ref(0);
const galleryOpen = ref(false);
const hasUserInteracted = ref(false);

// 图片渐进淡入与破图重试状态（按 URL 追踪，兼容已缓存零闪烁直显）
const loadedImageUrls = reactive({});
const failedImageUrls = reactive({});
const retryCounts = reactive({});
const slideImgRefs = new Map();
const thumbBtnRefs = new Map();

const setSlideImgRef = (el, url) => {
  if (el && url) {
    slideImgRefs.set(url, el);
    if (el.complete && el.naturalWidth > 0) {
      loadedImageUrls[url] = true;
    }
  } else if (url) {
    slideImgRefs.delete(url);
  }
};

const setThumbBtnRef = (el, idx) => {
  if (el) {
    thumbBtnRefs.set(idx, el?.$el || el);
  } else {
    thumbBtnRefs.delete(idx);
  }
};

const markImageLoaded = (url) => {
  if (!url) return;
  loadedImageUrls[url] = true;
  if (failedImageUrls[url]) delete failedImageUrls[url];
};

const markImageFailed = (url) => {
  if (!url) return;
  failedImageUrls[url] = true;
};

const retryImageLoad = (url) => {
  if (!url) return;
  delete failedImageUrls[url];
  delete loadedImageUrls[url];
  retryCounts[url] = (retryCounts[url] || 0) + 1;
};

const shouldShowSlideSkeleton = (url, idx) => {
  if (!url || loadedImageUrls[url] || isSharedTransitioning.value) return false;
  if (idx === 0 && props.heroImgTestAttr) return false;
  return true;
};

const shouldHideSlideUntilLoaded = (url, idx) => {
  if (!url || loadedImageUrls[url] || isSharedTransitioning.value) return false;
  // 首图与主图共享转场场景不先隐身，保证 LCP 与首帧过渡稳定
  if (idx === 0) return false;
  return true;
};

const getSlideImageStyle = (idx) => {
  if (idx === activeIndex.value && sourceTransitionName.value) {
    return { viewTransitionName: sourceTransitionName.value };
  }
  return undefined;
};

let scrollRafId = null;
let programmaticScrollTimer = null;
let isProgrammaticScrolling = false;
let resizeObserver = null;
let lastTrackWidth = 0;

const aspectClass = computed(() => {
  switch (props.aspect) {
    case 'square':
      return 'aspect-square';
    case 'landscape':
      return 'aspect-square sm:aspect-4/3 lg:aspect-video';
    case 'video':
      return 'aspect-video';
    default:
      return 'aspect-[3/4]';
  }
});

const normalizedImages = computed(() => {
  const rawList = Array.isArray(props.images) ? props.images : [];
  const seen = new Set();
  const result = [];

  for (let i = 0; i < rawList.length; i += 1) {
    const entry = rawList[i];
    const url = typeof entry === 'string' ? entry.trim() : String(entry?.url || '').trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);

    const indexLabel = result.length + 1;
    const baseName =
      (typeof entry === 'object' && (entry.name || entry.caption)) ||
      (props.title ? `${props.title} ${indexLabel}` : `Image ${indexLabel}`);
    const alt =
      (typeof entry === 'object' && entry.alt) ||
      (props.title ? `${props.title} ${indexLabel}` : baseName);

    result.push({
      id: (typeof entry === 'object' && entry.id) || `gallery-img-${indexLabel}`,
      url,
      name: String(baseName),
      alt: String(alt),
      caption: typeof entry === 'object' ? entry.caption || '' : '',
      blurhash: typeof entry === 'object' ? entry.blurhash || null : null,
      type: 'image',
    });
  }

  return result;
});

const carouselAriaLabel = computed(() =>
  props.title
    ? `${props.title} ${t('gallery.preview', '预览')}`
    : t('gallery.preview', '预览')
);

const slideStatusText = computed(() => {
  if (!hasUserInteracted.value || normalizedImages.value.length <= 1) return '';
  return t('gallery.slideStatus', {
    index: activeIndex.value + 1,
    total: normalizedImages.value.length,
  });
});

const activeLightboxFile = computed(
  () => normalizedImages.value[activeIndex.value] || normalizedImages.value[0] || null
);

const clampIndex = (idx) => {
  const max = Math.max(0, normalizedImages.value.length - 1);
  const parsed = Number.isFinite(Number(idx)) ? Math.trunc(Number(idx)) : 0;
  return Math.max(0, Math.min(max, parsed));
};

const releaseProgrammaticScrollLock = () => {
  isProgrammaticScrolling = false;
  if (programmaticScrollTimer) {
    clearTimeout(programmaticScrollTimer);
    programmaticScrollTimer = null;
  }
};

const cancelProgrammaticScrollLock = () => {
  if (isProgrammaticScrolling) {
    releaseProgrammaticScrollLock();
  }
};

const scrollTrackToIndex = (idx, instant = false) => {
  const track = trackRef.value;
  if (!track || typeof track.scrollTo !== 'function') return;
  const width = track.clientWidth;
  if (!width) return;

  isProgrammaticScrolling = true;
  if (programmaticScrollTimer) clearTimeout(programmaticScrollTimer);

  const reducedMotion =
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  const useInstant = instant || props.disableTrackScrollAnim || reducedMotion;
  track.scrollTo({
    left: idx * width,
    behavior: useInstant ? 'auto' : 'smooth',
  });

  // 使用原生 scrollend（在 onMounted 监听）即时解锁，此处仅作为不支持 scrollend 浏览器的兜底超时
  programmaticScrollTimer = setTimeout(releaseProgrammaticScrollLock, useInstant ? 80 : 520);
};

const centerActiveThumbnail = (idx) => {
  if (!props.showThumbnails || normalizedImages.value.length <= 1) return;
  const el = thumbBtnRefs.get(idx);
  if (el && typeof el.scrollIntoView === 'function') {
    const reduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    el.scrollIntoView({
      behavior: reduced ? 'auto' : 'smooth',
      inline: 'center',
      block: 'nearest',
    });
  }
};

const setActiveIndex = (nextIdx, { scroll = true, instant = false, userAction = false } = {}) => {
  const clamped = clampIndex(nextIdx);
  if (userAction) hasUserInteracted.value = true;
  if (clamped !== activeIndex.value) {
    activeIndex.value = clamped;
    emit('update:modelValue', clamped);
  }
  if (scroll) {
    nextTick(() => scrollTrackToIndex(clamped, instant));
  }
  if (userAction) {
    nextTick(() => centerActiveThumbnail(clamped));
  }
};

const goToSlide = (nextIdx, fromArrow = false) => {
  const clamped = clampIndex(nextIdx);
  const prevIdx = activeIndex.value;
  setActiveIndex(clamped, { scroll: true, userAction: true });

  // 边界箭头隐藏时将焦点平滑转移到对侧箭头，避免焦点丢失
  if (fromArrow && clamped !== prevIdx) {
    if (clamped === 0) {
      nextTick(() => nextArrowRef.value?.$el?.focus?.());
    } else if (clamped === normalizedImages.value.length - 1) {
      nextTick(() => prevArrowRef.value?.$el?.focus?.());
    }
  }
};

const handleCarouselKeydown = (e) => {
  if (galleryOpen.value || normalizedImages.value.length <= 1) return;
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
  if (e.key === 'ArrowLeft') {
    if (activeIndex.value > 0) {
      e.preventDefault();
      goToSlide(activeIndex.value - 1);
    }
  } else if (e.key === 'ArrowRight') {
    if (activeIndex.value < normalizedImages.value.length - 1) {
      e.preventDefault();
      goToSlide(activeIndex.value + 1);
    }
  }
};

const handleTrackScroll = () => {
  if (isProgrammaticScrolling || !trackRef.value) return;
  if (scrollRafId !== null) return;

  scrollRafId = requestAnimationFrame(() => {
    scrollRafId = null;
    const track = trackRef.value;
    if (!track || !track.clientWidth) return;
    const nearest = clampIndex(Math.round(track.scrollLeft / track.clientWidth));
    if (nearest !== activeIndex.value) {
      hasUserInteracted.value = true;
      activeIndex.value = nearest;
      emit('update:modelValue', nearest);
      nextTick(() => centerActiveThumbnail(nearest));
    }
  });
};

const openGallery = (idx = activeIndex.value) => {
  if (normalizedImages.value.length === 0) return;
  const clamped = clampIndex(idx);
  const targetItem = normalizedImages.value[clamped];
  if (targetItem && failedImageUrls[targetItem.url]) return;
  setActiveIndex(clamped, { scroll: true, instant: true, userAction: true });
  return runOpenTransition(() => {
    galleryOpen.value = true;
    emit('open-gallery', { index: clamped, item: normalizedImages.value[clamped] });
  });
};

const closeGallery = () => {
  if (!galleryOpen.value) return;
  const closingIndex = activeIndex.value;
  scrollTrackToIndex(closingIndex, true);

  // 当灯箱处于缩放或旋转状态时，跳过共享元素变形转场直接淡出，避免带 transform 强行缩回原位跳裁
  const rawTransformed = lightboxRef.value?.isTransformed;
  const transformed = Boolean(
    rawTransformed && typeof rawTransformed === 'object' && 'value' in rawTransformed
      ? rawTransformed.value
      : rawTransformed
  );
  if (transformed) {
    cancelTransition();
    galleryOpen.value = false;
    emit('close-gallery', { index: closingIndex });
    return;
  }

  return runCloseTransition(() => {
    galleryOpen.value = false;
    emit('close-gallery', { index: closingIndex });
  });
};

const handleGalleryPrev = () => {
  if (activeIndex.value > 0) {
    setActiveIndex(activeIndex.value - 1, { scroll: true, instant: true, userAction: true });
  }
};

const handleGalleryNext = () => {
  if (activeIndex.value < normalizedImages.value.length - 1) {
    setActiveIndex(activeIndex.value + 1, { scroll: true, instant: true, userAction: true });
  }
};

const handleGalleryJump = (idx) => {
  setActiveIndex(idx, { scroll: true, instant: true, userAction: true });
};

// 同步父组件受控 modelValue
watch(
  () => props.modelValue,
  (val) => {
    const clamped = clampIndex(val);
    if (clamped !== activeIndex.value) {
      activeIndex.value = clamped;
      nextTick(() => {
        scrollTrackToIndex(clamped, false);
        centerActiveThumbnail(clamped);
      });
    }
  },
  { immediate: true }
);

// 图片列表变化（如切换商品或变体色）时钳制索引并复位轨道
watch(
  () => normalizedImages.value.map((item) => item.url).join('|'),
  () => {
    const clamped = clampIndex(activeIndex.value);
    if (clamped !== activeIndex.value) {
      activeIndex.value = clamped;
      emit('update:modelValue', clamped);
    }
    if (normalizedImages.value.length === 0 && galleryOpen.value) {
      cancelTransition();
      galleryOpen.value = false;
    }
    nextTick(() => {
      scrollTrackToIndex(activeIndex.value, true);
      centerActiveThumbnail(activeIndex.value);
    });
  }
);

const handleTrackScrollEnd = () => {
  if (isProgrammaticScrolling) {
    releaseProgrammaticScrollLock();
  }
};

const attachTrackObservers = (el) => {
  if (!el) return;
  el.addEventListener('scrollend', handleTrackScrollEnd, { passive: true });
  lastTrackWidth = el.clientWidth || 0;
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver((entries) => {
      const nextWidth = Math.round(entries[0]?.contentRect?.width || el.clientWidth || 0);
      if (nextWidth > 0 && nextWidth !== lastTrackWidth) {
        lastTrackWidth = nextWidth;
        scrollTrackToIndex(activeIndex.value, true);
      }
    });
    resizeObserver.observe(el);
  }
};

const detachTrackObservers = (el) => {
  if (el) {
    el.removeEventListener('scrollend', handleTrackScrollEnd);
  }
  if (resizeObserver) {
    resizeObserver.disconnect();
    resizeObserver = null;
  }
};

watch(
  trackRef,
  (nextEl, prevEl) => {
    if (prevEl) detachTrackObservers(prevEl);
    if (nextEl) attachTrackObservers(nextEl);
  }
);

onMounted(() => {
  if (trackRef.value && !resizeObserver) {
    attachTrackObservers(trackRef.value);
  }
});

onUnmounted(() => {
  detachTrackObservers(trackRef.value);
  if (scrollRafId !== null) cancelAnimationFrame(scrollRafId);
  if (programmaticScrollTimer) clearTimeout(programmaticScrollTimer);
});

defineExpose({ openGallery, closeGallery, goToSlide });
</script>

<style scoped>
/* 桌面端悬浮/键盘聚焦显现“画廊”胶囊，触屏设备默认可见以保证可发现性 */
.product-gallery-expand-btn {
  opacity: 0.94;
}

@media (hover: hover) {
  .product-gallery-expand-btn {
    opacity: 0;
  }

  .group:hover .product-gallery-expand-btn,
  .group:focus-within .product-gallery-expand-btn {
    opacity: 0.96;
  }
}
</style>
