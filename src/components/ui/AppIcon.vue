<template>
  <svg
    xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true"
    :viewBox="iconDef.viewBox"
    :fill="iconDef.fill"
    :stroke="iconDef.stroke"
    :stroke-width="strokeWidth || iconDef.strokeWidth"
    :class="['shrink-0', className]"
    v-html="iconDef.path"
  />
</template>

<script setup>
import { computed } from 'vue';
import { resolveIconDef } from '@/components/ui/icon-registry';

const props = defineProps({
  name: { type: String, required: true },
  class: { type: [String, Array, Object], default: 'size-5' },
  strokeWidth: { type: [String, Number], default: null },
});

const iconDef = computed(() => resolveIconDef(props.name));
const className = computed(() => props.class);
</script>
