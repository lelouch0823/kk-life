<template>
  <div
    class="space-y-3.5"
    :data-sales-keepalive-restored="keepAliveRestored ? 'true' : undefined"
  >
    <!-- Sticky Focused Search Header (独立搜索页：返回 + 自动聚焦随输随搜含拼音输入态 + 搜索按钮 / 预订袋) -->
    <SalesStickyHeader :stuck="isScrolled" :loading="isRefetching">
      <template #left>
        <AppButton
          variant="ghost"
          size="md"
          icon-only
          shape="pill"
          :aria-label="t('common.back')"
          class="sales-spring-press size-11 min-h-11 min-w-11 text-(--text-main)"
          @click="navigateSalesWithMotion(router, '/sales', 'backward')"
        >
          <template #icon-left>
            <AppIcon name="chevron-left" class="size-5" />
          </template>
        </AppButton>
      </template>

      <form
        role="search"
        class="flex min-w-0 flex-1 items-center gap-2"
        @submit.prevent="handleExplicitSubmit"
      >
        <div class="min-w-0 flex-1">
          <SearchInput
            ref="searchInputRef"
            v-model="keyword"
            :live-composition="true"
            :debounce="180"
            :placeholder="t('sales.search.placeholder', '搜索品名、拼音首字母、品牌或款号')"
            :input-class="
              keyword
                ? '!h-11 !rounded-full !border-(--border-hover) !bg-(--bg-card) !pr-10 !pl-9 placeholder:text-[13px] sm:placeholder:text-sm'
                : '!h-11 !rounded-full !border-(--border-hover) !bg-(--bg-card) !pr-4 !pl-9 placeholder:text-[13px] sm:placeholder:text-sm'
            "
            @live-input="handleLiveInput"
            @search="handleRealtimeSearch"
            @submit="handleExplicitSubmit"
            @clear="handleClearKeyword"
            @focus="handleSearchFocus"
            @blur="handleSearchBlur"
            @keydown="handleSearchInputKeydown"
          />
        </div>

        <AppButton
          v-if="visualSearchEnabled"
          type="button"
          variant="surface"
          size="md"
          icon-only
          shape="pill"
          data-testid="search-visual-trigger"
          :aria-label="t('sales.visualSearch.triggerAria', '拍照或以图搜图')"
          :title="t('sales.visualSearch.triggerLabel', '拍照识款')"
          class="sales-spring-press size-11 min-h-11 min-w-11 border-(--border-hover)"
          :class="
            activeVisualMode
              ? 'border-(--sales-gold-border) bg-(--sales-gold-soft) text-(--sales-gold-deep)'
              : 'text-(--text-main)'
          "
          @click="openVisualFilePicker()"
        >
          <template #icon-left>
            <AppIcon name="camera" class="size-[18px]" />
          </template>
        </AppButton>

        <AppButton
          v-if="showHeaderSubmitButton"
          type="submit"
          variant="primary"
          size="sm"
          shape="pill"
          data-testid="search-submit-btn"
          class="sales-spring-press h-11 min-h-11 px-4 text-xs font-medium"
        >
          {{ t('sales.search.submit', '搜索') }}
        </AppButton>
      </form>

      <template #right>
        <AppButton
          v-if="!showHeaderSubmitButton"
          variant="ghost"
          size="md"
          icon-only
          shape="pill"
          data-sales-bag-target="true"
          :aria-label="t('sales.bag.title', '预订袋')"
          class="sales-spring-press relative size-11 min-h-11 min-w-11 text-(--text-main)"
          :class="{ 'kk-bag-catching': bagCatching }"
          @click="openPreorderBag"
        >
          <template #icon-left>
            <AppIcon name="shopping-bag" class="size-5" />
          </template>
          <template #default>
            <InteractiveBadge
              :count="displayBagTotalQty"
              :pulse="bagCatchPulse"
              class="pointer-events-none absolute top-1 right-0.5"
            />
          </template>
        </AppButton>
      </template>
    </SalesStickyHeader>

    <!-- 状态 1：实时输入 / 拼音 IME 联想候选区 -->
    <SalesSearchLiveSuggest
      ref="liveSuggestRef"
      :visible="showLiveSuggestions"
      :loading="suggestLoading"
      :suggestions="liveSuggestions"
      :total-matched="suggestTotalMatched"
      :effective-query="effectiveQuery"
      @dismiss="dismissSuggestions"
      @select="handleSelectSuggestion"
      @fill="fillSuggestionIntoSearch"
      @view-all="commitAndDismissSuggestions"
    />

    <!-- 状态 2：独立搜索发现态（拍照识款 + 历史搜索 + 猜你想搜 + 品类热选） -->
    <SalesSearchDiscoveryPanel
      v-if="isDiscoveryMode"
      :visual-search-enabled="visualSearchEnabled"
      :highlight-visual-entry="highlightVisualEntry"
      :recent-searches="recentSearches"
      :recent-expanded="recentExpanded"
      :guess-pool="guessPool"
      :guess-hidden="guessHidden"
      :visible-guess-keywords="visibleGuessKeywords"
      :categories="discoveryCategories"
      :featured-products="discoveryFeaturedProducts"
      @open-visual-picker="openVisualFilePicker"
      @clear-recent="clearRecentSearches"
      @toggle-recent-expand="recentExpanded = !recentExpanded"
      @apply-tag="applySuggestionTag"
      @rotate-guess="rotateGuessPage"
      @toggle-guess-visibility="toggleGuessVisibility"
      @apply-discovery-keyword="applyDiscoveryKeyword"
      @browse-all="enterBrowseAllMode"
      @select-category="selectDiscoveryCategory"
      @select-product="openProductDetail"
    />

    <!-- 状态 3：搜索结果态（文本/筛选结果与以图搜图结果 + 二次筛选联动） -->
    <template v-else>
      <SalesSearchVisualBanner
        v-if="activeVisualMode"
        :preview-url="activeVisualPreviewUrl"
        :loading="visualLoading"
        :cache-hit="Boolean(visualMeta?.cacheHit)"
        :total="displayedTotal"
        :can-recrop="Boolean(activeVisualSourceFile)"
        @recrop="reopenVisualCropModal"
        @change="openVisualFilePicker()"
        @exit="exitVisualSearchMode()"
      />

      <SalesSearchControlBar
        v-model:sort-menu-open="sortMenuOpen"
        :active-visual-mode="activeVisualMode"
        :filters="filters"
        :sort-options="sortDropdownOptions"
        :active-sort-short-label="activeSortShortLabel"
        :view-mode="viewMode"
        :active-filter-count="activeFilterCount"
        :displayed-loading="displayedLoading"
        :displayed-products-count="displayedProducts.length"
        :displayed-total="displayedTotal"
        :active-filter-tags="activeFilterTags"
        @select-sort="selectSortOption"
        @toggle-quick-instock="toggleQuickInStock"
        @toggle-view-mode="toggleViewMode"
        @open-filter-drawer="openFilterDrawer"
        @remove-filter-tag="removeActiveFilterTag"
        @clear-filters="clearFiltersOnly"
      />

      <!-- 429 零超额配额熔断优雅回退面板 -->
      <section
        v-if="activeVisualMode && visualQuotaExceeded"
        data-testid="visual-quota-fallback"
        role="status"
        class="flex flex-col items-center justify-center rounded-2xl border border-(--border-warning) bg-(--bg-card) px-5 py-8 text-center shadow-card"
      >
        <div
          class="flex size-12 items-center justify-center rounded-full border border-(--border-warning) bg-(--color-warning-bg)/60 text-(--color-warning-text)"
        >
          <AppIcon name="shield-check" class="size-6" />
        </div>
        <h3 class="mt-3 text-base font-semibold text-(--text-main)">
          {{ t('sales.visualSearch.quotaExceededTitle', '今日以图搜图免费额度已用完') }}
        </h3>
        <p class="mt-1.5 max-w-sm text-xs leading-relaxed text-(--text-secondary)">
          {{
            t(
              'sales.visualSearch.quotaExceededDesc',
              '已自动开启零超额保护，可先使用拼音或关键词搜索，明日自动恢复额度。'
            )
          }}
        </p>
        <AppButton
          variant="primary"
          size="md"
          shape="pill"
          data-testid="visual-switch-to-text-btn"
          class="sales-spring-press mt-5 min-h-11 px-5"
          @click="switchFromVisualToTextSearch"
        >
          <template #icon-left>
            <AppIcon name="magnifying-glass" class="size-4" />
          </template>
          {{ t('sales.visualSearch.switchToTextBtn', '改用文字/拼音搜索') }}
        </AppButton>
      </section>

      <!-- Error State -->
      <AsyncStatePanel
        v-else-if="!displayedLoading && displayedError"
        state="error"
        :description="displayedError"
        @retry="activeVisualMode ? executeVisualSearch() : fetchResults(1, false)"
      />

      <!-- Loading Skeleton（精准匹配网格或列表布局，杜绝 CLS） -->
      <div
        v-else-if="displayedLoading && displayedProducts.length === 0"
        role="status"
        aria-busy="true"
        :aria-label="
          activeVisualMode
            ? t('sales.visualSearch.recognizing', '识别中...')
            : t('sales.search.searching', '正在检索在售商品...')
        "
        data-testid="search-loading-skeleton"
        :class="
          viewMode === 'grid'
            ? 'grid grid-cols-2 gap-2.5 min-[360px]:gap-3 sm:grid-cols-3 lg:grid-cols-4'
            : 'grid grid-cols-1 gap-3 md:grid-cols-2'
        "
      >
        <template v-if="viewMode === 'grid'">
          <div
            v-for="idx in 6"
            :key="`grid-sk-${idx}`"
            :style="{ '--sales-skeleton-idx': idx - 1 }"
            class="flex flex-col overflow-hidden rounded-lg border border-(--border-color) bg-(--bg-card)"
          >
            <div
              class="sales-skeleton-shimmer sales-skeleton-frame aspect-square border-b border-(--border-subtle)"
            />
            <div class="flex-1 space-y-2 px-2.5 pt-2.5 pb-2 sm:px-3">
              <div class="sales-skeleton-shimmer h-2.5 w-16 rounded-full" />
              <div class="sales-skeleton-shimmer h-4 w-full rounded" />
              <div class="sales-skeleton-shimmer h-3 w-20 rounded" />
            </div>
            <div
              class="flex items-center justify-between border-t border-(--border-subtle) px-2.5 py-2 sm:px-3"
            >
              <div class="sales-skeleton-shimmer h-5 w-14 rounded" />
              <div class="sales-skeleton-shimmer h-8 w-16 rounded-full" />
            </div>
          </div>
        </template>
        <template v-else>
          <div
            v-for="idx in 6"
            :key="`row-sk-${idx}`"
            :style="{ '--sales-skeleton-idx': idx - 1 }"
            class="flex flex-col gap-2.5 rounded-lg border border-(--border-color) bg-(--bg-card) p-3"
          >
            <div class="flex gap-3">
              <div
                class="sales-skeleton-shimmer sales-skeleton-frame aspect-square w-20 shrink-0 rounded-md min-[360px]:w-24"
              />
              <div class="flex-1 space-y-2 py-0.5">
                <div class="sales-skeleton-shimmer h-2.5 w-24 rounded" />
                <div class="sales-skeleton-shimmer h-4 w-4/5 rounded" />
                <div class="sales-skeleton-shimmer h-3 w-28 rounded" />
                <div class="sales-skeleton-shimmer h-3 w-20 rounded-full" />
              </div>
            </div>
            <div class="flex items-center justify-between border-t border-(--border-subtle) pt-2">
              <div class="sales-skeleton-shimmer h-5 w-16 rounded" />
              <div class="sales-skeleton-shimmer h-8 w-20 rounded-full" />
            </div>
          </div>
        </template>
      </div>

      <!-- Empty State -->
      <AsyncStatePanel
        v-else-if="!displayedLoading && displayedProducts.length === 0"
        state="empty"
        :title="
          activeVisualMode
            ? t('sales.visualSearch.emptyTitle', '未找到匹配的相似商品')
            : t('sales.search.emptyTitle', '未找到匹配的在售商品')
        "
        :description="
          activeVisualMode
            ? t(
                'sales.visualSearch.emptyDesc',
                '可尝试放大框选单件器皿主体，或清除部分筛选条件后重试。'
              )
            : t('sales.search.emptyDesc', '尝试拼音、简称或缩短款号，也可点击筛选调整条件')
        "
      >
        <template #action>
          <div class="flex flex-wrap items-center justify-center gap-2">
            <AppButton
              v-if="activeVisualMode && activeVisualSourceFile"
              variant="primary"
              size="sm"
              class="min-h-11 px-4"
              @click="reopenVisualCropModal"
            >
              {{ t('sales.visualSearch.recropBtn', '重框选') }}
            </AppButton>
            <AppButton
              variant="surface"
              size="sm"
              class="min-h-11 px-4"
              @click="activeVisualMode ? clearFiltersOnly() : clearSearchAndFilters()"
            >
              {{ t('sales.filter.reset', '清空选择') }}
            </AppButton>
          </div>
        </template>
      </AsyncStatePanel>

      <!-- Responsive Product Results -->
      <section
        v-else
        class="space-y-3 transition-opacity duration-200"
        :class="isRefetching ? 'opacity-75' : 'opacity-100'"
        :aria-busy="isRefetching"
      >
        <div
          data-testid="search-results-container"
          :data-layout="viewMode"
          :class="
            viewMode === 'grid'
              ? 'grid grid-cols-2 gap-2.5 min-[360px]:gap-3 sm:grid-cols-3 lg:grid-cols-4'
              : 'grid grid-cols-1 gap-3 md:grid-cols-2'
          "
        >
          <SalesProductCard
            v-for="(product, index) in displayedProducts"
            :key="product.id"
            :product="product"
            :layout="viewMode"
            :highlight-query="activeVisualMode ? '' : effectiveQuery"
            :priority="index < 2"
            :stagger-index="index % 12"
            :bag-qty="getProductBagQty(product)"
            show-favorite
            :favorited="isFavorited(product.id)"
            :favorite-pending="isProductPending(product.id)"
            @select="openProductDetail"
            @quick-order="handleQuickPreOrder"
            @toggle-favorite="handleToggleFavorite"
          />
        </div>

        <div
          v-if="!activeVisualMode && loadingMore"
          aria-hidden="true"
          data-testid="search-loadmore-skeleton"
          :class="
            viewMode === 'grid'
              ? 'grid grid-cols-2 gap-2.5 min-[360px]:gap-3 sm:grid-cols-3 lg:grid-cols-4'
              : 'grid grid-cols-1 gap-3 md:grid-cols-2'
          "
        >
          <div
            v-for="idx in 2"
            :key="`search-more-sk-${idx}`"
            class="flex flex-col gap-2.5 rounded-lg border border-(--border-color) bg-(--bg-card) p-3"
          >
            <div class="flex gap-3">
              <div
                class="sales-skeleton-shimmer aspect-square w-20 shrink-0 rounded-md min-[360px]:w-24"
              />
              <div class="flex-1 space-y-2 py-0.5">
                <div class="sales-skeleton-shimmer h-2.5 w-24 rounded" />
                <div class="sales-skeleton-shimmer h-4 w-4/5 rounded" />
                <div class="sales-skeleton-shimmer h-3 w-28 rounded" />
              </div>
            </div>
            <div class="flex items-center justify-between border-t border-(--border-subtle) pt-2">
              <div class="sales-skeleton-shimmer h-5 w-16 rounded" />
              <div class="sales-skeleton-shimmer h-8 w-20 rounded-full" />
            </div>
          </div>
        </div>

        <div v-if="displayedCanLoadMore" class="flex justify-center pt-2">
          <AppButton
            variant="surface"
            size="md"
            shape="pill"
            :loading="loadingMore"
            :loading-text="t('sales.common.loading', '加载中')"
            class="sales-spring-press min-h-11 px-6"
            @click="loadNextPage"
          >
            {{ t('sales.catalog.loadMore', '加载更多商品') }}
          </AppButton>
        </div>
      </section>
    </template>

    <!-- 双栏全部筛选抽屉 -->
    <SalesFilterDrawer
      v-model="filterDrawerOpen"
      :filters="filters"
      :options="filterOptions"
      :result-count="displayedTotal"
      :preview-facets="activeVisualMode ? null : previewDrawerFacetsFn"
      @apply="handleApplyFilters"
    />

    <!-- 隐藏式拍照/相册选择器 + 框选裁剪去背景弹窗 -->
    <FilePickerTrigger
      ref="visualFilePickerRef"
      accept="image/jpeg,image/png,image/webp"
      @select="handleVisualFileSelected"
    />
    <SalesVisualCropModal
      v-model="visualCropModalOpen"
      :file="pendingVisualFile"
      :initial-crop="pendingVisualInitialCrop"
      @confirm="handleVisualCropConfirmed"
      @repick="openVisualFilePicker()"
    />
  </div>
