<template>
  <button
    :type="type"
    class="items-center justify-center gap-2 rounded-lg font-medium transition-all duration-150 ease-out-expo focus-visible:ring-2 focus-visible:ring-offset-1 focus:outline-none active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50"
    :class="[baseLayoutClasses, variantClasses, sizeClasses, { 'w-full': block }]"
    :disabled="disabled || loading"
    @click="$emit('click', $event)"
  >
    <!-- Loading Spinner -->
    <AppIcon v-if="loading" name="spinner" class="animate-spin" :class="iconSizeClasses" />

    <!-- Icon Left -->
    <slot v-else name="icon-left" />

    <!-- Content（仅在存在有效文本或普通流子节点时包裹 span；纯绝对定位角标透传、纯图标按钮不渲染空节点，避免 flex gap-2 使图标偏移） -->
    <template v-for="slotMode in [getDefaultSlotMode()]" :key="slotMode">
      <span v-if="slotMode === 'wrapped'" :class="{ 'opacity-0': loading && !loadingText }">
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
      ['primary', 'secondary', 'danger', 'ghost', 'link', 'outline', 'white', 'surface'].includes(v),
  },
  size: {
    type: String,
    default: 'md',
    validator: (v) => ['sm', 'md', 'lg', 'xl'].includes(v),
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

// Tailwind v4 产出的 .relative/.inline-flex 在样式表中晚于 .absolute/.fixed/.hidden/.flex，
// 仅在调用方未显式传入定位或显隐类时附加默认值，避免外层绝对定位/响应式隐藏被默认类静默覆盖。
const baseLayoutClasses = computed(() => {
  const callerTokens = collectClassTokens(attrs.class);
  let hasPosition = false;
  let hasDisplay = false;
  for (const token of callerTokens) {
    if (POSITION_OVERRIDE_TOKENS.has(token)) hasPosition = true;
    if (DISPLAY_OVERRIDE_TOKENS.has(token)) hasDisplay = true;
    if (hasPosition && hasDisplay) break;
  }
  return {
    relative: !hasPosition,
    'inline-flex': !hasDisplay,
  };
});

const SURFACE_CLASSES =
  'border border-(--border-color) bg-(--bg-card) text-(--text-main) hover:bg-(--bg-hover) focus-visible:ring-primary/20';

const variantClasses = computed(() => {
  const variants = {
    primary:
      'bg-primary text-(--text-inverse) hover:bg-(--color-primary-hover) focus-visible:ring-primary/40 shadow-sm hover:shadow-md',
    secondary:
      'bg-(--bg-muted) text-(--text-secondary) hover:bg-(--bg-hover) hover:text-(--text-main) focus-visible:ring-primary/20',
    danger: 'bg-danger text-(--text-inverse) hover:opacity-90 focus-visible:ring-danger/40',
    ghost:
      'bg-transparent text-(--text-secondary) hover:bg-(--bg-muted) hover:text-(--text-main) focus-visible:ring-primary/15',
    link: 'bg-transparent text-primary hover:underline p-0 h-auto',
    outline:
      'border border-(--border-color) bg-transparent text-(--text-secondary) hover:border-(--text-secondary) hover:text-(--text-main)',
    // white 为 surface 的历史别名，保持同一份样式避免漂移
    white: SURFACE_CLASSES,
    surface: SURFACE_CLASSES,
  };
  return variants[props.variant];
});

const sizeClasses = computed(() => {
  if (props.variant === 'link') return '';

  const sizes = {
    sm: 'h-8 px-3 text-xs',
    md: 'h-10 px-4 text-sm',
    lg: 'h-12 px-6 text-base',
    xl: 'h-14 px-8 text-lg',
  };
  return sizes[props.size];
});

const iconSizeClasses = computed(() => {
  const sizes = {
    sm: 'size-3.5',
    md: 'size-4',
    lg: 'size-5',
    xl: 'size-6',
  };
  return sizes[props.size];
});
</script>
