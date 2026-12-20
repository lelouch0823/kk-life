<template>
  <button
    :type="type"
    class="items-center justify-center gap-2 font-medium transition-[color,background-color,border-color,box-shadow,transform,opacity] duration-150 ease-out-expo focus-visible:ring-2 focus-visible:ring-offset-1 focus:outline-none active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none motion-reduce:transform-none"
    :class="[
      baseLayoutClasses,
      touchHitClass,
      shapeClasses,
      variantClasses,
      sizeClasses,
      { 'w-full': block },
    ]"
    :disabled="disabled || loading"
    :aria-busy="loading ? 'true' : undefined"
    @click="$emit('click', $event)"
  >
    <!-- 仅加载且无 loadingText 时，用绝对居中 Spinner 覆盖透明文本，彻底锁住按钮宽度并消除偏左抖动 -->
    <AppIcon
      v-if="loading && !loadingText"
      name="spinner"
      class="animate-spin"
      :class="[iconSizeClasses, hasWrappedContent ? 'absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2' : '']"
      aria-hidden="true"
    />
    <!-- 加载且有 loadingText 时行内并排显示 -->
    <AppIcon
      v-else-if="loading && loadingText"
      name="spinner"
      class="animate-spin"
      :class="iconSizeClasses"
      aria-hidden="true"
    />

    <!-- Icon Left -->
    <slot v-else name="icon-left" />

    <!-- Content -->
    <template v-for="slotMode in [getDefaultSlotMode()]" :key="slotMode">
      <span
        v-if="slotMode === 'wrapped'"
        class="inline-flex min-w-0 items-center justify-center gap-1.5"
        :class="{ 'opacity-0': loading && !loadingText, 'w-full': isFullWidthInner }"
      >
        <slot>{{ loadingText || text }}</slot>
      </span>
      <slot v-else-if="slotMode === 'overlay-only'" />
    </template>

    <!-- Icon Right -->
    <slot v-if="!loading" name="icon-right" />
  </button>
</template>

<script setup>
import { Comment, Fragment, Text, computed, useAttrs, useSlots } from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const OVERLAY_POSITION_TOKENS = new Set(['absolute', '!absolute', 'fixed', '!fixed']);

const POSITION_OVERRIDE_TOKENS = new Set([
  'absolute',
  '!absolute',
  'fixed',
  '!fixed',
  'sticky',
  '!sticky',
  'static',
  '!static',
  'relative',
  '!relative',
]);

const DISPLAY_OVERRIDE_TOKENS = new Set([
  'hidden',
  '!hidden',
  'flex',
  '!flex',
  'inline-flex',
  '!inline-flex',
  'block',
  '!block',
  'inline-block',
  '!inline-block',
  'grid',
  '!grid',
  'inline-grid',
  '!inline-grid',
  'contents',
  '!contents',
]);

function collectClassTokens(raw, out = new Set()) {
  if (!raw) return out;
  if (typeof raw === 'string') {
    for (const token of raw.split(/\s+/)) {
      if (token) out.add(token);
    }
    return out;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      collectClassTokens(item, out);
    }
    return out;
  }
  if (typeof raw === 'object') {
    for (const [key, enabled] of Object.entries(raw)) {
      if (enabled) collectClassTokens(key, out);
    }
  }
  return out;
}

const attrs = useAttrs();
const slots = useSlots();

function flattenMeaningfulVNodes(nodes, out = []) {
  if (!Array.isArray(nodes)) return out;
  for (const vnode of nodes) {
    if (!vnode || vnode.type === Comment) continue;
    if (vnode.type === Fragment) {
      flattenMeaningfulVNodes(vnode.children, out);
      continue;
    }
    if (vnode.type === Text) {
      if (typeof vnode.children === 'string' && vnode.children.trim().length > 0) {
        out.push(vnode);
      }
      continue;
    }
    out.push(vnode);
  }
  return out;
}

function isOverlayPositionedVNode(vnode) {
  if (!vnode || typeof vnode !== 'object' || vnode.type === Text) return false;
  const classTokens = collectClassTokens(vnode.props?.class);
  for (const token of classTokens) {
    if (OVERLAY_POSITION_TOKENS.has(token)) return true;
  }
  const stylePos = vnode.props?.style?.position;
  return stylePos === 'absolute' || stylePos === 'fixed';
}

function getDefaultSlotMode() {
  if (props.loadingText || props.text) return 'wrapped';
  if (!slots.default) return 'none';
  const meaningful = flattenMeaningfulVNodes(slots.default());
  if (meaningful.length === 0) return 'none';
  if (meaningful.every(isOverlayPositionedVNode)) return 'overlay-only';
  return 'wrapped';
}

const props = defineProps({
  type: {
    type: String,
    default: 'button',
  },
  variant: {
    type: String,
    default: 'primary',
    validator: (v) =>
      ['primary', 'secondary', 'danger', 'ghost', 'link', 'outline', 'white', 'surface'].includes(
        v
      ),
  },
  size: {
    type: String,
    default: 'md',
    validator: (v) => ['xs', 'sm', 'md', 'lg', 'xl'].includes(v),
  },
  /** 纯图标按钮模式：使用等宽高正方形尺寸，避免调用方手写 !p-0 !w-10 覆盖 */
  iconOnly: {
    type: Boolean,
    default: false,
  },
  /** 按钮外轮廓形状 */
  shape: {
    type: String,
    default: 'default',
    validator: (v) => ['default', 'square', 'circle', 'pill'].includes(v),
  },
  /** 表面语气：overlay 用于 Lightbox/媒体暗色浮层上的半透明高对比按钮 */
  tone: {
    type: String,
    default: 'default',
    validator: (v) => ['default', 'overlay'].includes(v),
  },
  block: {
    type: Boolean,
    default: false,
  },
  disabled: {
    type: Boolean,
    default: false,
  },
  loading: {
    type: Boolean,
    default: false,
  },
  loadingText: {
    type: String,
    default: '',
  },
  text: {
    type: String,
    default: '',
  },
});

