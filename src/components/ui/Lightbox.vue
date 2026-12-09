<template>
  <Teleport to="body">
    <transition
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
        class="fixed inset-0 flex flex-col bg-(--color-overlay-dim) backdrop-blur-md focus:outline-none"
        :style="zIndexStyle"
        @click.self="$emit('close')"
        @wheel="handleWheel"
        @touchstart="handleTouchStart"
        @touchend="handleTouchEnd"
      >
        <!-- Visually hidden polite status announcement for screen readers -->
        <p class="sr-only" role="status" aria-live="polite">
          {{ statusAnnouncement }}
        </p>

        <!-- Top Toolbar (Safe-Area Aware) -->
        <div
          class="relative z-10 flex shrink-0 items-center justify-between gap-3 bg-(--color-overlay-dim) px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-3 transition-colors"
        >
          <div class="flex min-w-0 items-center gap-3">
            <span
              class="shrink-0 rounded-full bg-(--bg-card)/15 px-3 py-1 font-mono text-xs font-medium text-(--text-inverse) backdrop-blur-md"
            >
              {{ currentIndex + 1 }} / {{ Math.max(total, 1) }}
            </span>
            <p
              v-if="displayCaption"
              class="hidden truncate text-sm font-medium text-(--text-inverse) opacity-90 sm:block"
              :title="displayCaption"
            >
              {{ displayCaption }}
            </p>
          </div>

          <div class="flex shrink-0 items-center gap-2 sm:gap-3">
            <!-- Zoom / Rotate / Reset Toolbar (Only for images) -->
            <div
              v-if="isImage"
              class="hidden items-center gap-1.5 border-r border-(--bg-card)/20 pr-3 sm:flex"
            >
              <AppButton
                variant="ghost"
                class="size-10 rounded-full bg-(--bg-card)/15 text-(--text-inverse) opacity-85 backdrop-blur-md hover:bg-(--bg-card)/25 hover:opacity-100"
                :aria-label="t('gallery.rotate')"
                :title="t('gallery.rotate')"
                @click.stop="rotate"
              >
                <AppIcon name="arrow-path" class="size-5" />
              </AppButton>

              <AppButton
                variant="ghost"
                class="size-10 rounded-full bg-(--bg-card)/15 text-(--text-inverse) opacity-85 backdrop-blur-md hover:bg-(--bg-card)/25 hover:opacity-100"
                :aria-label="t('gallery.zoomIn')"
                :title="t('gallery.zoomIn')"
                @click.stop="zoomIn"
              >
                <AppIcon name="magnifying-glass-plus" class="size-5" />
              </AppButton>

              <AppButton
                variant="ghost"
                class="size-10 rounded-full bg-(--bg-card)/15 text-(--text-inverse) opacity-85 backdrop-blur-md hover:bg-(--bg-card)/25 hover:opacity-100"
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
                class="h-9 rounded-full bg-(--bg-card)/15 px-2.5 font-mono text-xs text-(--text-inverse) opacity-90 backdrop-blur-md hover:bg-(--bg-card)/25 hover:opacity-100"
                :aria-label="t('gallery.resetView', '重置视图')"
                :title="t('gallery.resetView', '重置视图')"
                @click.stop="resetTransform"
              >
                {{ Math.round(scale * 100) }}%
              </AppButton>
              <span
                v-else
                class="min-w-12 text-center font-mono text-xs font-medium text-(--text-inverse) opacity-80"
              >
                {{ Math.round(scale * 100) }}%
              </span>
            </div>

            <!-- Mobile Reset View Pill when zoomed -->
            <AppButton
              v-if="isImage && isTransformed"
              variant="ghost"
              size="sm"
              class="h-9 rounded-full bg-(--bg-card)/15 px-2.5 font-mono text-xs text-(--text-inverse) backdrop-blur-md hover:bg-(--bg-card)/25 sm:hidden"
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
              class="flex h-10 items-center gap-2 rounded-full bg-(--bg-card)/15 px-3.5 text-sm font-medium text-(--text-inverse) backdrop-blur-md transition-colors hover:bg-(--bg-card)/25 focus-visible:ring-2 focus-visible:ring-(--text-inverse)/70 focus-visible:outline-none"
              :aria-label="t('gallery.download')"
            >
              <AppIcon name="arrow-down-tray" class="size-4" />
              <span class="hidden sm:inline">{{ t('gallery.download') }}</span>
            </a>

            <!-- Close Button -->
            <AppButton
              ref="closeButtonRef"
              variant="ghost"
              class="size-10 rounded-full bg-(--bg-card)/15 text-(--text-inverse) opacity-90 backdrop-blur-md hover:bg-(--bg-card)/25 hover:opacity-100"
              :aria-label="t('gallery.close')"
              @click.stop="$emit('close')"
            >
              <AppIcon name="x-mark" class="size-6" />
            </AppButton>
          </div>
        </div>

        <!-- Stage Area -->
        <div
          class="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4 sm:p-8 md:p-10"
          @click.self="$emit('close')"
        >
          <!-- Previous / Next Navigation Arrows -->
          <AppButton
            v-if="currentIndex > 0"
            ref="prevButtonRef"
            variant="ghost"
            class="absolute top-1/2 left-4 z-10 hidden size-12 -translate-y-1/2 rounded-full bg-(--bg-card)/15 text-(--text-inverse) opacity-85 backdrop-blur-md hover:bg-(--bg-card)/25 hover:opacity-100 sm:flex"
            :aria-label="t('gallery.prev')"
            @click.stop="handlePrevClick"
          >
            <AppIcon name="chevron-left" class="size-6" />
          </AppButton>
          <AppButton
            v-if="currentIndex < total - 1"
            ref="nextButtonRef"
            variant="ghost"
            class="absolute top-1/2 right-4 z-10 hidden size-12 -translate-y-1/2 rounded-full bg-(--bg-card)/15 text-(--text-inverse) opacity-85 backdrop-blur-md hover:bg-(--bg-card)/25 hover:opacity-100 sm:flex"
            :aria-label="t('gallery.next')"
            @click.stop="handleNextClick"
          >
            <AppIcon name="chevron-right" class="size-6" />
          </AppButton>

          <!-- Image (Supports double-click/double-tap zoom + pointer drag pan) -->
          <img
            v-if="isImage"
            :key="currentFile?.url"
            :src="currentFile.url"
            :alt="currentFile.alt || currentFile.name || t('gallery.preview')"
            draggable="false"
            class="max-h-full max-w-full rounded-lg object-contain shadow-2xl select-none"
            :class="[
              isDragging ? 'cursor-grabbing transition-none' : 'transition-transform duration-200',
              scale === 1 ? 'cursor-zoom-in' : 'cursor-grab',
            ]"
            :style="imageTransformStyle"
            @dblclick.stop="toggleDoubleZoom"
            @pointerdown="handleImagePointerDown"
            @pointermove="handleImagePointerMove"
            @pointerup="handleImagePointerUp"
            @pointercancel="handleImagePointerUp"
          />

          <!-- PDF Viewer -->
          <div
            v-else-if="isPdf"
            class="flex size-full max-w-5xl flex-col overflow-hidden rounded-lg bg-(--bg-card) shadow-2xl"
          >
            <iframe :src="currentFile.url" class="w-full flex-1 border-none"></iframe>
          </div>

          <!-- Other Files -->
          <div v-else class="text-center text-(--text-inverse)">
            <div
              class="mx-auto mb-6 flex size-24 items-center justify-center rounded-2xl bg-(--bg-card)/15 backdrop-blur-md"
            >
              <AppIcon name="document" class="size-12" />
            </div>
            <h3 class="mb-4 text-lg font-medium">{{ currentFile?.name }}</h3>
            <p class="mb-6 text-sm opacity-70">{{ t('gallery.previewNotSupported') }}</p>
          </div>
        </div>

        <!-- Bottom Chrome: Gallery Mode Thumbnail Filmstrip + Interaction Hint -->
        <div
          class="relative z-10 shrink-0 px-4 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]"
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
              class="relative !size-14 shrink-0 overflow-hidden !rounded-lg !border-2 !p-0 transition-all duration-150 focus-visible:ring-2 focus-visible:ring-(--text-inverse)/70 [&_span]:contents"
              :class="
                idx === currentIndex
                  ? 'scale-105 !border-(--text-inverse) opacity-100 ring-2 ring-(--text-inverse)/40'
                  : '!border-transparent opacity-55 hover:opacity-90'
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
                class="flex size-full items-center justify-center bg-(--bg-card)/20 text-(--text-inverse)"
              >
                <AppIcon name="document" class="size-5" />
              </div>
            </AppButton>
          </nav>

          <!-- Gesture / Keyboard Hint Pill -->
          <div class="flex justify-center">
            <div
              class="rounded-full bg-(--bg-card)/15 px-3.5 py-1 text-xs text-(--text-inverse) opacity-80 backdrop-blur-md"
            >
              <span class="hidden sm:inline">{{
                t('gallery.galleryDesktopHint', '双击缩放 • 滚轮/方向键切换 • ESC 关闭')
              }}</span>
              <span class="sm:hidden">{{
                t('gallery.galleryMobileHint', '双击放大 • 左右滑动切换 • 下滑关闭')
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
});

