<template>
  <button
    ref="buttonRef"
    v-bind="buttonAttrs"
    :type="type"
    class="font-medium transition-[color,background-color,border-color,box-shadow,transform,opacity] duration-150 ease-out-expo focus-visible:ring-2 focus-visible:ring-offset-1 focus:outline-none active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none motion-reduce:transform-none"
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
    :aria-describedby="resolvedAriaDescribedBy"
    @click="$emit('click', $event)"
    @mouseenter="handleTriggerEnter"
    @mouseleave="handleTriggerLeave"
    @focusin="handleFocus"
    @focusout="handleBlur"
  >
    <!-- 仅加载且无 loadingText 时，用绝对居中 Spinner 覆盖透明文本，彻底锁住按钮宽度并消除偏左抖动 -->
    <AppIcon
      v-if="loading && !loadingText"
      name="spinner"
      class="animate-spin"
      :class="[
        iconSizeClasses,
        hasWrappedContent ? 'absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2' : '',
      ]"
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

    <!-- 纯图标按钮内建 Tooltip：Teleport 到 body，不破坏按钮根布局与点击区域 -->
    <Teleport v-if="tooltipEnabled" to="body">
      <transition
        enter-active-class="transition-[transform,opacity] ease-out-expo duration-150 motion-reduce:transition-none"
        enter-from-class="opacity-0 translate-y-1 motion-reduce:translate-y-0"
        enter-to-class="opacity-100 translate-y-0"
        leave-active-class="transition-[transform,opacity] duration-100 motion-reduce:transition-none"
        leave-from-class="opacity-100 translate-y-0"
        leave-to-class="opacity-0 translate-y-1 motion-reduce:translate-y-0"
      >
        <div
          v-if="isTooltipVisible && tooltipEnabled"
          :id="tooltipId"
          ref="tooltipRef"
          role="tooltip"
          :style="floatingStyle"
          class="pointer-events-auto fixed inline-flex max-w-xs items-center gap-1.5 overflow-x-hidden overflow-y-auto overscroll-contain rounded-lg bg-(--text-main) px-2.5 py-1.5 text-xs leading-snug font-medium break-words whitespace-normal text-(--bg-card) shadow-lg"
          @mouseenter="handleTooltipEnter"
          @mouseleave="handleTooltipLeave"
        >
          <span class="min-w-0">{{ tooltipContent }}</span>
          <kbd
            v-if="tooltipShortcut"
            class="inline-flex shrink-0 items-center justify-center rounded border border-(--bg-card)/25 bg-(--bg-card)/15 px-1 py-0.5 font-mono text-[10px] leading-none text-(--bg-card)"
          >
            {{ tooltipShortcut }}
          </kbd>
        </div>
      </transition>
    </Teleport>
  </button>
</template>

<script setup>
import {
  Comment,
  Fragment,
  Text,
  computed,
  onUnmounted,
  ref,
  useAttrs,
  useId,
  useSlots,
  watch,
} from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import { useAnchoredFloating } from '@/composables/useAnchoredFloating';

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

function hasVisibleTextNodes(nodes) {
  if (!Array.isArray(nodes)) return false;
  for (const vnode of nodes) {
    if (!vnode) continue;
    if (vnode.type === Comment) continue;
    if (vnode.type === Fragment) {
      if (hasVisibleTextNodes(vnode.children)) return true;
      continue;
    }
    if (vnode.type === Text) {
      if (typeof vnode.children === 'string' && vnode.children.trim().length > 0) return true;
      continue;
    }
    if (typeof vnode.children === 'string' && vnode.children.trim().length > 0) return true;
    // 绝对定位角标（如未读红点/数字）不算可见文案，不应让图标按钮失去 Tooltip
    if (typeof vnode.type === 'string' && isOverlayPositionedVNode(vnode)) continue;
    if (Array.isArray(vnode.children) && hasVisibleTextNodes(vnode.children)) return true;
  }
  return false;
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
  /** 显式 Tooltip 文案；纯图标按钮未传时自动复用 title / aria-label */
  tooltip: {
    type: String,
    default: '',
  },
  tooltipPosition: {
    type: String,
    default: 'top',
    validator: (v) => ['top', 'bottom', 'left', 'right'].includes(v),
  },
  tooltipDelay: {
    type: Number,
    default: 400,
  },
  /** WCAG 1.4.13 Hoverable：指针移入气泡后的宽限延迟 */
  tooltipHideDelay: {
    type: Number,
    default: 100,
  },
  tooltipShortcut: {
    type: String,
    default: '',
  },
  /** 外部已用 <Tooltip> 包裹时关闭内建气泡，避免双重提示 */
  tooltipDisabled: {
    type: Boolean,
    default: false,
  },
});

