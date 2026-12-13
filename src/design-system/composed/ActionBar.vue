<template>
  <div
    data-action-bar
    class="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-(--border-color) bg-(--bg-card) px-4 py-3 shadow-card"
  >
    <div v-if="$slots.leading" class="flex min-w-0 flex-wrap items-center gap-2">
      <slot name="leading" />
    </div>
    <div class="flex min-w-0 flex-wrap items-center gap-2">
      <slot />
    </div>
  </div>
</template>
