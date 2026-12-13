<template>
  <TiltSurface
    :active="tilt && !loading"
    :max-tilt="3.5"
    :data-tone="resolvedTone"
    class="rounded-2xl"
  >
    <div
      class="group relative h-full overflow-hidden rounded-2xl border p-4 shadow-card transition-all duration-200"
      :role="clickable ? 'button' : undefined"
      :tabindex="clickable ? 0 : undefined"
      :class="[
        variantClass,
        clickable
          ? 'cursor-pointer hover:-translate-y-1 hover:shadow-lg focus-visible:-translate-y-1 focus-visible:shadow-lg active:scale-[0.98]'
          : 'hover:-translate-y-0.5 hover:shadow-md',
        glow ? 'backdrop-blur-md' : '',
      ]"
      @click="clickable && $emit('click')"
      @keydown="handleKeydown"
    >
    <!-- Background Blob (for glow mode) -->
    <div
      v-if="glow"
      class="absolute -top-6 -right-6 rounded-full p-12 opacity-20 blur-2xl transition-transform group-hover:opacity-40"
      :class="blobClass"
    ></div>
    <template v-if="loading">
      <div class="animate-pulse">
        <div class="mb-2 h-4 w-16 rounded bg-(--border-color)" />
        <div class="h-8 w-24 rounded bg-(--border-color)" />
      </div>
    </template>

    <!-- Content -->
    <template v-else>
      <div class="mb-1 flex min-w-0 items-center gap-2">
        <!-- Icon Slot -->
        <slot name="icon">
          <div v-if="icon" class="size-5 shrink-0 sm:size-6" :class="labelClass">
            <component :is="icon" class="size-full" />
          </div>
        </slot>
        <span class="min-w-0 truncate text-xs font-medium sm:text-sm" :class="labelClass">
          <slot name="label">{{ label }}</slot>
        </span>
      </div>

      <div
        class="group-hover:text-primary min-w-0 truncate text-xl font-semibold text-(--text-main) font-mono tabular-nums transition-colors sm:text-2xl"
      >
        <slot><RollingNumber :value="formattedValue" /></slot>
      </div>

      <!-- Trend/Footer -->
      <div v-if="$slots.footer || trend !== null" class="mt-2 flex items-center gap-1 text-xs">
        <template v-if="trend !== null">
          <span :class="trend > 0 ? 'text-success' : 'text-danger'">
            {{ trend > 0 ? '↑' : '↓' }}
            <RollingNumber :value="`${Math.abs(trend)}%`" />
          </span>
          <span class="text-(--text-secondary)">{{ t('dashboard.vsLastPeriod') }}</span>
        </template>
        <slot name="footer" />
      </div>
    </template>
    </div>
  </TiltSurface>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { getToneClasses, normalizeTone } from '@/design-system/toneContract';
import { formatAmount } from '@/utils/formatters';
import RollingNumber from '@/components/ui/RollingNumber.vue';
import TiltSurface from '@/components/ui/TiltSurface.vue';

const { t } = useI18n();

const props = defineProps({
  label: { type: String, default: '' },
  value: { type: [String, Number], default: '' },
  variant: { type: String, default: 'neutral' },
  clickable: { type: Boolean, default: false },
  loading: { type: Boolean, default: false },
  trend: { type: Number, default: null }, // percentage change
  icon: { type: [Object, Function], default: null },
  glow: { type: Boolean, default: false },
  tilt: { type: Boolean, default: true },
});

const emit = defineEmits(['click']);

// 可点击统计卡对键盘用户可用：Enter/Space 触发与点击一致的行为（对齐 AppCard）
const handleKeydown = (e) => {
  if (!props.clickable) return;
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    emit('click', e);
  }
};

const resolvedTone = computed(() => normalizeTone(props.variant || 'neutral'));

const formattedValue = computed(() => {
  if (typeof props.value === 'number') {
    return formatAmount(props.value);
  }
  return props.value;
});

const variantClass = computed(() => {
  return getToneClasses(resolvedTone.value).surface;
});

const blobClass = computed(() => {
  return getToneClasses(resolvedTone.value).blob;
});

const labelClass = computed(() => {
  return getToneClasses(resolvedTone.value).accentText;
});
</script>
