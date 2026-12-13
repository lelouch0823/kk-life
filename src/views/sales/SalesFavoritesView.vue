<template>
  <div
    class="space-y-4"
    :data-sales-keepalive-restored="keepAliveRestored ? 'true' : undefined"
  >
    <!-- 吸顶页眉：标题 + 收藏总数 + 预订袋 + 页内检索与视图切换 -->
    <SalesStickyHeader :stuck="isScrolled" :loading="isRefetching">
      <div class="min-w-0">
        <h1
          tabindex="-1"
          data-sales-list-heading="true"
          class="sales-editorial-serif truncate text-[20px] leading-tight font-medium text-(--text-main) focus:outline-none sm:text-2xl"
        >
          {{ t('sales.favorites.title', '我的收藏') }}
        </h1>
        <p class="sales-editorial-mono truncate text-[11px] text-(--text-muted)">
          <RollingNumber :value="t('sales.favorites.summaryCount', { count: totalCount })" />
        </p>
      </div>

      <template #right>
        <AppButton
          variant="ghost"
          size="sm"
          data-sales-bag-target="true"
          :aria-label="t('sales.bag.title', '预订袋')"
          class="sales-spring-press relative min-h-11 min-w-11 !size-11 shrink-0 !rounded-full !p-0 text-(--text-main)"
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

      <template #below>
        <div class="flex items-center gap-2">
          <!-- 单一 SearchInput 防抖/清除派发，彻底消除冗余 watch 触发双请求 -->
          <SearchInput
            v-model="searchKeyword"
            :debounce="260"
            :placeholder="t('sales.favorites.searchPlaceholder', '搜索已收藏商品的品名、品牌或款号')"
            class="min-w-0 flex-1"
            @clear="handleSearchNow"
            @search="handleSearchNow"
          />

          <SegmentedControl
            v-model="viewMode"
            :options="viewModeOptions"
            :aria-label="t('sales.favorites.viewModeAria', '切换视图模式')"
            icon-only
          />
        </div>
      </template>
    </SalesStickyHeader>

    <!-- Error State -->
    <AsyncStatePanel
      v-if="!loading && error"
      state="error"
      :description="error"
      @retry="loadList(1, false)"
    />

    <!-- Loading Skeleton -->
    <div
      v-else-if="loading && items.length === 0"
      role="status"
      aria-busy="true"
      :aria-label="t('sales.common.loading', '加载中')"
      data-testid="favorites-loading-skeleton"
      class="grid grid-cols-2 gap-2.5 min-[360px]:gap-3 sm:grid-cols-3 lg:grid-cols-4"
    >
      <div
        v-for="idx in 6"
        :key="`fav-sk-${idx}`"
        class="flex flex-col overflow-hidden rounded-lg border border-(--border-color) bg-(--bg-card)"
      >
        <div class="sales-skeleton-shimmer aspect-square border-b border-(--border-subtle)" />
        <div class="flex-1 space-y-2 px-3 py-2.5">
          <div class="sales-skeleton-shimmer h-2.5 w-16 rounded-full" />
          <div class="sales-skeleton-shimmer h-4 w-full rounded" />
          <div class="sales-skeleton-shimmer h-3 w-20 rounded" />
        </div>
      </div>
    </div>

    <!-- Empty State -->
    <AsyncStatePanel
      v-else-if="!loading && items.length === 0"
      state="empty"
      :title="emptyTitle"
      :description="emptyDescription"
    >
      <template #action>
        <div class="flex flex-wrap items-center justify-center gap-2">
          <AppButton
            v-if="searchKeyword.trim()"
            variant="surface"
            size="sm"
            class="!min-h-11 px-4"
            @click="clearSearch"
          >
            {{ t('sales.favorites.clearSearch', '清空搜索') }}
          </AppButton>
          <AppButton
            variant="primary"
            size="sm"
            class="!min-h-11 px-5"
            @click="navigateSalesWithMotion(router, '/sales', 'tab')"
          >
            {{ t('sales.favorites.goCatalog', '去选品图鉴逛逛') }}
          </AppButton>
        </div>
      </template>
    </AsyncStatePanel>

    <!-- Favorites Product Grid / List -->
    <section
      v-else
      class="space-y-4 transition-opacity duration-200"
      :class="isRefetching ? 'opacity-75' : 'opacity-100'"
      :aria-busy="isRefetching"
    >
      <div
        data-testid="favorites-list-container"
        :class="
          viewMode === 'grid'
            ? 'grid grid-cols-2 gap-2.5 min-[360px]:gap-3 sm:grid-cols-3 lg:grid-cols-4'
            : 'grid grid-cols-1 gap-3 md:grid-cols-2'
        "
      >
        <SalesProductCard
          v-for="(product, index) in items"
          :key="product.id"
          :product="product"
          :layout="viewMode"
          :highlight-query="searchKeyword"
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
          {{ t('sales.favorites.loadMore', '加载更多收藏') }}
        </AppButton>
      </div>
    </section>
  </div>