const emit = defineEmits(['close', 'prev', 'next', 'jump']);

const { t } = useI18n();

const rootRef = ref(null);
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

// Zoom, Rotate & Pan state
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

const isTransformed = computed(
  () => scale.value !== 1 || rotation.value !== 0 || panX.value !== 0 || panY.value !== 0
);

const imageTransformStyle = computed(() => ({
  transform: `translate3d(${panX.value}px, ${panY.value}px, 0) scale(${scale.value}) rotate(${rotation.value}deg)`,
}));

const resetTransform = () => {
  scale.value = 1;
  rotation.value = 0;
  panX.value = 0;
  panY.value = 0;
  isDragging.value = false;
  activePointerId = null;
};

const zoomIn = () => {
  if (scale.value < 3) {
    scale.value = Math.min(3, Number((scale.value + 0.5).toFixed(2)));
  }
};

const zoomOut = () => {
  if (scale.value > 0.5) {
    scale.value = Math.max(0.5, Number((scale.value - 0.5).toFixed(2)));
    if (scale.value <= 1) {
      panX.value = 0;
      panY.value = 0;
    }
  }
};

const rotate = () => {
  rotation.value = (rotation.value + 90) % 360;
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

const handleImagePointerDown = (e) => {
  if (!isImage.value || scale.value <= 1) return;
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
  if (!isDragging.value || activePointerId !== e.pointerId) return;
  panX.value = dragOriginPanX + (e.clientX - dragStartX);
  panY.value = dragOriginPanY + (e.clientY - dragStartY);
};

const handleImagePointerUp = (e) => {
  if (activePointerId !== null && e.pointerId !== activePointerId) return;
  isDragging.value = false;
  activePointerId = null;
};

// Reset transform when file changes or lightbox closes
watch(
  () => props.currentFile,
  () => {
    resetTransform();
  }
);

watch(
  () => props.visible,
  (open) => {
    if (!open) resetTransform();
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

// 触控板一次惯性手势冷却防连跳
const WHEEL_COOLDOWN_MS = 200;
let lastWheelNavAt = 0;

const handleWheel = (e) => {
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    if (e.deltaY < 0) zoomIn();
    else zoomOut();
    return;
  }

  e.preventDefault();

  const now = Date.now();
  if (now - lastWheelNavAt < WHEEL_COOLDOWN_MS) return;
  lastWheelNavAt = now;

  if (e.deltaY > 0) {
    emit('next');
  } else if (e.deltaY < 0) {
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
      );
      if (focusableEls.length === 0) {
        e.preventDefault();
        break;
      }
      const first = focusableEls[0];
      const last = focusableEls[focusableEls.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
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

// 触摸手势：双击缩放、左右滑动切图、未放大时下滑关闭
const touchStartX = ref(0);
const touchStartY = ref(0);
let lastTapTime = 0;

const handleTouchStart = (e) => {
  if (!e.touches?.[0]) return;
  touchStartX.value = e.touches[0].clientX;
  touchStartY.value = e.touches[0].clientY;
};

const handleTouchEnd = (e) => {
  const changed = e.changedTouches?.[0];
  if (!changed) return;

  const deltaX = changed.clientX - touchStartX.value;
  const deltaY = changed.clientY - touchStartY.value;

  // 轻点双击缩放检测（仅针对图片节点）
  if (Math.abs(deltaX) < 12 && Math.abs(deltaY) < 12 && e.target?.tagName === 'IMG') {
    const now = Date.now();
    if (now - lastTapTime < 280) {
      lastTapTime = 0;
      toggleDoubleZoom();
      return;
    }
    lastTapTime = now;
    return;
  }

  if (scale.value > 1) return; // 放大时不触发滑动切换/关闭

  // 水平滑动切换 (阈值 50px)
  if (Math.abs(deltaX) > 50 && Math.abs(deltaY) < 100) {
    if (deltaX > 0) {
      emit('prev');
    } else {
      emit('next');
    }
    return;
  }

  // 下滑关闭画廊模式 (阈值 90px)
  if (deltaY > 90 && Math.abs(deltaX) < 60) {
    emit('close');
  }
};

// 仅在可见期间监听键盘，并管理焦点进出
let previouslyFocusedElement = null;

watch(
  () => props.visible,
  (visible) => {
    if (visible) {
      previouslyFocusedElement = document.activeElement;
      document.addEventListener('keydown', handleKeydown);
      nextTick(() => {
        (downloadLinkRef.value || closeButtonRef.value?.$el || rootRef.value)?.focus?.();
      });
    } else {
      document.removeEventListener('keydown', handleKeydown);
      if (previouslyFocusedElement && typeof previouslyFocusedElement.focus === 'function') {
        previouslyFocusedElement.focus();
      }
      previouslyFocusedElement = null;
    }
  }
);

onUnmounted(() => {
  document.removeEventListener('keydown', handleKeydown);
});
</script>
