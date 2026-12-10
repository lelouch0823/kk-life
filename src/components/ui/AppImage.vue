<template>
  <div
    ref="containerRef"
    class="app-image"
    :class="[containerClasses, { 'app-image--lazy': lazy && !isIntersecting }]"
    :style="containerStyle"
  >
    <!-- 占位层 (加载中或懒加载未触发) -->
    <div v-if="showPlaceholder" class="app-image__placeholder" :style="placeholderStyle">
      <slot name="placeholder">
        <!-- Blurhash 占位 -->
        <img v-if="blurhashDataUrl" :src="blurhashDataUrl" class="app-image__blurhash" alt="" />
        <!-- 骨架屏占位 -->
        <div v-else class="app-image__skeleton" />
      </slot>
    </div>

    <!-- 实际图片 -->
    <img
      v-if="shouldLoad"
      ref="imageRef"
      :src="currentSrc"
      :alt="alt"
      :data-gallery-source-img="sharedTransitionSourceId || undefined"
      :loading="nativeLoading"
      decoding="async"
      :class="imageClasses"
      :style="imageStyle"
      @load="handleLoad"
      @error="handleError"
    />

    <!-- 错误态 -->
    <div v-if="state === 'error'" class="app-image__error">
      <slot name="error">
        <div class="app-image__error-content">
          <!-- Broken Image Icon -->
          <AppIcon name="exclamation-circle" class="app-image__error-icon" />
          <button v-if="retryable" type="button" class="app-image__retry-btn" @click="handleRetry">
            {{ t('common.retry') }}
          </button>
        </div>
      </slot>
    </div>

    <!-- 业务状态角标 -->
    <div v-if="status && state === 'loaded'" class="app-image__badge" :class="badgeClass">
      <slot name="badge">
        <span v-if="status === 'blocked'" class="app-image__badge-blocked">
          <AppIcon name="no-symbol" class="size-3.5" />
        </span>
        <span v-else-if="status === 'liked'" class="app-image__badge-liked">
          <AppIcon name="heart" class="size-3.5" />
        </span>
        <span v-else-if="status === 'new'" class="app-image__badge-new">NEW</span>
        <span v-else class="app-image__badge-custom">{{ status }}</span>
      </slot>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, nextTick, onMounted, onUnmounted, watch } from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import { useI18n } from '@/composables/useI18n';
import { blurhashToDataURL, isBlurhashValid } from '@/utils/blurhash';

const props = defineProps({
  /** 图片 URL */
  src: { type: String, default: '' },
  /** 替代文本 */
  alt: { type: String, default: '' },
  /** 图片宽度 */
  width: { type: [String, Number], default: null },
  /** 图片高度 */
  height: { type: [String, Number], default: null },
  /** object-fit 模式 */
  fit: {
    type: String,
    default: 'cover',
    validator: (v) => ['cover', 'contain', 'fill', 'none', 'scale-down'].includes(v),
  },
  /** 圆角级别 */
  rounded: {
    type: String,
    default: 'md',
    validator: (v) => ['none', 'sm', 'md', 'lg', 'xl', '2xl', 'full'].includes(v),
  },
  /** Blurhash 占位字符串 */
  blurhash: { type: String, default: null },
  /** 启用懒加载 */
  lazy: { type: Boolean, default: true },
  /** 业务状态标记 */
  status: { type: String, default: null },
  /** 备用图片 URL */
  fallback: { type: String, default: null },
  /** 显示重试按钮 */
  retryable: { type: Boolean, default: false },
  /** 宽高比 (e.g. '16/9', '1/1') */
  aspectRatio: { type: String, default: null },
  /** 懒加载触发边距 */
  rootMargin: { type: String, default: '200px' },
  /** 自定义容器类名 */
  containerClass: { type: String, default: '' },
  /** 禁用过渡动画 */
  noTransition: { type: Boolean, default: false },
  /** 共享元素 View Transition 名称（由调用方按快照阶段动态传入） */
  sharedTransitionName: { type: String, default: '' },
  /** 共享元素转场源图标识（供转场结束前等待解码定位） */
  sharedTransitionSourceId: { type: String, default: '' },
  /** contain 模式下使 img 盒模型贴合图片自然比例（避免共享转场携带空白留边） */
  tightContain: { type: Boolean, default: false },
});

