<template>
  <Modal
    :model-value="modelValue"
    placement="bottom-sheet"
    theme-class="sales-editorial-theme"
    size="lg"
    body-class="!p-0"
    :labelled-by="drawerTitleId"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <template #header>
      <div class="min-w-0">
        <h3
          :id="drawerTitleId"
          class="sales-editorial-serif text-xl font-medium text-(--text-main)"
        >
          {{ t('sales.filter.title', '多维筛选') }}
        </h3>
        <p class="mt-0.5 text-xs text-(--text-secondary)">
          {{ t('sales.filter.subtitle', '按库存、品牌、品类与系列精准选品') }}
        </p>
      </div>
    </template>

    <div class="space-y-6 bg-(--bg-page) p-5">
      <!-- 屏幕阅读器状态播报（清空草稿等反馈） -->
      <span class="sr-only" role="status" aria-live="polite">{{ statusAnnouncement }}</span>

      <Transition name="sales-fade">
        <div
          v-if="showClearDraftNotice"
          data-testid="filter-clear-draft-notice"
          class="flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium"
          style="
            background-color: var(--sales-gold-soft);
            color: var(--sales-gold-deep);
            border-color: var(--sales-gold-border);
          "
        >
          <span
            class="size-1.5 shrink-0 rounded-full"
            style="background-color: var(--sales-gold-deep)"
          />
          <span>{{ t('sales.filter.clearDraft', '已清空筛选条件，点击应用生效') }}</span>
        </div>
      </Transition>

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

      <!-- 2. 商品品类（优先按一级大类 -> 二级细类分组平铺，向后兼容扁平 categories） -->
      <section
        v-if="categoryGroupsList.length > 0 || options.categories.length > 0"
        class="sales-stagger-item space-y-3"
        style="--sales-stagger-idx: 1"
      >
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

        <div v-if="categoryGroupsList.length > 0" class="space-y-3.5">
          <div
            v-for="group in categoryGroupsList"
            :key="group.id || group.name"
            data-testid="filter-category-group"
            class="space-y-2 rounded-xl border border-(--border-subtle) bg-(--bg-card) p-3"
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h5 class="text-xs font-semibold text-(--text-main)">
                {{ group.name }}
              </h5>
              <SalesFilterChip
                :label="t('sales.filter.selectMajorCategory', '全部本类')"
                :count="group.count"
                :active="draft.categories.includes(group.name)"
                show-check
                size="sm"
                @click="toggleMajorCategory(group)"
              />
            </div>

            <div v-if="group.children && group.children.length > 0" class="flex flex-wrap gap-1.5">
              <SalesFilterChip
                v-for="child in group.children"
                :key="child.id || child.name"
                :label="child.name"
                :count="child.count"
                :active="draft.categories.includes(child.name)"
                size="sm"
                @click="toggleMinorCategory(group, child.name)"
              />
            </div>
          </div>
        </div>

        <div v-else class="flex flex-wrap gap-2">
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
        <div class="flex items-center justify-between gap-2">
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
            data-testid="filter-toggle-all-brands"
            :aria-expanded="showAllBrands"
            class="!min-h-11 !px-2 !text-xs"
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
      <div class="flex w-full items-center gap-2.5 pb-[env(safe-area-inset-bottom)] sm:gap-3">
        <AppButton
          variant="surface"
          size="lg"
          data-testid="filter-reset-btn"
          :disabled="activeCount === 0"
          class="sales-spring-press !h-auto min-h-12 shrink-0 !rounded-lg px-4 py-2 sm:px-5"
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
          data-testid="filter-apply-btn"
          class="sales-spring-press !h-auto min-h-12 min-w-0 flex-1 !rounded-lg py-2"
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
import { reactive, ref, computed, useId, watch } from 'vue';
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
      categoryGroups: [],
      series: [],
    }),
  },
  resultCount: { type: Number, default: null },
});

const emit = defineEmits(['update:modelValue', 'apply', 'reset']);
const { t } = useI18n();
const drawerTitleId = useId();

const showAllBrands = ref(false);
const statusAnnouncement = ref('');
const showClearDraftNotice = ref(false);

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

const hasHiddenSelectedBrand = () => {
  const brandList = props.options?.brands || [];
  if (brandList.length <= 8 || draft.brands.length === 0) return false;
  const visibleSlice = new Set(brandList.slice(0, 8));
  return draft.brands.some((brand) => !visibleSlice.has(brand));
};

watch(
  () => props.modelValue,
  (open) => {
    if (open) {
      syncFromProps();
      statusAnnouncement.value = '';
      showClearDraftNotice.value = false;
      // 若已选品牌落在前 8 个折叠位之外，重开抽屉时自动展开使其可见
      showAllBrands.value = hasHiddenSelectedBrand();
    }
  },
  { immediate: true }
);

const categoryGroupsList = computed(() => {
  const raw = props.options?.categoryGroups;
  if (!Array.isArray(raw)) return [];
  return raw.filter((group) => group && group.name && group.id !== 'cat_boutique_vm');
});

const toggleMajorCategory = (group) => {
  if (!group?.name) return;
  const childNames = new Set((group.children || []).map((child) => child?.name).filter(Boolean));
  const majorIdx = draft.categories.indexOf(group.name);
  if (majorIdx >= 0) {
    draft.categories.splice(majorIdx, 1);
    return;
  }
  // 选中一级大类时自动收拢旗下已单选的子细类，避免同组父子重复计数
  for (let i = draft.categories.length - 1; i >= 0; i -= 1) {
    if (childNames.has(draft.categories[i])) {
      draft.categories.splice(i, 1);
    }
  }
  draft.categories.push(group.name);
};

const toggleMinorCategory = (group, childName) => {
  if (!childName) return;
  // 点选具体二级细类时若父级大类处于整组选中态，先解除父级整选以精确收窄到细类
  if (group?.name) {
    const majorIdx = draft.categories.indexOf(group.name);
    if (majorIdx >= 0) {
      draft.categories.splice(majorIdx, 1);
    }
  }
  toggleSelection(draft.categories, childName);
};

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

// 清空草稿留在抽屉内以便继续重选，底部主按钮高亮变更提示供用户一键应用
const handleReset = () => {
  draft.stockState = 'all';
  draft.brands = [];
  draft.categories = [];
  draft.series = [];
  draft.sortBy = '';
  statusAnnouncement.value = t('sales.filter.clearDraft', '已清空筛选条件，点击应用生效');
  showClearDraftNotice.value = true;
  emit('reset');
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
