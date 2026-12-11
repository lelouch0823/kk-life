<template>
  <div class="space-y-4">
    <!-- Sticky Focused Search Header (Screen 03: 返回键、搜索框与筛选入口始终固定吸顶) -->
    <SalesStickyHeader :stuck="isScrolled" :loading="isRefetching">
      <template #left>
        <AppButton
          variant="ghost"
          size="sm"
          :aria-label="t('common.back')"
          class="sales-spring-press !size-11 min-h-11 min-w-11 shrink-0 !rounded-full !p-0 text-(--text-main)"
          @click="navigateSalesWithMotion(router, '/sales', 'backward')"
        >
          <template #icon-left>
            <AppIcon name="chevron-left" class="size-5" />
          </template>
        </AppButton>
      </template>

      <div role="search" class="min-w-0 flex-1" @keydown.enter="handleExplicitEnter">
        <SearchInput
          v-model="keyword"
          :placeholder="t('sales.search.placeholder', '搜索商品名、款号、系统款号或供应商款号')"
          :input-class="
            keyword
              ? '!h-11 !rounded-full !border-(--border-hover) !bg-(--bg-card) !pr-10 !pl-10 placeholder:text-[13px] sm:placeholder:text-sm'
              : '!h-11 !rounded-full !border-(--border-hover) !bg-(--bg-card) !pr-4 !pl-10 placeholder:text-[13px] sm:placeholder:text-sm'
          "
          :debounce="300"
          @search="handleDebouncedSearch"
          @clear="handleClearKeyword"
        />
      </div>

      <template #right>
        <div class="flex items-center gap-1.5">
          <AppButton
            variant="ghost"
            size="sm"
            :aria-label="t('sales.bag.title', '预订袋')"
            class="sales-spring-press relative !size-11 min-h-11 min-w-11 shrink-0 !rounded-full !p-0 text-(--text-main)"
            @click="openPreorderBag"
          >
            <template #icon-left>
              <AppIcon name="shopping-bag" class="size-5" />
            </template>
            <template #default>
              <span
                v-if="bagTotalQty > 0"
                :key="`search-bag-${bagPulse}`"
                class="sales-editorial-mono sales-num-pop absolute top-1 right-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold text-(--text-inverse)"
                style="background-color: var(--sales-gold-deep)"
              >
                {{ bagTotalQty > 99 ? '99+' : bagTotalQty }}
              </span>
            </template>
          </AppButton>

          <AppButton
            variant="surface"
            size="md"
            :aria-label="t('sales.filter.title', '多维筛选')"
            class="sales-spring-press !h-11 shrink-0 !rounded-full !border-(--border-color) px-3.5"
            :class="activeFilterCount > 0 ? '!border-(--color-primary) !bg-(--bg-muted)' : ''"
            @click="filterDrawerOpen = true"
          >
            <template #icon-left>
              <AppIcon name="adjustments-horizontal" class="size-4" />
            </template>
            <span class="flex items-center gap-1.5 text-xs font-medium">
              {{ t('sales.nav.filter', '筛选') }}
              <span
                v-if="activeFilterCount > 0"
                class="sales-editorial-mono inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] text-(--text-inverse)"
                style="background-color: var(--sales-gold-deep)"
              >
                {{ activeFilterCount }}
              </span>
            </span>
          </AppButton>
        </div>
      </template>

      <!-- 搜索框即时品类/品牌意图直达胶囊（敲品类或品牌名时一键转为精准结构化筛选） -->
      <template v-if="searchIntentSuggestions.length > 0" #below>
        <div
          v-scroll-fade-x
          data-testid="search-intent-strip"
          class="sales-editorial-scrollbar-none sales-scroll-fade-x -mx-3 flex items-center gap-1.5 overflow-x-auto px-3 py-0.5 min-[360px]:-mx-4 min-[360px]:px-4 sm:mx-0 sm:px-0"
        >
          <SalesFilterChip
            v-for="item in searchIntentSuggestions"
            :key="item.id"
            :label="formatIntentLabel(item)"
            :count="item.count ?? null"
            dot
            size="sm"
            class="!h-7 !border-(--sales-gold-border) !bg-(--sales-gold-soft)/75 !px-2.5 !text-[11px] !text-(--text-main)"
            @click="applySearchIntent(item)"
          />
        </div>
      </template>
    </SalesStickyHeader>

    <!-- 外露一二级品类联动快捷筛选条（无需进抽屉即可一键按大类/二级细类叠加检索） -->
    <div v-if="quickCategoryChips.length > 0" class="space-y-1.5">
      <div
        v-scroll-fade-x
        data-testid="search-category-strip"
        role="region"
        :aria-label="t('sales.filter.categoryStripTitle', '按品类筛选')"
        class="sales-editorial-scrollbar-none sales-scroll-fade-x sales-tab-scroll -mx-3 flex items-center gap-2 overflow-x-auto py-1.5 pr-6 pl-3 min-[360px]:-mx-4 min-[360px]:pl-4 sm:mx-0 sm:pr-4 sm:pl-0"
      >
        <SalesFilterChip
          :label="t('sales.filter.allCategories', '全部品类')"
          :active="filters.categories.length === 0"
          size="sm"
          @click="clearCategoriesQuick"
        />
        <SalesFilterChip
          v-for="cat in quickCategoryChips"
          :key="cat.key"
          :label="cat.label"
          :count="cat.count ?? null"
          :active="isQuickCategoryActive(cat)"
          size="sm"
          @click="selectQuickCategory(cat)"
        />
      </div>

      <Transition name="sales-fade">
        <div
          v-if="activeMajorCategoryGroup"
          v-scroll-fade-x
          data-testid="search-subcategory-strip"
          role="region"
          :aria-label="t('sales.filter.subCategoriesAria', '二级细分品类')"
          class="sales-editorial-scrollbar-none sales-scroll-fade-x sales-tab-scroll -mx-3 flex items-center gap-1.5 overflow-x-auto py-1 pr-6 pl-3 min-[360px]:-mx-4 min-[360px]:pl-4 sm:mx-0 sm:pr-4 sm:pl-0"
        >
          <SalesFilterChip
            :label="t('sales.filter.allInGroupShort', { name: activeMajorCategoryGroup.name })"
            :count="activeMajorCategoryGroup.count ?? null"
            :active="filters.categories.includes(activeMajorCategoryGroup.name)"
            size="sm"
            class="!h-7 !px-3 !text-[11px]"
            @click="selectSubMajorAll(activeMajorCategoryGroup)"
          />
          <SalesFilterChip
            v-for="child in activeMajorCategoryGroup.children"
            :key="child.id || child.name"
            :label="child.name"
            :count="child.count ?? null"
            :active="filters.categories.includes(child.name)"
            size="sm"
            class="!h-7 !px-3 !text-[11px]"
            @click="toggleSubCategory(activeMajorCategoryGroup, child.name)"
          />
        </div>
      </Transition>
    </div>

    <!-- Grouped Recent Searches & Hot Brand/Series Suggestions -->
    <div v-if="recentSearches.length > 0 || showSuggestedBrandSection" class="space-y-2">
      <!-- 最近搜索（带时钟图标与一键清空） -->
      <div v-if="recentSearches.length > 0" class="space-y-1" data-testid="search-recent-section">
        <div class="flex items-center justify-between gap-2">
          <span class="inline-flex items-center gap-1.5 text-[11px] font-medium text-(--text-muted)">
            <AppIcon name="clock" class="size-3.5" />
            <span>{{ t('sales.search.recentTitle', '最近搜索') }}</span>
          </span>
          <AppButton
            variant="link"
            size="sm"
            data-testid="search-clear-recent"
            class="!min-h-11 !px-1 !text-xs text-(--text-muted) hover:text-(--text-main)"
            @click="clearRecentSearches"
          >
            {{ t('sales.search.clearRecent', '清空历史') }}
          </AppButton>
        </div>
        <div
          v-scroll-fade-x
          class="sales-editorial-scrollbar-none sales-scroll-fade-x sales-tab-scroll -mx-3 flex items-center gap-2 overflow-x-auto py-1 pr-6 pl-3 min-[360px]:-mx-4 min-[360px]:pl-4 sm:mx-0 sm:pr-4 sm:pl-0"
        >
          <SalesFilterChip
            v-for="term in recentSearches"
            :key="`recent-${term}`"
            :label="term"
            :active="keyword.trim().toLowerCase() === term.toLowerCase()"
            size="sm"
            @click="applySuggestionTag(term)"
          />
        </div>
      </div>

      <!-- 热门品牌与系列（空态或无结果时展示，有结果时主动让出首屏空间给商品列表） -->
      <div
        v-if="showSuggestedBrandSection"
        class="space-y-1.5"
        data-testid="search-suggested-section"
      >
        <span class="block text-[11px] font-medium text-(--text-muted)">
          {{ t('sales.search.suggestedTitle', '热门品牌与系列') }}
        </span>
        <div
          v-scroll-fade-x
          class="sales-editorial-scrollbar-none sales-scroll-fade-x sales-tab-scroll -mx-3 flex items-center gap-2 overflow-x-auto py-1.5 pr-6 pl-3 min-[360px]:-mx-4 min-[360px]:pl-4 sm:mx-0 sm:pr-4 sm:pl-0"
        >
          <SalesFilterChip
            v-for="tag in suggestedBrandTags"
            :key="`sug-${tag}`"
            :label="tag"
            :active="keyword.trim().toLowerCase() === tag.toLowerCase()"
            size="sm"
            @click="applySuggestionTag(tag)"
          />
        </div>
      </div>
    </div>

    <!-- Active Filter Summary & One-Tap Removable Chips -->
    <Transition name="sales-fade">
      <div
        v-if="activeFilterTags.length > 0"
        data-testid="search-active-filters"
        class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--border-subtle) bg-(--bg-card) px-3 py-1.5 text-xs"
      >
        <div class="flex min-w-0 flex-wrap items-center gap-1.5">
          <SalesFilterChip
            v-for="tag in activeFilterTags"
            :key="tag.id"
            :label="`${tag.label} ×`"
            active
            size="sm"
            class="!h-7 !px-2.5 !text-[11px]"
            @click="removeActiveFilterTag(tag)"
          />
        </div>
        <AppButton
          variant="link"
          size="sm"
          class="!min-h-11 shrink-0 !px-1 !text-xs"
          @click="clearFiltersOnly"
        >
          {{ t('sales.filter.clearAll', '清除筛选') }}
        </AppButton>
      </div>
    </Transition>

    <!-- Results Meta & Sort Bar (4 项与筛选抽屉一致 + roving tabindex + 44px 热区) -->
    <div
      class="flex flex-wrap items-center justify-between gap-2 border-y border-(--border-color) py-1 text-xs"
    >
      <span
        v-if="loading && products.length === 0"
        data-testid="search-loading-meta"
        class="text-(--text-muted)"
      >
        {{ t('sales.search.searching', '正在检索在售商品...') }}
      </span>
      <span v-else class="text-(--text-secondary)">
        {{ t('sales.search.foundCount', { count: meta.total || products.length }) }}
      </span>

      <div
        class="sales-editorial-scrollbar-none flex items-center gap-3 overflow-x-auto"
        role="tablist"
        :aria-label="t('sales.filter.sortBy', '排序方式')"
      >
        <AppButton
          v-for="(item, idx) in sortTabs"
          :key="item.value"
          :ref="(el) => setSortTabRef(el, idx)"
          variant="link"
          size="sm"
          role="tab"
          :tabindex="filters.sortBy === item.value ? 0 : -1"
          :aria-selected="filters.sortBy === item.value"
          class="!min-h-11 !min-w-11 shrink-0 !rounded-none !px-1.5 !text-xs !no-underline"
          :class="
            filters.sortBy === item.value
              ? 'border-b-2 border-(--color-primary) font-semibold text-(--text-main)'
              : 'text-(--text-muted) hover:text-(--text-main)'
          "
          @click="selectSort(item.value)"
          @keydown="handleSortTabKeydown($event, idx)"
        >
          {{ item.label }}
        </AppButton>
      </div>
    </div>

    <!-- Error State -->
    <AsyncStatePanel
      v-if="!loading && error"
      state="error"
      :description="error"
      @retry="fetchResults(1, false)"
    />

    <!-- Loading Skeleton -->
    <div v-else-if="loading && products.length === 0" class="grid grid-cols-1 gap-3 md:grid-cols-2">
      <div
        v-for="idx in 4"
        :key="idx"
        class="flex gap-3.5 rounded-lg border border-(--border-color) bg-(--bg-card) p-3"
      >
        <div class="sales-skeleton-shimmer aspect-square w-20 shrink-0 rounded-md min-[360px]:w-24" />
        <div class="flex-1 space-y-2.5 py-1">
          <div class="sales-skeleton-shimmer h-3 w-24 rounded" />
          <div class="sales-skeleton-shimmer h-4 w-3/4 rounded" />
          <div class="sales-skeleton-shimmer h-3 w-28 rounded" />
          <div class="sales-skeleton-shimmer h-4 w-20 rounded" />
        </div>
      </div>
    </div>

    <!-- Empty State -->
    <AsyncStatePanel
      v-else-if="!loading && products.length === 0"
      state="empty"
      :title="t('sales.search.emptyTitle', '未找到匹配的在售商品')"
      :description="t('sales.search.emptyDesc', '尝试缩短款号关键词，或点击右上角调整筛选条件')"
    >
      <template #action>
        <AppButton variant="surface" size="sm" class="min-h-11 px-4" @click="clearSearchAndFilters">
          {{ t('sales.filter.reset', '重置') }}
        </AppButton>
      </template>
    </AsyncStatePanel>

    <!-- Responsive Horizontal Buyer Product Cards (手机单列，平板/桌面双列网格) -->
    <section
      v-else
      class="space-y-3 transition-opacity duration-200"
      :class="isRefetching ? 'opacity-60' : 'opacity-100'"
      :aria-busy="isRefetching"
    >
      <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
        <SalesProductCard
          v-for="(product, index) in products"
          :key="product.id"
          :product="product"
          layout="row"
          :highlight-query="keyword"
          :priority="index < 2"
          :stagger-index="index % 12"
          :bag-qty="getProductBagQty(product)"
          :quick-order-label="t('sales.catalog.quickAddBag', '+ 加预订')"
          :select-variant-label="t('sales.catalog.selectVariant', '选规格')"
          :in-stock-label="t('sales.stock.inStock', '现货')"
          :replenishing-label="t('sales.stock.replenishing', '在途')"
          :out-of-stock-preorder-label="t('sales.stock.outOfStockPreorder', '无现货 · 可预订')"
          :out-of-stock-short-label="t('sales.stock.outOfStockShort', '无现货')"
          :unit-label="t('sales.stock.unit', '件')"
          @select="openProductDetail"
          @quick-order="handleQuickPreOrder"
        />
      </div>

      <div v-if="canLoadMore" class="flex justify-center pt-2">
        <AppButton
          variant="surface"
          size="md"
          :loading="loadingMore"
          :loading-text="t('sales.common.loading', '加载中')"
          class="sales-spring-press !min-h-11 !rounded-full px-6"
          @click="loadNextPage"
        >
          {{ t('sales.catalog.loadMore', '加载更多商品') }}
        </AppButton>
      </div>
    </section>

    <!-- Screen 02: Multi-Dimension Filter Drawer -->
    <SalesFilterDrawer
      v-model="filterDrawerOpen"
      :filters="filters"
      :options="filterOptions"
      :result-count="meta.total || products.length"
      :preview-facets="previewDrawerFacetsFn"
      @apply="handleApplyFilters"
    />
  </div>
