<template>
  <div class="space-y-4">
    <!-- Sticky Editorial Masthead + Search/Filter Bar (始终吸顶，滚屏后呈暖白磨砂玻璃与细加载条) -->
    <SalesStickyHeader :stuck="isScrolled" :loading="isRefetching">
      <div class="flex min-w-0 items-center gap-2">
        <BrandLogo
          variant="mark"
          size="sm"
          class="!size-7 shrink-0 min-[380px]:!size-8"
        />
        <div class="flex min-w-0 items-baseline gap-2">
          <h1
            tabindex="-1"
            data-sales-list-heading="true"
            class="sales-editorial-serif shrink-0 whitespace-nowrap text-[20px] leading-none font-normal tracking-[-0.02em] text-(--text-main) focus:outline-none min-[380px]:text-[22px] sm:text-2xl"
          >
            B1OCK <span class="italic">Index</span>
          </h1>
          <span
            v-if="headerStoreLabel"
            aria-hidden="true"
            class="hidden h-3.5 w-px shrink-0 self-center bg-(--border-hover) md:inline-block"
          />
          <span
            v-if="headerStoreLabel"
            class="hidden truncate text-xs text-(--text-muted) md:inline"
          >
            {{ headerStoreLabel }}
          </span>
        </div>
      </div>

      <template #right>
        <div
          data-testid="catalog-utility-capsule"
          class="inline-flex h-11 items-center rounded-full border border-(--border-color) bg-(--bg-card) p-[3px]"
          style="box-shadow: var(--shadow-card)"
        >
          <AppButton
            variant="ghost"
            size="sm"
            :aria-label="t('sales.bag.title', '预订袋')"
            class="sales-spring-press relative !h-9 !w-10 shrink-0 !gap-0 !rounded-full !p-0 text-(--text-main) hover:bg-(--bg-hover) after:absolute after:-inset-y-1 after:inset-x-0 after:content-['']"
            @click="openPreorderBag"
          >
            <template #icon-left>
              <AppIcon name="shopping-bag" class="size-[19px]" />
            </template>
            <template #default>
              <span
                v-if="bagTotalQty > 0"
                :key="`catalog-bag-${bagPulse}`"
                class="sales-editorial-mono sales-num-pop absolute top-0.5 right-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold text-(--text-inverse)"
                style="background-color: var(--sales-gold-deep)"
              >
                {{ bagTotalQty > 99 ? '99+' : bagTotalQty }}
              </span>
            </template>
          </AppButton>

          <AppButton
            variant="ghost"
            size="sm"
            data-sales-notification-trigger="true"
            aria-haspopup="dialog"
            :aria-label="t('notification.title')"
            class="sales-spring-press relative !h-9 !w-10 shrink-0 !gap-0 !rounded-full !p-0 text-(--text-main) hover:bg-(--bg-hover) after:absolute after:-inset-y-1 after:inset-x-0 after:content-['']"
            @click="toggleNotifications($event)"
          >
            <template #icon-left>
              <AppIcon name="bell" class="size-[19px]" />
            </template>
            <template #default>
              <span
                v-if="notificationUnreadCount > 0"
                class="absolute top-1.5 right-2 size-2 rounded-full border border-(--bg-card)"
                style="background-color: var(--sales-gold)"
              />
            </template>
          </AppButton>

          <span
            aria-hidden="true"
            class="mx-0.5 h-4 w-px shrink-0 bg-(--border-color)"
          />

          <router-link
            to="/sales/stats"
            :aria-label="advisorAriaLabel"
            :title="advisorAriaLabel"
            class="sales-spring-press relative inline-flex h-9 min-w-9 shrink-0 items-center justify-center gap-2 rounded-full p-0.5 text-xs font-medium text-(--text-main) transition-colors hover:bg-(--bg-hover) focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring) focus-visible:ring-offset-1 focus-visible:ring-offset-(--bg-card) focus:outline-none after:absolute after:-inset-y-1 after:inset-x-0 after:content-[''] sm:pr-3 sm:pl-1"
          >
            <span
              class="flex size-8 shrink-0 items-center justify-center rounded-full border border-(--border-subtle) bg-(--bg-muted) text-xs font-semibold text-(--text-main)"
            >
              {{ advisorInitial }}
            </span>
            <span class="hidden max-w-28 truncate tracking-wide sm:inline">
              {{ advisorDisplayName }}
            </span>
          </router-link>
        </div>
      </template>

      <template #below>
        <form
          role="search"
          class="flex items-center gap-2"
          @submit.prevent="handleExplicitSearchSubmit"
        >
          <div class="min-w-0 flex-1" @keydown.enter="handleSearchInputEnter">
            <SearchInput
              v-model="keyword"
              :placeholder="t('sales.catalog.searchPlaceholder', '搜索品名、品牌、系列或 SKU')"
              :input-class="
                keyword
                  ? '!h-11 !rounded-full !border-(--border-color) !bg-(--bg-muted) !pr-10 !pl-10 placeholder:text-[13px] sm:placeholder:text-sm'
                  : '!h-11 !rounded-full !border-(--border-color) !bg-(--bg-muted) !pr-4 !pl-10 placeholder:text-[13px] sm:placeholder:text-sm'
              "
              :debounce="350"
              @clear="handleSearchClear"
            />
          </div>

          <Transition name="sales-fade">
            <AppButton
              v-if="hasPendingKeyword"
              type="submit"
              variant="primary"
              size="md"
              data-testid="catalog-search-submit"
              class="sales-spring-press !h-11 shrink-0 !rounded-full px-4 text-xs font-medium"
            >
              {{ t('sales.catalog.searchSubmit', '搜索') }}
            </AppButton>
          </Transition>

          <AppButton
            type="button"
            variant="surface"
            size="md"
            class="sales-spring-press !h-11 shrink-0 !rounded-full !border-(--border-color) px-4"
            :class="activeFilterCount > 0 ? '!border-(--color-primary) !bg-(--bg-muted)' : ''"
            :aria-label="t('sales.filter.title', '多维筛选')"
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
        </form>

        <!-- 搜索栏即时品类/品牌直达意图条（输入关键词命中品类或品牌时一键转为结构化精准筛选） -->
        <Transition name="sales-fade">
          <div
            v-if="searchIntentSuggestions.length > 0"
            v-scroll-fade-x
            data-testid="catalog-intent-strip"
            class="sales-editorial-scrollbar-none sales-scroll-fade-x -mx-3 mt-2 flex items-center gap-1.5 overflow-x-auto px-3 py-0.5 min-[360px]:-mx-4 min-[360px]:px-4 sm:mx-0 sm:px-0"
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
        </Transition>
      </template>
    </SalesStickyHeader>

    <!-- Horizontal Quick-Filter Strip (含动态边缘渐隐 + 6 大在售一级大类胶囊 + 二级细类原地展开) -->
    <div class="space-y-1.5">
      <div
        v-scroll-fade-x
        class="sales-editorial-scrollbar-none sales-scroll-fade-x sales-tab-scroll -mx-3 flex items-center gap-2 overflow-x-auto py-1.5 pr-6 pl-3 min-[360px]:-mx-4 min-[360px]:pl-4 sm:mx-0 sm:pr-4 sm:pl-0"
        role="region"
        :aria-label="t('sales.catalog.quickFilters', '快捷筛选')"
      >
        <SalesFilterChip
          :label="t('sales.filter.allActive', '全部在售')"
          :active="isAllQuickActive"
          size="sm"
          @click="resetQuickFilters"
        />
        <SalesFilterChip
          :label="t('sales.filter.inStockOnly', '仅看现货')"
          :active="filters.stockState === 'in_stock'"
          size="sm"
          @click="toggleStockQuick('in_stock')"
        />
        <SalesFilterChip
          :label="t('sales.filter.lowStock', '低库存预警')"
          :active="filters.stockState === 'low_stock'"
          dot
          size="sm"
          @click="toggleStockQuick('low_stock')"
        />
        <SalesFilterChip
          :label="t('sales.filter.outOfStockPreorder', '无现货可预订')"
          :active="filters.stockState === 'out_of_stock'"
          dot
          size="sm"
          @click="toggleStockQuick('out_of_stock')"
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

      <!-- 选中单一一级大类时原地平滑展开二级细类快捷条（免进抽屉 2 次点击直达任意细类） -->
      <Transition name="sales-fade">
        <div
          v-if="activeMajorCategoryGroup"
          v-scroll-fade-x
          data-testid="catalog-subcategory-strip"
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

    <!-- Compact Editorial Curated Banner (右侧固定 1:1 零裁切暖石画框，杜绝随文案拉伸变形) -->
    <section
      v-if="showCuratedBanner"
      class="sales-stagger-item overflow-hidden rounded-lg border border-(--border-color) bg-(--bg-card)"
      style="box-shadow: var(--shadow-card); --sales-stagger-idx: 0"
    >
      <div class="flex items-center justify-between gap-3.5 p-3.5 min-[360px]:p-4 sm:p-5">
        <div class="flex min-w-0 flex-1 flex-col justify-between gap-2.5">
          <div>
            <p
              class="sales-editorial-mono text-[10px] font-medium tracking-[0.14em] uppercase"
              style="color: var(--sales-gold-deep)"
            >
              {{ t('sales.catalog.curatedEyebrow', 'CURATED CATALOG') }}
            </p>
            <h2 class="sales-editorial-serif mt-1 text-lg leading-snug font-medium text-(--text-main) min-[380px]:text-xl">
              {{ t('sales.catalog.curatedTitle', '当季在售精选图鉴') }}
            </h2>
            <div
              v-if="loading && products.length === 0"
              aria-hidden="true"
              class="sales-skeleton-shimmer mt-1.5 h-3.5 w-36 rounded sm:w-44"
            />
            <p v-else class="mt-1 text-xs text-pretty text-(--text-secondary)">
              {{
                t('sales.catalog.curatedSubtitle', {
                  count: meta.total || products.length,
                })
              }}
            </p>
          </div>

          <div>
            <AppButton
              variant="link"
              size="sm"
              class="!min-h-11 !text-xs font-medium text-(--text-main)"
              @click="navigateSalesWithMotion(router, '/sales/search', 'forward')"
            >
              <span>{{ t('sales.catalog.browseAll', '浏览全部在售') }}</span>
              <template #icon-right>
                <AppIcon name="arrow-right" class="size-3.5" />
              </template>
            </AppButton>
          </div>
        </div>

        <div
          class="relative aspect-square size-24 shrink-0 overflow-hidden rounded-lg border border-(--border-subtle) bg-(--bg-card) min-[380px]:size-28 sm:size-32"
        >
          <template v-if="bannerImageSrc && !bannerImageFailed">
            <div
              v-if="!bannerImageLoaded"
              aria-hidden="true"
              class="sales-skeleton-shimmer pointer-events-none absolute inset-0"
            />
            <img
              ref="bannerImgRef"
              :src="bannerImageSrc"
              :alt="t('sales.catalog.curatedTitle', '当季在售精选图鉴')"
              fetchpriority="high"
              decoding="async"
              class="size-full object-contain transition-opacity duration-300"
              :class="bannerImageLoaded ? 'opacity-100' : 'opacity-0'"
              @load="bannerImageLoaded = true"
              @error="bannerImageFailed = true"
            />
          </template>
          <div
            v-else
            class="flex size-full items-center justify-center text-(--text-muted)"
          >
            <AppIcon name="sparkles" class="size-7 opacity-40" />
          </div>
        </div>
      </div>
    </section>

    <!-- Active Filter Summary & One-Tap Removable Chips -->
    <Transition name="sales-fade">
      <div
        v-if="activeFilterCount > 0"
        class="space-y-2 rounded-lg border border-(--border-subtle) bg-(--bg-card) px-3.5 py-2.5 text-xs"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="text-(--text-secondary)">
            {{ t('sales.catalog.filteredSummary', { count: meta.total || products.length }) }}
          </span>
          <AppButton variant="link" size="sm" class="!min-h-11 !text-xs" @click="resetQuickFilters">
            {{ t('sales.filter.clearAll', '清除筛选') }}
          </AppButton>
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <SalesFilterChip
            v-for="tag in activeFilterTags"
            :key="tag.id"
            :label="`${tag.label} ×`"
            active
            size="sm"
            @click="removeActiveFilterTag(tag)"
          />
        </div>
      </div>
    </Transition>

    <!-- Error State -->
    <AsyncStatePanel
      v-if="!loading && error"
      state="error"
      :description="error"
      @retry="fetchCatalog(1, false)"
    />

    <!-- Loading Skeleton Grid (8 项完整对齐 2 / 3 / 4 列 1:1 网格 + 还原底栏高度防 CLS) -->
    <div
      v-else-if="loading && products.length === 0"
      class="grid grid-cols-2 gap-2.5 min-[360px]:gap-3 sm:grid-cols-3 lg:grid-cols-4"
    >
      <div
        v-for="idx in 8"
        :key="idx"
        class="overflow-hidden rounded-lg border border-(--border-color) bg-(--bg-card)"
      >
        <div class="sales-skeleton-shimmer aspect-square" />
        <div class="space-y-2 p-3">
          <div class="sales-skeleton-shimmer h-2.5 w-16 rounded" />
          <div class="sales-skeleton-shimmer h-4 w-full rounded" />
          <div class="sales-skeleton-shimmer h-3 w-20 rounded" />
        </div>
        <div class="flex items-center justify-between border-t border-(--border-subtle) px-3 py-2">
          <div class="sales-skeleton-shimmer h-5 w-14 rounded" />
          <div class="sales-skeleton-shimmer h-10 w-16 rounded-md" />
        </div>
      </div>
    </div>

    <!-- Empty State -->
    <AsyncStatePanel
      v-else-if="!loading && products.length === 0"
      state="empty"
      :title="t('sales.catalog.emptyTitle', '暂无匹配的在售商品')"
      :description="t('sales.catalog.emptyDesc', '可尝试调整筛选条件或清空关键词后重新查找')"
    >
      <template #action>
        <AppButton variant="surface" size="sm" class="min-h-11 px-4" @click="resetQuickFilters">
          {{ t('sales.filter.reset', '重置') }}
        </AppButton>
      </template>
    </AsyncStatePanel>

    <!-- Multi-Viewport Responsive Editorial Product Grid (2 列 -> 3 列 -> 4 列) -->
    <section
      v-else
      class="space-y-4 transition-opacity duration-200"
      :class="isRefetching ? 'opacity-60' : 'opacity-100'"
      :aria-busy="isRefetching"
    >
      <div class="grid grid-cols-2 gap-2.5 min-[360px]:gap-3 sm:grid-cols-3 lg:grid-cols-4">
        <SalesProductCard
          v-for="(product, index) in products"
          :key="product.id"
          :product="product"
          layout="grid"
          :priority="isPriorityCard(index)"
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

      <!-- Load More -->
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
import { ref, reactive, computed, inject, nextTick, onActivated, onMounted, watch } from 'vue';
import { useRouter } from 'vue-router';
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
  buildSalesFilterRouteQuery,
  buildSearchFilterIntentSuggestions,
  filterSellableCategoryGroups,
  resolveActiveMajorCategoryGroup,
  toggleMajorCategorySelection,
  toggleMinorCategorySelection,
} from '@/utils/sales-filter-query';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import BrandLogo from '@/components/ui/BrandLogo.vue';
import SearchInput from '@/components/ui/SearchInput.vue';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';
import SalesFilterChip from '@/design-system/composed/sales/SalesFilterChip.vue';
import SalesProductCard from '@/design-system/composed/sales/SalesProductCard.vue';
import SalesStickyHeader from '@/design-system/composed/sales/SalesStickyHeader.vue';
import SalesFilterDrawer from '@/components/sales/SalesFilterDrawer.vue';

