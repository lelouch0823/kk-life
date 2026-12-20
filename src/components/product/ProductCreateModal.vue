<template>
  <div v-if="embedded && modelValue" class="flex h-full flex-col">
    <div
      v-if="initializationError"
      role="alert"
      class="border-danger/20 bg-danger/5 text-danger mx-6 mt-6 rounded-xl border px-4 py-3 text-sm"
    >
      <div class="flex items-center justify-between gap-3">
        <span>{{ initializationError }}</span>
        <AppButton variant="secondary" :text="t('common.retry')" @click="$emit('retry-init')" />
      </div>
    </div>
    <div class="min-h-0 flex-1 overflow-y-auto p-6">
      <form :id="formId" class="space-y-8" @submit.prevent="handleSubmit">
        <div class="space-y-6">
          <ProductBasicInfoSection
            :form="form"
            :currency-options="CURRENCY_OPTIONS"
            @update-field="updateFormField"
          />

          <ProductOptionsBuilder
            :options="form.options"
            @add-option="addOption"
            @remove-option="removeOption"
            @rename-option="renameOption"
            @reorder-options="reorderOptions"
            @update-input="updateOptionInput"
            @update-value-color="updateOptionValueColor"
            @add-value="addOptionValue"
            @remove-value="removeOptionValue"
            @restore-value="restoreOptionValue"
            @batch-build="showVariantBatchBuilder = true"
            @generate-variants="generateVariants"
          />

          <div
            v-if="form.variants.length > 0"
            class="space-y-4 rounded-xl border border-(--border-color) bg-(--bg-muted)/50 p-4"
          >
            <div
              v-if="editMode && incompleteVariantCount > 0"
              role="alert"
              class="border-warning/30 bg-warning-bg/80 text-warning-text flex items-start gap-3 rounded-xl border px-4 py-3 text-sm"
            >
              <AppIcon name="exclamation-triangle" class="mt-0.5 size-4 shrink-0" />
              <span>{{ incompleteVariantsBannerMessage }}</span>
            </div>
            <div class="flex items-center justify-between">
              <h4 class="font-bold text-(--text-main)">
                {{ t('product.form.variants_title', 'Variants') }}
              </h4>
              <AppButton variant="link" @click="showVariantImageManager = true">
                {{ t('product.form.manage_variant_images', 'Manage Variant Images') }}
              </AppButton>
            </div>
            <ProductVariantTable
              v-model="form.variants"
              :currency-symbol="CURRENCY_SYMBOLS[form.currency] || '¥'"
              :inventory-readonly="editMode"
            />
          </div>

          <div>
            <ImageUploader
              v-model="imageObjects"
              :label="t('product.form.media')"
              :hint="t('product.form.media_help')"
              :upload-endpoint="API.MANAGE_UPLOAD"
              :check-hash-endpoint="API.CHECK_HASH"
              :max-files="10"
              context="product"
            />
          </div>
        </div>
      </form>
    </div>

    <div class="flex justify-end gap-3 border-t border-(--border-color) bg-(--bg-muted) px-6 py-4">
      <AppButton
        variant="secondary"
        :text="t('product.action.cancel')"
        :disabled="submitting"
        @click="requestClose"
      />
      <AppButton
        variant="primary"
        :text="
          submitting
            ? t('common.saving')
            : editMode
              ? t('product.action.save')
              : t('product.action.create')
        "
        :loading="submitting"
        :disabled="submitBlocked"
        @click="handleSubmit"
      />
    </div>
  </div>

  <template v-else>
    <Modal
      :model-value="modelValue"
      size="4xl"
      :closable="!submitting"
      :close-on-backdrop="!submitting"
      body-class="!p-0"
      @update:model-value="handleModalUpdate"
    >
      <template #header="{ titleId }">
        <div class="flex flex-1 items-center justify-between gap-4">
          <h3 :id="titleId" class="text-lg font-semibold text-(--text-main)">
            {{ editMode ? t('product.modal.edit_title') : t('product.modal.create_title') }}
          </h3>
          <AppButton
            variant="ghost"
            size="sm"
            class="!h-9 !w-9 !px-0"
            :aria-label="t('common.close')"
            @click="requestClose"
          >
            <AppIcon name="x-mark" class="size-5" />
          </AppButton>
        </div>
      </template>

      <div data-testid="product-create-modal" class="flex min-h-0 flex-col">
        <div class="relative max-h-[70dvh] overflow-y-auto p-6">
          <div
            v-if="initializationError"
            role="alert"
            class="border-danger/20 bg-danger/5 text-danger mb-4 rounded-xl border px-4 py-3 text-sm"
          >
            <div class="flex items-center justify-between gap-3">
              <span>{{ initializationError }}</span>
              <AppButton
                variant="secondary"
                :text="t('common.retry')"
                @click="$emit('retry-init')"
              />
            </div>
          </div>
          <form :id="formId" class="space-y-8" @submit.prevent="handleSubmit">
            <div class="space-y-6">
              <ProductBasicInfoSection
                :form="form"
                :currency-options="CURRENCY_OPTIONS"
                @update-field="updateFormField"
              />

              <ProductOptionsBuilder
                :options="form.options"
                @add-option="addOption"
                @remove-option="removeOption"
                @rename-option="renameOption"
                @reorder-options="reorderOptions"
                @update-input="updateOptionInput"
                @update-value-color="updateOptionValueColor"
                @add-value="addOptionValue"
                @remove-value="removeOptionValue"
                @restore-value="restoreOptionValue"
                @batch-build="showVariantBatchBuilder = true"
                @generate-variants="generateVariants"
              />

              <div
                v-if="form.variants.length > 0"
                class="space-y-4 rounded-xl border border-(--border-color) bg-(--bg-muted)/50 p-4"
              >
                <div
                  v-if="editMode && incompleteVariantCount > 0"
                  role="alert"
                  class="border-warning/30 bg-warning-bg/80 text-warning-text flex items-start gap-3 rounded-xl border px-4 py-3 text-sm"
                >
                  <AppIcon name="exclamation-triangle" class="mt-0.5 size-4 shrink-0" />
                  <span>{{ incompleteVariantsBannerMessage }}</span>
                </div>
                <div class="flex items-center justify-between">
                  <h4 class="font-bold text-(--text-main)">
                    {{ t('product.form.variants_title', 'Variants') }}
                  </h4>
                  <AppButton variant="link" @click="showVariantImageManager = true">
                    {{ t('product.form.manage_variant_images', 'Manage Variant Images') }}
                  </AppButton>
                </div>
                <ProductVariantTable
                  v-model="form.variants"
                  :currency-symbol="CURRENCY_SYMBOLS[form.currency] || '¥'"
                  :inventory-readonly="editMode"
                />
              </div>

              <div>
                <ImageUploader
                  v-model="imageObjects"
                  :label="t('product.form.media')"
                  :hint="t('product.form.media_help')"
                  :upload-endpoint="API.MANAGE_UPLOAD"
              :check-hash-endpoint="API.CHECK_HASH"
                  :max-files="10"
                  context="product"
                />
              </div>
            </div>
          </form>
        </div>
      </div>

      <template #footer>
        <AppButton
          variant="secondary"
          :text="t('product.action.cancel')"
          :disabled="submitting"
          @click="requestClose"
        />
        <AppButton
          variant="primary"
          data-testid="product-create-submit"
          :text="
            submitting
              ? t('common.saving')
              : editMode
                ? t('product.action.save')
                : t('product.action.create')
          "
          :loading="submitting"
          :disabled="submitBlocked"
          @click="handleSubmit"
        />
      </template>
    </Modal>

    <Modal
      :model-value="initializing"
      size="sm"
      :aria-label="t('product.workflow.loading_title', 'Loading complete product data')"
      :closable="false"
      :close-on-backdrop="false"
      body-class="!p-0"
    >
      <div class="p-5">
        <div class="flex items-start gap-3">
          <div
            class="bg-primary/10 text-primary mt-0.5 flex size-10 items-center justify-center rounded-full"
          >
            <AppIcon name="spinner" class="size-5 animate-spin" />
          </div>
          <div class="min-w-0">
            <p class="text-sm font-semibold text-(--text-main)">
              {{ t('product.workflow.loading_title', 'Loading complete product data') }}
            </p>
            <p class="mt-1 text-sm text-(--text-secondary)">
              {{
                t(
                  'product.workflow.loading_body',
                  'Syncing dimensions, variants, and inventory details.'
                )
              }}
            </p>
          </div>
        </div>
      </div>
    </Modal>
  </template>

  <!-- 根级挂载：保证嵌入式编辑模式（embedded）与独立弹窗模式共享脏数据退出确认 -->
  <ConfirmDialog
    v-model="confirmData.show"
    :title="confirmData.title"
    :message="confirmData.message"
    :type="confirmData.type"
    :loading="confirmData.loading"
    @confirm="handleConfirm"
  />

  <VariantImageManagerModal
    v-model="showVariantImageManager"
    :variants="form.variants"
    @update-images="handleUpdateVariantImages"
  />

  <VariantBatchBuilderModal
    v-model="showVariantBatchBuilder"
    :existing-variants="form.variants"
    @apply="handleBatchBuilderApply"
  />

  <DimensionArchiveModal
    :wizard="dimensionArchiveWizard"
    :format-variant-sample="formatVariantSample"
    @close="closeDimensionArchiveWizard"
    @confirm="confirmDimensionArchive"
    @update:mode="setDimensionArchiveMode"
    @update:step="setDimensionArchiveStep"
  />

  <ValueArchiveModal
    :wizard="valueArchiveWizard"
    :format-variant-sample="formatVariantSample"
    @close="closeValueArchiveWizard"
    @confirm="confirmValueArchive"
  />