</template>

<script setup>
import {
  ref,
  computed,
  inject,
  nextTick,
  watch,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
} from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useSalesProducts } from '@/composables/useSalesProducts';
import { useSalesPreorderBag } from '@/composables/sales/useSalesPreorderBag';
import { useSalesFlyToBag } from '@/composables/sales/useSalesFlyToBag';
import { useSalesFavorites } from '@/composables/sales/useSalesFavorites';
import { useSalesProductActions } from '@/composables/sales/useSalesProductActions';
import {
  createDefaultSalesFilters,
  useSalesCatalogQuery,
} from '@/composables/sales/useSalesCatalogQuery';
import { useScopedStorage } from '@/composables/useScopedStorage';
import {
  navigateSalesWithMotion,
  navigateToProductDetail,
} from '@/composables/sales/useSalesTransition';
import { useSalesScrollChrome } from '@/composables/sales/useSalesScrollChrome';
import {
  applyCategoryIntentSelection,
  buildSalesFilterRouteQuery,
  filterSellableCategoryGroups,
  parseSalesFilterRouteQuery,
} from '@/utils/sales-filter-query';
import { validateRawImageFile } from '@/utils/visual-search-image';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import InteractiveBadge from '@/components/ui/InteractiveBadge.vue';
import FilePickerTrigger from '@/components/ui/FilePickerTrigger.vue';
import SearchInput from '@/components/ui/SearchInput.vue';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';
import SalesProductCard from '@/design-system/composed/sales/SalesProductCard.vue';
import SalesStickyHeader from '@/design-system/composed/sales/SalesStickyHeader.vue';
import SalesFilterDrawer from '@/components/sales/SalesFilterDrawer.vue';
import SalesVisualCropModal from '@/components/sales/SalesVisualCropModal.vue';
import SalesSearchLiveSuggest from '@/components/sales/SalesSearchLiveSuggest.vue';
import SalesSearchDiscoveryPanel from '@/components/sales/SalesSearchDiscoveryPanel.vue';
import SalesSearchVisualBanner from '@/components/sales/SalesSearchVisualBanner.vue';
import SalesSearchControlBar from '@/components/sales/SalesSearchControlBar.vue';