defineOptions({ inheritAttrs: false });

defineEmits(['click']);

const isIconButton = computed(() => {
  if (props.iconOnly) return true;
  if (props.text || props.loadingText) return false;
  if (!slots.default) return true;
  return !hasVisibleTextNodes(slots.default());
});

const normalizeTooltipText = (value) => {
  if (value === undefined || value === null || value === false) return '';
  return String(value).replace(/\s+/g, ' ').trim();
};

const tooltipContent = computed(() => {
  if (props.tooltip) return normalizeTooltipText(props.tooltip);
  if (!isIconButton.value) return '';
  return normalizeTooltipText(attrs.title) || normalizeTooltipText(attrs['aria-label']);
});

const tooltipEnabled = computed(() => !props.tooltipDisabled && Boolean(tooltipContent.value));

const suppressNativeTitle = computed(() => tooltipEnabled.value && attrs.title !== undefined);

const buttonAttrs = computed(() => {
  const { title, 'aria-label': ariaLabel, 'aria-describedby': _describedBy, ...rest } = attrs;
  if (ariaLabel !== undefined) {
    rest['aria-label'] = ariaLabel;
  } else if (isIconButton.value && tooltipContent.value) {
    // title-only 图标按钮移除原生 title 后仍保留可访问名称
    rest['aria-label'] = tooltipContent.value;
  }
  if (!suppressNativeTitle.value && title !== undefined) {
    rest.title = title;
  }
  return rest;
});

const tooltipId = useId();
const buttonRef = ref(null);
const tooltipRef = ref(null);
const isTooltipVisible = ref(false);
let tooltipShowTimer = null;
let tooltipHideTimer = null;

const clearTooltipTimers = () => {
  if (tooltipShowTimer !== null) {
    clearTimeout(tooltipShowTimer);
    tooltipShowTimer = null;
  }
  if (tooltipHideTimer !== null) {
    clearTimeout(tooltipHideTimer);
    tooltipHideTimer = null;
  }
};

const showTooltip = () => {
  clearTooltipTimers();
  if (!tooltipEnabled.value) return;
  if (props.tooltipDelay <= 0) {
    isTooltipVisible.value = true;
    return;
  }
  tooltipShowTimer = setTimeout(() => {
    tooltipShowTimer = null;
    isTooltipVisible.value = true;
  }, props.tooltipDelay);
};

const hideTooltipImmediate = () => {
  clearTooltipTimers();
  isTooltipVisible.value = false;
};

const scheduleHideTooltip = () => {
  clearTooltipTimers();
  if (props.tooltipHideDelay <= 0) {
    isTooltipVisible.value = false;
    return;
  }
  tooltipHideTimer = setTimeout(() => {
    tooltipHideTimer = null;
    isTooltipVisible.value = false;
  }, props.tooltipHideDelay);
};

const handleTriggerEnter = () => showTooltip();
const handleTriggerLeave = () => scheduleHideTooltip();
const handleTooltipEnter = () => {
  if (tooltipHideTimer !== null) {
    clearTimeout(tooltipHideTimer);
    tooltipHideTimer = null;
  }
};
const handleTooltipLeave = () => scheduleHideTooltip();
const handleFocus = () => showTooltip();
const handleBlur = () => hideTooltipImmediate();

const resolvedAriaDescribedBy = computed(() => {
  const raw = attrs['aria-describedby'];
  const existing = raw === undefined || raw === null || raw === false ? '' : String(raw).trim();
  const tokens = [];
  if (existing) tokens.push(existing);
  if (isTooltipVisible.value && tooltipEnabled.value) tokens.push(tooltipId);
  return tokens.length > 0 ? tokens.join(' ') : undefined;
});

const placementRef = computed(() => props.tooltipPosition);
const { floatingStyle } = useAnchoredFloating({
  referenceRef: buttonRef,
  floatingRef: tooltipRef,
  isOpen: isTooltipVisible,
  placement: placementRef,
  offset: 8,
  viewportPadding: 8,
  maxWidth: 320,
  minMaxHeight: 0,
  estimatedWidth: 180,
  estimatedHeight: 32,
  zIndex: 'var(--z-tooltip, 280)',
});

const handleDocumentKeydown = (event) => {
  if (event.key === 'Escape' && isTooltipVisible.value) {
    event.preventDefault();
    event.stopPropagation();
    hideTooltipImmediate();
  }
};