const router = useRouter();
const { t } = useI18n();
const { success: showSuccessToast, warning: showWarningToast } = useToast();
const salesContext = inject('salesContext', {});

const salesperson = computed(() => salesContext?.salesperson?.value || null);
const notificationUnreadCount = computed(() => salesContext?.notificationUnreadCount?.value || 0);
const toggleNotifications = (event) => salesContext?.toggleNotifications?.(event);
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

const previewDrawerFacetsFn = computed(() =>
  typeof previewSalesFilterFacets === 'function'
    ? (draftFilters) =>
        previewSalesFilterFacets({
          search: '',
          brands: draftFilters.brands,
          categories: draftFilters.categories,
          series: draftFilters.series,
          stockState: draftFilters.stockState,
          sortBy: draftFilters.sortBy,
        })
    : null
);
const { isScrolled } = useSalesScrollChrome({ stuckThreshold: 12 });
const isRefetching = computed(() => loading.value && products.value.length > 0);

const keyword = ref('');
const filterDrawerOpen = ref(false);
const bannerImgRef = ref(null);
const bannerImageLoaded = ref(false);
const bannerImageFailed = ref(false);

const filters = reactive({
  stockState: 'all',
  brands: [],
  categories: [],
  series: [],
  sortBy: '',
});

const hasPendingKeyword = computed(() => Boolean(keyword.value.trim()));