</template>

<script setup>
import { ref, reactive, computed, watch, onActivated, onDeactivated, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useSalesProducts } from '@/composables/useSalesProducts';
import { useSalesPreorderBag } from '@/composables/sales/useSalesPreorderBag';
import {
  navigateSalesWithMotion,
  navigateToProductDetail,
} from '@/composables/sales/useSalesTransition';
import { useSalesScrollChrome } from '@/composables/sales/useSalesScrollChrome';
import { vScrollFadeX } from '@/composables/sales/useHorizontalScrollFade';
import { resolveSalesImageUrl } from '@/utils/sales-editorial';
import {
  applyCategoryIntentSelection,
  areSalesRouteQueriesEqual,
  buildSalesFilterRouteQuery,
  buildSearchFilterIntentSuggestions,
  filterSellableCategoryGroups,
  parseSalesFilterRouteQuery,
  resolveActiveMajorCategoryGroup,
  toggleMajorCategorySelection,
  toggleMinorCategorySelection,
} from '@/utils/sales-filter-query';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import SearchInput from '@/components/ui/SearchInput.vue';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';
import SalesFilterChip from '@/design-system/composed/sales/SalesFilterChip.vue';
import SalesProductCard from '@/design-system/composed/sales/SalesProductCard.vue';
import SalesStickyHeader from '@/design-system/composed/sales/SalesStickyHeader.vue';
import SalesFilterDrawer from '@/components/sales/SalesFilterDrawer.vue';

