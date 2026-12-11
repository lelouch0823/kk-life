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

    <!-- 顶部吸顶交互控台：抽屉内快速查找 + 维度分段切换 + 已选条件摘要 -->
    <div
      class="sticky top-0 z-10 space-y-2.5 border-b border-(--border-subtle) px-4 py-3 backdrop-blur-md sm:px-5"
      style="background-color: var(--sales-frosted-nav)"
    >
      <SearchInput
        v-model="optionQuery"
        size="sm"
        :debounce="120"
        data-testid="filter-drawer-search"
        :placeholder="t('sales.filter.quickSearchPlaceholder', '快速查找品类、品牌或系列...')"
        input-class="!h-9 !rounded-full !border-(--border-color) !bg-(--bg-card) !text-xs placeholder:text-xs"
      />

      <!-- 维度快速切换（输入查找词时跨全维度匹配） -->
      <div
        v-if="!normalizedOptionQuery"
        v-scroll-fade-x
        role="tablist"
        :aria-label="t('sales.filter.title', '多维筛选')"
        class="sales-editorial-scrollbar-none sales-scroll-fade-x sales-tab-scroll -mx-4 flex items-center gap-1.5 overflow-x-auto px-4 py-1 sm:-mx-5 sm:px-5"
      >
        <SalesFilterChip
          v-for="tab in dimensionTabs"
          :key="tab.key"
          :label="tab.label"
          :count="tab.badgeCount > 0 ? tab.badgeCount : null"
          :dot="tab.hasDot && tab.badgeCount === 0"
          :active="activeDimension === tab.key"
          as-tab
          size="sm"
          :data-testid="`filter-dim-tab-${tab.key}`"
          @click="activeDimension = tab.key"
        />
      </div>

      <!-- 实时已选草稿摘要横条（一键原地移除，避免跨屏回翻） -->
      <Transition name="sales-fade">
        <div
          v-if="draftSelectedTags.length > 0"
          data-testid="filter-draft-summary"
          class="flex items-center gap-2 pt-0.5"
        >
          <span class="shrink-0 text-[11px] font-medium text-(--text-muted)">
            {{ t('sales.filter.selectedSummary', '已选条件') }}
          </span>
          <div
            v-scroll-fade-x
            class="sales-editorial-scrollbar-none sales-scroll-fade-x flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-0.5"
          >
            <SalesFilterChip
              v-for="tag in draftSelectedTags"
              :key="tag.id"
              :label="`${tag.label} ×`"
              active
              size="sm"
              class="!h-7 !px-2.5 !text-[11px]"
              @click="removeDraftTag(tag)"
            />
          </div>
        </div>
      </Transition>
    </div>

    <div class="space-y-5 bg-(--bg-page) p-4 sm:p-5">
      <!-- 屏幕阅读器状态播报（清空草稿 / 实时匹配数更新） -->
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

      <!-- 抽屉内快搜无匹配态 -->
      <div
        v-if="normalizedOptionQuery && !hasAnyQuickSearchMatch"
        data-testid="filter-quick-search-empty"
        class="rounded-xl border border-(--border-subtle) bg-(--bg-card) px-4 py-8 text-center"
      >
        <p class="text-xs text-(--text-secondary)">
          {{ t('sales.filter.quickSearchEmpty', '未找到匹配的筛选项，请换个关键词') }}
        </p>
        <AppButton
          variant="link"
          size="sm"
          class="mt-1 !min-h-10 !text-xs"
          @click="optionQuery = ''"
        >
          {{ t('common.clearSearch', '清除搜索') }}
        </AppButton>
      </div>

      <!-- 1. 库存状态 -->
      <section
        v-if="showSection('stock')"
        class="sales-stagger-item space-y-2.5"
        style="--sales-stagger-idx: 0"
      >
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

      <!-- 2. 商品品类（手风琴式一级大类 -> 二级细类分级筛选树，向后兼容扁平 categories） -->
      <section
        v-if="showSection('category') && (filteredCategoryGroups.length > 0 || filteredFlatCategories.length > 0)"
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

        <div v-if="filteredCategoryGroups.length > 0" class="space-y-2.5">
          <div
            v-for="group in filteredCategoryGroups"
            :key="group.id || group.name"
            data-testid="filter-category-group"
            class="overflow-hidden rounded-xl border bg-(--bg-card) transition-colors duration-150"
            :class="
              getGroupSelectedCount(group) > 0
                ? 'border-(--border-hover)'
                : 'border-(--border-subtle)'
            "
          >
            <div class="flex items-center justify-between gap-2 px-3 py-2">
              <AppButton
                variant="ghost"
                size="sm"
                :aria-expanded="isGroupExpanded(group) ? 'true' : 'false'"
                :aria-label="
                  isGroupExpanded(group)
                    ? `${group.name} ${t('sales.filter.collapseGroup', '收起细分品类')}`
                    : `${group.name} ${t('sales.filter.expandGroup', '展开细分品类')}`
                "
                class="min-w-0 flex-1 !justify-start !rounded-lg !px-1 !py-1.5 !h-auto min-h-9 text-left hover:!bg-(--bg-page) [&>span]:block [&>span]:w-full [&>span]:min-w-0"
                @click="toggleGroupExpand(group)"
              >
                <span class="flex w-full min-w-0 items-center gap-2">
                  <AppIcon
                    name="chevron-right"
                    class="size-3.5 shrink-0 text-(--text-muted) transition-transform duration-200"
                    :class="isGroupExpanded(group) ? 'rotate-90' : ''"
                  />
                  <span class="truncate text-xs font-semibold text-(--text-main)">
                    {{ group.name }}
                  </span>
                  <span
                    v-if="getGroupSelectedCount(group) > 0"
                    class="sales-editorial-mono inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-semibold text-(--text-inverse)"
                    style="background-color: var(--sales-gold-deep)"
                  >
                    {{ getGroupSelectedCount(group) }}
                  </span>
                </span>
              </AppButton>

              <SalesFilterChip
                :label="t('sales.filter.selectMajorCategory', '全部本类')"
                :count="group.count"
                :active="draft.categories.includes(group.name)"
                size="sm"
                class="!h-8 shrink-0 !px-2.5 !text-[11px]"
                @click="toggleMajorCategory(group)"
              />
            </div>

            <div
              v-if="group.children && group.children.length > 0 && isGroupExpanded(group)"
              class="flex flex-wrap gap-1.5 border-t border-(--border-subtle) bg-(--bg-page)/45 px-3 py-2.5"
            >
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

          <div
            v-if="filteredFlatCategories.length > 0"
            data-testid="filter-extra-flat-categories"
            class="flex flex-wrap gap-1.5 pt-1"
          >
            <SalesFilterChip
              v-for="cat in filteredFlatCategories"
              :key="cat"
              :label="cat"
              :active="draft.categories.includes(cat)"
              size="sm"
              @click="toggleSelection(draft.categories, cat)"
            />
          </div>
        </div>

        <div v-else class="flex flex-wrap gap-2">
          <SalesFilterChip
            v-for="cat in filteredFlatCategories"
            :key="cat"
            :label="cat"
            :active="draft.categories.includes(cat)"
            @click="toggleSelection(draft.categories, cat)"
          />
        </div>
      </section>

      <!-- 3. 品牌 -->
      <section
        v-if="showSection('brand') && filteredBrands.length > 0"
        class="sales-stagger-item space-y-2.5"
        style="--sales-stagger-idx: 2"
      >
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
            v-if="!normalizedOptionQuery && filteredBrands.length > 8 && activeDimension === 'all'"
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
                : t('sales.filter.allCount', { count: filteredBrands.length })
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
      <section
        v-if="showSection('series') && filteredSeries.length > 0"
        class="sales-stagger-item space-y-2.5"
        style="--sales-stagger-idx: 3"
      >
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
            v-for="item in filteredSeries"
            :key="item"
            :label="item"
            :active="draft.series.includes(item)"
            @click="toggleSelection(draft.series, item)"
          />
        </div>
      </section>

      <!-- 5. 排序方式 -->
      <section
        v-if="showSection('sort')"
        class="sales-stagger-item space-y-2.5"
        style="--sales-stagger-idx: 4"
      >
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
          :class="
            isZeroPreview
              ? '!border !border-(--border-warning) !bg-(--color-warning-bg) !text-(--color-warning-text)'
              : ''
          "
          @click="handleApply"
        >
          <span class="inline-flex items-center gap-1.5">
            <AppIcon
              v-if="previewLoading"
              name="spinner"
              class="size-3.5 animate-spin opacity-80"
            />
            <span
              v-else-if="hasDraftChanges && !isZeroPreview"
              class="size-1.5 rounded-full"
              style="background-color: var(--sales-gold)"
            />
            <span>{{ applyButtonLabel }}</span>
          </span>
        </AppButton>
      </div>
    </template>
  </Modal>