const advisorDisplayName = computed(
  () => salesperson.value?.name || t('sales.catalog.advisorFallback', '顾问')
);

const headerStoreLabel = computed(() => {
  const store = String(salesperson.value?.store || '').trim();
  const name = String(salesperson.value?.name || '').trim();
  if (!store || store === name) return '';
  return store;
});

const advisorAriaLabel = computed(() =>
  headerStoreLabel.value
    ? `${advisorDisplayName.value} · ${headerStoreLabel.value}`
    : advisorDisplayName.value
);

const advisorInitial = computed(() => {
  const name = String(salesperson.value?.name || 'K').trim();
  return name.slice(0, 1).toUpperCase();
});

const activeFilterCount = computed(() => {
  let count = 0;
  if (filters.stockState && filters.stockState !== 'all') count += 1;
  count += filters.brands.length;
  count += filters.categories.length;
  count += filters.series.length;
  if (filters.sortBy) count += 1;
  return count;
});

const showCuratedBanner = computed(() => activeFilterCount.value === 0);

const isAllQuickActive = computed(
  () => filters.stockState === 'all' && filters.categories.length === 0 && activeFilterCount.value === 0
);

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

const removeActiveFilterTag = (tag) => {
  if (tag.kind === 'stockState') filters.stockState = 'all';
  else if (tag.kind === 'sortBy') filters.sortBy = '';
  else if (Array.isArray(filters[tag.kind])) {
    filters[tag.kind] = filters[tag.kind].filter((item) => item !== tag.value);
  }
  fetchCatalog(1, false);
};