const emit = defineEmits(['load', 'error', 'retry']);

const { t } = useI18n();

// 状态管理
const state = ref('idle'); // idle, loading, loaded, error
const isIntersecting = ref(!props.lazy);
const usingFallback = ref(false);
const containerRef = ref(null);
const imageRef = ref(null);

// Blurhash 解码
const blurhashDataUrl = computed(() => {
  if (!props.blurhash || !isBlurhashValid(props.blurhash)) return null;
  return blurhashToDataURL(props.blurhash, 32, 32);
});

// 当前使用的图片 URL (支持 fallback)
const currentSrc = computed(() => {
  if (usingFallback.value && props.fallback) {
    return props.fallback;
  }
  return props.src;
});

// 是否应该加载图片
const shouldLoad = computed(() => {
  if (!props.src) return false;
  if (!props.lazy) return true;
  return isIntersecting.value;
});

// 是否显示占位符
const showPlaceholder = computed(() => state.value === 'idle' || state.value === 'loading');

// 容器类名
const containerClasses = computed(() => [
  props.containerClass,
  `app-image--rounded-${props.rounded}`,
  {
    'app-image--loading': state.value === 'loading',
    'app-image--loaded': state.value === 'loaded',
    'app-image--error': state.value === 'error',
    'app-image--no-transition': props.noTransition,
    'app-image--tight-contain': props.tightContain && props.fit === 'contain',
  },
]);

// 容器样式
const containerStyle = computed(() => {
  const style = {};
  if (props.width) style.width = typeof props.width === 'number' ? `${props.width}px` : props.width;
  if (props.height)
    style.height = typeof props.height === 'number' ? `${props.height}px` : props.height;
  if (props.aspectRatio) style.aspectRatio = props.aspectRatio;
  return style;
});

// 图片类名
const imageClasses = computed(() => ['app-image__img', `app-image__img--fit-${props.fit}`]);

const nativeLoading = computed(() => (props.lazy ? 'lazy' : 'eager'));

// 图片样式
const imageStyle = computed(() => {
  const style = {
    opacity: state.value === 'loaded' ? 1 : 0,
  };
  if (props.sharedTransitionName) {
    style.viewTransitionName = props.sharedTransitionName;
  }
  return style;
});

// 占位符样式
const placeholderStyle = computed(() => ({
  opacity: showPlaceholder.value ? 1 : 0,
}));

// Badge 类名
const badgeClass = computed(() => `app-image__badge--${props.status}`);

// Intersection Observer
let observer = null;

onMounted(() => {
  const canObserve =
    typeof globalThis !== 'undefined' && typeof globalThis.IntersectionObserver === 'function';
  if (props.lazy && containerRef.value && canObserve) {
    observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) {
          isIntersecting.value = true;
          observer?.disconnect();
        }
      },
      { rootMargin: props.rootMargin }
    );
    observer.observe(containerRef.value);
  } else {
    isIntersecting.value = true;
  }
});

onUnmounted(() => {
  observer?.disconnect();
});

// 监听 src 变化
watch(
  () => [props.src, props.fallback],
  () => {
    state.value = 'idle';
    usingFallback.value = false;
    nextTick(() => {
      if (imageRef.value?.complete && imageRef.value?.naturalWidth > 0) {
        state.value = 'loaded';
      }
    });
  }
);

// 监听 shouldLoad 变化
watch(shouldLoad, (val) => {
  if (val && state.value === 'idle') {
    state.value = 'loading';
  }
});

// 事件处理
function handleLoad() {
  state.value = 'loaded';
  emit('load');
}

function handleError(e) {
  // 如果有 fallback 且未尝试过，切换到 fallback
  if (props.fallback && !usingFallback.value) {
    usingFallback.value = true;
    state.value = 'loading';
    return;
  }

  // 避免重复触发
  if (state.value === 'error') return;

  console.warn('[AppImage] Load failed:', props.src);
  state.value = 'error';
  emit('error', e);
}

function handleRetry() {
  usingFallback.value = false;
  state.value = props.src ? 'loading' : 'idle';
  emit('retry');
}
</script>

<style scoped>
.app-image {
  position: relative;
  overflow: hidden;
  background-color: var(--bg-muted);
}

