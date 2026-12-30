<template>
  <div class="space-y-4" :data-sales-keepalive-restored="keepAliveRestored ? 'true' : undefined">
    <!-- Sticky Editorial Masthead + Search/Filter Bar (始终吸顶，滚屏后呈暖白磨砂玻璃与细加载条) -->
    <SalesStickyHeader :stuck="isScrolled" :loading="isRefetching">
      <div class="flex min-w-0 items-baseline gap-2">
        <h1
          tabindex="-1"
          data-sales-list-heading="true"
          class="sales-editorial-serif inline-flex shrink-0 items-baseline gap-1.5 whitespace-nowrap text-[20px] leading-none font-normal tracking-[-0.02em] text-(--text-main) focus:outline-none min-[380px]:text-[22px] sm:text-2xl"
        >
          <BrandLogo variant="wordmark" size="auto" class="h-[0.72em] translate-y-[0.02em]" /><span
            class="sr-only"
            >B1OCK </span
          ><span class="italic">Index</span>
        </h1>
        <span
          v-if="headerStoreLabel"
          aria-hidden="true"
          class="hidden h-3.5 w-px shrink-0 self-center bg-(--border-hover) md:inline-block"
        />
        <span v-if="headerStoreLabel" class="hidden truncate text-xs text-(--text-muted) md:inline">
          {{ headerStoreLabel }}
        </span>
      </div>

      <template #right>
        <div
          data-testid="catalog-utility-capsule"
          class="inline-flex h-11 items-center rounded-full border border-(--border-color) bg-(--bg-card) p-[3px] shadow-card"
        >
          <AppButton
            variant="ghost"
            size="sm"
            icon-only
            shape="pill"
            data-sales-bag-target="true"
            :aria-label="t('sales.bag.title', '预订袋')"
            class="sales-spring-press relative h-9 w-10 text-(--text-main) hover:bg-(--bg-hover) after:absolute after:-inset-y-1 after:inset-x-0 after:content-['']"
            :class="{ 'kk-bag-catching': bagCatching }"
            @click="openPreorderBag"
          >
            <template #icon-left>
              <AppIcon name="shopping-bag" class="size-[19px]" />
            </template>
            <template #default>
              <InteractiveBadge
                :count="displayBagTotalQty"
                :pulse="bagCatchPulse"
                class="pointer-events-none absolute top-0.5 right-1"
              />
            </template>
          </AppButton>

          <AppButton
            variant="ghost"
            size="sm"
            icon-only
            shape="pill"
            data-sales-notification-trigger="true"
            aria-haspopup="dialog"
            :aria-expanded="showNotifications ? 'true' : 'false'"
            :aria-label="t('notification.title')"
            class="sales-spring-press relative h-9 w-10 text-(--text-main) hover:bg-(--bg-hover) after:absolute after:-inset-y-1 after:inset-x-0 after:content-['']"
            @click="toggleNotifications($event)"
          >
            <template #icon-left>
              <AppIcon name="bell" class="size-[19px]" />
            </template>
            <template #default>
              <span
                v-if="notificationUnreadCount > 0"
                class="absolute top-1.5 right-2 size-2 rounded-full border border-(--bg-card) bg-(--sales-gold)"
              />
            </template>
          </AppButton>

          <AppButton
            variant="ghost"
            size="sm"
            icon-only
            shape="pill"
            data-testid="sales-ai-trigger-catalog"
            :aria-label="t('sales.ai.trigger')"
            :title="t('sales.ai.trigger')"
            class="sales-spring-press relative h-9 w-10 text-(--text-main) hover:bg-(--bg-hover) after:absolute after:-inset-y-1 after:inset-x-0 after:content-['']"
            @click="openSalesAI"
          >
            <template #icon-left>
              <AppIcon name="sparkles" class="size-[19px]" />
            </template>
          </AppButton>

          <span aria-hidden="true" class="mx-0.5 h-4 w-px shrink-0 bg-(--border-color)" />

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
        <div role="search" class="flex items-center gap-2">
          <!-- 点击搜索栏直接跳转独立搜索页（右侧按开关内嵌拍照/以图搜图快捷入口，避免按钮嵌套） -->
          <div
            class="flex h-11 min-w-0 flex-1 items-center rounded-full border border-(--border-color) bg-(--bg-muted) transition-colors hover:border-(--border-hover)"
          >
            <AppButton
              type="button"
              variant="ghost"
              size="md"
              shape="pill"
              data-testid="catalog-search-trigger"
              :aria-label="t('sales.catalog.searchEntryAria', '打开搜索页查找商品')"
              class="sales-spring-press h-full min-w-0 flex-1 justify-start gap-2.5 border-0 bg-transparent px-3.5 text-left font-normal text-(--text-muted) hover:bg-transparent hover:text-(--text-secondary) [&>span]:min-w-0 [&>span]:truncate"
              @click="openDedicatedSearch"
            >
              <template #icon-left>
                <AppIcon name="magnifying-glass" class="size-4 shrink-0 text-(--text-muted)" />
              </template>
              <span class="truncate text-[13px] sm:text-sm">
                {{ t('sales.catalog.searchPlaceholder', '搜索品名、拼音、品牌或款号') }}
              </span>
            </AppButton>

            <template v-if="visualSearchEnabled">
              <span aria-hidden="true" class="h-4 w-px shrink-0 bg-(--border-color)" />
              <AppButton
                type="button"
                variant="ghost"
                size="md"
                icon-only
                shape="pill"
                data-testid="catalog-visual-search-trigger"
                :aria-label="t('sales.visualSearch.triggerAria', '拍照或以图搜图')"
                :title="t('sales.visualSearch.triggerLabel', '拍照识款')"
                class="sales-spring-press relative mr-0.5 text-(--text-secondary) hover:bg-(--bg-hover) hover:text-(--text-main) after:absolute after:-inset-y-0.5 after:inset-x-0 after:content-['']"
                @click="openDedicatedVisualSearch"
              >
                <template #icon-left>
                  <AppIcon name="camera" class="size-[18px]" />
                </template>
              </AppButton>
            </template>
          </div>

          <AppButton
            type="button"
            variant="surface"
            size="md"
            shape="pill"
            class="sales-spring-press h-11 px-4"
            :class="activeFilterCount > 0 ? 'border-(--color-primary) bg-(--bg-muted)' : ''"
            :aria-label="t('sales.filter.title', '全部筛选')"
            @click="filterDrawerOpen = true"
          >
            <template #icon-left>
              <AppIcon name="funnel" class="size-4" />
            </template>
            <span class="flex items-center gap-1.5 text-xs font-medium">
              {{ t('sales.nav.filter', '筛选') }}
              <InteractiveBadge v-if="activeFilterCount > 0" :count="activeFilterCount" />
            </span>
          </AppButton>
        </div>
      </template>
    </SalesStickyHeader>

    <!-- 我的订单概况（非吸顶，随页面自然滚动；位于搜索栏与分类筛选条之间） -->
    <SalesOrderPulseCard @browse="handlePulseBrowse" />

    <!-- Horizontal Quick-Filter Strip (含动态边缘渐隐 + 6 大在售一级大类胶囊 + 二级细类原地展开) -->
    <div ref="quickFilterStripRef" class="space-y-1.5">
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
        <template v-if="loading && quickCategoryChips.length === 0">
          <div
            v-for="idx in 3"
            :key="`cat-chip-sk-${idx}`"
            aria-hidden="true"
            class="sales-skeleton-shimmer h-[34px] w-24 shrink-0 rounded-full"
          />
        </template>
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
            class="px-3 text-[11px]"
            @click="selectSubMajorAll(activeMajorCategoryGroup)"
          />
          <SalesFilterChip
            v-for="child in activeMajorCategoryGroup.children"
            :key="child.id || child.name"
            :label="child.name"
            :count="child.count ?? null"
            :active="filters.categories.includes(child.name)"
            size="sm"
            class="px-3 text-[11px]"
            @click="toggleSubCategory(activeMajorCategoryGroup, child.name)"
          />
        </div>
      </Transition>
    </div>

    <!-- Compact Editorial Curated Banner (右侧固定 1:1 零裁切暖石画框，杜绝随文案拉伸变形) -->
    <section
      v-if="showCuratedBanner"
      class="sales-stagger-item overflow-hidden rounded-lg border border-(--border-color) bg-(--bg-card) shadow-card"
      style="--sales-stagger-idx: 0"
    >
      <div class="flex items-center justify-between gap-3.5 p-3.5 min-[360px]:p-4 sm:p-5">
        <div class="flex min-w-0 flex-1 flex-col justify-between gap-2.5">
          <div>
            <p
              class="sales-editorial-mono text-[10px] font-medium tracking-[0.14em] text-(--sales-gold-deep) uppercase"
            >
              {{ t('sales.catalog.curatedEyebrow', 'CURATED CATALOG') }}
            </p>
            <h2
              class="sales-editorial-serif mt-1 text-lg leading-snug font-medium text-(--text-main) min-[380px]:text-xl"
            >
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
              class="min-h-11 text-xs font-medium text-(--text-main)"
              @click="
                navigateSalesWithMotion(
                  router,
                  { name: 'SalesSearch', query: { browse: '1' } },
                  'forward'
                )
              "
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
          <div
            v-if="loading && products.length === 0"
            aria-hidden="true"
            class="sales-skeleton-shimmer size-full"
          />
          <template v-else-if="bannerImageSrc && !bannerImageFailed">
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
          <div v-else class="flex size-full items-center justify-center text-(--text-muted)">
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
          <AppButton variant="link" size="sm" class="min-h-11 text-xs" @click="resetQuickFilters">
            {{ t('sales.filter.clearAll', '清除筛选') }}
          </AppButton>
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <SalesFilterChip
            v-for="tag in activeFilterTags"
            :key="tag.id"
            :label="tag.label"
            active
            removable
            size="sm"
            @remove="removeActiveFilterTag(tag)"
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

    <!-- Loading Skeleton Grid (8 项精确对齐 2 / 3 / 4 列新版无边主图 + 4 行正文 + 胶囊底栏，杜绝 CLS) -->
    <div
      v-else-if="loading && products.length === 0"
      role="status"
      aria-busy="true"
      :aria-label="t('sales.common.loading', '加载中')"
      data-testid="catalog-loading-skeleton"
      class="grid grid-cols-2 gap-2.5 min-[360px]:gap-3 sm:grid-cols-3 lg:grid-cols-4"
    >
      <div
        v-for="idx in 8"
        :key="idx"
        :style="{ '--sales-skeleton-idx': idx - 1 }"
        class="flex flex-col overflow-hidden rounded-lg border border-(--border-color) bg-(--bg-card)"
      >
        <div
          class="sales-skeleton-shimmer sales-skeleton-frame aspect-square border-b border-(--border-subtle)"
        />
        <div class="flex-1 space-y-2 px-2.5 pt-2.5 pb-2 sm:px-3">
          <div class="sales-skeleton-shimmer h-2.5 w-16 rounded-full" />
          <div class="sales-skeleton-shimmer h-2.5 w-24 rounded" />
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
      :class="isRefetching ? 'opacity-75' : 'opacity-100'"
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
          show-favorite
          :favorited="isFavorited(product.id)"
          :favorite-pending="isProductPending(product.id)"
          @select="openProductDetail"
          @quick-order="handleQuickPreOrder"
          @toggle-favorite="handleToggleFavorite"
        />
      </div>

      <!-- Load More Skeleton Cards -->
      <div
        v-if="loadingMore"
        aria-hidden="true"
        data-testid="catalog-loadmore-skeleton"
        class="grid grid-cols-2 gap-2.5 min-[360px]:gap-3 sm:grid-cols-3 lg:grid-cols-4"
      >
        <div
          v-for="idx in 4"
          :key="`more-sk-${idx}`"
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
      </div>

      <!-- Load More -->
      <div v-if="canLoadMore" class="flex justify-center pt-2">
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

    <!-- Screen 02: Multi-Dimension Filter Drawer -->
    <SalesFilterDrawer
      v-model="filterDrawerOpen"
      :filters="filters"
      :options="filterOptions"
      :result-count="meta.total || products.length"
      :preview-facets="previewDrawerFacetsFn"
      @apply="handleApplyFilters"
    />
    <SalesAIChatDrawer v-if="aiDrawerLoaded" v-model:open="aiDrawerOpen" />
  </div>