</template>

<script setup>
import { reactive, ref, computed, onBeforeUnmount, useId, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { vScrollFadeX } from '@/composables/sales/useHorizontalScrollFade';
import {
  filterSellableCategoryGroups,
  getUnmappedFlatCategories,
  toggleMajorCategorySelection,
  toggleMinorCategorySelection,
} from '@/utils/sales-filter-query';
import Modal from '@/components/ui/Modal.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import SearchInput from '@/components/ui/SearchInput.vue';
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
  /** 可选实时预览回调：(draft) => Promise<{ ok, total, filters? }> */
  previewFacets: { type: Function, default: null },
});

const emit = defineEmits(['update:modelValue', 'apply', 'reset']);
const { t } = useI18n();
const drawerTitleId = useId();

const showAllBrands = ref(false);
const statusAnnouncement = ref('');
const showClearDraftNotice = ref(false);
const optionQuery = ref('');
const activeDimension = ref('all');
const expandedGroupKeys = ref({});

const previewLoading = ref(false);
const livePreviewTotal = ref(null);
const livePreviewOptions = ref(null);
let previewDebounceTimer = null;
let previewSeq = 0;

const draft = reactive({
  stockState: 'all',
  brands: [],
  categories: [],
  series: [],
  sortBy: '',
});