defineOptions({ name: 'SalesSearchView' });

const route = useRoute();
const router = useRouter();
const { t } = useI18n();
const { warning: showWarningToast } = useToast();
const salesContext = inject('salesContext', {});
const salespersonScopeId = computed(() => salesContext?.salesperson?.value?.id || null);

const {
  totalPreorderQty: bagTotalQty,
  getItemQty: getBagItemQty,
  openDrawer: openPreorderBag,
} = useSalesPreorderBag();
const { bagCatching, bagCatchPulse, resolveDisplayBagQty } = useSalesFlyToBag();
const displayBagTotalQty = computed(() => resolveDisplayBagQty(bagTotalQty.value));
const { isFavorited, isProductPending } = useSalesFavorites();
const { quickAddProductToBag, handleToggleProductFavorite } = useSalesProductActions();

const handleToggleFavorite = (product) =>
  handleToggleProductFavorite(product, { notifyOnSuccess: true });

const {
  products,
  loading,
  loadingMore,
  visualLoading: visualSearchApiLoading = ref(false),
  error,
  meta,
  filterOptions,
  loadSalesProducts,
  previewSalesFilterFacets,
  fetchSalesSearchSuggestions,
  fetchSalesVisualSearchStatus,
  searchSalesProductsByImage,
} = useSalesProducts();
const { isScrolled } = useSalesScrollChrome({ stuckThreshold: 10 });

const isViewActive = ref(true);
const searchInputRef = ref(null);
const liveSuggestRef = ref(null);
let isSearchUnmounted = false;

// 以图搜图（拍照/选图/框选/结果/429零超额保护）状态
const visualSearchStatus = ref({ enabled: false, available: false });
const visualSearchEnabled = computed(() => Boolean(visualSearchStatus.value?.enabled));
const visualFilePickerRef = ref(null);
const visualCropModalOpen = ref(false);
const pendingVisualFile = ref(null);
const pendingVisualInitialCrop = ref(null);
const highlightVisualEntry = ref(false);
let visualEntryHighlightTimer = null;

const activeVisualMode = ref(false);
const activeVisualBlob = ref(null);
const activeVisualPreviewUrl = ref('');
const activeVisualSourceFile = ref(null);
const activeVisualCropRect = ref(null);
const visualProducts = ref([]);
const visualMeta = ref(null);
const visualError = ref('');
const visualQuotaExceeded = ref(false);
const visualLoading = computed(() => Boolean(visualSearchApiLoading?.value));

// 账号隔离本地偏好（历史搜索 / 猜你想搜隐藏态 / 网格列表视图），登出时自动清桶
const recentSearchesStore = useScopedStorage('kk_sales_recent_product_searches', [], {
  scopeId: salespersonScopeId,
  legacyKey: 'kk_sales_recent_product_searches',
  deserialize: (raw) => {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, 10) : [];
  },
});
const guessHiddenStore = useScopedStorage('kk_sales_search_guess_hidden', false, {
  scopeId: salespersonScopeId,
  legacyKey: 'kk_sales_search_guess_hidden',
  deserialize: (raw) => raw === '1' || raw === 'true',
  serialize: (val) => (val ? '1' : '0'),
});
const viewModeStore = useScopedStorage('kk_sales_search_view_layout', 'row', {
  scopeId: salespersonScopeId,
  legacyKey: 'kk_sales_search_view_layout',
  deserialize: (raw) => (raw === 'grid' || raw === 'row' ? raw : 'row'),
  serialize: (val) => val,
});