</template>

<script setup>
import { computed, toRef, useId, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import { useProductForm } from '@/composables/useProductForm';
import ImageUploader from '@/components/common/ImageUploader.vue';
import VariantImageManagerModal from '@/components/product/VariantImageManagerModal.vue';
import VariantBatchBuilderModal from '@/components/product/VariantBatchBuilderModal.vue';
import ProductVariantTable from '@/components/product/ProductVariantTable.vue';
import ProductBasicInfoSection from '@/components/product/ProductBasicInfoSection.vue';
import ProductOptionsBuilder from '@/components/product/ProductOptionsBuilder.vue';
import DimensionArchiveModal from '@/components/product/DimensionArchiveModal.vue';
import ValueArchiveModal from '@/components/product/ValueArchiveModal.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import Modal from '@/components/ui/Modal.vue';
import { CURRENCY_OPTIONS, CURRENCY_SYMBOLS } from '@/constants/currency';
import { API } from '@/utils/constants';

const { t } = useI18n();
const formId = `product-form-${useId()}`;

const props = defineProps({
  modelValue: Boolean,
  editMode: Boolean,
  initialData: {
    type: Object,
    default: () => ({}),
  },
  embedded: {
    type: Boolean,
    default: false,
  },
  initializing: {
    type: Boolean,
    default: false,
  },
  initializationError: {
    type: String,
    default: '',
  },
});
const emit = defineEmits(['update:modelValue', 'success', 'retry-init']);

// 所有表单状态与逻辑由 composable 统一管理
const {
  form,
  imageObjects,
  submitting,
  showVariantImageManager,
  showVariantBatchBuilder,
  dimensionArchiveWizard,
  valueArchiveWizard,
  resetForm,
  fillFormFromData,
  updateFormField,
  addOption,
  removeOption,
  renameOption,
  reorderOptions,
  updateOptionInput,
  updateOptionValueColor,
  addOptionValue,
  removeOptionValue,
  restoreOptionValue,
  setDimensionArchiveMode,
  setDimensionArchiveStep,
  closeDimensionArchiveWizard,
  confirmDimensionArchive,
  closeValueArchiveWizard,
  confirmValueArchive,
  generateVariants,
  formatVariantSample,
  handleUpdateVariantImages,
  handleBatchBuilderApply,
  handleSubmit: submitForm,
  incompleteVariantCount,
  incompleteVariantsBannerMessage,
  formDirty,
} = useProductForm({
  editMode: toRef(props, 'editMode'),
  initialData: toRef(props, 'initialData'),
  modelValue: toRef(props, 'modelValue'),
  emit,
});

// 长表单脏数据关闭保护：Esc/backdrop/X/取消在有未保存修改时必须确认，
// 否则多变体商品的整表输入一键丢失
const { confirmData, askConfirm, handleConfirm } = useConfirmDialog();

const requestClose = (onConfirmedClose = null) => {
  if (submitting.value) return;
  const finishClose = () => {
    if (typeof onConfirmedClose === 'function') {
      onConfirmedClose();
      return;
    }
    emit('update:modelValue', false);
  };
  if (!formDirty.value) {
    finishClose();
    return;
  }
  askConfirm({
    title: t('common.discard'),
    message: t('common.unsavedChangesMessage', '当前表单有未保存的修改，关闭后将丢失。'),
    type: 'warning',
    onConfirm: finishClose,
  });
};

defineExpose({
  requestClose,
  formDirty,
  submitting,
});

const handleModalUpdate = (visible) => {
  if (visible) {
    emit('update:modelValue', true);
    return;
  }
  requestClose();
};

const submitBlocked = computed(
  () =>
    props.initializing ||
    !!props.initializationError ||
    (props.editMode && incompleteVariantCount.value > 0)
);

const handleSubmit = async () => {
  if (props.initializationError) return;
  await submitForm();
};

// 父组件唯一负责监听弹窗开/关并触发状态初始化
watch(
  [() => props.modelValue, () => props.initialData],
  ([isOpen]) => {
    if (isOpen) {
      if (props.editMode && props.initialData) {
        fillFormFromData(props.initialData);
      } else {
        resetForm();
      }
    }
  },
  { immediate: true }
);
</script>