const RECENT_SEARCH_STORAGE_KEY = 'kk_sales_recent_product_searches';

const route = useRoute();
const router = useRouter();
const { t } = useI18n();
const { success: showSuccessToast, warning: showWarningToast } = useToast();
const {
  totalPreorderQty: bagTotalQty,
  lastAddedPulse: bagPulse,
  addItem: addBagItem,
  getItemQty: getBagItemQty,
  openDrawer: openPreorderBag,
} = useSalesPreorderBag();

const {
  products,
  loading,
  loadingMore,
  error,
  meta,
  filterOptions,
  loadSalesProducts,
  previewSalesFilterFacets,
} = useSalesProducts();
const { isScrolled } = useSalesScrollChrome({ stuckThreshold: 10 });
const isRefetching = computed(() => loading.value && products.value.length > 0);

const initialRouteState = parseSalesFilterRouteQuery(route.query);
const isViewActive = ref(true);
const keyword = ref(initialRouteState.keyword);
const filterDrawerOpen = ref(false);
const recentSearches = ref([]);
const sortTabRefs = new Map();

const setSortTabRef = (el, idx) => {
  if (el) {
    sortTabRefs.set(idx, el?.$el || el);
  } else {
    sortTabRefs.delete(idx);
  }
};

const filters = reactive({
  stockState: initialRouteState.filters.stockState,
  brands: [...initialRouteState.filters.brands],
  categories: [...initialRouteState.filters.categories],
  series: [...initialRouteState.filters.series],
  sortBy: initialRouteState.filters.sortBy,
});