const recentSearches = recentSearchesStore.state;
const guessHidden = guessHiddenStore.state;
const viewMode = viewModeStore.state;
const recentExpanded = ref(false);
const guessPage = ref(0);

const recordRecentSearch = (term) => {
  const cleaned = String(term || '').trim();
  if (!cleaned) return;
  const next = [cleaned, ...recentSearches.value.filter((item) => item !== cleaned)].slice(0, 10);
  recentSearchesStore.write(next);
};

const clearRecentSearches = () => {
  recentExpanded.value = false;
  recentSearchesStore.remove();
};

const toggleGuessVisibility = () => {
  guessHiddenStore.write(!guessHidden.value);
};

const toggleViewMode = () => {
  viewModeStore.write(viewMode.value === 'row' ? 'grid' : 'row');
};

const rotateGuessPage = () => {
  guessPage.value += 1;
};

// 实时同步 IME 拼音未上屏阶段与常规输入（如 h'h's / m'g）
const liveTypingQuery = ref('');
const isInputFocused = ref(false);
const suggestPanelOpen = ref(false);
const browseAllActive = ref(route.query?.browse === '1');
const filterDrawerOpen = ref(false);
const sortMenuOpen = ref(false);

const discoveryData = ref({
  hotKeywords: [],
  categories: [],
  featuredProducts: [],
});
const liveSuggestions = ref([]);
const suggestTotalMatched = ref(0);
const suggestLoading = ref(false);
const pendingRealtimeSearch = ref(false);
let suggestDebounceTimer = null;

// URL-First 单向查询源：浏览器后退或外部跳转全量回填缺失维度为默认值，彻底根治筛选残留与双写竞态
const {
  keyword,
  filters,
  isRouteActive,
  activeFilterCount,
  hydrateFromQuery,
  commitToUrl,
} = useSalesCatalogQuery({
  route,
  router,
  routeName: 'SalesSearch',
  isActive: () => isViewActive.value,
  onExternalQueryChange: ({ keyword: nextKw }) => {
    liveTypingQuery.value = nextKw;
    if (nextKw.trim()) recordRecentSearch(nextKw.trim());
    browseAllActive.value = route.query?.browse === '1';
    if (activeVisualMode.value && (nextKw.trim() || route.query?.browse === '1')) {
      exitVisualSearchMode({ silent: true });
    }
    if (!isDiscoveryMode.value) {
      fetchResults(1, false);
    }
  },
});

liveTypingQuery.value = keyword.value;

const effectiveQuery = computed(() =>
  String(liveTypingQuery.value || keyword.value || '').trim()
);

const hasPriceFilter = computed(
  () => filters.value.minPrice !== null || filters.value.maxPrice !== null
);

const isDiscoveryMode = computed(
  () =>
    !activeVisualMode.value &&
    !effectiveQuery.value &&
    activeFilterCount.value === 0 &&
    !browseAllActive.value
);

const isRefetching = computed(() =>
  activeVisualMode.value
    ? visualLoading.value && visualProducts.value.length > 0
    : loading.value && products.value.length > 0
);

const displayedProducts = computed(() =>
  activeVisualMode.value ? visualProducts.value : products.value
);

const displayedTotal = computed(() =>
  activeVisualMode.value
    ? (visualMeta.value?.totalMatched ?? visualProducts.value.length)
    : (meta.value?.total || products.value.length)
);

const displayedLoading = computed(() =>
  activeVisualMode.value
    ? visualLoading.value
    : Boolean(loading.value || pendingRealtimeSearch.value)
);

const displayedError = computed(() =>
  activeVisualMode.value ? (visualQuotaExceeded.value ? '' : visualError.value) : error.value
);

const canLoadMore = computed(() => {
  const currentPage = Number(meta.value?.page || 1);
  const totalPages = Number(meta.value?.totalPages || 1);
  return currentPage < totalPages;
});

const displayedCanLoadMore = computed(() => (activeVisualMode.value ? false : canLoadMore.value));

const showLiveSuggestions = computed(
  () =>
    Boolean(effectiveQuery.value) &&
    suggestPanelOpen.value &&
    (suggestLoading.value || liveSuggestions.value.length > 0)
);

const showHeaderSubmitButton = computed(
  () => isDiscoveryMode.value || isInputFocused.value || showLiveSuggestions.value
);

const previewDrawerFacetsFn = computed(() =>
  typeof previewSalesFilterFacets === 'function'
    ? (draftFilters) =>
        previewSalesFilterFacets({
          search: effectiveQuery.value,
          brands: draftFilters.brands,
          categories: draftFilters.categories,
          series: draftFilters.series,
          stockState: draftFilters.stockState,
          sortBy: draftFilters.sortBy,
          sortOrder: draftFilters.sortOrder,
          minPrice: draftFilters.minPrice,
          maxPrice: draftFilters.maxPrice,
        })
    : null
);

const sellableCategoryGroups = computed(() =>
  filterSellableCategoryGroups(filterOptions.value?.categoryGroups || [])
);

const guessPool = computed(() => {
  if (
    Array.isArray(discoveryData.value?.hotKeywords) &&
    discoveryData.value.hotKeywords.length > 0
  ) {
    return discoveryData.value.hotKeywords;
  }
  const fallback = [];
  const seen = new Set();
  const pushFallback = (text, kind) => {
    const clean = String(text || '').trim();
    if (!clean || seen.has(clean.toLowerCase())) return;
    seen.add(clean.toLowerCase());
    fallback.push({ text: clean, kind });
  };
  for (const cat of filterOptions.value?.categories || []) pushFallback(cat, 'category');
  for (const brand of filterOptions.value?.brands || []) pushFallback(brand, 'brand');
  for (const ser of filterOptions.value?.series || []) pushFallback(ser, 'keyword');
  return fallback;
});

const visibleGuessKeywords = computed(() => {
  const pool = guessPool.value;
  if (pool.length <= 8) return pool;
  const pageCount = Math.ceil(pool.length / 8);
  const offset = (guessPage.value % pageCount) * 8;
  const slice = pool.slice(offset, offset + 8);
  if (slice.length < 8) {
    return [...slice, ...pool.slice(0, 8 - slice.length)];
  }
  return slice;
});

const discoveryCategories = computed(() => {
  if (
    Array.isArray(discoveryData.value?.categories) &&
    discoveryData.value.categories.length > 0
  ) {
    return discoveryData.value.categories;
  }
  return sellableCategoryGroups.value.map((g) => ({
    id: g.id,
    name: g.name,
    count: g.count || 0,
  }));
});

const discoveryFeaturedProducts = computed(() =>
  Array.isArray(discoveryData.value?.featuredProducts) ? discoveryData.value.featuredProducts : []
);

