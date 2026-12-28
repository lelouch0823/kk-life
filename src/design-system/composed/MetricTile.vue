<template>
  <div
    class="group relative overflow-hidden rounded-2xl border border-(--border-color) bg-(--bg-card) transition-[border-color,box-shadow,transform,background-color] duration-300 motion-reduce:transition-none motion-reduce:transform-none"
    :data-tone="resolvedTone"
    :role="clickable ? 'button' : undefined"
    :tabindex="clickable ? 0 : undefined"
    :class="[
      compact ? 'p-3' : 'p-4 sm:p-5',
      clickable ? 'cursor-pointer focus-visible:ring-2 focus-visible:ring-primary/30 focus:outline-none' : '',
      active ? 'ring-primary/20 ring-2' : '',
      flat ? 'shadow-none' : clickable ? 'kk-hover-lift shadow-card hover:shadow-md' : 'shadow-card',
    ]"
    @click="clickable && $emit('click')"
    @keydown="handleKeydown"
    @keyup="handleKeyup"
  >
    <div
      class="relative z-10 flex items-start justify-between"
      :class="compact ? 'gap-2' : 'gap-2.5 sm:gap-3'"
    >
      <div class="min-w-0 flex-1">
        <h3
          class="truncate text-xs font-medium text-(--text-secondary)"
          :class="compact ? '' : 'sm:text-sm'"
          :title="label"
        >
          {{ label }}
        </h3>
        <div
          class="flex min-w-0 items-baseline gap-2"
          :class="compact ? 'mt-1' : 'mt-1.5 sm:mt-2'"
        >
          <div
            class="min-w-0 truncate font-mono font-semibold tracking-tight text-(--text-main) tabular-nums"
            :class="compact ? 'text-base' : 'text-xl sm:text-2xl lg:text-[26px]'"
          >
            <slot name="value"><RollingNumber :value="value" /></slot>
          </div>
          <div v-if="$slots['value-trailing']" class="hidden shrink-0 sm:block">
            <slot name="value-trailing" />
          </div>
        </div>
      </div>
      <div
        class="flex shrink-0 items-center justify-center rounded-xl transition-colors"
        :class="[compact ? 'size-7' : 'size-8 sm:size-10', iconWrapperClass]"
      >
        <AppIcon
          v-if="icon"
          :name="icon"
          class="transition-transform duration-300 [@media(hover:hover)]:group-hover:scale-110 motion-reduce:transition-none motion-reduce:transform-none"
          :class="compact ? 'size-3.5' : 'size-4 sm:size-5'"
        />
      </div>
    </div>
    <div
      v-if="$slots.meta || meta || $slots['meta-trailing']"
      class="relative z-10 flex flex-col items-start gap-1 text-xs font-medium text-(--text-secondary) sm:flex-row sm:items-center sm:justify-between sm:gap-2"
      :class="[
        $slots['meta-trailing'] ? 'border-t border-(--border-subtle) pt-2' : '',
        compact ? 'mt-2' : 'mt-2.5',
      ]"
    >
      <div class="min-w-0 truncate">
        <slot name="meta"><RollingNumber :value="meta" /></slot>
      </div>
      <div v-if="$slots['meta-trailing']" class="shrink-0">
        <slot name="meta-trailing" />
      </div>
    </div>
    <div
      aria-hidden="true"
      class="pointer-events-none absolute -top-4 -right-4 z-0 size-20 rounded-full opacity-0 blur-2xl transition-opacity duration-300 group-hover:opacity-40"
      :class="blobClass"
    ></div>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import RollingNumber from '@/components/ui/RollingNumber.vue';
import { getToneClasses, normalizeTone } from '@/design-system/toneContract';

const props = defineProps({
  label: { type: String, default: '' },
  value: { type: [String, Number], default: '' },
  icon: { type: String, default: '' },
  tone: { type: String, default: 'primary' },
  meta: { type: String, default: '' },
  clickable: { type: Boolean, default: false },
  active: { type: Boolean, default: false },
  flat: { type: Boolean, default: false },
  compact: { type: Boolean, default: false },
});

const emit = defineEmits(['click']);

// 仅当焦点位于卡片自身时响应 Enter/Space，防止误吞内部子控件按键
const handleKeydown = (e) => {
  if (!props.clickable || e.target !== e.currentTarget) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    emit('click', e);
  } else if (e.key === ' ') {
    e.preventDefault();
  }
};

const handleKeyup = (e) => {
  if (!props.clickable || e.target !== e.currentTarget) return;
  if (e.key === ' ') {
    e.preventDefault();
    emit('click', e);
  }
};

const resolvedTone = computed(() => normalizeTone(props.tone || 'primary'));
const iconWrapperClass = computed(() => getToneClasses(resolvedTone.value).iconSurface);
const blobClass = computed(() => getToneClasses(resolvedTone.value).blob);
</script>