</template>

<script setup>
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useSalesPreorderBag } from '@/composables/sales/useSalesPreorderBag';
import { useSalesFlyToBag } from '@/composables/sales/useSalesFlyToBag';
import { useSalesFavorites } from '@/composables/sales/useSalesFavorites';
import { useSalesProductActions } from '@/composables/sales/useSalesProductActions';
import { useSalesScrollChrome } from '@/composables/sales/useSalesScrollChrome';
import {
  navigateSalesWithMotion,
  navigateToProductDetail,
} from '@/composables/sales/useSalesTransition';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import InteractiveBadge from '@/components/ui/InteractiveBadge.vue';
import RollingNumber from '@/components/ui/RollingNumber.vue';
import SearchInput from '@/components/ui/SearchInput.vue';
import SegmentedControl from '@/components/ui/SegmentedControl.vue';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';
import SalesProductCard from '@/design-system/composed/sales/SalesProductCard.vue';
import SalesStickyHeader from '@/design-system/composed/sales/SalesStickyHeader.vue';

defineOptions({ name: 'SalesFavoritesView' });

const FAVORITES_PAGE_LIMIT = 20;

const router = useRouter();
const { t } = useI18n();
const { addToast } = useToast();
const { quickAddProductToBag } = useSalesProductActions();

const {
  totalPreorderQty: bagTotalQty,
  getItemQty: getBagItemQty,
  openDrawer: openPreorderBag,
} = useSalesPreorderBag();
const { bagCatching, bagCatchPulse, resolveDisplayBagQty } = useSalesFlyToBag();
const displayBagTotalQty = computed(() => resolveDisplayBagQty(bagTotalQty.value));

const {
  totalCount,
  version: favoritesVersion,
  isFavorited,
  isProductPending,
  toggleFavorite,
  fetchFavoriteProducts,
} = useSalesFavorites();

const { isScrolled } = useSalesScrollChrome({ stuckThreshold: 12 });

const searchKeyword = ref('');
const viewMode = ref('grid');
const viewModeOptions = computed(() => [
  {
    value: 'grid',
    icon: 'squares-2x2',
    ariaLabel: t('sales.favorites.gridView', '网格视图'),
  },
  {
    value: 'row',
    icon: 'list-bullet',
    ariaLabel: t('sales.favorites.listView', '列表视图'),
  },
]);

const items = ref([]);
const loading = ref(true);
const loadingMore = ref(false);
const error = ref('');
const pagination = ref({ page: 1, limit: FAVORITES_PAGE_LIMIT, total: 0, totalPages: 0 });
const keepAliveRestored = ref(false);

let listRequestSeq = 0;
let listAbortController = null;
let lastLoadedVersion = -1;
let wasDeactivated = false;
let removedSinceLastFetch = 0;
let keepAliveRaf1 = null;
let keepAliveRaf2 = null;

const isRefetching = computed(() => loading.value && items.value.length > 0);
const canLoadMore = computed(() => items.value.length < pagination.value.total);

const emptyTitle = computed(() =>
  searchKeyword.value.trim()
    ? t('sales.favorites.emptySearchTitle', '未找到匹配的收藏商品')
    : t('sales.favorites.emptyAllTitle', '还没有收藏任何商品')
);

const emptyDescription = computed(() =>
  searchKeyword.value.trim()
    ? t('sales.favorites.emptySearchDesc', '可尝试换个关键词或清空搜索条件')
    : t('sales.favorites.emptyAllDesc', '在选品或搜索页点击商品右上角心形，即可把常推款式收进这里')
);

const getProductBagQty = (product) => {
  if (!product?.singleVariant?.id) return 0;
  return getBagItemQty(product.id, product.singleVariant.id);
};

const abortInflight = () => {
  if (listAbortController) {
    listAbortController.abort();
    listAbortController = null;
  }
};