const effectiveOptions = computed(() => {
  const base = props.options || {};
  const live = livePreviewOptions.value;
  if (!live) {
    return {
      brands: Array.isArray(base.brands) ? base.brands : [],
      categories: Array.isArray(base.categories) ? base.categories : [],
      categoryGroups: Array.isArray(base.categoryGroups) ? base.categoryGroups : [],
      series: Array.isArray(base.series) ? base.series : [],
    };
  }
  // 联动刷新时保留已选中项，避免用户无法取消已勾选条件
  const mergeWithSelected = (liveList, selectedList) => [
    ...new Set([...(Array.isArray(liveList) ? liveList : []), ...(selectedList || [])]),
  ];
  return {
    brands: mergeWithSelected(live.brands, draft.brands),
    categories: mergeWithSelected(live.categories, draft.categories),
    categoryGroups:
      Array.isArray(live.categoryGroups) && live.categoryGroups.length > 0
        ? live.categoryGroups
        : Array.isArray(base.categoryGroups)
          ? base.categoryGroups
          : [],
    series: mergeWithSelected(live.series, draft.series),
  };
});

const categoryGroupsList = computed(() =>
  filterSellableCategoryGroups(effectiveOptions.value.categoryGroups)
);

const getGroupKey = (group) => group?.id || group?.name || '';

const getGroupSelectedCount = (group) => {
  if (!group?.name) return 0;
  if (draft.categories.includes(group.name)) return 1;
  const childNames = new Set((group.children || []).map((c) => c?.name).filter(Boolean));
  return draft.categories.filter((c) => childNames.has(c)).length;
};

