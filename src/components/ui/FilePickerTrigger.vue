<template>
  <input
    ref="inputRef"
    type="file"
    class="sr-only"
    tabindex="-1"
    aria-hidden="true"
    :accept="accept"
    :capture="effectiveCapture"
    @change="handleChange"
  />
</template>

<script setup>
import { nextTick, ref } from 'vue';

const props = defineProps({
  accept: {
    type: String,
    default: 'image/jpeg,image/png,image/webp',
  },
  capture: {
    type: String,
    default: undefined,
  },
});

const emit = defineEmits(['select']);

const inputRef = ref(null);
const effectiveCapture = ref(props.capture);

const open = async (options = {}) => {
  effectiveCapture.value = options.capture !== undefined ? options.capture : props.capture;
  await nextTick();
  if (inputRef.value) {
    inputRef.value.value = '';
    inputRef.value.click();
  }
};

const handleChange = (event) => {
  const file = event?.target?.files?.[0] || null;
  if (file) {
    emit('select', file);
  }
  if (inputRef.value) {
    inputRef.value.value = '';
  }
};

defineExpose({ open });
</script>