</template>

<script setup>
import {
  ref,
  reactive,
  computed,
  inject,
  nextTick,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  watch,
  defineAsyncComponent,
} from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useSalesProducts } from '@/composables/useSalesProducts';
import { useSalesPreorderBag } from '@/composables/sales/useSalesPreorderBag';
import { useSalesFlyToBag } from '@/composables/sales/useSalesFlyToBag';
import { useSalesFavorites } from '@/composables/sales/useSalesFavorites';
import { useSalesProductActions } from '@/composables/sales/useSalesProductActions';
import {
  navigateSalesWithMotion,
  navigateToProductDetail,
} from '@/composables/sales/useSalesTransition';
import { useSalesScrollChrome } from '@/composables/sales/useSalesScrollChrome';
import { vScrollFadeX } from '@/composables/sales/useHorizontalScrollFade';
import { resolveSalesImageUrl } from '@/utils/sales-editorial';
import {
  buildSalesFilterRouteQuery,
  filterSellableCategoryGroups,
  resolveActiveMajorCategoryGroup,
  toggleMajorCategorySelection,
  toggleMinorCategorySelection,
} from '@/utils/sales-filter-query';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import InteractiveBadge from '@/components/ui/InteractiveBadge.vue';
import BrandLogo from '@/components/ui/BrandLogo.vue';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';
import SalesFilterChip from '@/design-system/composed/sales/SalesFilterChip.vue';
import SalesProductCard from '@/design-system/composed/sales/SalesProductCard.vue';
import SalesStickyHeader from '@/design-system/composed/sales/SalesStickyHeader.vue';
import SalesFilterDrawer from '@/components/sales/SalesFilterDrawer.vue';
import SalesOrderPulseCard from '@/components/sales/SalesOrderPulseCard.vue';

