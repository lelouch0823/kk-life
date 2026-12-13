<template>
  <div class="grid min-w-0 gap-3 sm:gap-4" :class="columnsClass">
    <slot />
  </div>
</template>

<script setup>
import { computed } from 'vue';

const props = defineProps({
  columns: {
    type: Number,
    default: 4,
  },
});

const columnsClass = computed(() => {
  const map = {
    2: 'grid-cols-1 sm:grid-cols-2',
    3: 'grid-cols-1 sm:grid-cols-3',
    4: 'grid-cols-2 xl:grid-cols-4',
    5: 'grid-cols-2 md:grid-cols-3 xl:grid-cols-5',
    6: 'grid-cols-2 sm:grid-cols-3 2xl:grid-cols-6',
  };
  return map[props.columns] || map[4];
});
</script>