const bannerImageSrc = computed(() => {
  const featured = products.value.find((item) => item.primaryImage || item.images?.[0]);
  return featured ? resolveSalesImageUrl(featured.primaryImage || featured.images?.[0]) : '';
});

watch(bannerImageSrc, () => {
  bannerImageLoaded.value = false;
  bannerImageFailed.value = false;
  nextTick(() => {
    if (bannerImgRef.value?.complete && bannerImgRef.value?.naturalWidth > 0) {
      bannerImageLoaded.value = true;
    }
  });
});

// 严格收敛首屏 fetchpriority="high" <= 2 张，避免 LCP 带宽竞争
const isPriorityCard = (index) => {
  if (showCuratedBanner.value && bannerImageSrc.value) {
    return index === 0;
  }
  return index < 2;
};

const getProductBagQty = (product) => {
  if (!product?.id || !product?.singleVariant?.id) return 0;
  return getBagItemQty(product.id, product.singleVariant.id);
};

const canLoadMore = computed(() => {
  const currentPage = Number(meta.value?.page || 1);
  const totalPages = Number(meta.value?.totalPages || 1);
  return currentPage < totalPages;
});

const fetchCatalog = async (page = 1, append = false) => {
  await loadSalesProducts({
    search: '',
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

// 仅在显式回车或点击搜索按钮时跳转检索页，并透传当前已选品类/品牌/库存筛选，避免丢条件
const handleExplicitSearchSubmit = () => {
  const trimmed = keyword.value.trim();
  if (!trimmed) return;
  keyword.value = '';
  navigateSalesWithMotion(
    router,
    { name: 'SalesSearch', query: buildSalesFilterRouteQuery(trimmed, filters) },
    'forward'
  );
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
  fetchCatalog(1, false);
};

const handleSearchInputEnter = (e) => {
  if (e?.isComposing) return;
  handleExplicitSearchSubmit();
};

const handleSearchClear = () => {
  keyword.value = '';
};

const resetQuickFilters = () => {
  keyword.value = '';
  filters.stockState = 'all';
  filters.brands = [];
  filters.categories = [];
  filters.series = [];
  filters.sortBy = '';
  fetchCatalog(1, false);
};

const toggleStockQuick = (state) => {
  filters.stockState = filters.stockState === state ? 'all' : state;
  fetchCatalog(1, false);
};

const sellableCategoryGroups = computed(() =>
  filterSellableCategoryGroups(filterOptions.value?.categoryGroups || [])
);

// 快捷筛选条：优先展示 6 个在售一级大类胶囊（带商品数），无分组树时无缝回退至扁平分类列表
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
  fetchCatalog(1, false);
};

const selectSubMajorAll = (group) => {
  filters.categories = toggleMajorCategorySelection(filters.categories, group);
  fetchCatalog(1, false);
};

const toggleSubCategory = (group, childName) => {
  filters.categories = toggleMinorCategorySelection(filters.categories, group, childName);
  fetchCatalog(1, false);
};

const handleApplyFilters = (next) => {
  filters.stockState = next.stockState || 'all';
  filters.brands = [...(next.brands || [])];
  filters.categories = [...(next.categories || [])];
  filters.series = [...(next.series || [])];
  filters.sortBy = next.sortBy || '';
  fetchCatalog(1, false);
};

const loadNextPage = () => {
  if (loadingMore.value || !canLoadMore.value) return;
  fetchCatalog(Number(meta.value?.page || 1) + 1, true);
};

const openProductDetail = (product) => {
  navigateToProductDetail(router, product, '/sales');
};

const handleQuickPreOrder = (product) => {
  // 单变体商品直接一键加入预订袋（同时提示现货与额外预订语义）；多变体进入详情选具体色码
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
  navigateToProductDetail(router, product, '/sales');
};

onActivated(() => {
  // 返回首页时清理可能残留的临时输入词，保持与全量/筛选列表一致
  if (keyword.value) {
    keyword.value = '';
  }
});

onMounted(() => {
  fetchCatalog(1, false);
});
</script>