const initExpandedGroups = () => {
  const next = {};
  const groups = categoryGroupsList.value;
  let anySelected = false;
  groups.forEach((group) => {
    if (getGroupSelectedCount(group) > 0) {
      next[getGroupKey(group)] = true;
      anySelected = true;
    }
  });
  // 默认至少展开首组（若只有 1~2 组则全展开），兼顾单手短距滚动与零额外点击
  if (groups.length <= 2) {
    groups.forEach((group) => {
      next[getGroupKey(group)] = true;
    });
  } else if (!anySelected && groups[0]) {
    next[getGroupKey(groups[0])] = true;
  }
  expandedGroupKeys.value = next;
};

const isGroupExpanded = (group) => {
  if (normalizedOptionQuery.value) return true;
  return Boolean(expandedGroupKeys.value[getGroupKey(group)]);
};

const toggleGroupExpand = (group) => {
  const key = getGroupKey(group);
  if (!key) return;
  expandedGroupKeys.value = {
    ...expandedGroupKeys.value,
    [key]: !expandedGroupKeys.value[key],
  };
};

const syncFromProps = () => {
  draft.stockState = props.filters?.stockState || 'all';
  draft.brands = [...(props.filters?.brands || [])];
  draft.categories = [...(props.filters?.categories || [])];
  draft.series = [...(props.filters?.series || [])];
  draft.sortBy = props.filters?.sortBy || '';
};

const hasHiddenSelectedBrand = () => {
  const brandList = effectiveOptions.value.brands || [];
  if (brandList.length <= 8 || draft.brands.length === 0) return false;
  const visibleSlice = new Set(brandList.slice(0, 8));
  return draft.brands.some((brand) => !visibleSlice.has(brand));
};

const clearPreviewTimer = () => {
  if (previewDebounceTimer) {
    clearTimeout(previewDebounceTimer);
    previewDebounceTimer = null;
  }
};

watch(
  () => props.modelValue,
  (open) => {
    clearPreviewTimer();
    previewSeq += 1;
    previewLoading.value = false;
    if (open) {
      syncFromProps();
      optionQuery.value = '';
      activeDimension.value = 'all';
      statusAnnouncement.value = '';
      showClearDraftNotice.value = false;
      livePreviewTotal.value = null;
      livePreviewOptions.value = null;
      showAllBrands.value = hasHiddenSelectedBrand();
      initExpandedGroups();
    }
  },
  { immediate: true }
);

const normalizedOptionQuery = computed(() => optionQuery.value.trim().toLowerCase());

const filteredCategoryGroups = computed(() => {
  const q = normalizedOptionQuery.value;
  if (!q) return categoryGroupsList.value;
  return categoryGroupsList.value
    .map((group) => {
      const majorHit = group.name.toLowerCase().includes(q);
      const matchedChildren = (group.children || []).filter((child) =>
        String(child?.name || '').toLowerCase().includes(q)
      );
      if (!majorHit && matchedChildren.length === 0) return null;
      return {
        ...group,
        children: majorHit ? group.children : matchedChildren,
      };
    })
    .filter(Boolean);
});

const filteredFlatCategories = computed(() => {
  const list =
    categoryGroupsList.value.length > 0
      ? getUnmappedFlatCategories(effectiveOptions.value.categories, categoryGroupsList.value)
      : effectiveOptions.value.categories || [];
  const q = normalizedOptionQuery.value;
  if (!q) return list;
  return list.filter((cat) => String(cat).toLowerCase().includes(q));
});

const filteredBrands = computed(() => {
  const list = effectiveOptions.value.brands || [];
  const q = normalizedOptionQuery.value;
  if (!q) return list;
  return list.filter((brand) => String(brand).toLowerCase().includes(q));
});