watch(isTooltipVisible, (visible) => {
  if (typeof document === 'undefined') return;
  if (visible) {
    document.addEventListener('keydown', handleDocumentKeydown, true);
  } else {
    document.removeEventListener('keydown', handleDocumentKeydown, true);
  }
});

watch(
  () => props.disabled || props.loading || props.tooltipDisabled,
  (blocked) => {
    if (blocked) hideTooltipImmediate();
  }
);

onUnmounted(() => {
  clearTooltipTimers();
  if (typeof document !== 'undefined') {
    document.removeEventListener('keydown', handleDocumentKeydown, true);
  }
});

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

const hasTokenPrefix = (tokens, prefixes) => {
  for (const token of tokens) {
    const clean = token.startsWith('!') ? token.slice(1) : token;
    if (prefixes.some((prefix) => clean === prefix || clean.startsWith(`${prefix}-`))) {
      return true;
    }
  }
  return false;
};

const callerClassTokens = computed(() => collectClassTokens(attrs.class));

// Tailwind v4 产出的默认工具类在样式表中可能晚于调用方传入类，
// 仅在调用方未显式传入定位、显隐、对齐、间距、圆角或尺寸覆盖类时附加默认值，根除 !important 依赖
const baseLayoutClasses = computed(() => {
  const callerTokens = callerClassTokens.value;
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
  const hasJustify = hasTokenPrefix(callerTokens, ['justify']);
  const hasItems = hasTokenPrefix(callerTokens, ['items']);
  const hasGap = hasTokenPrefix(callerTokens, ['gap', 'gap-x', 'gap-y']);
  return {
    relative: !hasPosition,
    'inline-flex': !hasDisplay,
    'items-center': !hasItems,
    'justify-center': !hasJustify,
    'gap-2': !hasGap,
    'whitespace-nowrap': !hasWrapOverride,
    'shrink-0': !hasShrinkOverride,
  };
});