const sortDropdownOptions = computed(() => [
  {
    key: 'default',
    sortBy: '',
    sortOrder: '',
    shortLabel: t('sales.sort.comprehensive', '综合'),
    label: t('sales.sort.recommended', '综合推荐'),
  },
  {
    key: 'price-desc',
    sortBy: 'price',
    sortOrder: 'desc',
    shortLabel: t('sales.sort.priceDescShort', '价格 ↓'),
    label: t('sales.sort.priceDesc', '价格从高到低'),
  },
  {
    key: 'price-asc',
    sortBy: 'price',
    sortOrder: 'asc',
    shortLabel: t('sales.sort.priceAscShort', '价格 ↑'),
    label: t('sales.sort.priceAsc', '价格从低到高'),
  },
  {
    key: 'stock',
    sortBy: 'stock',
    sortOrder: 'desc',
    shortLabel: t('sales.sort.stock', '库存优先'),
    label: t('sales.sort.stock', '库存优先'),
  },
  {
    key: 'updatedAt',
    sortBy: 'updatedAt',
    sortOrder: 'desc',
    shortLabel: t('sales.sort.latest', '最新上架'),
    label: t('sales.sort.latest', '最新上架'),
  },
  {
    key: 'name',
    sortBy: 'name',
    sortOrder: 'asc',
    shortLabel: t('sales.sort.name', '名称排序'),
    label: t('sales.sort.name', '名称排序'),
  },
]);

const isSortOptionActive = (option) => {
  if (!option.sortBy) return !filters.value.sortBy;
  if (filters.value.sortBy !== option.sortBy) return false;
  if (option.sortBy === 'price') {
    return (filters.value.sortOrder || 'desc') === option.sortOrder;
  }
  return true;
};

const activeSortShortLabel = computed(() => {
  const active = sortDropdownOptions.value.find((opt) => isSortOptionActive(opt));
  return active?.shortLabel || t('sales.sort.comprehensive', '综合');
});

const activeFilterTags = computed(() => {
  const f = filters.value;
  const tags = [];
  if (f.stockState === 'in_stock') {
    tags.push({
      id: 'stock:in_stock',
      kind: 'stockState',
      value: 'in_stock',
      label: t('sales.filter.inStockOnly', '仅看现货'),
    });
  } else if (f.stockState === 'low_stock') {
    tags.push({
      id: 'stock:low',
      kind: 'stockState',
      value: 'low_stock',
      label: t('sales.filter.lowStock', '低库存预警'),
    });
  } else if (f.stockState === 'out_of_stock') {
    tags.push({
      id: 'stock:out',
      kind: 'stockState',
      value: 'out_of_stock',
      label: t('sales.filter.outOfStockPreorder', '无现货可预订'),
    });
  }
  f.categories.forEach((v) =>
    tags.push({ id: `cat:${v}`, kind: 'categories', value: v, label: v })
  );
  if (hasPriceFilter.value) {
    const label =
      f.minPrice !== null && f.maxPrice !== null
        ? t('sales.filter.priceTagRange', { min: f.minPrice, max: f.maxPrice })
        : f.minPrice !== null
          ? t('sales.filter.priceTagMin', { min: f.minPrice })
          : t('sales.filter.priceTagMax', { max: f.maxPrice });
    tags.push({ id: 'price:range', kind: 'price', value: 'price', label });
  }
  f.brands.forEach((v) => tags.push({ id: `brand:${v}`, kind: 'brands', value: v, label: v }));
  f.series.forEach((v) => tags.push({ id: `series:${v}`, kind: 'series', value: v, label: v }));
  if (f.sortBy) {
    const activeSort = sortDropdownOptions.value.find((o) => isSortOptionActive(o));
    tags.push({
      id: `sort:${f.sortBy}:${f.sortOrder || ''}`,
      kind: 'sortBy',
      value: f.sortBy,
      label: activeSort?.label || f.sortBy,
    });
  }
  return tags;
});

const syncRouteQuery = ({ preserveKeywordRef = false } = {}) => {
  if (!isRouteActive.value) return;
  const canonical = buildSalesFilterRouteQuery(effectiveQuery.value, filters.value);
  const extraParams =
    browseAllActive.value && Object.keys(canonical).length === 0
      ? { browse: '1' }
      : undefined;
  commitToUrl(effectiveQuery.value, filters.value, extraParams, { preserveKeywordRef });
};

const loadDiscoveryData = async () => {
  if (typeof fetchSalesSearchSuggestions !== 'function') return;
  const res = await fetchSalesSearchSuggestions('', { limit: 10 });
  if (res?.ok && res.discovery) {
    discoveryData.value = res.discovery;
  }
};

const clearSuggestTimer = () => {
  if (suggestDebounceTimer) {
    clearTimeout(suggestDebounceTimer);
    suggestDebounceTimer = null;
  }
};

const scheduleLiveSuggestions = (rawValue) => {
  clearSuggestTimer();
  const trimmed = String(rawValue || '').trim();
  if (!trimmed) {
    liveSuggestions.value = [];
    suggestTotalMatched.value = 0;
    suggestLoading.value = false;
    suggestPanelOpen.value = false;
    return;
  }
  if (typeof fetchSalesSearchSuggestions !== 'function') return;

  suggestPanelOpen.value = true;
  suggestLoading.value = true;
  suggestDebounceTimer = setTimeout(async () => {
    suggestDebounceTimer = null;
    const res = await fetchSalesSearchSuggestions(trimmed, { limit: 10 });
    if (res?.stale || isSearchUnmounted || !suggestPanelOpen.value || trimmed !== effectiveQuery.value) {
      return;
    }
    suggestLoading.value = false;
    if (res?.ok) {
      liveSuggestions.value = Array.isArray(res.suggestions) ? res.suggestions : [];
      suggestTotalMatched.value = Number(res.totalMatched || 0);
    } else {
      liveSuggestions.value = [];
      suggestTotalMatched.value = 0;
    }
  }, 100);
};

// ---------------- 以图搜图（拍照 / 选图 / 粘贴 / 框选 / 二次筛选 / 429 回退） ----------------
const clearVisualEntryHighlight = () => {
  highlightVisualEntry.value = false;
  if (visualEntryHighlightTimer) {
    clearTimeout(visualEntryHighlightTimer);
    visualEntryHighlightTimer = null;
  }
};

const revokeActiveVisualPreview = () => {
  if (activeVisualPreviewUrl.value && activeVisualPreviewUrl.value.startsWith('blob:')) {
    try {
      URL.revokeObjectURL(activeVisualPreviewUrl.value);
    } catch {
      /* 忽略环境无 revokeObjectURL */
    }
  }
  activeVisualPreviewUrl.value = '';
};

const probeVisualSearchStatus = async () => {
  if (typeof fetchSalesVisualSearchStatus !== 'function') return;
  const status = await fetchSalesVisualSearchStatus();
  if (!isSearchUnmounted && status && typeof status === 'object') {
    visualSearchStatus.value = status;
  }
};

const openVisualFilePicker = (options = {}) => {
  clearVisualEntryHighlight();
  sortMenuOpen.value = false;
  suggestPanelOpen.value = false;
  visualFilePickerRef.value?.open?.(options);
};

const handleVisualFileSelected = (file) => {
  const checked = validateRawImageFile(file);
  if (!checked.ok) {
    if (checked.reason === 'TOO_LARGE') {
      showWarningToast(
        t('sales.visualSearch.tooLarge', '所选图片体积过大，请选择 20MB 以内的照片')
      );
    } else {
      showWarningToast(
        t('sales.visualSearch.invalidType', '仅支持 JPG、PNG 或 WebP 格式图片')
      );
    }
    return;
  }
  pendingVisualFile.value = file;
  pendingVisualInitialCrop.value = null;
  visualCropModalOpen.value = true;
};

