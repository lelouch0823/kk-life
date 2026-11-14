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
        class="fixed inset-0 bg-(--color-overlay-dim) backdrop-blur-md focus:outline-none"
        :style="zIndexStyle"
        @click.self="$emit('close')"
        @wheel="handleWheel"
        @touchstart="handleTouchStart"
        @touchend="handleTouchEnd"
      >
        <!-- Toolbar -->
        <div
          class="absolute top-0 right-0 left-0 z-10 flex items-center justify-between bg-(--color-overlay-dim) p-4 transition-colors"
        >
          <div class="px-2 text-sm font-medium text-(--text-inverse) opacity-90">
            {{ currentIndex + 1 }} / {{ total }}
          </div>

          <div class="flex items-center gap-4">
            <!-- Zoom/Rotate Toolbar (Only for images) - Hidden on mobile -->
            <div
              v-if="isImage"
              class="mr-4 hidden items-center gap-2 border-r border-(--bg-card)/20 pr-4 sm:flex"
            >
              <!-- Rotate -->
              <AppButton
                variant="ghost"
                class="size-10 rounded-full bg-(--bg-card)/15 text-(--text-inverse) opacity-80 backdrop-blur-md hover:bg-(--bg-card)/25 hover:opacity-100"
                :aria-label="t('gallery.rotate')"
                :title="t('gallery.rotate')"
                @click.stop="rotate"
              >
                <AppIcon name="arrow-path" class="size-5" />
              </AppButton>

              <!-- Zoom In -->
              <AppButton
                variant="ghost"
                class="size-10 rounded-full bg-(--bg-card)/15 text-(--text-inverse) opacity-80 backdrop-blur-md hover:bg-(--bg-card)/25 hover:opacity-100"
                :aria-label="t('gallery.zoomIn')"
                :title="t('gallery.zoomIn')"
                @click.stop="zoomIn"
              >
                <AppIcon name="magnifying-glass-plus" class="size-5" />
              </AppButton>

              <!-- Zoom Out -->
              <AppButton
                variant="ghost"
                class="size-10 rounded-full bg-(--bg-card)/15 text-(--text-inverse) opacity-80 backdrop-blur-md hover:bg-(--bg-card)/25 hover:opacity-100"
                :aria-label="t('gallery.zoomOut')"
                :title="t('gallery.zoomOut')"
                @click.stop="zoomOut"
              >
                <AppIcon name="magnifying-glass-minus" class="size-5" />
              </AppButton>

              <!-- Zoom indicator -->
              <span
                class="min-w-12 text-center text-sm font-medium text-(--text-inverse) opacity-80"
              >
                {{ Math.round(scale * 100) }}%
              </span>
            </div>

            <!-- Download Button -->
            <a
              v-if="currentFile"
              ref="downloadLinkRef"
              :href="currentFile.url"
              download
              class="flex items-center gap-2 rounded-full bg-(--bg-card)/15 px-4 py-2 text-sm font-medium text-(--text-inverse) backdrop-blur-md transition-colors hover:bg-(--bg-card)/25 focus-visible:ring-2 focus-visible:ring-(--text-inverse)/70 focus-visible:outline-none"
              :aria-label="t('gallery.download')"
            >
              <AppIcon name="arrow-down-tray" class="size-4" />
              <span class="hidden sm:inline">{{ t('gallery.download') }}</span>
            </a>

            <!-- Close Button -->
            <AppButton
              variant="ghost"
              class="size-10 rounded-full bg-(--bg-card)/15 text-(--text-inverse) opacity-80 backdrop-blur-md hover:bg-(--bg-card)/25 hover:opacity-100"
              :aria-label="t('gallery.close')"
              @click="$emit('close')"
            >
              <AppIcon name="x-mark" class="size-6" />
            </AppButton>
          </div>
        </div>

        <!-- Navigation Buttons -->
        <AppButton
          v-if="currentIndex > 0"
          variant="ghost"
          class="absolute top-1/2 left-4 z-10 hidden size-12 -translate-y-1/2 rounded-full bg-(--bg-card)/15 text-(--text-inverse) opacity-80 backdrop-blur-md hover:bg-(--bg-card)/25 hover:opacity-100 sm:flex"
          :aria-label="t('gallery.prev')"
          @click="$emit('prev')"
        >
          <AppIcon name="chevron-left" class="size-6" />
        </AppButton>
        <AppButton
          v-if="currentIndex < total - 1"
          variant="ghost"
          class="absolute top-1/2 right-4 z-10 hidden size-12 -translate-y-1/2 rounded-full bg-(--bg-card)/15 text-(--text-inverse) opacity-80 backdrop-blur-md hover:bg-(--bg-card)/25 hover:opacity-100 sm:flex"
          :aria-label="t('gallery.next')"
          @click="$emit('next')"
        >
          <AppIcon name="chevron-right" class="size-6" />
        </AppButton>

        <!-- Content -->
        <div
          class="absolute inset-0 flex items-center justify-center overflow-hidden p-4 py-20 sm:p-8 md:p-12"
          @click.self="$emit('close')"
        >
          <!-- Image -->
          <img
            v-if="isImage"
            :src="currentFile.url"
            :alt="currentFile.name"
            class="max-h-full max-w-full rounded-lg object-contain shadow-2xl transition-transform duration-200"
            :class="{ 'cursor-zoom-in': scale === 1, 'cursor-grab': scale > 1 }"
            :style="{ transform: `scale(${scale}) rotate(${rotation}deg)` }"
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

        <!-- Hint: 移动端显示 swipe, 桌面端显示 scroll -->
        <div
          class="absolute bottom-8 left-1/2 -translate-x-1/2 rounded-full bg-(--bg-card)/15 px-3 py-1 text-sm text-(--text-inverse) opacity-80 backdrop-blur-md"
        >
          <span class="hidden sm:inline">{{ t('gallery.scrollHint') }}</span>
          <span class="sm:hidden">{{ t('gallery.swipeHint') }}</span>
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
});

