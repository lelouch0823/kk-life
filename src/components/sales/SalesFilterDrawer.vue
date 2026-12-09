<template>
  <Modal
    :model-value="modelValue"
    size="lg"
    body-class="!p-0"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <template #header>
      <div>
        <h3 class="sales-editorial-serif text-xl font-medium text-(--text-main)">
          {{ t('sales.filter.title', '多维筛选') }}
        </h3>
        <p class="mt-0.5 text-xs text-(--text-secondary)">
          {{ t('sales.filter.subtitle', '按库存、品牌、品类与系列精准选品') }}
        </p>
      </div>
    </template>

    <div class="sales-editorial-theme space-y-6 bg-(--bg-page) p-5">
      <!-- 1. 库存状态 -->
      <section class="sales-stagger-item space-y-2.5" style="--sales-stagger-idx: 0">
        <h4 class="text-xs font-medium tracking-wider text-(--text-secondary)">
          {{ t('sales.filter.stockStatus', '库存状态') }}
        </h4>
        <div class="flex flex-wrap gap-2">
          <SalesFilterChip
            :label="t('sales.filter.allActive', '全部在售')"
            :active="draft.stockState === 'all'"
            show-check
            @click="draft.stockState = 'all'"
          />
          <SalesFilterChip
            :label="t('sales.filter.inStockOnly', '仅看现货')"
            :active="draft.stockState === 'in_stock'"
            show-check
            @click="draft.stockState = draft.stockState === 'in_stock' ? 'all' : 'in_stock'"
          />
          <SalesFilterChip
            :label="t('sales.filter.lowStock', '低库存预警')"
            :active="draft.stockState === 'low_stock'"
            dot
            @click="draft.stockState = draft.stockState === 'low_stock' ? 'all' : 'low_stock'"
          />
          <SalesFilterChip
            :label="t('sales.filter.outOfStockPreorder', '无现货可预订')"
            :active="draft.stockState === 'out_of_stock'"
            dot
            @click="
              draft.stockState = draft.stockState === 'out_of_stock' ? 'all' : 'out_of_stock'
            "
          />
        </div>
      </section>

      <!-- 2. 商品品类 -->
      <section v-if="options.categories.length > 0" class="sales-stagger-item space-y-2.5" style="--sales-stagger-idx: 1">
        <div class="flex items-center justify-between">
          <h4 class="text-xs font-medium tracking-wider text-(--text-secondary)">
            {{ t('sales.filter.category', '商品品类') }}
          </h4>
          <span
            v-if="draft.categories.length > 0"
            class="sales-editorial-mono text-[11px] font-medium"
            style="color: var(--sales-gold-deep)"
          >
            {{ t('sales.filter.selectedCount', { count: draft.categories.length }) }}
          </span>
        </div>
        <div class="flex flex-wrap gap-2">
          <SalesFilterChip
            v-for="cat in options.categories"
            :key="cat"
            :label="cat"
            :active="draft.categories.includes(cat)"
            @click="toggleSelection(draft.categories, cat)"
          />
        </div>
      </section>

      <!-- 3. 品牌 -->
      <section v-if="options.brands.length > 0" class="sales-stagger-item space-y-2.5" style="--sales-stagger-idx: 2">
        <div class="flex items-center justify-between">
          <div class="flex items-center gap-2">
            <h4 class="text-xs font-medium tracking-wider text-(--text-secondary)">
              {{ t('sales.filter.brand', '品牌') }}
            </h4>
            <span
              v-if="draft.brands.length > 0"
              class="sales-editorial-mono text-[11px] font-medium"
              style="color: var(--sales-gold-deep)"
            >
              {{ t('sales.filter.selectedCount', { count: draft.brands.length }) }}
            </span>
          </div>
          <AppButton
            v-if="options.brands.length > 8"
            variant="link"
            size="sm"
            class="!text-xs"
            @click="showAllBrands = !showAllBrands"
          >
            {{
              showAllBrands
                ? t('sales.filter.collapse', '收起')
                : t('sales.filter.allCount', { count: options.brands.length })
            }}
          </AppButton>
        </div>
        <div class="flex flex-wrap gap-2">
          <SalesFilterChip
            v-for="brand in displayedBrands"
            :key="brand"
            :label="brand"
            :active="draft.brands.includes(brand)"
            shape="tile"
            uppercase
            @click="toggleSelection(draft.brands, brand)"
          />
        </div>
      </section>

      <!-- 4. 系列 -->
      <section v-if="options.series.length > 0" class="sales-stagger-item space-y-2.5" style="--sales-stagger-idx: 3">
        <div class="flex items-center justify-between">
          <h4 class="text-xs font-medium tracking-wider text-(--text-secondary)">
            {{ t('sales.filter.series', '系列') }}
          </h4>
          <span
            v-if="draft.series.length > 0"
            class="sales-editorial-mono text-[11px] font-medium"
            style="color: var(--sales-gold-deep)"
          >
            {{ t('sales.filter.selectedCount', { count: draft.series.length }) }}
          </span>
        </div>
        <div class="flex flex-wrap gap-2">
          <SalesFilterChip
            v-for="item in options.series"
            :key="item"
            :label="item"
            :active="draft.series.includes(item)"
            @click="toggleSelection(draft.series, item)"
          />
        </div>
      </section>

      <!-- 5. 排序方式 -->
      <section class="sales-stagger-item space-y-2.5" style="--sales-stagger-idx: 4">
        <h4 class="text-xs font-medium tracking-wider text-(--text-secondary)">
          {{ t('sales.filter.sortBy', '排序方式') }}
        </h4>
        <div class="flex flex-wrap gap-2">
          <SalesFilterChip
            v-for="option in sortOptions"
            :key="option.value"
            :label="option.label"
            :active="draft.sortBy === option.value"
            shape="tile"
            @click="draft.sortBy = option.value"
          />
        </div>
      </section>
    </div>

    <template #footer>
      <div class="sales-editorial-theme flex w-full items-center gap-3 pb-[env(safe-area-inset-bottom)]">
        <AppButton
          variant="surface"
          size="lg"
          :disabled="activeCount === 0"
          class="sales-spring-press !h-12 !rounded-lg px-5"
          @click="handleReset"
        >
          {{
            activeCount > 0
              ? `${t('sales.filter.reset', '重置')} (${activeCount})`
              : t('sales.filter.reset', '重置')
          }}
        </AppButton>
        <AppButton
          variant="primary"
          size="lg"
          class="sales-spring-press !h-12 flex-1 !rounded-lg"
          @click="handleApply"
        >
          <span class="inline-flex items-center gap-1.5">
            <span
              v-if="hasDraftChanges"
              class="size-1.5 rounded-full"
              style="background-color: var(--sales-gold)"
            />
            <span>
              {{
                hasDraftChanges
                  ? t('sales.filter.applyChanges', '应用筛选条件')
                  : resultCount !== null
                    ? t('sales.filter.applyWithCount', { count: resultCount })
                    : t('sales.filter.apply', '应用筛选条件')
              }}
            </span>
          </span>
        </AppButton>
      </div>
    </template>
  </Modal>
