<template>
  <!-- 基础信息区域：名称、描述、品牌、系列、货币、分类、SPU、Slug -->
  <div class="space-y-6">
    <!-- 名称 + 描述 -->
    <div class="space-y-4">
      <AppInput
        :model-value="form.name"
        data-testid="product-form-name"
        :label="t('product.form.name')"
        :placeholder="t('product.form.name_placeholder')"
        required
        @update:model-value="emitField('name', $event)"
      />
      <AppInput
        :model-value="form.description"
        :label="t('product.form.description')"
        :placeholder="t('product.form.description_placeholder')"
        textarea
        :rows="3"
        @update:model-value="emitField('description', $event)"
      />
    </div>

    <!-- 品牌 + 系列 + 货币 -->
    <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
      <AppInput
        :model-value="form.brand"
        data-testid="product-form-brand"
        :label="t('order.form.brand')"
        :placeholder="t('order.form.brandPlaceholder')"
        @update:model-value="emitField('brand', $event)"
      />
      <AppInput
        :model-value="form.series"
        :label="t('order.form.series')"
        :placeholder="t('order.form.seriesPlaceholder')"
        @update:model-value="emitField('series', $event)"
      />
      <!-- 货币选择器 -->
      <div>
        <label class="mb-1.5 block text-sm font-medium text-(--text-main)">{{
          t('product.form.currency', 'Currency')
        }}</label>
        <Select
          data-testid="currency-select"
          :model-value="form.currency"
          :options="currencySelectOptions"
          size="sm"
          @update:model-value="emitField('currency', $event)"
        />
      </div>
    </div>

    <!-- 分类 + SPU + Slug -->
    <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
      <div>
        <label class="mb-1.5 block text-xs font-medium text-(--text-secondary)">{{
          t('product.form.category')
        }}</label>
        <Select
          data-testid="product-form-category"
          :model-value="form.category"
          :options="productCategorySelectOptions"
          :placeholder="t('product.form.category_placeholder')"
          size="sm"
          @update:model-value="emitField('category', $event)"
        />
      </div>
      <AppInput
        :model-value="form.spu"
        data-testid="product-form-spu"
        :label="t('product.form.spu')"
        :placeholder="t('product.spuPlaceholder')"
        class="font-mono uppercase"
        @update:model-value="emitField('spu', $event)"
      />
      <AppInput
        :model-value="form.slug"
        :label="t('product.form.slug_seo')"
        :placeholder="t('product.form.slug_placeholder')"
        @update:model-value="emitField('slug', $event)"
      />
    </div>
  </div>
</template>

<script setup>
import { computed, onMounted } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useCategories } from '@/composables/useCategories';
import { getCurrencyLabel } from '@/constants/currency';
import AppInput from '@/components/ui/AppInput.vue';
import Select from '@/components/ui/Select.vue';

// 使用组件内部的 i18n，不从父组件透传
const { t } = useI18n();
const { tree: categoryTree, categoryOptions, loadTree } = useCategories();

const props = defineProps({
  // 表单基础字段只读视图，变更通过 update-field 单向事件通知父组件
  form: { type: Object, required: true },
  // 货币选项列表（从 useProductForm 传入）
  currencyOptions: { type: Array, required: true },
});

const emit = defineEmits(['update-field']);

const emitField = (field, value) => {
  emit('update-field', { field, value });
};

const currencySelectOptions = computed(() =>
  props.currencyOptions.map((c) => ({
    value: c.code,
    label: `${c.symbol} ${c.code} - ${getCurrencyLabel(c.code)}`,
  }))
);

const productCategorySelectOptions = computed(() => {
  const opts = [
    {
      value: '',
      label: t('product.form.category_placeholder', '请选择分类'),
    },
  ];
  const seenValues = new Set(['']);
  for (const item of categoryOptions.value || []) {
    const rawName = String(item.name ?? item.label ?? '').trim();
    if (!rawName || seenValues.has(rawName)) continue;
    seenValues.add(rawName);
    const prefix = item.level > 0 ? `${'　'.repeat(item.level)}↳ ` : '';
    opts.push({
      value: rawName,
      label: `${prefix}${rawName}`,
    });
  }
  // 兼容历史自由文本分类值，确保编辑存量商品时不丢失原值
  const currentCategory = String(props.form?.category || '').trim();
  if (currentCategory && !seenValues.has(currentCategory)) {
    opts.push({
      value: currentCategory,
      label: currentCategory,
    });
  }
  return opts;
});

onMounted(() => {
  if (!categoryTree.value || categoryTree.value.length === 0) {
    void loadTree?.();
  }
});
</script>
