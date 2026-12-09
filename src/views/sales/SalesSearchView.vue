<template>
  <div class="space-y-4">
    <!-- Sticky Focused Search Header (Screen 03: 返回键、搜索框与筛选入口始终固定吸顶) -->
    <SalesStickyHeader :stuck="isScrolled" :loading="isRefetching">
      <template #left>
        <AppButton
          variant="ghost"
          size="sm"
          :aria-label="t('common.back')"
          class="sales-spring-press min-h-11 min-w-11 !size-10 shrink-0 !rounded-full !p-0 text-(--text-main)"
          @click="navigateSalesWithMotion(router, '/sales', 'backward')"
        >
          <template #icon-left>
            <AppIcon name="chevron-left" class="size-5" />
          </template>
        </AppButton>
      </template>

      <div role="search" class="min-w-0 flex-1">
        <SearchInput
          v-model="keyword"
          :placeholder="t('sales.search.placeholder', '搜索商品名、品牌、系列或 SKU 款号')"
          input-class="!h-11 !rounded-lg !border-(--color-primary) !bg-(--bg-card) text-sm"
          :debounce="300"
          @search="handleSearch"
        />
      </div>

      <template #right>
        <div class="flex items-center gap-1.5">
          <AppButton
            variant="ghost"
            size="sm"
            :aria-label="t('sales.bag.title', '预订袋')"
            class="sales-spring-press relative min-h-11 min-w-11 !size-10 shrink-0 !rounded-full !p-0 text-(--text-main)"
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
            class="sales-spring-press !h-11 shrink-0 !rounded-lg !border-(--border-color) px-3"
            :class="activeFilterCount > 0 ? '!border-(--color-primary) !bg-(--bg-muted)' : ''"
            @click="filterDrawerOpen = true"
          >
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
    </SalesStickyHeader>

    <!-- Quick Recent & Suggested Tags Strip -->
    <div
      v-if="suggestionTags.length > 0"
      class="sales-editorial-scrollbar-none -mx-4 flex items-center gap-2 overflow-x-auto px-4 py-0.5 sm:mx-0 sm:px-0"
    >
      <SalesFilterChip
        v-for="tag in suggestionTags"
        :key="tag"
        :label="tag"
        :active="keyword.trim().toLowerCase() === tag.toLowerCase()"
        size="sm"
        @click="applySuggestionTag(tag)"
      />
    </div>

    <!-- Results Meta & Sort Bar -->
    <div
      class="flex flex-wrap items-center justify-between gap-2 border-y border-(--border-color) py-2.5 text-xs"
    >
      <span class="text-(--text-secondary)">
        {{ t('sales.search.foundCount', { count: meta.total || products.length }) }}
      </span>

      <div class="flex items-center gap-4" role="tablist" :aria-label="t('sales.filter.sortBy', '排序方式')">
        <AppButton
          v-for="item in sortTabs"
          :key="item.value"
          variant="link"
          size="sm"
          role="tab"
          :aria-selected="filters.sortBy === item.value"
          class="!min-h-8 !rounded-none !px-0 !text-xs !no-underline"
          :class="
            filters.sortBy === item.value
              ? 'border-b-2 border-(--color-primary) font-semibold text-(--text-main)'
              : 'text-(--text-muted) hover:text-(--text-main)'
          "
          @click="selectSort(item.value)"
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
    <div v-else-if="loading && products.length === 0" class="space-y-3">
      <div
        v-for="idx in 4"
        :key="idx"
        class="flex gap-3.5 rounded-lg border border-(--border-color) bg-(--bg-card) p-3"
      >
        <div class="aspect-[3/4] w-24 shrink-0 animate-pulse rounded-md bg-(--bg-muted)" />
        <div class="flex-1 space-y-2.5 py-1">
          <div class="h-3 w-24 animate-pulse rounded bg-(--bg-muted)" />
          <div class="h-4 w-3/4 animate-pulse rounded bg-(--bg-muted)" />
          <div class="h-3 w-28 animate-pulse rounded bg-(--bg-muted)" />
        </div>
      </div>
    </div>

    <!-- Empty State -->
    <AsyncStatePanel
      v-else-if="!loading && products.length === 0"
      state="empty"
      :title="t('sales.search.emptyTitle', '未找到匹配的可售商品')"
      :description="t('sales.search.emptyDesc', '尝试缩短款号关键词，或点击右上角调整筛选条件')"
    >
      <template #action>
        <AppButton variant="surface" size="sm" @click="clearSearchAndFilters">
          {{ t('sales.filter.reset', '重置筛选') }}
        </AppButton>
      </template>
    </AsyncStatePanel>

    <!-- 1-Column Horizontal Buyer Product Cards -->
    <section
      v-else
      class="space-y-3 transition-opacity duration-200"
      :class="isRefetching ? 'opacity-60' : 'opacity-100'"
      :aria-busy="isRefetching"
    >
      <SalesProductCard
        v-for="(product, index) in products"
        :key="product.id"
        :product="product"
        layout="row"
        :highlight-query="keyword"
        :priority="index < 2"
        :stagger-index="index"
        :quick-order-label="t('sales.catalog.quickAddBag', '+ 加预订')"
        :in-stock-label="t('sales.stock.inStock', '现货')"
        :replenishing-label="t('sales.stock.replenishing', '在途')"
        :out-of-stock-preorder-label="t('sales.stock.outOfStockPreorder', '无现货 · 可预订')"
        :out-of-stock-short-label="t('sales.stock.outOfStockShort', '无现货')"
        :unit-label="t('sales.stock.unit', '件')"
        @select="openProductDetail"
        @quick-order="handleQuickPreOrder"
      />

      <div v-if="canLoadMore" class="flex justify-center pt-2">
        <AppButton
          variant="surface"
          size="md"
          :loading="loadingMore"
          class="!rounded-full px-6"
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
      @apply="handleApplyFilters"
    />
  </div>