</template>

<script setup>
import { reactive, ref, computed, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import Modal from '@/components/ui/Modal.vue';
import AppButton from '@/components/ui/AppButton.vue';
import SalesFilterChip from '@/design-system/composed/sales/SalesFilterChip.vue';

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  filters: {
    type: Object,
    default: () => ({
      stockState: 'all',
      brands: [],
      categories: [],
      series: [],
      sortBy: '',
    }),
  },
  options: {
    type: Object,
    default: () => ({
      brands: [],
      categories: [],
      series: [],
    }),
  },
  resultCount: { type: Number, default: null },
});

const emit = defineEmits(['update:modelValue', 'apply', 'reset']);
const { t } = useI18n();

const showAllBrands = ref(false);

const draft = reactive({
  stockState: 'all',
  brands: [],
  categories: [],
  series: [],
  sortBy: '',
});

const syncFromProps = () => {
  draft.stockState = props.filters?.stockState || 'all';
  draft.brands = [...(props.filters?.brands || [])];
  draft.categories = [...(props.filters?.categories || [])];
  draft.series = [...(props.filters?.series || [])];
  draft.sortBy = props.filters?.sortBy || '';
};

watch(
  () => props.modelValue,
  (open) => {
    if (open) {
      syncFromProps();
      showAllBrands.value = false;
    }
  },
  { immediate: true }
);

const displayedBrands = computed(() => {
  const list = props.options?.brands || [];
  return showAllBrands.value ? list : list.slice(0, 8);
});

const sortOptions = computed(() => [
  { value: '', label: t('sales.sort.recommended', '综合推荐') },
  { value: 'stock', label: t('sales.sort.stock', '库存优先') },
  { value: 'updatedAt', label: t('sales.sort.latest', '最新上架') },
  { value: 'name', label: t('sales.sort.name', '名称排序') },
]);

const activeCount = computed(() => {
  let count = 0;
  if (draft.stockState && draft.stockState !== 'all') count += 1;
  count += draft.brands.length;
  count += draft.categories.length;
  count += draft.series.length;
  if (draft.sortBy) count += 1;
  return count;
});

const serializeList = (arr) => [...(arr || [])].sort().join('|');
const hasDraftChanges = computed(() => {
  const base = props.filters || {};
  return (
    (draft.stockState || 'all') !== (base.stockState || 'all') ||
    (draft.sortBy || '') !== (base.sortBy || '') ||
    serializeList(draft.brands) !== serializeList(base.brands) ||
    serializeList(draft.categories) !== serializeList(base.categories) ||
    serializeList(draft.series) !== serializeList(base.series)
  );
});

const toggleSelection = (list, value) => {
  const idx = list.indexOf(value);
  if (idx >= 0) {
    list.splice(idx, 1);
  } else {
    list.push(value);
  }
};

const handleReset = () => {
  draft.stockState = 'all';
  draft.brands = [];
  draft.categories = [];
  draft.series = [];
  draft.sortBy = '';
  emit('reset');
  emit('apply', {
    stockState: 'all',
    brands: [],
    categories: [],
    series: [],
    sortBy: '',
  });
  emit('update:modelValue', false);
};

const handleApply = () => {
  emit('apply', {
    stockState: draft.stockState,
    brands: [...draft.brands],
    categories: [...draft.categories],
    series: [...draft.series],
    sortBy: draft.sortBy,
  });
  emit('update:modelValue', false);
};
</script>
