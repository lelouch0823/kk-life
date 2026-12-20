<template>
  <Modal
    :model-value="modelValue"
    size="2xl"
    :closable="false"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <template #header="{ titleId }">
      <div class="flex items-center justify-between gap-3">
        <h3 :id="titleId" class="text-lg font-semibold text-(--text-main)">
          {{ t('product.variantBatchBuilder.title') }}
        </h3>
        <AppButton
          variant="ghost"
          size="sm"
          class="h-9 w-9 px-0"
          :aria-label="t('common.close')"
          @click="$emit('update:modelValue', false)"
        >
          <AppIcon name="x-mark" class="size-5" />
        </AppButton>
      </div>
    </template>

    <div class="space-y-5">
      <div class="space-y-3">
        <AppInput
          v-model="colorsInput"
          data-testid="input-colors"
          :label="t('product.variantBatchBuilder.colors')"
          type="text"
          :placeholder="t('product.variantBatchBuilder.colorsPlaceholder')"
        />

        <AppInput
          v-model="materialsInput"
          data-testid="input-materials"
          :label="t('product.variantBatchBuilder.materials')"
          type="text"
          :placeholder="t('product.variantBatchBuilder.materialsPlaceholder')"
        />

        <AppInput
          v-model="sizesInput"
          data-testid="input-sizes"
          :label="t('product.variantBatchBuilder.sizes')"
          type="text"
          :placeholder="t('product.variantBatchBuilder.sizesPlaceholder')"
        />
      </div>

      <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <AppInput
          v-model="defaults.price"
          data-testid="default-price"
          :label="t('product.variantBatchBuilder.price')"
          type="number"
          numeric
          min="0"
          step="0.01"
          :placeholder="t('product.variantBatchBuilder.price')"
        />
        <AppInput
          v-model="defaults.cost_price"
          data-testid="default-cost"
          :label="t('product.variantBatchBuilder.cost')"
          type="number"
          numeric
          min="0"
          step="0.01"
          :placeholder="t('product.variantBatchBuilder.cost')"
        />
        <AppInput
          v-model="defaults.stock_quantity"
          data-testid="default-stock"
          :label="t('product.variantBatchBuilder.stock')"
          type="number"
          numeric
          min="0"
          step="1"
          :placeholder="t('product.variantBatchBuilder.stock')"
        />
        <div class="flex flex-col gap-1 text-sm font-medium text-(--text-secondary)">
          <span>{{ t('product.variantBatchBuilder.status') }}</span>
          <Select
            :model-value="defaults.status"
            :options="statusOptions"
            :placeholder="t('product.variantBatchBuilder.status')"
            data-testid="default-status-select"
            @update:model-value="defaults.status = $event"
          />
        </div>
      </div>

      <p
        v-if="validationError"
        role="alert"
        class="rounded-lg border border-(--border-danger) bg-(--color-danger-bg) px-3 py-2 text-xs text-(--color-danger-text)"
      >
        {{ validationError }}
      </p>
    </div>

    <template #footer>
      <AppButton variant="secondary" @click="$emit('update:modelValue', false)">{{
        t('common.cancel')
      }}</AppButton>
      <AppButton data-testid="apply-btn" @click="handleApply">{{
        t('product.variantBatchBuilder.apply')
      }}</AppButton>
    </template>
  </Modal>
</template>

<script setup>
import { computed, reactive, ref, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { MAX_GENERATED_VARIANTS } from '@/composables/product-form/variants';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import Modal from '@/components/ui/Modal.vue';
import Select from '@/components/ui/Select.vue';

const { t } = useI18n();

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  existingVariants: { type: Array, default: () => [] },
});
const emit = defineEmits(['update:modelValue', 'apply']);

const colorsInput = ref('');
const materialsInput = ref('');
const sizesInput = ref('');
const validationError = ref('');
const defaults = reactive({
  price: 0,
  cost_price: 0,
  stock_quantity: 0,
  alert_threshold: 10,
  status: 'active',
});

const resetDraft = () => {
  colorsInput.value = '';
  materialsInput.value = '';
  sizesInput.value = '';
  validationError.value = '';
  defaults.price = 0;
  defaults.cost_price = 0;
  defaults.stock_quantity = 0;
  defaults.alert_threshold = 10;
  defaults.status = 'active';
};

