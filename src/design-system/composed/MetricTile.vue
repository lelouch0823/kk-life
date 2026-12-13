<template>
  <div
    class="group relative overflow-hidden rounded-2xl border border-(--border-color) bg-(--bg-card) p-4 backdrop-blur-xl transition-all duration-300 sm:p-5"
    :data-tone="resolvedTone"
    :role="clickable ? 'button' : undefined"
    :tabindex="clickable ? 0 : undefined"
    :class="[
      clickable ? 'cursor-pointer focus-visible:ring-2 focus-visible:ring-primary/30' : '',
      active ? 'ring-primary/20 ring-2' : '',
      flat ? 'shadow-none' : 'shadow-card hover:-translate-y-0.5 hover:shadow-md',
    ]"
    @click="clickable && $emit('click')"
    @keydown="handleKeydown"
  >
    <div class="relative z-10 flex items-start justify-between gap-2.5 sm:gap-3">
      <div class="min-w-0 flex-1">
        <h3 class="truncate text-xs font-medium text-(--text-secondary) sm:text-sm" :title="label">
          {{ label }}
        </h3>
        <div
          class="mt-1.5 min-w-0 truncate text-xl font-semibold tracking-tight text-(--text-main) font-mono tabular-nums sm:mt-2 sm:text-2xl lg:text-[26px]"
        >
          <slot name="value"><RollingNumber :value="value" /></slot>
        </div>
      </div>
      <div
        class="flex size-8 shrink-0 items-center justify-center rounded-xl transition-colors sm:size-10"
        :class="iconWrapperClass"
      >
        <AppIcon
          v-if="icon"
          :name="icon"
          class="size-4 transition-transform duration-300 group-hover:scale-110 sm:size-5"
        />
      </div>
    </div>
    <div
      v-if="$slots.meta || meta"
      class="relative z-10 mt-2 flex items-center gap-2 text-xs font-medium text-(--text-secondary)"
    >
      <slot name="meta"><RollingNumber :value="meta" /></slot>
    </div>
    <div
      class="absolute -top-4 -right-4 z-0 size-20 rounded-full opacity-0 blur-2xl transition-opacity duration-300 group-hover:opacity-40"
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
});

const emit = defineEmits(['click']);

// 可点击指标卡对键盘用户可用：Enter/Space 触发与点击一致的行为（对齐 AppCard）
const handleKeydown = (e) => {
  if (!props.clickable) return;
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    emit('click', e);
  }
};

const resolvedTone = computed(() => normalizeTone(props.tone || 'primary'));
const iconWrapperClass = computed(() => getToneClasses(resolvedTone.value).iconSurface);
const blobClass = computed(() => getToneClasses(resolvedTone.value).blob);
</script>