defineEmits(['click']);

const hasWrappedContent = computed(() => {
  if (props.iconOnly) return false;
  if (props.loadingText || props.text) return true;
  return Boolean(slots.default);
});

const WRAP_OVERRIDE_TOKENS = new Set([
  'whitespace-normal',
  '!whitespace-normal',
  'whitespace-pre-wrap',
  '!whitespace-pre-wrap',
  'whitespace-break-spaces',
  '!whitespace-break-spaces',
  'text-wrap',
]);

const SHRINK_OVERRIDE_TOKENS = new Set(['shrink', '!shrink', 'flex-shrink']);

// Tailwind v4 产出的 .relative/.inline-flex 在样式表中可能晚于调用方传入类，
// 仅在调用方未显式传入定位、显隐或换行/缩放类时附加默认值
const baseLayoutClasses = computed(() => {
  const callerTokens = collectClassTokens(attrs.class);
  let hasPosition = false;
  let hasDisplay = false;
  let hasWrapOverride = false;
  let hasShrinkOverride = false;
  for (const token of callerTokens) {
    if (POSITION_OVERRIDE_TOKENS.has(token)) hasPosition = true;
    if (DISPLAY_OVERRIDE_TOKENS.has(token)) hasDisplay = true;
    if (WRAP_OVERRIDE_TOKENS.has(token)) hasWrapOverride = true;
    if (SHRINK_OVERRIDE_TOKENS.has(token)) hasShrinkOverride = true;
  }
  return {
    relative: !hasPosition,
    'inline-flex': !hasDisplay,
    'whitespace-nowrap': !hasWrapOverride,
    'shrink-0': !hasShrinkOverride,
  };
});

const shapeClasses = computed(() => {
  if (props.shape === 'circle' || props.shape === 'pill') return 'rounded-full';
  return 'rounded-lg';
});

const touchHitClass = computed(() => {
  if (props.variant === 'link') return '';
  const callerTokens = collectClassTokens(attrs.class);
  for (const token of callerTokens) {
    if (token.startsWith('after:')) return '';
  }
  if (props.size === 'xs') return 'kk-btn-touch-xs';
  if (props.size === 'sm' || props.iconOnly) return 'kk-btn-touch-sm';
  return '';
});

const isFullWidthInner = computed(
  () => props.block && !slots['icon-left'] && !slots['icon-right'] && !props.loading
);

const SURFACE_CLASSES =
  'border border-(--border-color) bg-(--bg-card) text-(--text-main) hover:bg-(--bg-hover) focus-visible:ring-primary/20';

const OVERLAY_CLASSES =
  'border border-(--lightbox-border) bg-(--lightbox-pill-bg) text-(--lightbox-ink) hover:bg-(--lightbox-pill-hover) focus-visible:ring-(--lightbox-ink)/70 backdrop-blur-md';

const variantClasses = computed(() => {
  if (props.tone === 'overlay') {
    return OVERLAY_CLASSES;
  }
  const variants = {
    primary:
      'bg-primary text-(--text-inverse) hover:bg-(--color-primary-hover) focus-visible:ring-primary/40 shadow-sm hover:shadow-md',
    secondary:
      'bg-(--bg-muted) text-(--text-secondary) hover:bg-(--bg-hover) hover:text-(--text-main) focus-visible:ring-primary/20',
    danger: 'bg-danger text-(--text-inverse) hover:opacity-90 focus-visible:ring-danger/40',
    ghost:
      'bg-transparent text-(--text-secondary) hover:bg-(--bg-muted) hover:text-(--text-main) focus-visible:ring-primary/15',
    link: 'bg-transparent text-(--color-primary-text) hover:underline p-0 h-auto',
    outline:
      'border border-(--border-control) bg-transparent text-(--text-secondary) hover:border-(--text-secondary) hover:text-(--text-main)',
    // white 为 surface 的历史别名，保持同一份样式避免漂移
    white: SURFACE_CLASSES,
    surface: SURFACE_CLASSES,
  };
  return variants[props.variant];
});

const sizeClasses = computed(() => {
  if (props.variant === 'link') return '';

  if (props.iconOnly) {
    const iconSizes = {
      xs: 'size-7 p-0',
      sm: 'size-8 p-0',
      md: 'size-10 p-0',
      lg: 'size-12 p-0',
      xl: 'size-14 p-0',
    };
    return iconSizes[props.size];
  }

  const sizes = {
    xs: 'h-7 px-2.5 text-xs',
    sm: 'h-8 px-3 text-xs',
    md: 'h-10 px-4 text-sm',
    lg: 'h-12 px-6 text-base',
    xl: 'h-14 px-8 text-lg',
  };
  return sizes[props.size];
});

const iconSizeClasses = computed(() => {
  const sizes = {
    xs: 'size-3.5',
    sm: 'size-3.5',
    md: 'size-4',
    lg: 'size-5',
    xl: 'size-6',
  };
  return sizes[props.size];
});
</script>

<style scoped>
/* 粗指针触控设备下自动扩充小尺寸/纯图标按钮至 >=44px 触控热区，不破坏桌面紧密视觉密度 */
@media (pointer: coarse) {
  .kk-btn-touch-xs::after {
    content: '';
    position: absolute;
    inset: -8px;
  }

  .kk-btn-touch-sm::after {
    content: '';
    position: absolute;
    inset: -6px;
  }
}
</style>