</template>

<script setup>
import { ref, reactive, computed, watch, onMounted } from 'vue';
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
import { resolveSalesImageUrl } from '@/utils/sales-editorial';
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
} = useSalesProducts();
const { isScrolled } = useSalesScrollChrome({ stuckThreshold: 10 });
const isRefetching = computed(() => loading.value && products.value.length > 0);

const keyword = ref(String(route.query.q || ''));
const filterDrawerOpen = ref(false);
const recentSearches = ref([]);

const filters = reactive({
  stockState: String(route.query.stockState || 'all'),
  brands: [],
  categories: [],
  series: [],
  sortBy: String(route.query.sortBy || ''),
});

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

const suggestionTags = computed(() => {
  const combined = [
    ...recentSearches.value,
    ...(filterOptions.value?.brands || []).slice(0, 3),
    ...(filterOptions.value?.series || []).slice(0, 3),
  ];
  return [...new Set(combined)].slice(0, 8);
});

const sortTabs = computed(() => [
  { value: '', label: t('sales.sort.comprehensive', '综合') },
  { value: 'stock', label: t('sales.sort.stock', '库存优先') },
  { value: 'updatedAt', label: t('sales.sort.latest', '最新上架') },
]);

const activeFilterCount = computed(() => {
  let count = 0;
  if (filters.stockState && filters.stockState !== 'all') count += 1;
  count += filters.brands.length;
  count += filters.categories.length;
  count += filters.series.length;
  return count;
});

const canLoadMore = computed(() => {
  const currentPage = Number(meta.value?.page || 1);
  const totalPages = Number(meta.value?.totalPages || 1);
  return currentPage < totalPages;
});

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

const handleSearch = () => {
  const trimmed = keyword.value.trim();
  if (trimmed) recordRecentSearch(trimmed);
  fetchResults(1, false);
};

const applySuggestionTag = (tag) => {
  keyword.value = keyword.value.trim() === tag ? '' : tag;
  handleSearch();
};

const selectSort = (sortVal) => {
  if (filters.sortBy === sortVal) return;
  filters.sortBy = sortVal;
  fetchResults(1, false);
};

const handleApplyFilters = (next) => {
  filters.stockState = next.stockState || 'all';
  filters.brands = [...(next.brands || [])];
  filters.categories = [...(next.categories || [])];
  filters.series = [...(next.series || [])];
  filters.sortBy = next.sortBy || '';
  fetchResults(1, false);
};

const clearSearchAndFilters = () => {
  keyword.value = '';
  filters.stockState = 'all';
  filters.brands = [];
  filters.categories = [];
  filters.series = [];
  filters.sortBy = '';
  fetchResults(1, false);
};

const loadNextPage = () => {
  if (loadingMore.value || !canLoadMore.value) return;
  fetchResults(Number(meta.value?.page || 1) + 1, true);
};

const openProductDetail = (product) => {
  navigateToProductDetail(router, product, route.fullPath || '/sales/search');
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
  navigateToProductDetail(router, product, route.fullPath || '/sales/search');
};

watch(
  () => route.query.q,
  (nextQ) => {
    const normalized = String(nextQ || '');
    if (normalized !== keyword.value) {
      keyword.value = normalized;
      fetchResults(1, false);
    }
  }
);

onMounted(() => {
  loadRecentSearches();
  if (keyword.value.trim()) {
    recordRecentSearch(keyword.value.trim());
  }
  fetchResults(1, false);
});
</script>
