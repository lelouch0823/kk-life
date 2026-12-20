<template>
  <div
    data-action-bar
    class="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-(--border-color) bg-(--bg-card) px-4 py-3 shadow-card"
    :class="hasExplicitWidth ? '' : 'w-full'"
  >
    <div v-if="$slots.leading" class="flex min-w-0 flex-wrap items-center gap-2">
      <slot name="leading" />
    </div>
    <div class="flex min-w-0 flex-wrap items-center gap-2">
      <slot />
    </div>
  </div>
</template>

<script setup>
import { computed, useAttrs } from 'vue';

const attrs = useAttrs();

// 默认占满父容器全宽（确保置于 OverlayScaffold/Modal flex footer 中时 #leading 与主操作保持两端对齐），
// 若调用方显式传入 w-auto/w-fit 等宽度类（如顶栏内联操作组）则自动让位
const hasExplicitWidth = computed(() => {
  const raw = attrs.class;
  const text = Array.isArray(raw) ? raw.filter((v) => typeof v === 'string').join(' ') : String(raw || '');
  return /(?:^|\s)!?w-(?:auto|fit|min|max|\d|\[)/.test(text);
});
</script>
