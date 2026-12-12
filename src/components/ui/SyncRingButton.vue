<template>
  <button
    type="button"
    :disabled="disabled || syncing"
    :aria-label="ariaLabel || label"
    :aria-busy="syncing ? 'true' : 'false'"
    :title="title || ariaLabel || label"
    class="kk-sync-ring-btn relative inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full border transition-colors focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring,var(--color-primary)) focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
    :class="[sizeClass, stateClass]"
    @click="handleClick"
  >
    <span class="relative inline-flex size-5 shrink-0 items-center justify-center">
      <!-- 环形轨迹 + 旋转光弧 / 完成满环 -->
      <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        class="kk-sync-svg size-5"
        :class="{ 'is-syncing': syncing, 'is-synced': showSynced }"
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

      <!-- 中心图标：空闲为刷新箭 / 完成后切为对勾弹现 -->
      <AppIcon
        v-if="showSynced"
        name="check"
        class="kk-sync-check absolute size-3"
      />
      <AppIcon
        v-else
        name="arrow-path"
        class="absolute size-3"
        :class="{ 'kk-sync-inner-spin': syncing }"
      />
    </span>

    <span v-if="label" :class="labelClass">
      {{ showSynced && syncedLabel ? syncedLabel : label }}
    </span>
  </button>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  syncing: { type: Boolean, default: false },
  disabled: { type: Boolean, default: false },
  label: { type: String, default: '' },
  syncedLabel: { type: String, default: '' },
  ariaLabel: { type: String, default: '' },
  title: { type: String, default: '' },
  size: { type: String, default: 'md' }, // 'sm' | 'md'
  variant: { type: String, default: 'surface' }, // 'ghost' | 'surface'
  hideLabelOnMobile: { type: Boolean, default: false },
});

const emit = defineEmits(['click']);

const showSynced = ref(false);
let syncedTimer = null;

watch(
  () => props.syncing,
  (next, prev) => {
    if (prev === true && next === false) {
      showSynced.value = true;
      clearTimeout(syncedTimer);
      syncedTimer = setTimeout(() => {
        showSynced.value = false;
      }, 1500);
    } else if (next === true) {
      showSynced.value = false;
      clearTimeout(syncedTimer);
    }
  }
);

onBeforeUnmount(() => {
  clearTimeout(syncedTimer);
});

const handleClick = (event) => {
  if (props.disabled || props.syncing) return;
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

.kk-sync-svg.is-synced .kk-sync-arc {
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
