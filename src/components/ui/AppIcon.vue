<template>
  <svg
    xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true"
    :viewBox="iconDef.viewBox"
    :fill="iconDef.fill"
    :stroke="iconDef.stroke"
    :stroke-width="strokeWidth || iconDef.strokeWidth"
    :class="['shrink-0', className]"
  >
    <template v-for="(node, index) in iconNodes" :key="index">
      <path v-if="node.tag === 'path'" v-bind="node.attrs" />
      <circle v-else-if="node.tag === 'circle'" v-bind="node.attrs" />
      <rect v-else-if="node.tag === 'rect'" v-bind="node.attrs" />
    </template>
  </svg>
</template>

<script setup>
import { computed } from 'vue';
import { resolveIconDef, resolveIconNodes } from '@/components/ui/icon-registry';

const props = defineProps({
  name: { type: String, required: true },
  class: { type: [String, Array, Object], default: 'size-5' },
  strokeWidth: { type: [String, Number], default: null },
});

const iconDef = computed(() => resolveIconDef(props.name));
const iconNodes = computed(() => resolveIconNodes(iconDef.value));
const className = computed(() => props.class);
</script>