const cancelKeepAliveRaf = () => {
  if (typeof cancelAnimationFrame !== 'function') return;
  if (keepAliveRaf1 !== null) {
    cancelAnimationFrame(keepAliveRaf1);
    keepAliveRaf1 = null;
  }
  if (keepAliveRaf2 !== null) {
    cancelAnimationFrame(keepAliveRaf2);
    keepAliveRaf2 = null;
  }
};

const mergeUniqueFavorites = (current, incoming) => {
  const seen = new Set(current.map((item) => item.id));
  const next = [...current];
  for (const item of incoming) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    next.push(item);
  }
  return next;
};

const loadList = async (page = 1, append = false) => {
  abortInflight();
  const seq = ++listRequestSeq;
  const controller = new AbortController();
  listAbortController = controller;

  if (append) {
    loadingMore.value = true;
  } else {
    loading.value = true;
    error.value = '';
    removedSinceLastFetch = 0;
  }

  try {
    const res = await fetchFavoriteProducts({
      search: searchKeyword.value,
      page,
      limit: FAVORITES_PAGE_LIMIT,
      signal: controller.signal,
    });
    if (seq !== listRequestSeq) return;
    items.value = append ? mergeUniqueFavorites(items.value, res.items) : res.items;
    pagination.value = res.pagination;
    lastLoadedVersion = favoritesVersion.value;
    if (append) {
      removedSinceLastFetch = 0;
    }
  } catch (err) {
    if (err?.name === 'AbortError' || seq !== listRequestSeq) return;
    error.value = err instanceof Error ? err.message : t('common.loadFailed', '加载失败');
  } finally {
    if (seq === listRequestSeq) {
      loading.value = false;
      loadingMore.value = false;
      listAbortController = null;
    }
  }
};

const handleSearchNow = () => {
  void loadList(1, false);
};

const clearSearch = () => {
  searchKeyword.value = '';
  handleSearchNow();
};

const loadNextPage = () => {
  if (loadingMore.value || !canLoadMore.value) return;
  // 若本页期间执行过取消收藏，后端偏移已前移：改按已加载数量推算不漏项页码，结合去重合并彻底消除漏项
  const nextPage =
    removedSinceLastFetch > 0
      ? Math.max(1, Math.floor(items.value.length / FAVORITES_PAGE_LIMIT) + 1)
      : pagination.value.page + 1;
  void loadList(nextPage, true);
};

const openProductDetail = (product) => {
  navigateToProductDetail(router, product, '/sales/favorites');
};

const handleQuickPreOrder = (product, sourceEvent) => {
  quickAddProductToBag(product, {
    router,
    sourcePath: '/sales/favorites',
    sourceEvent,
  });
};

const handleToggleFavorite = async (product) => {
  const res = await toggleFavorite(product);
  if (!res.ok) {
    if (res.error) {
      addToast({ message: res.error, type: 'error' });
    }
    return;
  }
  if (!res.favorited) {
    items.value = items.value.filter((item) => item.id !== product.id);
    removedSinceLastFetch += 1;
    pagination.value = {
      ...pagination.value,
      total: Math.max(0, Number(pagination.value.total || 0) - 1),
    };
    lastLoadedVersion = favoritesVersion.value;
    addToast({ message: t('sales.favorites.removedToast', '已取消收藏'), type: 'info' });
    // 若当前页已删空但服务端还有后续收藏项，自动重拉第 1 页补齐
    if (items.value.length === 0 && pagination.value.total > 0) {
      void loadList(1, false);
    }
  }
};

onMounted(() => {
  void loadList(1, false);
});

onDeactivated(() => {
  wasDeactivated = true;
  abortInflight();
  cancelKeepAliveRaf();
  keepAliveRestored.value = true;
});

onActivated(() => {
  if (wasDeactivated) {
    wasDeactivated = false;
    if (lastLoadedVersion !== favoritesVersion.value) {
      void loadList(1, false);
    }
  }
  if (keepAliveRestored.value) {
    if (typeof requestAnimationFrame === 'function') {
      cancelKeepAliveRaf();
      keepAliveRaf1 = requestAnimationFrame(() => {
        keepAliveRaf1 = null;
        keepAliveRaf2 = requestAnimationFrame(() => {
          keepAliveRaf2 = null;
          keepAliveRestored.value = false;
        });
      });
    } else {
      keepAliveRestored.value = false;
    }
  }
});

onBeforeUnmount(() => {
  abortInflight();
  cancelKeepAliveRaf();
});
</script>