const filteredSeries = computed(() => {
  const list = effectiveOptions.value.series || [];
  const q = normalizedOptionQuery.value;
  if (!q) return list;
  return list.filter((item) => String(item).toLowerCase().includes(q));
});

const hasAnyQuickSearchMatch = computed(
  () =>
    filteredCategoryGroups.value.length > 0 ||
    filteredFlatCategories.value.length > 0 ||
    filteredBrands.value.length > 0 ||
    filteredSeries.value.length > 0
);

const showSection = (sectionKey) => {
  if (normalizedOptionQuery.value) {
    return sectionKey === 'category' || sectionKey === 'brand' || sectionKey === 'series';
  }
  return activeDimension.value === 'all' || activeDimension.value === sectionKey;
};

const dimensionTabs = computed(() => {
  const tabs = [
    {
      key: 'all',
      label: t('sales.filter.tabAll', '全部'),
      badgeCount: 0,
      hasDot: false,
    },
  ];
  if (categoryGroupsList.value.length > 0 || effectiveOptions.value.categories.length > 0) {
    tabs.push({
      key: 'category',
      label: t('sales.filter.category', '商品品类'),
      badgeCount: draft.categories.length,
      hasDot: false,
    });
  }
  if (effectiveOptions.value.brands.length > 0) {
    tabs.push({
      key: 'brand',
      label: t('sales.filter.brand', '品牌'),
      badgeCount: draft.brands.length,
      hasDot: false,
    });
  }
  if (effectiveOptions.value.series.length > 0) {
    tabs.push({
      key: 'series',
      label: t('sales.filter.series', '系列'),
      badgeCount: draft.series.length,
      hasDot: false,
    });
  }
  tabs.push({
    key: 'stock',
    label: t('sales.filter.stockStatus', '库存状态'),
    badgeCount: 0,
    hasDot: Boolean(draft.stockState && draft.stockState !== 'all'),
  });
  tabs.push({
    key: 'sort',
    label: t('sales.filter.sortBy', '排序方式'),
    badgeCount: 0,
    hasDot: Boolean(draft.sortBy),
  });
  return tabs;
});

const toggleMajorCategory = (group) => {
  draft.categories = toggleMajorCategorySelection(draft.categories, group);
};

const toggleMinorCategory = (group, childName) => {
  draft.categories = toggleMinorCategorySelection(draft.categories, group, childName);
};

const displayedBrands = computed(() => {
  const list = filteredBrands.value;
  if (normalizedOptionQuery.value || activeDimension.value === 'brand' || showAllBrands.value) {
    return list;
  }
  return list.slice(0, 8);
});

const sortOptions = computed(() => [
  { value: '', label: t('sales.sort.recommended', '综合推荐') },
  { value: 'stock', label: t('sales.sort.stock', '库存优先') },
  { value: 'updatedAt', label: t('sales.sort.latest', '最新上架') },
  { value: 'name', label: t('sales.sort.name', '名称排序') },
]);

const draftSelectedTags = computed(() => {
  const tags = [];
  if (draft.stockState === 'in_stock') {
    tags.push({
      id: 'stock:in_stock',
      kind: 'stockState',
      value: 'in_stock',
      label: t('sales.filter.inStockOnly', '仅看现货'),
    });
  } else if (draft.stockState === 'low_stock') {
    tags.push({
      id: 'stock:low',
      kind: 'stockState',
      value: 'low_stock',
      label: t('sales.filter.lowStock', '低库存预警'),
    });
  } else if (draft.stockState === 'out_of_stock') {
    tags.push({
      id: 'stock:out',
      kind: 'stockState',
      value: 'out_of_stock',
      label: t('sales.filter.outOfStockPreorder', '无现货可预订'),
    });
  }
  draft.categories.forEach((v) => tags.push({ id: `cat:${v}`, kind: 'categories', value: v, label: v }));
  draft.brands.forEach((v) => tags.push({ id: `brand:${v}`, kind: 'brands', value: v, label: v }));
  draft.series.forEach((v) => tags.push({ id: `series:${v}`, kind: 'series', value: v, label: v }));
  if (draft.sortBy) {
    const found = sortOptions.value.find((o) => o.value === draft.sortBy);
    tags.push({
      id: `sort:${draft.sortBy}`,
      kind: 'sortBy',
      value: draft.sortBy,
      label: found?.label || draft.sortBy,
    });
  }
  return tags;
});