const shapeClasses = computed(() => {
  if (props.shape === 'circle' || props.shape === 'pill') return 'rounded-full';
  if (hasTokenPrefix(callerClassTokens.value, ['rounded'])) return '';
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

const OVERLAY_CLASSES =
  'border border-(--lightbox-border) bg-(--lightbox-pill-bg) text-(--lightbox-ink) hover:bg-(--lightbox-pill-hover) focus-visible:ring-(--lightbox-ink)/70 backdrop-blur-md';

const NON_TEXT_COLOR_RE =
  /^text-(?:xs|sm|base|lg|xl|2xl|3xl|4xl|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip|\[\d)/;
const NON_BORDER_COLOR_RE =
  /^border-(?:0|2|4|8|t|b|l|r|x|y|s|e|solid|dashed|dotted|double|hidden|none|collapse|separate|spacing)(?:-|$)/;

const variantClasses = computed(() => {
  if (props.tone === 'overlay') {
    return OVERLAY_CLASSES;
  }

  const tokens = callerClassTokens.value;
  let hasBgOverride = false;
  let hasTextColorOverride = false;
  let hasBorderColorOverride = false;
  let hasHoverBgOverride = false;
  let hasHoverTextOverride = false;
  let hasHoverBorderOverride = false;

  for (const raw of tokens) {
    if (raw.startsWith('hover:')) {
      const hoverClean = raw.slice(6).replace(/^!/, '');
      if (hoverClean.startsWith('bg-')) hasHoverBgOverride = true;
      else if (hoverClean.startsWith('text-') && !NON_TEXT_COLOR_RE.test(hoverClean)) {
        hasHoverTextOverride = true;
      } else if (hoverClean.startsWith('border-') && !NON_BORDER_COLOR_RE.test(hoverClean)) {
        hasHoverBorderOverride = true;
      }
      continue;
    }
    if (raw.includes(':')) continue;
    const clean = raw.startsWith('!') ? raw.slice(1) : raw;
    if (clean.startsWith('bg-')) hasBgOverride = true;
    else if (clean.startsWith('text-') && !NON_TEXT_COLOR_RE.test(clean))
      hasTextColorOverride = true;
    else if (clean.startsWith('border-') && !NON_BORDER_COLOR_RE.test(clean)) {
      hasBorderColorOverride = true;
    }
  }

  const surfaceCls = [
    'border',
    hasBorderColorOverride ? '' : 'border-(--border-color)',
    hasBgOverride ? '' : 'bg-(--bg-card)',
    hasTextColorOverride ? '' : 'text-(--text-main)',
    hasHoverBgOverride ? '' : 'hover:bg-(--bg-hover)',
    'focus-visible:ring-primary/20',
  ]
    .filter(Boolean)
    .join(' ');

  const variants = {
    primary: [
      hasBgOverride ? '' : 'bg-primary',
      hasTextColorOverride ? '' : 'text-(--text-inverse)',
      hasHoverBgOverride ? '' : 'hover:bg-(--color-primary-hover)',
      'focus-visible:ring-primary/40 shadow-sm hover:shadow-md',
    ]
      .filter(Boolean)
      .join(' '),
    secondary: [
      hasBgOverride ? '' : 'bg-(--bg-muted)',
      hasTextColorOverride ? '' : 'text-(--text-secondary)',
      hasHoverBgOverride ? '' : 'hover:bg-(--bg-hover)',
      hasHoverTextOverride ? '' : 'hover:text-(--text-main)',
      'focus-visible:ring-primary/20',
    ]
      .filter(Boolean)
      .join(' '),
    danger: [
      hasBgOverride ? '' : 'bg-danger',
      hasTextColorOverride ? '' : 'text-(--text-inverse)',
      'hover:opacity-90 focus-visible:ring-danger/40',
    ]
      .filter(Boolean)
      .join(' '),
    ghost: [
      hasBgOverride ? '' : 'bg-transparent',
      hasTextColorOverride ? '' : 'text-(--text-secondary)',
      hasHoverBgOverride ? '' : 'hover:bg-(--bg-muted)',
      hasHoverTextOverride ? '' : 'hover:text-(--text-main)',
      'focus-visible:ring-primary/15',
    ]
      .filter(Boolean)
      .join(' '),
    link: [
      hasBgOverride ? '' : 'bg-transparent',
      hasTextColorOverride ? '' : 'text-(--color-primary-text)',
      'hover:underline',
      hasTokenPrefix(tokens, ['p', 'px', 'py']) ? '' : 'p-0',
      hasTokenPrefix(tokens, ['h', 'size']) ? '' : 'h-auto',
    ]
      .filter(Boolean)
      .join(' '),
    outline: [
      'border',
      hasBorderColorOverride ? '' : 'border-(--border-control)',
      hasBgOverride ? '' : 'bg-transparent',
      hasTextColorOverride ? '' : 'text-(--text-secondary)',
      hasHoverBorderOverride ? '' : 'hover:border-(--text-secondary)',
      hasHoverTextOverride ? '' : 'hover:text-(--text-main)',
    ]
      .filter(Boolean)
      .join(' '),
    // white 为 surface 的历史别名，保持同一份样式避免漂移
    white: surfaceCls,
    surface: surfaceCls,
  };
  return variants[props.variant];
});

const sizeClasses = computed(() => {
  if (props.variant === 'link') return '';

  const tokens = callerClassTokens.value;
  const hasHeightOverride = hasTokenPrefix(tokens, ['h', 'size']);
  const hasAnyPaddingOverride = hasTokenPrefix(tokens, ['p', 'px', 'py']);
  const hasHorizontalPaddingOverride = hasTokenPrefix(tokens, ['p', 'px']);
  const hasTextSizeOverride = [...tokens].some((raw) => {
    const clean = raw.startsWith('!') ? raw.slice(1) : raw;
    return /^text-(?:xs|sm|base|lg|xl|2xl|\[)/.test(clean);
  });

  if (props.iconOnly) {
    const iconDims = {
      xs: 'size-7',
      sm: 'size-8',
      md: 'size-10',
      lg: 'size-12',
      xl: 'size-14',
    };
    return [hasHeightOverride ? '' : iconDims[props.size], hasAnyPaddingOverride ? '' : 'p-0']
      .filter(Boolean)
      .join(' ');
  }

  const sizeTokens = {
    xs: { h: 'h-7', px: 'px-2.5', text: 'text-xs' },
    sm: { h: 'h-8', px: 'px-3', text: 'text-xs' },
    md: { h: 'h-10', px: 'px-4', text: 'text-sm' },
    lg: { h: 'h-12', px: 'px-6', text: 'text-base' },
    xl: { h: 'h-14', px: 'px-8', text: 'text-lg' },
  }[props.size];

  return [
    hasHeightOverride ? '' : sizeTokens.h,
    hasHorizontalPaddingOverride ? '' : sizeTokens.px,
    hasTextSizeOverride ? '' : sizeTokens.text,
  ]
    .filter(Boolean)
    .join(' ');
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