watch(
  () => props.modelValue,
  (open) => {
    if (!open) {
      resetDraft();
    } else {
      validationError.value = '';
    }
  }
);

// 复用全局商品状态词汇表（product.filters.status.*），保证各处一致
const statusOptions = computed(() => [
  { value: 'active', label: t('product.filters.status.active') },
  { value: 'archived', label: t('product.filters.status.archived') },
]);

const parseValues = (raw) => {
  const parts = String(raw || '')
    .split(/[,，、]/)
    .map((value) => value.trim())
    .filter(Boolean);
  return [...new Set(parts)];
};

const variantKey = (optionsValues = {}) =>
  JSON.stringify(
    Object.keys(optionsValues)
      .sort()
      .reduce((acc, key) => {
        acc[key] = optionsValues[key];
        return acc;
      }, {})
  );

function handleApply() {
  validationError.value = '';
  const colors = parseValues(colorsInput.value);
  const materials = parseValues(materialsInput.value);
  const sizes = parseValues(sizesInput.value);
  if (colors.length === 0) {
    validationError.value = t(
      'product.variantBatchBuilder.colorsRequired',
      '请至少填写一个颜色值（支持中英文逗号分隔）'
    );
    return;
  }

  const priceNum = defaults.price === '' || defaults.price == null ? 0 : Number(defaults.price);
  const costNum = defaults.cost_price === '' || defaults.cost_price == null ? 0 : Number(defaults.cost_price);
  const stockNum = defaults.stock_quantity === '' || defaults.stock_quantity == null ? 0 : Number(defaults.stock_quantity);
  if (
    !Number.isFinite(priceNum) || priceNum < 0 ||
    !Number.isFinite(costNum) || costNum < 0 ||
    !Number.isFinite(stockNum) || stockNum < 0 || !Number.isInteger(stockNum)
  ) {
    validationError.value = t(
      'product.variantBatchBuilder.invalidDefaults',
      '默认价格/成本须为非负数字，默认库存须为非负整数'
    );
    return;
  }

  // 维度名会写入商品数据（导出/打印可见），必须跟随当前语言，
  // 否则英文用户会永久看到中文维度名
  const dimensions = [
    { name: t('ai.actionPreview.color'), values: colors },
    ...(materials.length > 0 ? [{ name: t('ai.actionPreview.material'), values: materials }] : []),
    ...(sizes.length > 0 ? [{ name: t('ai.actionPreview.size'), values: sizes }] : []),
  ];

  const totalCombinations = dimensions.reduce((acc, dim) => acc * dim.values.length, 1);
  if (totalCombinations > MAX_GENERATED_VARIANTS) {
    validationError.value = t(
      'product.form.variants_limit_exceeded',
      '规格组合超出上限（{count} / {max}），请减少规格值数量',
      { count: totalCombinations, max: MAX_GENERATED_VARIANTS }
    );
    return;
  }

  let matrix = [{}];
  for (const dimension of dimensions) {
    matrix = matrix.flatMap((entry) =>
      dimension.values.map((value) => ({ ...entry, [dimension.name]: value }))
    );
  }

  const existingKeys = new Set(
    (props.existingVariants || []).map((variant) => variantKey(variant.options_values || {}))
  );
  const variants = matrix
    .filter((optionsValues) => !existingKeys.has(variantKey(optionsValues)))
    .map((optionsValues) => ({
      sku: '',
      barcode: '',
      supplier_sku: '',
      options_values: optionsValues,
      price: priceNum,
      cost_price: costNum,
      stock_quantity: stockNum,
      alert_threshold: Number.isFinite(Number(defaults.alert_threshold))
        ? Number(defaults.alert_threshold)
        : 10,
      status: defaults.status || 'active',
    }));

  if ((props.existingVariants?.length || 0) + variants.length > MAX_GENERATED_VARIANTS) {
    validationError.value = t(
      'product.form.variants_limit_exceeded',
      '规格组合超出上限（{count} / {max}），请减少规格值数量',
      { count: (props.existingVariants?.length || 0) + variants.length, max: MAX_GENERATED_VARIANTS }
    );
    return;
  }

  emit('apply', { options: dimensions, variants });
  emit('update:modelValue', false);
}
</script>
