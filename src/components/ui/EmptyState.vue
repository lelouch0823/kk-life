<template>
  <div
    class="flex flex-col items-center justify-center py-10 text-center md:py-14"
    :data-tone="resolvedTone"
    :role="resolvedTone === 'danger' ? 'alert' : undefined"
    :class="containerClass"
  >
    <!-- Icon Container（消费 tone-contract.ts，保证亮暗双模语义与 WCAG AA 对比度） -->
    <div class="relative mb-5">
      <div
        class="flex items-center justify-center rounded-2xl border transition-colors duration-200"
        :class="[iconContainerClass, toneContainerClass]"
      >
        <slot name="icon">
          <AppIcon
            :name="appIconName"
            :class="[toneIconClass, iconClass, iconSizeClass]"
          />
        </slot>
      </div>
    </div>

    <!-- Title -->
    <h3 class="text-sm font-medium text-(--text-main)" :class="titleClass">
      <slot name="title">{{ title }}</slot>
    </h3>

    <!-- Description -->
    <p
      v-if="description || $slots.description"
      class="mt-1.5 max-w-xs text-xs leading-relaxed text-(--text-muted)"
      :class="descriptionClass"
    >
      <slot name="description">{{ description }}</slot>
    </p>

    <!-- Action -->
    <div v-if="$slots.action" class="mt-5">
      <slot name="action"></slot>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import { getToneClasses, normalizeTone } from '@/design-system/toneContract';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  title: {
    type: String,
    default: '',
  },
  description: {
    type: String,
    default: '',
  },
  /** 语义语气：错误态传 danger 默认展示 exclamation-triangle 并着色 */
  tone: {
    type: String,
    default: 'neutral',
    validator: (v) => ['neutral', 'danger', 'warning', 'info'].includes(v),
  },
  icon: {
    type: String,
    default: '',
    validator: (v) =>
      [
        '',
        'folder',
        'file',
        'user',
        'search',
        'image',
        'inbox',
        'plus',
        'users',
        'check-circle',
        'no-symbol',
        'archive-box-x-mark',
        'chart-bar',
        'chart-pie',
        'exclamation-triangle',
        'clipboard-document-check',
        'tag',
        'chat-bubble-left-right',
        'key',
      ].includes(v),
  },
  size: {
    type: String,
    default: 'md',
    validator: (v) => ['sm', 'md', 'lg'].includes(v),
  },
  containerClass: { type: String, default: '' },
  iconClass: { type: String, default: '' },
  titleClass: { type: String, default: '' },
  descriptionClass: { type: String, default: '' },
});

const appIconMap = {
  folder: 'folder',
  file: 'document',
  user: 'user',
  users: 'users',
  search: 'magnifying-glass',
  image: 'photo',
  inbox: 'inbox',
  plus: 'plus',
  'check-circle': 'check-circle',
  'no-symbol': 'no-symbol',
  'archive-box-x-mark': 'archive-box-x-mark',
  'chart-bar': 'chart-bar',
  'chart-pie': 'chart-pie',
  'exclamation-triangle': 'exclamation-triangle',
  'clipboard-document-check': 'clipboard-document-check',
  tag: 'tag',
  'chat-bubble-left-right': 'chat-bubble-left-right',
  key: 'key',
};

const resolvedTone = computed(() => normalizeTone(props.tone || 'neutral'));
const toneClasses = computed(() => getToneClasses(resolvedTone.value));

const appIconName = computed(() => {
  if (props.icon && appIconMap[props.icon]) {
    return appIconMap[props.icon];
  }
  if (resolvedTone.value === 'danger' || resolvedTone.value === 'warning') {
    return 'exclamation-triangle';
  }
  return 'folder';
});

const toneContainerClass = computed(() => {
  if (resolvedTone.value === 'neutral') {
    return 'border-(--border-subtle) bg-(--bg-muted)/50';
  }
  return toneClasses.value.surface;
});

const toneIconClass = computed(() => {
  if (resolvedTone.value === 'neutral') {
    return 'text-(--text-muted)';
  }
  return toneClasses.value.accentText;
});

const iconContainerClass = computed(() => {
  const sizes = {
    sm: 'size-12',
    md: 'size-16',
    lg: 'size-20',
  };
  return sizes[props.size];
});

const iconSizeClass = computed(() => {
  const sizes = {
    sm: 'size-6',
    md: 'size-8',
    lg: 'size-10',
  };
  return sizes[props.size];
});
</script>