// AI 助手抽屉按需懒加载：仅在用户首次点击顶栏 AI 按钮后才下载与挂载
const SalesAIChatDrawer = defineAsyncComponent(
  () => import('@/components/sales/SalesAIChatDrawer.vue')
);

defineOptions({ name: 'SalesCatalogView' });

const router = useRouter();
const { t } = useI18n();
const salesContext = inject('salesContext', {});

const salesperson = computed(() => salesContext?.salesperson?.value || null);
const activeSalesStore = computed(() => salesContext?.activeSalesStore?.value || null);
const notificationUnreadCount = computed(() => salesContext?.notificationUnreadCount?.value || 0);
const showNotifications = computed(() => Boolean(salesContext?.showNotifications?.value));
const toggleNotifications = (event) => salesContext?.toggleNotifications?.(event);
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
  error,
  meta,
  filterOptions,
  loadSalesProducts,
  previewSalesFilterFacets,
  fetchSalesVisualSearchStatus,
} = useSalesProducts();

const visualSearchStatus = ref({ enabled: false, available: false });
const visualSearchEnabled = computed(() => Boolean(visualSearchStatus.value?.enabled));
let isCatalogUnmounted = false;

const probeVisualSearchStatus = async () => {
  if (typeof fetchSalesVisualSearchStatus !== 'function') return;
  const status = await fetchSalesVisualSearchStatus();
  if (!isCatalogUnmounted && status && typeof status === 'object') {
    visualSearchStatus.value = status;
  }
};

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
          sortOrder: draftFilters.sortOrder,
          minPrice: draftFilters.minPrice,
          maxPrice: draftFilters.maxPrice,
        })
    : null
);
const { isScrolled } = useSalesScrollChrome({ stuckThreshold: 12 });
const isRefetching = computed(() => loading.value && products.value.length > 0);

