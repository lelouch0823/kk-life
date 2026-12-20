<template>
  <OverlayScaffold
    :model-value="modelValue"
    size="lg"
    placement="bottom-sheet"
    :title="customer?.name || t('customer.detail.title', '客户详情')"
    :description="customerSubtitle"
    body-class="flex min-h-[70dvh] flex-col overflow-hidden !p-0 sm:min-h-[36rem]"
    @update:model-value="handleModelValueUpdate"
    @close="close"
  >
    <CustomerDetailContent
      class="flex-1"
      :customer="customer"
      :hide-header="true"
      @close="close"
      @refresh="$emit('refresh')"
      @edit="(c) => $emit('edit', c)"
    />
  </OverlayScaffold>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import OverlayScaffold from '@/design-system/composed/OverlayScaffold.vue';
import CustomerDetailContent from './CustomerDetailContent.vue';

const { t } = useI18n();

const props = defineProps({
  modelValue: Boolean,
  customer: { type: Object, default: () => ({}) },
});

const emit = defineEmits(['update:modelValue', 'refresh', 'edit']);

const customerSubtitle = computed(() =>
  [props.customer?.company, props.customer?.phone].filter(Boolean).join(' · ')
);

const close = () => {
  emit('update:modelValue', false);
};

const handleModelValueUpdate = (nextValue) => {
  emit('update:modelValue', nextValue);
};
</script>