const previewDrawerFacetsFn = computed(() =>
  typeof previewSalesFilterFacets === 'function'
    ? (draftFilters) =>
        previewSalesFilterFacets({
          search: keyword.value.trim(),
          brands: draftFilters.brands,
          categories: draftFilters.categories,
          series: draftFilters.series,
          stockState: draftFilters.stockState,
          sortBy: draftFilters.sortBy,
        })
    : null
);

const isSearchRouteActive = () => {
  if (!isViewActive.value) return false;
  if (route.name) return route.name === 'SalesSearch';
  if (route.path) return route.path.replace(/\/+$/, '') === '/sales/search';
  return true;
};

const loadRecentSearches = () => {
  try {
    const raw = localStorage.getItem(RECENT_SEARCH_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    recentSearches.value = Array.isArray(parsed) ? parsed.slice(0, 6) : [];
  } catch {
    recentSearches.value = [];
  }
};

const recordRecentSearch = (term) => {
  const cleaned = String(term || '').trim();
  if (!cleaned) return;
  const next = [cleaned, ...recentSearches.value.filter((item) => item !== cleaned)].slice(0, 6);
  recentSearches.value = next;
  try {
    localStorage.setItem(RECENT_SEARCH_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* localStorage 不可用时静默忽略 */
  }
};

const clearRecentSearches = () => {
  recentSearches.value = [];
  try {
    localStorage.removeItem(RECENT_SEARCH_STORAGE_KEY);
  } catch {
    /* 静默忽略 */
  }
};

const sellableCategoryGroups = computed(() =>
  filterSellableCategoryGroups(filterOptions.value?.categoryGroups || [])
);

const quickCategoryChips = computed(() => {
  if (sellableCategoryGroups.value.length > 0) {
    return sellableCategoryGroups.value.map((group) => ({
      key: group.id || group.name,
      value: group.name,
      label: group.name,
      count: group.count,
      group,
    }));
  }
  const flat = Array.isArray(filterOptions.value?.categories)
    ? filterOptions.value.categories
    : [];
  return flat.map((cat) => ({
    key: cat,
    value: cat,
    label: cat,
    group: null,
  }));
});

const activeMajorCategoryGroup = computed(() =>
  resolveActiveMajorCategoryGroup(filters.categories, sellableCategoryGroups.value)
);

const isQuickCategoryActive = (cat) => {
  if (filters.categories.includes(cat.value)) return true;
  if (cat.group && Array.isArray(cat.group.children)) {
    return cat.group.children.some((child) => filters.categories.includes(child.name));
  }
  return false;
};

const clearCategoriesQuick = () => {
  if (filters.categories.length === 0) return;
  filters.categories = [];
  syncRouteQuery();
  fetchResults(1, false);
};

const selectQuickCategory = (cat) => {
  const value = typeof cat === 'string' ? cat : cat?.value;
  if (!value) return;
  const group = typeof cat === 'object' ? cat?.group : null;
  if (isQuickCategoryActive(typeof cat === 'object' ? cat : { value, group })) {
    const childNames = new Set((group?.children || []).map((c) => c.name));
    filters.categories = filters.categories.filter((c) => c !== value && !childNames.has(c));
  } else {
    filters.categories = [value];
  }
  syncRouteQuery();
  fetchResults(1, false);
};

const selectSubMajorAll = (group) => {
  filters.categories = toggleMajorCategorySelection(filters.categories, group);
  syncRouteQuery();
  fetchResults(1, false);
};

const toggleSubCategory = (group, childName) => {
  filters.categories = toggleMinorCategorySelection(filters.categories, group, childName);
  syncRouteQuery();
  fetchResults(1, false);
};

const searchIntentSuggestions = computed(() =>
  buildSearchFilterIntentSuggestions(keyword.value, filterOptions.value, filters)
);

const formatIntentLabel = (item) => {
  const prefix =
    item.kind === 'category'
      ? t('sales.filter.intentCategoryPrefix', '筛选品类')
      : t('sales.filter.intentBrandPrefix', '筛选品牌');
  return `${prefix} · ${item.label}`;
};

const applySearchIntent = (item) => {
  if (!item?.value) return;
  if (item.kind === 'category') {
    filters.categories = applyCategoryIntentSelection(
      filters.categories,
      item.value,
      sellableCategoryGroups.value
    );
  } else if (item.kind === 'brand') {
    if (!filters.brands.includes(item.value)) {
      filters.brands = [...filters.brands, item.value];
    }
  }
  keyword.value = '';
  syncRouteQuery();
  fetchResults(1, false);
};

const suggestedBrandTags = computed(() => {
  const recentSet = new Set(recentSearches.value.map((item) => item.toLowerCase()));
  const combined = [
    ...(filterOptions.value?.brands || []).slice(0, 4),
    ...(filterOptions.value?.series || []).slice(0, 4),
  ];
  return [...new Set(combined)]
    .filter((tag) => !recentSet.has(String(tag).toLowerCase()))
    .slice(0, 8);
});

const sortTabs = computed(() => [
  { value: '', label: t('sales.sort.comprehensive', '综合') },
  { value: 'stock', label: t('sales.sort.stock', '库存优先') },
  { value: 'updatedAt', label: t('sales.sort.latest', '最新上架') },
  { value: 'name', label: t('sales.sort.name', '名称排序') },
]);

const activeFilterCount = computed(() => {
  let count = 0;
  if (filters.stockState && filters.stockState !== 'all') count += 1;
  count += filters.brands.length;
  count += filters.categories.length;
  count += filters.series.length;
  if (filters.sortBy) count += 1;
  return count;
});

const showSuggestedBrandSection = computed(() => {
  if (suggestedBrandTags.value.length === 0) return false;
  const hasQuery = Boolean(keyword.value.trim()) || activeFilterCount.value > 0;
  return !hasQuery || (!loading.value && products.value.length === 0);
});

const activeFilterTags = computed(() => {
  const tags = [];
  if (filters.stockState === 'in_stock') {
    tags.push({
      id: 'stock:in_stock',
      kind: 'stockState',
      value: 'in_stock',
      label: t('sales.filter.inStockOnly', '仅看现货'),
    });
  } else if (filters.stockState === 'low_stock') {
    tags.push({
      id: 'stock:low',
      kind: 'stockState',
      value: 'low_stock',
      label: t('sales.filter.lowStock', '低库存预警'),
    });
  } else if (filters.stockState === 'out_of_stock') {
    tags.push({
      id: 'stock:out',
      kind: 'stockState',
      value: 'out_of_stock',
      label: t('sales.filter.outOfStockPreorder', '无现货可预订'),
    });
  }
  filters.categories.forEach((v) => tags.push({ id: `cat:${v}`, kind: 'categories', value: v, label: v }));
  filters.brands.forEach((v) => tags.push({ id: `brand:${v}`, kind: 'brands', value: v, label: v }));
  filters.series.forEach((v) => tags.push({ id: `series:${v}`, kind: 'series', value: v, label: v }));
  if (filters.sortBy) {
    const sortLabels = {
      stock: t('sales.sort.stock', '库存优先'),
      updatedAt: t('sales.sort.latest', '最新上架'),
      name: t('sales.sort.name', '名称排序'),
    };
    tags.push({
      id: `sort:${filters.sortBy}`,
      kind: 'sortBy',
      value: filters.sortBy,
      label: sortLabels[filters.sortBy] || filters.sortBy,
    });
  }
  return tags;
});

const getProductBagQty = (product) => {
  if (!product?.id || !product?.singleVariant?.id) return 0;
  return getBagItemQty(product.id, product.singleVariant.id);
};

const canLoadMore = computed(() => {
  const currentPage = Number(meta.value?.page || 1);
  const totalPages = Number(meta.value?.totalPages || 1);
  return currentPage < totalPages;
});

const syncRouteQuery = () => {
  if (!isSearchRouteActive() || typeof router.replace !== 'function') return;
  const nextQuery = buildSalesFilterRouteQuery(keyword.value, filters);
  if (areSalesRouteQueriesEqual(nextQuery, route.query || {})) {
    return;
  }
  Promise.resolve(router.replace({ name: 'SalesSearch', query: nextQuery })).catch(() => {});
};

const fetchResults = async (page = 1, append = false) => {
  await loadSalesProducts({
    search: keyword.value.trim(),
    brands: filters.brands,
    categories: filters.categories,
    series: filters.series,
    stockState: filters.stockState,
    sortBy: filters.sortBy,
    includeFilters: true,
    page,
    limit: 12,
    append,
  });
};

// 防抖搜索仅触发查询与同步 URL，不向历史写入未敲完的拼音半成品
const handleDebouncedSearch = () => {
  syncRouteQuery();
  fetchResults(1, false);
};

// 显式回车提交时才写入历史记录
const handleExplicitEnter = (e) => {
  if (e?.isComposing) return;
  const trimmed = keyword.value.trim();
  if (trimmed) recordRecentSearch(trimmed);
  syncRouteQuery();
};

const handleClearKeyword = () => {
  keyword.value = '';
  syncRouteQuery();
  fetchResults(1, false);
};

const applySuggestionTag = (tag) => {
  const nextVal = keyword.value.trim().toLowerCase() === String(tag).toLowerCase() ? '' : tag;
  keyword.value = nextVal;
  if (nextVal) recordRecentSearch(nextVal);
  syncRouteQuery();
  fetchResults(1, false);
};

const selectSort = (sortVal) => {
  if (filters.sortBy === sortVal) return;
  filters.sortBy = sortVal;
  syncRouteQuery();
  fetchResults(1, false);
};

const handleSortTabKeydown = (e, currentIdx) => {
  const list = sortTabs.value;
  if (!list.length) return;
  let nextIdx = null;
  if (e.key === 'ArrowRight') nextIdx = (currentIdx + 1) % list.length;
  else if (e.key === 'ArrowLeft') nextIdx = (currentIdx - 1 + list.length) % list.length;
  else if (e.key === 'Home') nextIdx = 0;
  else if (e.key === 'End') nextIdx = list.length - 1;
  if (nextIdx === null) return;
  e.preventDefault();
  selectSort(list[nextIdx].value);
  sortTabRefs.get(nextIdx)?.focus?.();
};

const removeActiveFilterTag = (tag) => {
  if (tag.kind === 'stockState') filters.stockState = 'all';
  else if (tag.kind === 'sortBy') filters.sortBy = '';
  else if (Array.isArray(filters[tag.kind])) {
    filters[tag.kind] = filters[tag.kind].filter((item) => item !== tag.value);
  }
  syncRouteQuery();
  fetchResults(1, false);
};

const clearFiltersOnly = () => {
  filters.stockState = 'all';
  filters.brands = [];
  filters.categories = [];
  filters.series = [];
  filters.sortBy = '';
  syncRouteQuery();
  fetchResults(1, false);
};

const handleApplyFilters = (next) => {
  filters.stockState = next.stockState || 'all';
  filters.brands = [...(next.brands || [])];
  filters.categories = [...(next.categories || [])];
  filters.series = [...(next.series || [])];
  filters.sortBy = next.sortBy || '';
  syncRouteQuery();
  fetchResults(1, false);
};

const clearSearchAndFilters = () => {
  keyword.value = '';
  filters.stockState = 'all';
  filters.brands = [];
  filters.categories = [];
  filters.series = [];
  filters.sortBy = '';
  syncRouteQuery();
  fetchResults(1, false);
};

const loadNextPage = () => {
  if (loadingMore.value || !canLoadMore.value) return;
  fetchResults(Number(meta.value?.page || 1) + 1, true);
};

const openProductDetail = (product) => {
  const searched = keyword.value.trim();
  if (searched) recordRecentSearch(searched);
  const matchedCode = product?.matchedUpstreamCode?.code || searched || undefined;
  navigateToProductDetail(router, product, route.fullPath || '/sales/search', {
    matchedCode,
  });
};

const handleQuickPreOrder = (product) => {
  if (product.singleVariant?.id) {
    const stock = Number(product.singleVariant.availableQuantity ?? product.availableQuantity ?? 0);
    const res = addBagItem({
      productId: product.id,
      variantId: product.singleVariant.id,
      productName: product.name,
      brand: product.brand || '',
      series: product.series || '',
      category: product.category || '',
      sku: product.singleVariant.sku || product.sku || '',
      specLabel: product.singleVariant.specLabel || '',
      imageUrl: resolveSalesImageUrl(product.primaryImage || product.images?.[0] || '') || null,
      availableStock: stock,
      replenishmentQuantity: Number(
        product.singleVariant.replenishmentQuantity ?? product.replenishmentQuantity ?? 0
      ),
      preorderQty: 1,
    });
    if (!res.ok) {
      showWarningToast(t('sales.bag.fullLimit', '预订袋最多可添加 50 项商品'));
      return;
    }
    showSuccessToast(
      stock > 0
        ? t('sales.bag.addedWithStockToast', { stock, qty: 1, total: res.item.preorderQty })
        : t('sales.bag.addedZeroStockToast', { qty: 1, total: res.item.preorderQty })
    );
    return;
  }
  openProductDetail(product);
};

const arraysEqual = (a = [], b = []) =>
  a.length === b.length && a.every((val, idx) => val === b[idx]);

const syncFromIncomingRouteQuery = () => {
  if (!isSearchRouteActive()) return;
  const parsed = parseSalesFilterRouteQuery(route.query || {});
  let changed = false;

  if (route.query?.q !== undefined && parsed.keyword !== keyword.value) {
    keyword.value = parsed.keyword;
    if (parsed.keyword.trim()) recordRecentSearch(parsed.keyword.trim());
    changed = true;
  }
  if (route.query?.stockState !== undefined && parsed.filters.stockState !== filters.stockState) {
    filters.stockState = parsed.filters.stockState;
    changed = true;
  }
  if (route.query?.sortBy !== undefined && parsed.filters.sortBy !== filters.sortBy) {
    filters.sortBy = parsed.filters.sortBy;
    changed = true;
  }
  if (
    (route.query?.category !== undefined || route.query?.categories !== undefined) &&
    !arraysEqual(parsed.filters.categories, filters.categories)
  ) {
    filters.categories = [...parsed.filters.categories];
    changed = true;
  }
  if (
    (route.query?.brand !== undefined || route.query?.brands !== undefined) &&
    !arraysEqual(parsed.filters.brands, filters.brands)
  ) {
    filters.brands = [...parsed.filters.brands];
    changed = true;
  }
  if (
    route.query?.series !== undefined &&
    !arraysEqual(parsed.filters.series, filters.series)
  ) {
    filters.series = [...parsed.filters.series];
    changed = true;
  }
  if (changed) {
    fetchResults(1, false);
  }
};

// 严格守卫 keep-alive 失活态：离页去商品详情或其他 Tab 时绝不清空搜索词与结果
watch(
  () => [
    route.query?.q,
    route.query?.stockState,
    route.query?.sortBy,
    route.query?.category,
    route.query?.categories,
    route.query?.brand,
    route.query?.brands,
    route.query?.series,
  ],
  () => {
    if (!isSearchRouteActive()) return;
    syncFromIncomingRouteQuery();
  }
);

onActivated(() => {
  isViewActive.value = true;
  syncFromIncomingRouteQuery();
});

onDeactivated(() => {
  isViewActive.value = false;
});

onMounted(() => {
  isViewActive.value = true;
  loadRecentSearches();
  if (keyword.value.trim()) {
    recordRecentSearch(keyword.value.trim());
  }
  fetchResults(1, false);
});
</script>