const reopenVisualCropModal = () => {
  if (!activeVisualSourceFile.value) return;
  pendingVisualFile.value = activeVisualSourceFile.value;
  pendingVisualInitialCrop.value = activeVisualCropRect.value
    ? { ...activeVisualCropRect.value }
    : null;
  visualCropModalOpen.value = true;
};

const executeVisualSearch = async () => {
  if (!activeVisualBlob.value || typeof searchSalesProductsByImage !== 'function') return;
  visualError.value = '';
  visualQuotaExceeded.value = false;

  const f = filters.value;
  const res = await searchSalesProductsByImage(activeVisualBlob.value, {
    brands: f.brands,
    categories: f.categories,
    series: f.series,
    stockState: f.stockState,
    minPrice: f.minPrice,
    maxPrice: f.maxPrice,
    limit: 24,
  });

  if (res?.stale) return;

  if (res?.ok) {
    visualProducts.value = Array.isArray(res.items) ? res.items : [];
    visualMeta.value = res.meta || null;
    visualError.value = '';
    visualQuotaExceeded.value = false;
    return;
  }

  visualProducts.value = [];
  visualMeta.value = null;

  if (res?.errorCode === 'VISUAL_SEARCH_QUOTA_EXCEEDED') {
    visualQuotaExceeded.value = true;
    visualError.value = '';
    return;
  }
  if (res?.errorCode === 'VISUAL_SEARCH_RATE_LIMITED') {
    const msg = t('sales.visualSearch.rateLimitedToast', '拍照识款过于频繁，请稍后再试');
    showWarningToast(msg);
    visualError.value = res.error || msg;
    return;
  }
  if (
    res?.errorCode === 'VISUAL_SEARCH_DISABLED' ||
    res?.errorCode === 'VISUAL_SEARCH_INDEX_NOT_READY' ||
    res?.errorCode === 'VISUAL_PROVIDER_NOT_CONFIGURED'
  ) {
    const msg = t(
      'sales.visualSearch.unavailableToast',
      '以图搜图服务暂未就绪，请先使用关键词或拼音搜索'
    );
    showWarningToast(msg);
    visualError.value = res.error || msg;
    return;
  }
  visualError.value =
    res?.error || t('sales.visualSearch.compressFailed', '图片处理失败，请重新选图');
};

const handleVisualCropConfirmed = async (payload) => {
  if (!payload?.blob) return;
  visualCropModalOpen.value = false;
  revokeActiveVisualPreview();
  activeVisualMode.value = true;
  activeVisualBlob.value = payload.blob;
  activeVisualPreviewUrl.value = payload.previewUrl || '';
  activeVisualSourceFile.value = pendingVisualFile.value;
  activeVisualCropRect.value = payload.cropRect ? { ...payload.cropRect } : null;

  clearSuggestTimer();
  keyword.value = '';
  liveTypingQuery.value = '';
  liveSuggestions.value = [];
  suggestPanelOpen.value = false;
  pendingRealtimeSearch.value = false;
  browseAllActive.value = false;
  isInputFocused.value = false;
  searchInputRef.value?.blur?.();
  syncRouteQuery();
  await executeVisualSearch();
};

const exitVisualSearchMode = ({ silent = false } = {}) => {
  const wasVisual = activeVisualMode.value;
  revokeActiveVisualPreview();
  activeVisualMode.value = false;
  activeVisualBlob.value = null;
  activeVisualSourceFile.value = null;
  activeVisualCropRect.value = null;
  visualProducts.value = [];
  visualMeta.value = null;
  visualError.value = '';
  visualQuotaExceeded.value = false;
  if (!silent && wasVisual && !isDiscoveryMode.value) {
    fetchResults(1, false);
  }
};

const switchFromVisualToTextSearch = () => {
  exitVisualSearchMode({ silent: true });
  browseAllActive.value = false;
  nextTick(() => {
    searchInputRef.value?.focus?.();
    isInputFocused.value = true;
  });
};

// 桌面端快捷键粘贴图片（Ctrl+V / Cmd+V）一键拉起框选弹窗
let pasteListenerBound = false;
const handleWindowPaste = (event) => {
  if (!isViewActive.value || !visualSearchEnabled.value || visualCropModalOpen.value) return;
  const items = event?.clipboardData?.items;
  if (!items || !items.length) return;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item && item.kind === 'file' && String(item.type || '').startsWith('image/')) {
      const file = item.getAsFile?.();
      if (file) {
        event.preventDefault();
        handleVisualFileSelected(file);
        return;
      }
    }
  }
};

const bindPasteListener = () => {
  if (pasteListenerBound || typeof window === 'undefined') return;
  window.addEventListener('paste', handleWindowPaste);
  pasteListenerBound = true;
};

const unbindPasteListener = () => {
  if (!pasteListenerBound || typeof window === 'undefined') return;
  window.removeEventListener('paste', handleWindowPaste);
  pasteListenerBound = false;
};

const fetchResults = async (page = 1, append = false, overrideSearch = null) => {
  pendingRealtimeSearch.value = false;
  const searchStr =
    overrideSearch !== null ? String(overrideSearch || '').trim() : effectiveQuery.value;
  const f = filters.value;
  await loadSalesProducts({
    search: searchStr,
    brands: f.brands,
    categories: f.categories,
    series: f.series,
    stockState: f.stockState,
    sortBy: f.sortBy,
    sortOrder: f.sortOrder,
    minPrice: f.minPrice,
    maxPrice: f.maxPrice,
    includeFilters: !append,
    page,
    limit: 12,
    append,
  });
};

const selectSortOption = (option) => {
  const nextSortBy = option.sortBy || '';
  const nextSortOrder = nextSortBy ? option.sortOrder || '' : '';
  const changed =
    filters.value.sortBy !== nextSortBy || filters.value.sortOrder !== nextSortOrder;
  filters.value = {
    ...filters.value,
    sortBy: nextSortBy,
    sortOrder: nextSortOrder,
  };
  sortMenuOpen.value = false;
  if (changed) {
    syncRouteQuery();
    fetchResults(1, false);
  }
};

const toggleQuickInStock = () => {
  filters.value = {
    ...filters.value,
    stockState: filters.value.stockState === 'in_stock' ? 'all' : 'in_stock',
  };
  sortMenuOpen.value = false;
  syncRouteQuery();
  if (activeVisualMode.value) {
    executeVisualSearch();
    return;
  }
  fetchResults(1, false);
};

const openFilterDrawer = async () => {
  sortMenuOpen.value = false;
  suggestPanelOpen.value = false;
  filterDrawerOpen.value = true;
  if (
    activeVisualMode.value &&
    (filterOptions.value?.categories?.length || 0) === 0 &&
    typeof previewSalesFilterFacets === 'function'
  ) {
    // 显式透传 stockState，防止空对象触发后端默认仅查现货导致筛选面丢失
    const res = await previewSalesFilterFacets({
      stockState: filters.value.stockState || 'all',
    });
    if (res?.ok && res.filters) {
      filterOptions.value = res.filters;
    }
  }
};

const handleLiveInput = (val) => {
  const nextVal = String(val ?? '');
  if (activeVisualMode.value && nextVal.trim()) {
    exitVisualSearchMode({ silent: true });
  }
  liveTypingQuery.value = nextVal;
  sortMenuOpen.value = false;
  pendingRealtimeSearch.value = Boolean(liveTypingQuery.value.trim());
  scheduleLiveSuggestions(liveTypingQuery.value);
};

