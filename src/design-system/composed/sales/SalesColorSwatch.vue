<template>
  <button
    v-if="interactive"
    type="button"
    :aria-pressed="active"
    :aria-label="label"
    class="group flex flex-col items-center gap-1.5 rounded-lg p-1 focus-visible:ring-2 focus-visible:ring-(--color-primary)/30 focus:outline-none"
    @click="$emit('click', label)"
  >
    <span
      class="flex size-9 items-center justify-center rounded-full border transition-all duration-150"
      :class="
        active
          ? 'border-(--color-primary) ring-2 ring-(--color-primary) ring-offset-2 ring-offset-(--bg-page)'
          : 'border-(--border-color) group-hover:border-(--border-hover)'
      "
    >
      <span
        class="size-7 rounded-full border"
        :class="swatch.lightBorder ? 'border-(--border-color)' : 'border-transparent'"
        :style="{ backgroundColor: swatch.backgroundColor }"
      />
    </span>
    <span
      class="max-w-14 truncate text-[11px]"
      :class="active ? 'font-semibold text-(--text-main)' : 'text-(--text-secondary)'"
    >
      {{ label }}
    </span>
  </button>

  <span
    v-else
    :title="label"
    class="inline-block rounded-full border"
    :class="[
      size === 'sm' ? 'size-2.5' : 'size-3.5',
      swatch.lightBorder ? 'border-(--border-strong)' : 'border-(--border-color)',
    ]"
    :style="{ backgroundColor: swatch.backgroundColor }"
  />
</template>

<script setup>
import { computed } from 'vue';
import { resolveSwatchStyle } from '@/utils/sales-editorial';

const props = defineProps({
  label: { type: String, required: true },
  active: { type: Boolean, default: false },
  interactive: { type: Boolean, default: false },
  size: { type: String, default: 'sm' },
});

defineEmits(['click']);

const swatch = computed(() => resolveSwatchStyle(props.label));
</script>