/* 圆角级别 */
.app-image--rounded-none {
  border-radius: 0;
}
.app-image--rounded-sm {
  border-radius: var(--radius-sm);
}
.app-image--rounded-md {
  border-radius: var(--radius-md);
}
.app-image--rounded-lg {
  border-radius: var(--radius-lg);
}
.app-image--rounded-xl {
  border-radius: var(--radius-xl);
}
.app-image--rounded-2xl {
  border-radius: 1rem; /* 对齐 Tailwind rounded-2xl，token 体系未定义 2xl 档 */
}
.app-image--rounded-full {
  border-radius: 9999px;
}

/* 占位层 */
.app-image__placeholder {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: opacity 250ms cubic-bezier(0.16, 1, 0.3, 1);
}

.app-image--no-transition .app-image__placeholder {
  transition: none;
}

/* Blurhash 占位图 */
.app-image__blurhash {
  width: 100%;
  height: 100%;
  object-fit: cover;
  filter: blur(20px);
  transform: scale(1.2);
}

/* 骨架屏 */
.app-image__skeleton {
  width: 100%;
  height: 100%;
  background: linear-gradient(90deg, var(--bg-muted) 0%, var(--bg-hover) 50%, var(--bg-muted) 100%);
  background-size: 200% 100%;
  animation: skeleton-shimmer 1.5s infinite;
}

@keyframes skeleton-shimmer {
  0% {
    background-position: 200% 0;
  }
  100% {
    background-position: -200% 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .app-image__skeleton {
    animation: none;
  }
}

/* 实际图片 */
.app-image__img {
  width: 100%;
  height: 100%;
  transition: opacity 300ms cubic-bezier(0.16, 1, 0.3, 1);
}

.app-image--no-transition .app-image__img {
  transition: none;
}

.app-image__img--fit-cover {
  object-fit: cover;
}
.app-image--tight-contain {
  display: flex;
  align-items: center;
  justify-content: center;
}

.app-image--tight-contain .app-image__img--fit-contain {
  width: auto;
  height: auto;
  max-width: 100%;
  max-height: 100%;
}

.app-image__img--fit-contain {
  object-fit: contain;
}
.app-image__img--fit-fill {
  object-fit: fill;
}
.app-image__img--fit-none {
  object-fit: none;
}
.app-image__img--fit-scale-down {
  object-fit: scale-down;
}

/* 错误态 */
.app-image__error {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background-color: var(--bg-muted);
  z-index: 5;
}

/* 增加错误态的视觉区分 (Error visual distinction) */
.app-image--error .app-image__error {
  background-color: var(--bg-muted);
}
:root.dark .app-image--error .app-image__error {
  background-color: var(--color-danger-bg); /* Red tint in dark mode */
}

/* 针对错误态更明显的图标颜色 */
.app-image__error-icon {
  width: 2rem;
  height: 2rem;
  color: var(--text-muted);
  opacity: 0.7;
}

.app-image__error-content {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.5rem;
  color: var(--text-muted);
}
.app-image__badge {
  position: absolute;
  top: 0.25rem;
  right: 0.25rem;
  z-index: 10;
}

.app-image__badge-blocked {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 1.5rem;
  height: 1.5rem;
  font-size: 0.875rem;
  color: var(--text-inverse);
  background-color: var(--color-danger);
  border-radius: 9999px;
}

.app-image__badge-liked {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 1.5rem;
  height: 1.5rem;
  font-size: 0.75rem;
  color: var(--text-inverse);
  background-color: var(--color-primary);
  border-radius: 9999px;
}

.app-image__badge-new {
  padding: 0.125rem 0.375rem;
  font-size: 0.625rem;
  font-weight: 700;
  color: var(--text-inverse);
  background: var(--color-success);
  border-radius: 0.25rem;
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.app-image__badge-custom {
  padding: 0.125rem 0.375rem;
  font-size: 0.625rem;
  font-weight: 600;
  color: var(--text-inverse);
  background-color: var(--color-primary);
  border-radius: 0.25rem;
}

.app-image__retry-btn {
  min-height: 44px;
  min-width: 44px;
  padding: 8px 16px;
  border-radius: 0.5rem;
  font-size: 0.875rem;
  font-weight: 500;
  color: var(--text-inverse);
  background-color: var(--color-primary);
  transition: background-color 150ms;
}
.app-image__retry-btn:hover {
  background-color: var(--color-primary-hover);
}
</style>