const handleRealtimeSearch = (val) => {
  const current = String(val ?? keyword.value ?? '');
  if (activeVisualMode.value && !current.trim()) return;
  if (activeVisualMode.value && current.trim()) {
    exitVisualSearchMode({ silent: true });
  }
  liveTypingQuery.value = current;
  const trimmed = current.trim();
  if (!trimmed && activeFilterCount.value === 0 && !browseAllActive.value) {
    pendingRealtimeSearch.value = false;
    syncRouteQuery({ preserveKeywordRef: true });
    return;
  }
  syncRouteQuery({ preserveKeywordRef: true });
  fetchResults(1, false, trimmed);
};

const handleExplicitSubmit = () => {
  clearSuggestTimer();
  suggestLoading.value = false;
  if (activeVisualMode.value) {
    exitVisualSearchMode({ silent: true });
  }
  const trimmed = effectiveQuery.value;
  keyword.value = trimmed;
  liveTypingQuery.value = trimmed;
  suggestPanelOpen.value = false;
  sortMenuOpen.value = false;
  if (trimmed) {
    recordRecentSearch(trimmed);
  } else {
    browseAllActive.value = true;
  }
  searchInputRef.value?.blur?.();
  syncRouteQuery();
  fetchResults(1, false, trimmed);
};

const handleClearKeyword = () => {
  clearSuggestTimer();
  keyword.value = '';
  liveTypingQuery.value = '';
  liveSuggestions.value = [];
  suggestTotalMatched.value = 0;
  suggestLoading.value = false;
  pendingRealtimeSearch.value = false;
  suggestPanelOpen.value = false;
  if (activeFilterCount.value === 0) {
    browseAllActive.value = false;
  }
  syncRouteQuery();
  if (!isDiscoveryMode.value) {
    fetchResults(1, false, '');
  }
};

let suppressNextFocusSuggest = false;

const handleSearchFocus = () => {
  isInputFocused.value = true;
  sortMenuOpen.value = false;
  if (suppressNextFocusSuggest) {
    suppressNextFocusSuggest = false;
    return;
  }
  if (effectiveQuery.value) {
    suggestPanelOpen.value = true;
    if (liveSuggestions.value.length === 0) {
      scheduleLiveSuggestions(effectiveQuery.value);
    }
  }
};

const handleSearchBlur = () => {
  isInputFocused.value = false;
};

const handleSearchInputKeydown = (event) => {
  if (event.key === 'ArrowDown' && showLiveSuggestions.value && liveSuggestions.value.length > 0) {
    if (liveSuggestRef.value?.focusFirstItem?.()) {
      event.preventDefault();
    }
    return;
  }
  if (event.key === 'Escape' && suggestPanelOpen.value) {
    event.preventDefault();
    suggestPanelOpen.value = false;
  }
};

const dismissSuggestions = (opts = {}) => {
  clearSuggestTimer();
  suggestLoading.value = false;
  suggestPanelOpen.value = false;
  if (opts?.restoreFocus) {
    nextTick(() => {
      suppressNextFocusSuggest = true;
      searchInputRef.value?.focus?.();
      isInputFocused.value = true;
      queueMicrotask(() => {
        suppressNextFocusSuggest = false;
      });
    });
  }
};

const commitAndDismissSuggestions = () => {
  handleExplicitSubmit();
};

const fillSuggestionIntoSearch = (text) => {
  const cleaned = String(text || '').trim();
  if (!cleaned) return;
  clearSuggestTimer();
  suggestLoading.value = false;
  keyword.value = cleaned;
  liveTypingQuery.value = cleaned;
  suggestPanelOpen.value = false;
  recordRecentSearch(cleaned);
  syncRouteQuery();
  fetchResults(1, false, cleaned);
};

const handleSelectSuggestion = (item) => {
  if (!item) return;
  clearSuggestTimer();
  suggestLoading.value = false;
  suggestPanelOpen.value = false;
  isInputFocused.value = false;
  searchInputRef.value?.blur?.();
  if (item.type === 'category') {
    filters.value = {
      ...filters.value,
      categories: applyCategoryIntentSelection(
        filters.value.categories,
        item.value || item.text,
        sellableCategoryGroups.value
      ),
    };
    keyword.value = '';
    liveTypingQuery.value = '';
    browseAllActive.value = true;
    syncRouteQuery();
    fetchResults(1, false, '');
    return;
  }
  if (item.type === 'brand') {
    const brandVal = item.value || item.text;
    if (brandVal && !filters.value.brands.includes(brandVal)) {
      filters.value = {
        ...filters.value,
        brands: [...filters.value.brands, brandVal],
      };
    }
    keyword.value = '';
    liveTypingQuery.value = '';
    browseAllActive.value = true;
    syncRouteQuery();
    fetchResults(1, false, '');
    return;
  }
  if (item.text) recordRecentSearch(item.text);
  openProductDetail({
    id: item.id,
    name: item.text,
    brand: item.brand || '',
    series: item.series || '',
    category: item.category || '',
    sku: item.sku || '',
    price: item.price ?? null,
    currency: item.currency || 'CNY',
    primaryImage: item.primaryImage || null,
    images: item.primaryImage ? [item.primaryImage] : [],
    availableQuantity: item.availableQuantity ?? 0,
    matchedUpstreamCode: item.matchedCode ? { code: item.matchedCode } : null,
  });
};

const applySuggestionTag = (tag) => {
  const cleaned = String(tag || '').trim();
  if (!cleaned) return;
  clearSuggestTimer();
  suggestLoading.value = false;
  keyword.value = cleaned;
  liveTypingQuery.value = cleaned;
  suggestPanelOpen.value = false;
  isInputFocused.value = false;
  searchInputRef.value?.blur?.();
  recordRecentSearch(cleaned);
  syncRouteQuery();
  fetchResults(1, false, cleaned);
};

const applyDiscoveryKeyword = (item) => {
  if (!item?.text) return;
  if (item.kind === 'category') {
    selectDiscoveryCategory(item.text);
    return;
  }
  if (item.kind === 'brand') {
    if (!filters.value.brands.includes(item.text)) {
      filters.value = {
        ...filters.value,
        brands: [...filters.value.brands, item.text],
      };
    }
    isInputFocused.value = false;
    searchInputRef.value?.blur?.();
    browseAllActive.value = true;
    syncRouteQuery();
    fetchResults(1, false, '');
    return;
  }
  applySuggestionTag(item.text);
};

const selectDiscoveryCategory = (categoryName) => {
  if (!categoryName) return;
  filters.value = {
    ...filters.value,
    categories: [categoryName],
  };
  isInputFocused.value = false;
  searchInputRef.value?.blur?.();
  browseAllActive.value = true;
  syncRouteQuery();
  fetchResults(1, false, '');
};

const enterBrowseAllMode = () => {
  isInputFocused.value = false;
  searchInputRef.value?.blur?.();
  browseAllActive.value = true;
  syncRouteQuery();
  fetchResults(1, false, '');
};

const removeActiveFilterTag = (tag) => {
  const next = { ...filters.value };
  if (tag.kind === 'stockState') next.stockState = 'all';
  else if (tag.kind === 'price') {
    next.minPrice = null;
    next.maxPrice = null;
  } else if (tag.kind === 'sortBy') {
    next.sortBy = '';
    next.sortOrder = '';
  } else if (Array.isArray(next[tag.kind])) {
    next[tag.kind] = next[tag.kind].filter((item) => item !== tag.value);
  }
  filters.value = next;
  syncRouteQuery();
  if (activeVisualMode.value) {
    executeVisualSearch();
    return;
  }
  fetchResults(1, false);
};

