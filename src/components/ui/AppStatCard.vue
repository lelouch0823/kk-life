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
          ? 'cursor-pointer hover:-translate-y-1 hover:shadow-lg focus-visible:-translate-y-1 focus-visible:ring-2 focus-visible:ring-primary/30 focus-visible:shadow-lg focus:outline-none active:scale-[0.98]'
          : '',
      ]"
      @click="clickable && $emit('click')"
      @keydown="handleKeydown"
      @keyup="handleKeyup"
    >
      <!-- Background Blob (for glow mode) -->
      <div
        v-if="glow"
        aria-hidden="true"
        class="pointer-events-none absolute -top-6 -right-6 rounded-full p-12 opacity-20 blur-2xl transition-opacity group-hover:opacity-40"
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
              <AppIcon v-if="typeof icon === 'string'" :name="icon" class="size-full" />
              <component :is="icon" v-else class="size-full" />
            </div>
          </slot>
          <span class="min-w-0 truncate text-xs font-medium sm:text-sm" :class="labelClass">
            <slot name="label">{{ label }}</slot>
          </span>
        </div>

        <div
          class="min-w-0 truncate font-mono text-xl font-semibold text-(--text-main) tabular-nums transition-colors sm:text-2xl"
          :class="{ 'group-hover:text-(--color-primary-text)': clickable }"
        >
          <slot><RollingNumber :value="formattedValue" /></slot>
        </div>

        <!-- Trend/Footer -->
        <div v-if="$slots.footer || trend !== null" class="mt-2 flex items-center gap-1 text-xs">
          <template v-if="trend !== null">
            <span v-if="trend === 0" class="text-(--text-muted)">
              0%
            </span>
            <span
              v-else
              :class="trend > 0 ? 'text-(--color-success-text)' : 'text-(--color-danger-text)'"
            >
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
import AppIcon from '@/components/ui/AppIcon.vue';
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
  icon: { type: [String, Object, Function], default: null },
  glow: { type: Boolean, default: false },
  /** 默认关闭 3D 倾斜，保证仪表盘卡片稳态克制；需强交互反馈时可显式开启 */
  tilt: { type: Boolean, default: false },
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
