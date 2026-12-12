<template>
  <Modal
    :model-value="modelValue"
    placement="bottom-sheet"
    size="md"
    :title="t('product.categoryTree.manageTitle')"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <p class="mb-3 text-xs text-(--text-secondary)">
      {{ t('product.categoryTree.manageDesc') }}
    </p>

    <div class="rounded-xl border border-(--border-color)/80 bg-(--bg-muted)/30 p-3">
      <CategoryTree
        :nodes="nodes"
        :selected-id="selectedId"
        :total-product-count="totalProductCount"
        @select="handleSelect"
        @add="$emit('add')"
        @edit="$emit('edit', $event)"
        @add-child="$emit('add-child', $event)"
        @delete="$emit('delete', $event)"
      />
    </div>

    <template #footer>
      <AppButton
        type="button"
        variant="secondary"
        size="sm"
        class="!rounded-full !px-5"
        @click="$emit('update:modelValue', false)"
      >
        {{ t('common.close') }}
      </AppButton>
    </template>
  </Modal>
</template>

<script setup>
import { useI18n } from '@/composables/useI18n';
import Modal from '@/components/ui/Modal.vue';
import AppButton from '@/components/ui/AppButton.vue';
import CategoryTree from '@/components/CategoryTree.vue';

defineProps({
  modelValue: { type: Boolean, default: false },
  nodes: { type: Array, default: () => [] },
  selectedId: { type: String, default: null },
  totalProductCount: { type: Number, default: 0 },
});

const emit = defineEmits(['update:modelValue', 'select', 'add', 'edit', 'add-child', 'delete']);
const { t } = useI18n();

const handleSelect = (categoryId) => {
  emit('select', categoryId);
  emit('update:modelValue', false);
};
</script>