const clearFiltersOnly = () => {
  filters.value = createDefaultSalesFilters();
  syncRouteQuery();
  if (activeVisualMode.value) {
    executeVisualSearch();
    return;
  }
  fetchResults(1, false);
};

const handleApplyFilters = (next) => {
  filters.value = {
    stockState: next.stockState || 'all',
    brands: [...(next.brands || [])],
    categories: [...(next.categories || [])],
    series: [...(next.series || [])],
    sortBy: next.sortBy || '',
    sortOrder: next.sortOrder || '',
    minPrice: next.minPrice ?? null,
    maxPrice: next.maxPrice ?? null,
  };
  isInputFocused.value = false;
  searchInputRef.value?.blur?.();
  if (activeVisualMode.value) {
    syncRouteQuery();
    executeVisualSearch();
    return;
  }
  browseAllActive.value = true;
  syncRouteQuery();
  fetchResults(1, false);
};

const clearSearchAndFilters = () => {
  exitVisualSearchMode({ silent: true });
  clearSuggestTimer();
  keyword.value = '';
  liveTypingQuery.value = '';
  liveSuggestions.value = [];
  pendingRealtimeSearch.value = false;
  suggestPanelOpen.value = false;
  filters.value = createDefaultSalesFilters();
  browseAllActive.value = false;
  syncRouteQuery();
};

const getProductBagQty = (product) => {
  if (!product?.id || !product?.singleVariant?.id) return 0;
  return getBagItemQty(product.id, product.singleVariant.id);
};

const loadNextPage = () => {
  if (loadingMore.value || !canLoadMore.value) return;
  fetchResults(Number(meta.value?.page || 1) + 1, true);
};

const openProductDetail = (product) => {
  const searched = effectiveQuery.value;
  if (searched) recordRecentSearch(searched);
  const matchedCode = product?.matchedUpstreamCode?.code || searched || undefined;
  navigateToProductDetail(router, product, route.fullPath || '/sales/search', {
    matchedCode,
  });
};

const handleQuickPreOrder = (product, sourceEvent, confirmAdded) => {
  if (!product?.singleVariant?.id) {
    openProductDetail(product);
    return;
  }
  const res = quickAddProductToBag(product, {
    router,
    sourcePath: route.fullPath || '/sales/search',
    sourceEvent,
  });
  if (res.ok && typeof confirmAdded === 'function') {
    confirmAdded();
  }
};

const consumeTransientEntryParams = () => {
  if (!isRouteActive.value) return;
  const parsed = parseSalesFilterRouteQuery(route.query || {});
  const isEmptyCriteria =
    !parsed.keyword &&
    parsed.filters.categories.length === 0 &&
    parsed.filters.brands.length === 0 &&
    parsed.filters.series.length === 0 &&
    parsed.filters.stockState === 'all' &&
    parsed.filters.minPrice === null &&
    parsed.filters.maxPrice === null &&
    !parsed.filters.sortBy;

  if (route.query?.focus === '1') {
    if (isEmptyCriteria) {
      exitVisualSearchMode({ silent: true });
      keyword.value = '';
      liveTypingQuery.value = '';
      liveSuggestions.value = [];
      suggestPanelOpen.value = false;
      browseAllActive.value = false;
      filters.value = createDefaultSalesFilters();
    }
    nextTick(() => {
      searchInputRef.value?.focus?.();
      isInputFocused.value = true;
      syncRouteQuery();
    });
    return;
  }

  if (route.query?.visual === '1') {
    if (isEmptyCriteria) {
      exitVisualSearchMode({ silent: true });
      keyword.value = '';
      liveTypingQuery.value = '';
      liveSuggestions.value = [];
      suggestPanelOpen.value = false;
      browseAllActive.value = false;
      filters.value = createDefaultSalesFilters();
    }
    clearVisualEntryHighlight();
    highlightVisualEntry.value = true;
    visualEntryHighlightTimer = setTimeout(() => {
      highlightVisualEntry.value = false;
      visualEntryHighlightTimer = null;
    }, 4500);
    syncRouteQuery();
  }
};

watch(
  () => [route.query?.focus, route.query?.visual, route.query?.browse],
  () => {
    if (!isRouteActive.value) return;
    if (route.query?.browse === '1') {
      if (!browseAllActive.value) {
        browseAllActive.value = true;
        fetchResults(1, false);
      }
    } else if (!effectiveQuery.value && activeFilterCount.value === 0 && !activeVisualMode.value) {
      browseAllActive.value = false;
    }
    consumeTransientEntryParams();
  }
);

const keepAliveRestored = ref(false);
let skipFirstActivated = true;
let keepAliveRestoreRaf1 = null;
let keepAliveRestoreRaf2 = null;

const cancelKeepAliveRestoreRaf = () => {
  if (typeof cancelAnimationFrame !== 'function') return;
  if (keepAliveRestoreRaf1 !== null) {
    cancelAnimationFrame(keepAliveRestoreRaf1);
    keepAliveRestoreRaf1 = null;
  }
  if (keepAliveRestoreRaf2 !== null) {
    cancelAnimationFrame(keepAliveRestoreRaf2);
    keepAliveRestoreRaf2 = null;
  }
};

onActivated(() => {
  isViewActive.value = true;
  if (skipFirstActivated) {
    skipFirstActivated = false;
    return;
  }
  bindPasteListener();
  const changed = hydrateFromQuery(route.query || {});
  liveTypingQuery.value = keyword.value;
  browseAllActive.value = route.query?.browse === '1';
  if (changed && !isDiscoveryMode.value) {
    fetchResults(1, false);
  }
  consumeTransientEntryParams();

  if (keepAliveRestored.value) {
    if (typeof requestAnimationFrame === 'function') {
      cancelKeepAliveRestoreRaf();
      keepAliveRestoreRaf1 = requestAnimationFrame(() => {
        keepAliveRestoreRaf1 = null;
        keepAliveRestoreRaf2 = requestAnimationFrame(() => {
          keepAliveRestoreRaf2 = null;
          keepAliveRestored.value = false;
        });
      });
    } else {
      keepAliveRestored.value = false;
    }
  }
});

onDeactivated(() => {
  isViewActive.value = false;
  unbindPasteListener();
  sortMenuOpen.value = false;
  filterDrawerOpen.value = false;
  visualCropModalOpen.value = false;
  suggestPanelOpen.value = false;
  suggestLoading.value = false;
  pendingRealtimeSearch.value = false;
  clearSuggestTimer();
  clearVisualEntryHighlight();
  cancelKeepAliveRestoreRaf();
  keepAliveRestored.value = true;
});

onBeforeUnmount(() => {
  isSearchUnmounted = true;
  unbindPasteListener();
  revokeActiveVisualPreview();
  clearSuggestTimer();
  clearVisualEntryHighlight();
  cancelKeepAliveRestoreRaf();
});

onMounted(() => {
  isViewActive.value = true;
  skipFirstActivated = true;
  bindPasteListener();
  loadDiscoveryData();
  probeVisualSearchStatus();
  if (keyword.value.trim()) {
    recordRecentSearch(keyword.value.trim());
  }
  if (!isDiscoveryMode.value) {
    fetchResults(1, false);
  }
  consumeTransientEntryParams();
});
</script>
