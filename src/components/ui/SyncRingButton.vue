<template>
  <button
    type="button"
    :disabled="disabled || isSyncing"
    :aria-label="ariaLabel || label"
    :aria-busy="isSyncing ? 'true' : 'false'"
    :title="title || ariaLabel || label"
    class="kk-sync-ring-btn relative inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full border transition-colors focus-visible:ring-2 focus-visible:ring-(--color-focus-ring) focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
    :class="[sizeClass, stateClass]"
    @click="handleClick"
  >
    <span class="relative inline-flex size-5 shrink-0 items-center justify-center">
      <!-- 环形轨迹 + 旋转光弧 / 完成满环 -->
      <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        class="kk-sync-svg size-5"
        :class="{ 'is-syncing': isSyncing, 'is-synced': showSynced, 'is-error': isErrorState }"
      >
        <circle
          cx="12"
          cy="12"
          r="9"
          fill="none"
          stroke="currentColor"
          stroke-opacity="0.18"
          stroke-width="2"
        />
        <circle
          cx="12"
          cy="12"
          r="9"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          class="kk-sync-arc"
        />
      </svg>

      <!-- 中心图标：失败叹号 / 成功对勾 / 空闲与同步刷新箭 -->
      <AppIcon v-if="isErrorState" name="exclamation-circle" class="absolute size-3.5" />
      <AppIcon v-else-if="showSynced" name="check" class="kk-sync-check absolute size-3" />
      <AppIcon
        v-else
        name="arrow-path"
        class="absolute size-3"
        :class="{ 'kk-sync-inner-spin': isSyncing }"
      />
    </span>

    <span v-if="label" :class="labelClass">
      {{ isErrorState && errorLabel ? errorLabel : showSynced && syncedLabel ? syncedLabel : label }}
    </span>
  </button>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  syncing: { type: Boolean, default: false },
  /** 显式错误态（为 true 时禁止在同步结束时误闪绿色成功态） */
  hasError: { type: Boolean, default: false },
  /** 显式状态机覆盖：'idle' | 'syncing' | 'success' | 'error' */
  status: {
    type: String,
    default: '',
    validator: (v) => ['', 'idle', 'syncing', 'success', 'error'].includes(v),
  },
  disabled: { type: Boolean, default: false },
  label: { type: String, default: '' },
  syncedLabel: { type: String, default: '' },
  errorLabel: { type: String, default: '' },
  ariaLabel: { type: String, default: '' },
  title: { type: String, default: '' },
  size: { type: String, default: 'md' }, // 'sm' | 'md'
  variant: { type: String, default: 'surface' }, // 'ghost' | 'surface'
  hideLabelOnMobile: { type: Boolean, default: false },
});

const emit = defineEmits(['click']);

const isSyncing = computed(() => props.status === 'syncing' || props.syncing);
const isErrorState = computed(() => props.status === 'error' || (props.hasError && !isSyncing.value));

const showSynced = ref(false);
let syncedTimer = null;

watch(
  [isSyncing, () => props.status, () => props.hasError],
  ([nextSyncing, nextStatus, nextHasError], [prevSyncing]) => {
    if (nextStatus === 'error' || nextHasError) {
      showSynced.value = false;
      clearTimeout(syncedTimer);
      return;
    }
    if (nextStatus === 'success') {
      showSynced.value = true;
      clearTimeout(syncedTimer);
      syncedTimer = setTimeout(() => {
        showSynced.value = false;
      }, 1500);
      return;
    }
    if (prevSyncing === true && nextSyncing === false) {
      showSynced.value = true;
      clearTimeout(syncedTimer);
      syncedTimer = setTimeout(() => {
        showSynced.value = false;
      }, 1500);
    } else if (nextSyncing === true) {
      showSynced.value = false;
      clearTimeout(syncedTimer);
    }
  }
);

onBeforeUnmount(() => {
  clearTimeout(syncedTimer);
});

const handleClick = (event) => {
  if (props.disabled || isSyncing.value) return;
  emit('click', event);
};

const sizeClass = computed(() => {
  if (!props.label) {
    return props.size === 'sm' ? 'size-9 min-h-9 min-w-9 p-0' : 'size-11 min-h-11 min-w-11 p-0';
  }
  return props.size === 'sm'
    ? 'min-h-9 px-3 text-xs font-medium'
    : 'min-h-11 px-3.5 text-xs font-medium';
});

const labelClass = computed(() =>
  props.hideLabelOnMobile ? 'hidden whitespace-nowrap sm:inline' : 'whitespace-nowrap'
);

const stateClass = computed(() => {
  if (isErrorState.value) {
    return 'border-(--border-danger) bg-(--color-danger-bg) text-(--color-danger-text)';
  }
  if (showSynced.value) {
    return 'border-(--border-success) bg-(--color-success-bg) text-(--color-success-text)';
  }
  if (props.variant === 'ghost') {
    return 'border-transparent bg-transparent text-(--text-secondary) hover:bg-(--bg-hover) hover:text-(--text-main)';
  }
  return 'border-(--border-color) bg-(--bg-card) text-(--text-main) hover:border-(--border-hover) hover:bg-(--bg-hover)';
});
</script>

<style scoped>
.kk-sync-ring-btn {
  transition:
    transform 180ms var(--ease-spring-snappy, cubic-bezier(0.34, 1.48, 0.64, 1)),
    background-color 220ms ease,
    border-color 220ms ease,
    color 220ms ease;
}

.kk-sync-ring-btn:active:not(:disabled) {
  transform: scale(0.95);
}

.kk-sync-arc {
  stroke-dasharray: 56.55;
  stroke-dashoffset: 46;
  transform-origin: center;
  transform: rotate(-90deg);
  transition: stroke-dashoffset 420ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
}

.kk-sync-svg.is-syncing {
  animation: kk-sync-spin 1.15s linear infinite;
}

.kk-sync-svg.is-syncing .kk-sync-arc {
  stroke-dashoffset: 24;
}

.kk-sync-svg.is-synced .kk-sync-arc,
.kk-sync-svg.is-error .kk-sync-arc {
  stroke-dashoffset: 0;
}

.kk-sync-inner-spin {
  animation: kk-sync-spin 1.2s linear infinite reverse;
}

.kk-sync-check {
  animation: kk-heart-pop 380ms var(--ease-spring-bouncy, cubic-bezier(0.34, 1.6, 0.64, 1));
}

@media (prefers-reduced-motion: reduce) {
  .kk-sync-svg.is-syncing,
  .kk-sync-inner-spin,
  .kk-sync-check {
    animation: none !important;
  }
}
</style>