const filterDrawerOpen = ref(false);
const aiDrawerOpen = ref(false);
const aiDrawerLoaded = ref(false);
const openSalesAI = () => {
  aiDrawerLoaded.value = true;
  aiDrawerOpen.value = true;
};
const quickFilterStripRef = ref(null);
const handlePulseBrowse = () => {
  const target = quickFilterStripRef.value;
  if (target && typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
};
const bannerImgRef = ref(null);
const bannerImageLoaded = ref(false);
const bannerImageFailed = ref(false);

const filters = reactive({
  stockState: 'all',
  brands: [],
  categories: [],
  series: [],
  sortBy: '',
  sortOrder: '',
  minPrice: null,
  maxPrice: null,
});

const advisorDisplayName = computed(
  () => salesperson.value?.name || t('sales.catalog.advisorFallback', '顾问')
);

const headerStoreLabel = computed(() => {
  const store = String(activeSalesStore.value?.name || salesperson.value?.store || '').trim();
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

const hasPriceFilter = computed(() => filters.minPrice !== null || filters.maxPrice !== null);

const activeFilterCount = computed(() => {
  let count = 0;
  if (filters.stockState && filters.stockState !== 'all') count += 1;
  count += filters.brands.length;
  count += filters.categories.length;
  count += filters.series.length;
  if (hasPriceFilter.value) count += 1;
  if (filters.sortBy) count += 1;
  return count;
});

const showCuratedBanner = computed(() => activeFilterCount.value === 0);

const isAllQuickActive = computed(
  () =>
    filters.stockState === 'all' && filters.categories.length === 0 && activeFilterCount.value === 0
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
  filters.categories.forEach((v) =>
    tags.push({ id: `cat:${v}`, kind: 'categories', value: v, label: v })
  );
  filters.brands.forEach((v) =>
    tags.push({ id: `brand:${v}`, kind: 'brands', value: v, label: v })
  );
  filters.series.forEach((v) =>
    tags.push({ id: `series:${v}`, kind: 'series', value: v, label: v })
  );
  if (hasPriceFilter.value) {
    const label =
      filters.minPrice !== null && filters.maxPrice !== null
        ? t('sales.filter.priceTagRange', { min: filters.minPrice, max: filters.maxPrice })
        : filters.minPrice !== null
          ? t('sales.filter.priceTagMin', { min: filters.minPrice })
          : t('sales.filter.priceTagMax', { max: filters.maxPrice });
    tags.push({ id: 'price:range', kind: 'price', value: 'price', label });
  }
  if (filters.sortBy) {
    const sortKey =
      filters.sortBy === 'price'
        ? filters.sortOrder === 'asc'
          ? 'price:asc'
          : 'price:desc'
        : filters.sortBy;
    const sortLabels = {
      'price:desc': t('sales.sort.priceDesc', '价格从高到低'),
      'price:asc': t('sales.sort.priceAsc', '价格从低到高'),
      stock: t('sales.sort.stock', '库存优先'),
      updatedAt: t('sales.sort.latest', '最新上架'),
      name: t('sales.sort.name', '名称排序'),
    };
    tags.push({
      id: `sort:${sortKey}`,
      kind: 'sortBy',
      value: sortKey,
      label: sortLabels[sortKey] || filters.sortBy,
    });
  }
  return tags;
});

const removeActiveFilterTag = (tag) => {
  if (tag.kind === 'stockState') filters.stockState = 'all';
  else if (tag.kind === 'price') {
    filters.minPrice = null;
    filters.maxPrice = null;
  } else if (tag.kind === 'sortBy') {
    filters.sortBy = '';
    filters.sortOrder = '';
  } else if (Array.isArray(filters[tag.kind])) {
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
    sortOrder: filters.sortOrder,
    minPrice: filters.minPrice,
    maxPrice: filters.maxPrice,
    includeFilters: !append,
    page,
    limit: 12,
    append,
  });
};

// 点击选品页搜索栏直接进入独立搜索页并自动聚焦，透传当前已选多维筛选条件
const openDedicatedSearch = () => {
  const query = {
    ...buildSalesFilterRouteQuery('', filters),
    focus: '1',
  };
  navigateSalesWithMotion(router, { name: 'SalesSearch', query }, 'forward');
};

// 点击搜索栏相机图标直达独立搜索页的以图搜图入口，透传已选筛选条件
const openDedicatedVisualSearch = () => {
  const query = {
    ...buildSalesFilterRouteQuery('', filters),
    visual: '1',
  };
  navigateSalesWithMotion(router, { name: 'SalesSearch', query }, 'forward');
};

const resetQuickFilters = () => {
  filters.stockState = 'all';
  filters.brands = [];
  filters.categories = [];
  filters.series = [];
  filters.sortBy = '';
  filters.sortOrder = '';
  filters.minPrice = null;
  filters.maxPrice = null;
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
  const flat = Array.isArray(filterOptions.value?.categories) ? filterOptions.value.categories : [];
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
  filters.sortOrder = next.sortOrder || '';
  filters.minPrice = next.minPrice ?? null;
  filters.maxPrice = next.maxPrice ?? null;
  fetchCatalog(1, false);
};

const loadNextPage = () => {
  if (loadingMore.value || !canLoadMore.value) return;
  fetchCatalog(Number(meta.value?.page || 1) + 1, true);
};

const openProductDetail = (product) => {
  navigateToProductDetail(router, product, '/sales');
};

const handleQuickPreOrder = (product, sourceEvent, confirmAdded) => {
  const res = quickAddProductToBag(product, {
    router,
    sourcePath: '/sales',
    sourceEvent,
  });
  if (res.ok && typeof confirmAdded === 'function') {
    confirmAdded();
  }
};

const keepAliveRestored = ref(false);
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

let wasCatalogDeactivated = false;

onDeactivated(() => {
  wasCatalogDeactivated = true;
  filterDrawerOpen.value = false;
  cancelKeepAliveRestoreRaf();
  keepAliveRestored.value = true;
});

onActivated(() => {
  if (wasCatalogDeactivated) {
    wasCatalogDeactivated = false;
    if (error.value && products.value.length === 0 && !loading.value) {
      void fetchCatalog(1, false);
    }
  }
  // 双 rAF 后解除 keepAliveRestored，确保原生侧滑返回也不重播卡片入场闪烁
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

onBeforeUnmount(() => {
  isCatalogUnmounted = true;
  cancelKeepAliveRestoreRaf();
});

onMounted(() => {
  fetchCatalog(1, false);
  probeVisualSearchStatus();
});
</script>
