<!--
  @deprecated 请直接使用 `@/components/ui/ConfirmDialog.vue`（传入 `type="danger"`、`show-input`、`:verify-text="..."`）。
  本组件现仅保留为面向存量调用方的薄委托壳层，彻底消除重复实现并统一补齐 aria-describedby 与焦点陷阱。
-->
<template>
  <ConfirmDialog
    :model-value="modelValue"
    type="danger"
    :title="title"
    :message="description"
    :confirm-text="displayConfirmText"
    :cancel-text="displayCancelText"
    :loading="loading"
    :show-input="true"
    :input-label="displayRequireTextLabel"
    :input-placeholder="requiredText"
    :verify-text="requiredText"
    @update:model-value="$emit('update:modelValue', $event)"
    @confirm="$emit('confirm')"
  >
    <template v-if="$slots.description" #default>
      <slot name="description" />
    </template>
  </ConfirmDialog>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';

const { t } = useI18n();

const props = defineProps({
  modelValue: Boolean,
  title: { type: String, required: true },
  description: { type: String, default: '' },
  requiredText: { type: String, required: true },
  requireTextLabel: { type: String, default: '' },
  confirmText: { type: String, default: '' },
  cancelText: { type: String, default: '' },
  loading: Boolean,
});

defineEmits(['update:modelValue', 'confirm']);

const displayRequireTextLabel = computed(
  () => props.requireTextLabel || t('common.requireTextLabel')
);
const displayConfirmText = computed(() => props.confirmText || t('common.confirm'));
const displayCancelText = computed(() => props.cancelText || t('common.cancel'));
</script>
