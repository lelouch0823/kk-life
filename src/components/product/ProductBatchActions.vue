<template>
  <FloatingSelectionBar :visible="selectedCount > 0">
    <template #summary>
      <span class="text-primary text-sm font-medium whitespace-nowrap">
        {{ t('product.batch.selected', { count: selectedCount }) }}
      </span>
      <AppButton variant="link" size="sm" @click="$emit('cancel')">
        {{ t('product.batch.deselectAll') }}
      </AppButton>
    </template>

    <!-- 批量上架 -->
    <AppButton
      variant="outline"
      size="sm"
      :disabled="processing"
      class="border-success/30 bg-success/10 text-success hover:border-success/40 hover:bg-success/15 hover:text-success shadow-sm"
      data-testid="product-batch-activate"
      @click="$emit('activate')"
    >
      <template #icon-left>
        <AppIcon name="arrow-up-circle" class="size-4" />
      </template>
      {{ t('product.batch.activate') }}
    </AppButton>

    <!-- 批量下架 -->
    <AppButton
      variant="outline"
      size="sm"
      :disabled="processing"
      class="border-warning/30 bg-warning/10 text-warning hover:border-warning/40 hover:bg-warning/15 hover:text-warning shadow-sm"
      data-testid="product-batch-deactivate"
      @click="$emit('deactivate')"
    >
      <template #icon-left>
        <AppIcon name="arrow-down-circle" class="size-4" />
      </template>
      {{ t('product.batch.deactivate') }}
    </AppButton>

    <!-- 批量修改分类 -->
    <AppButton
      variant="outline"
      size="sm"
      :disabled="processing"
      class="shadow-sm"
      data-testid="product-batch-category"
      @click="$emit('change-category')"
    >
      <template #icon-left>
        <AppIcon name="tag" class="size-4" />
      </template>
      {{ t('product.batch.changeCategory') }}
    </AppButton>

    <div class="h-5 w-px bg-(--border-color)" />

    <!-- 批量导出 -->
    <AppButton
      variant="ghost"
      size="sm"
      :disabled="processing"
      data-testid="product-batch-export"
      @click="$emit('export')"
    >
      <template #icon-left>
        <AppIcon name="document-arrow-down" class="size-4" />
      </template>
      {{ t('product.batch.exportSelected') }}
    </AppButton>
  </FloatingSelectionBar>
</template>

<script setup>
import { useI18n } from '@/composables/useI18n';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import FloatingSelectionBar from '@/design-system/composed/FloatingSelectionBar.vue';

defineProps({
  selectedCount: {
    type: Number,
    default: 0,
  },
  processing: {
    type: Boolean,
    default: false,
  },
});

defineEmits(['cancel', 'activate', 'deactivate', 'change-category', 'export']);

const { t } = useI18n();
</script>
