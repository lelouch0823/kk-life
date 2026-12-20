<template>
  <Modal
    :model-value="modelValue"
    size="lg"
    :aria-label="customer?.name || t('customer.detail.title', '客户详情')"
    body-class="!p-0"
    @update:model-value="handleModelValueUpdate"
    @close="close"
  >
    <CustomerDetailContent
      class="min-h-[70dvh] sm:min-h-[36rem]"
      :customer="customer"
      @close="close"
      @refresh="$emit('refresh')"
      @edit="(c) => $emit('edit', c)"
    />
  </Modal>
</template>

<script setup>
import { useI18n } from '@/composables/useI18n';
import Modal from '@/components/ui/Modal.vue';
import CustomerDetailContent from './CustomerDetailContent.vue';

const { t } = useI18n();

defineProps({
  modelValue: Boolean,
  customer: { type: Object, default: () => ({}) },
});

const emit = defineEmits(['update:modelValue', 'refresh', 'edit']);

const close = () => {
  emit('update:modelValue', false);
};

const handleModelValueUpdate = (nextValue) => {
  emit('update:modelValue', nextValue);
};
</script>