const removeDraftTag = (tag) => {
  if (tag.kind === 'stockState') draft.stockState = 'all';
  else if (tag.kind === 'sortBy') draft.sortBy = '';
  else if (Array.isArray(draft[tag.kind])) {
    draft[tag.kind] = draft[tag.kind].filter((item) => item !== tag.value);
  }
};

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
const draftSignature = computed(
  () =>
    `${draft.stockState}|${draft.sortBy}|${serializeList(draft.categories)}|${serializeList(draft.brands)}|${serializeList(draft.series)}`
);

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

// 草稿变化时防抖预估实时匹配数与联动分面，杜绝选完点应用才遇空结果死胡同
watch(draftSignature, () => {
  clearPreviewTimer();
  if (!props.modelValue || typeof props.previewFacets !== 'function') return;
  if (!hasDraftChanges.value) {
    previewSeq += 1;
    previewLoading.value = false;
    livePreviewTotal.value = null;
    livePreviewOptions.value = null;
    return;
  }
  const currentSeq = ++previewSeq;
  previewLoading.value = true;
  previewDebounceTimer = setTimeout(async () => {
    try {
      const res = await props.previewFacets({
        stockState: draft.stockState,
        brands: [...draft.brands],
        categories: [...draft.categories],
        series: [...draft.series],
        sortBy: draft.sortBy,
      });
      if (currentSeq !== previewSeq || !props.modelValue) return;
      if (res?.ok && typeof res.total === 'number') {
        livePreviewTotal.value = res.total;
        if (res.filters) {
          livePreviewOptions.value = res.filters;
        }
        statusAnnouncement.value =
          res.total === 0
            ? t('sales.filter.previewEmpty', '当前组合暂无匹配 (0 款)')
            : t('sales.filter.applyWithCount', { count: res.total });
      }
    } finally {
      if (currentSeq === previewSeq) {
        previewLoading.value = false;
      }
    }
  }, 180);
});

const isZeroPreview = computed(
  () => !previewLoading.value && livePreviewTotal.value === 0 && hasDraftChanges.value
);

const applyButtonLabel = computed(() => {
  if (previewLoading.value) {
    return t('sales.filter.previewLoading', '计算匹配款数...');
  }
  if (typeof livePreviewTotal.value === 'number' && hasDraftChanges.value) {
    if (livePreviewTotal.value === 0) {
      return t('sales.filter.previewEmpty', '当前组合暂无匹配 (0 款)');
    }
    return t('sales.filter.applyWithCount', { count: livePreviewTotal.value });
  }
  if (hasDraftChanges.value) {
    return t('sales.filter.applyChanges', '应用筛选条件');
  }
  if (props.resultCount !== null) {
    return t('sales.filter.applyWithCount', { count: props.resultCount });
  }
  return t('sales.filter.apply', '应用筛选条件');
});

const toggleSelection = (list, value) => {
  const idx = list.indexOf(value);
  if (idx >= 0) {
    list.splice(idx, 1);
  } else {
    list.push(value);
  }
};

// 清空草稿留在抽屉内以便继续重选，底部主按钮实时反馈变更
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
  clearPreviewTimer();
  emit('apply', {
    stockState: draft.stockState,
    brands: [...draft.brands],
    categories: [...draft.categories],
    series: [...draft.series],
    sortBy: draft.sortBy,
  });
  emit('update:modelValue', false);
};

onBeforeUnmount(() => {
  clearPreviewTimer();
});
</script>