const emit = defineEmits(['close', 'prev', 'next']);

const { t } = useI18n();

const rootRef = ref(null);
const downloadLinkRef = ref(null);

// SOTA: 使用 Modal 堆叠管理器，确保 Lightbox 始终显示在所有 Modal 之上
const { generateModalId, register, unregister, isTopModal, getZIndex } = useModalStack();
const lightboxId = ref(generateModalId());

// 动态计算 z-index 样式
const zIndexStyle = computed(() => ({
  zIndex: getZIndex(lightboxId.value),
}));

// 注册/注销 Lightbox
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

// 类型识别
const isImage = computed(() => {
  if (!props.currentFile) return false;
  const f = props.currentFile;
  // 优先检查显式的 type 字段，然后检查 mimeType，最后检查 URL 扩展名
  return (
    f.type === 'image' ||
    f.mimeType?.startsWith('image/') ||
    /\.(jpg|jpeg|png|gif|webp|svg|bmp|ico)(\?.*)?$/i.test(f.url || '')
  );
});

const isPdf = computed(() => {
  if (!props.currentFile) return false;
  const f = props.currentFile;
  return f.type === 'pdf' || f.mimeType === 'application/pdf' || /\.pdf(\?.*)?$/i.test(f.url || '');
});

// Zoom & Rotate state
const scale = ref(1);
const rotation = ref(0);

const zoomIn = () => {
  if (scale.value < 3) scale.value += 0.5;
};

const zoomOut = () => {
  if (scale.value > 0.5) scale.value -= 0.5;
};

const rotate = () => {
  rotation.value = (rotation.value + 90) % 360;
};

// Reset state when file changes
watch(
  () => props.currentFile,
  () => {
    scale.value = 1;
    rotation.value = 0;
  }
);

// 触控板一次惯性手势会连续产生几十个 wheel 事件，直接逐事件翻页会
// "嗖"地扫过几十张图。以冷却时间节流：冷却窗内的连续事件全部忽略
const WHEEL_COOLDOWN_MS = 200;
let lastWheelNavAt = 0;

const handleWheel = (e) => {
  if (e.ctrlKey || e.metaKey) {
    // Zoom
    e.preventDefault();
    if (e.deltaY < 0) zoomIn();
    else zoomOut();
    return;
  }

  // Prevent background scroll
  e.preventDefault();

  const now = Date.now();
  if (now - lastWheelNavAt < WHEEL_COOLDOWN_MS) return;
  lastWheelNavAt = now;

  // Navigation
  if (e.deltaY > 0) {
    emit('next');
  } else if (e.deltaY < 0) {
    emit('prev');
  }
};

// 与 Modal 一致的防护：仅栈顶响应、已被内层浮层消费的按键跳过、
// 焦点位于可编辑元素时忽略旋转/缩放/切换类快捷键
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
      // 灯箱为栈顶时消费按键并阻断冒泡，避免下层 Modal 重复响应
      e.preventDefault();
      e.stopPropagation();
      emit('close');
      break;
    case 'Tab': {
      // 焦点陷阱：Tab 在灯箱内循环，键盘用户不会"逃出"全屏灯箱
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
    case 'r':
    case 'R':
      rotate();
      break;
  }
};

// 触摸手势处理
const touchStartX = ref(0);
const touchStartY = ref(0);

const handleTouchStart = (e) => {
  touchStartX.value = e.touches[0].clientX;
  touchStartY.value = e.touches[0].clientY;
};

const handleTouchEnd = (e) => {
  if (scale.value > 1) return; // 放大时不触发滑动切换

  const touchEndX = e.changedTouches[0].clientX;
  const touchEndY = e.changedTouches[0].clientY;

  const deltaX = touchEndX - touchStartX.value;
  const deltaY = touchEndY - touchStartY.value;

  // 水平滑动 (阈值 50px)
  if (Math.abs(deltaX) > 50 && Math.abs(deltaY) < 100) {
    if (deltaX > 0) {
      emit('prev');
    } else {
      emit('next');
    }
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
        // 优先聚焦关闭按钮（toolbar 中最后一个稳定焦点目标）
        (downloadLinkRef.value || rootRef.value)?.focus?.();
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
