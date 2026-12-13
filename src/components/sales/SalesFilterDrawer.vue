<template>
  <Modal
    :model-value="modelValue"
    placement="bottom-sheet"
    theme-class="sales-editorial-theme"
    auto-focus="container"
    size="lg"
    body-class="!p-0 flex flex-col overflow-hidden"
    :labelled-by="drawerTitleId"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <template #header>
      <div class="min-w-0">
        <h3
          :id="drawerTitleId"
          class="sales-editorial-serif text-xl font-medium text-(--text-main)"
        >
          {{ t('sales.filter.title', '全部筛选') }}
        </h3>
        <p class="mt-0.5 text-xs text-(--text-secondary)">
          {{ t('sales.filter.subtitle', '按品类、品牌、系列、价格与库存精准选品') }}
        </p>
      </div>
    </template>

    <!-- 顶部吸顶快速查找（移动端保持 16px 字号防止 iOS 自动缩放）+ 实时已选条件条 -->
    <div
      class="shrink-0 space-y-2 border-b border-(--border-subtle) px-4 py-2.5 backdrop-blur-md sm:px-5"
      style="background-color: var(--sales-frosted-nav)"
    >
      <SearchInput
        v-model="optionQuery"
        size="sm"
        :debounce="100"
        :live-composition="true"
        data-testid="filter-drawer-search"
        :placeholder="t('sales.filter.quickSearchPlaceholder', '快速查找品类、品牌或系列...')"
        input-class="!h-10 !rounded-full !border-(--border-color) !bg-(--bg-card)"
      />

      <Transition name="sales-fade">
        <div
          v-if="draftSelectedTags.length > 0"
          data-testid="filter-draft-summary"
          class="flex items-center gap-2"
        >
          <span class="shrink-0 text-[11px] font-medium text-(--text-muted)">
            {{ t('sales.filter.selectedSummary', '已选条件') }}
          </span>
          <div
            v-scroll-fade-x
            class="sales-editorial-scrollbar-none sales-scroll-fade-x flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-1"
          >
            <SalesFilterChip
              v-for="tag in draftSelectedTags"
              :key="tag.id"
              :label="`${tag.label} ×`"
              active
              size="sm"
              class="!min-h-8 !px-3 !py-1 !text-[11px]"
              @click="removeDraftTag(tag)"
            />
          </div>
        </div>
      </Transition>
    </div>

    <!-- 主体双栏筛选结构：左侧维度导航栏 + 右侧独立滚动选项区 -->
    <div class="flex min-h-0 flex-1 overflow-hidden bg-(--bg-page)">
      <!-- 屏幕阅读器状态播报 -->
      <span class="sr-only" role="status" aria-live="polite">{{ statusAnnouncement }}</span>

      <!-- 左侧垂直维度导航栏（符合 WAI-ARIA Tabs roving tabindex + 上下/Home/End 键盘导航） -->
      <nav
        v-if="!normalizedOptionQuery"
        role="tablist"
        aria-orientation="vertical"
        :aria-label="t('sales.filter.title', '全部筛选')"
        data-testid="filter-left-rail"
        class="sales-editorial-scrollbar-none w-[96px] shrink-0 overflow-y-auto overscroll-contain border-r border-(--border-subtle) bg-(--bg-muted)/60 py-1.5 sm:w-[120px]"
        @keydown="handleTablistKeydown"
      >
        <AppButton
          v-for="(tab, idx) in dimensionTabs"
          :id="getTabId(tab.key)"
          :key="tab.key"
          :ref="(el) => setTabRef(idx, el)"
          variant="ghost"
          size="sm"
          role="tab"
          :tabindex="activeDimension === tab.key ? 0 : -1"
          :aria-selected="activeDimension === tab.key ? 'true' : 'false'"
          :aria-controls="filterPanelId"
          :data-testid="`filter-dim-tab-${tab.key}`"
          class="relative !h-auto !min-h-11 !w-full !justify-between !gap-1 !rounded-none !px-2.5 !py-2.5 text-left !text-xs transition-colors sm:!px-3.5 [&>span]:flex [&>span]:w-full [&>span]:min-w-0 [&>span]:items-center [&>span]:justify-between [&>span]:gap-1"
          :class="
            activeDimension === tab.key
              ? '!bg-(--bg-page) font-semibold text-(--text-main) before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-r-full before:bg-(--sales-gold-deep) before:content-[\'\']'
              : 'font-normal text-(--text-secondary) hover:!bg-(--bg-hover)/60 hover:text-(--text-main)'
          "
          @click="activeDimension = tab.key"
        >
          <span class="truncate">{{ tab.label }}</span>
          <span
            v-if="tab.badgeCount > 0"
            class="sales-editorial-mono inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-[10px] font-semibold text-(--text-inverse)"
            style="background-color: var(--sales-gold-deep)"
          >
            {{ tab.badgeCount }}
          </span>
          <span
            v-else-if="tab.hasDot"
            class="size-1.5 shrink-0 rounded-full"
            style="background-color: var(--sales-gold-deep)"
          />
        </AppButton>
      </nav>

      <!-- 右侧可滚动内容区 -->
      <div
        :id="filterPanelId"
        role="tabpanel"
        :aria-labelledby="!normalizedOptionQuery ? getTabId(activeDimension) : undefined"
        data-testid="filter-right-panel"
        class="min-w-0 flex-1 space-y-5 overflow-y-auto overscroll-contain p-3.5 sm:p-4"
      >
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
            class="mt-1 !min-h-11 !text-xs"
            @click="optionQuery = ''"
          >
            {{ t('common.clearSearch', '清除搜索') }}
          </AppButton>
        </div>

        <!-- 1. 商品品类 -->
        <section
          v-if="
            showSection('category') &&
            (filteredCategoryGroups.length > 0 || filteredFlatCategories.length > 0)
          "
          class="space-y-2.5"
        >
          <div class="flex items-center justify-between">
            <h4 class="text-xs font-semibold tracking-wide text-(--text-main)">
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

          <div v-if="filteredCategoryGroups.length > 0" class="space-y-2">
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
              <div class="flex items-center justify-between gap-1.5 px-2.5 py-1.5">
                <AppButton
                  variant="ghost"
                  size="sm"
                  :aria-expanded="isGroupExpanded(group) ? 'true' : 'false'"
                  :aria-label="
                    isGroupExpanded(group)
                      ? `${group.name} ${t('sales.filter.collapseGroup', '收起细分品类')}`
                      : `${group.name} ${t('sales.filter.expandGroup', '展开细分品类')}`
                  "
                  class="min-w-0 flex-1 !justify-start !rounded-lg !px-1 !py-1 !h-auto min-h-11 text-left hover:!bg-(--bg-page) [&>span]:block [&>span]:w-full [&>span]:min-w-0"
                  @click="toggleGroupExpand(group)"
                >
                  <span class="flex w-full min-w-0 items-center gap-1.5">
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
                  class="shrink-0 !px-2.5 !text-[11px]"
                  @click="toggleMajorCategory(group)"
                />
              </div>

              <div
                v-if="group.children && group.children.length > 0 && isGroupExpanded(group)"
                class="flex flex-wrap gap-1.5 border-t border-(--border-subtle) bg-(--bg-page)/50 px-2.5 py-2"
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

          <div v-else class="flex flex-wrap gap-1.5">
            <SalesFilterChip
              v-for="cat in filteredFlatCategories"
              :key="cat"
              :label="cat"
              :active="draft.categories.includes(cat)"
              size="sm"
              @click="toggleSelection(draft.categories, cat)"
            />
          </div>
        </section>

        <!-- 2. 价格区间 -->
        <section v-if="showSection('price')" data-testid="filter-price-section" class="space-y-2.5">
          <div class="flex items-center justify-between">
            <h4 class="text-xs font-semibold tracking-wide text-(--text-main)">
              {{ t('sales.filter.priceRange', '价格区间') }}
            </h4>
            <span
              v-if="hasDraftPrice"
              class="sales-editorial-mono text-[11px] font-medium"
              style="color: var(--sales-gold-deep)"
            >
              {{ draftPriceLabel }}
            </span>
          </div>

          <div
            class="flex items-center gap-2 rounded-xl border border-(--border-subtle) bg-(--bg-card) p-2"
          >
            <div class="min-w-0 flex-1">
              <AppInput
                v-model="draft.minPriceInput"
                type="number"
                inputmode="numeric"
                min="0"
                numeric
                size="sm"
                data-testid="filter-min-price"
                :aria-label="t('sales.filter.minPricePlaceholder', '自定最低价')"
                :placeholder="t('sales.filter.minPricePlaceholder', '自定最低价')"
                class="text-center"
              />
            </div>
            <span aria-hidden="true" class="shrink-0 text-xs text-(--text-muted)">—</span>
            <div class="min-w-0 flex-1">
              <AppInput
                v-model="draft.maxPriceInput"
                type="number"
                inputmode="numeric"
                min="0"
                numeric
                size="sm"
                data-testid="filter-max-price"
                :aria-label="t('sales.filter.maxPricePlaceholder', '自定最高价')"
                :placeholder="t('sales.filter.maxPricePlaceholder', '自定最高价')"
                class="text-center"
              />
            </div>
          </div>

          <div class="grid grid-cols-2 gap-1.5">
            <SalesFilterChip
              v-for="preset in pricePresets"
              :key="preset.key"
              :label="preset.label"
              :active="isPricePresetActive(preset)"
              shape="tile"
              size="sm"
              class="w-full justify-center"
              @click="togglePricePreset(preset)"
            />
          </div>
        </section>

        <!-- 3. 库存状态 -->
        <section v-if="showSection('stock')" class="space-y-2.5">
          <h4 class="text-xs font-semibold tracking-wide text-(--text-main)">
            {{ t('sales.filter.stockStatus', '库存状态') }}
          </h4>
          <div class="grid grid-cols-2 gap-1.5">
            <SalesFilterChip
              :label="t('sales.filter.allActive', '全部在售')"
              :active="draft.stockState === 'all'"
              shape="tile"
              size="sm"
              show-check
              class="w-full justify-center"
              @click="draft.stockState = 'all'"
            />
            <SalesFilterChip
              :label="t('sales.filter.inStockOnly', '仅看现货')"
              :active="draft.stockState === 'in_stock'"
              shape="tile"
              size="sm"
              show-check
              class="w-full justify-center"
              @click="draft.stockState = draft.stockState === 'in_stock' ? 'all' : 'in_stock'"
            />
            <SalesFilterChip
              :label="t('sales.filter.lowStock', '低库存预警')"
              :active="draft.stockState === 'low_stock'"
              shape="tile"
              size="sm"
              dot
              class="w-full justify-center"
              @click="draft.stockState = draft.stockState === 'low_stock' ? 'all' : 'low_stock'"
            />
            <SalesFilterChip
              :label="t('sales.filter.outOfStockPreorder', '无现货可预订')"
              :active="draft.stockState === 'out_of_stock'"
              shape="tile"
              size="sm"
              dot
              class="w-full justify-center"
              @click="
                draft.stockState = draft.stockState === 'out_of_stock' ? 'all' : 'out_of_stock'
              "
            />
          </div>
        </section>

        <!-- 4. 品牌 -->
        <section v-if="showSection('brand') && filteredBrands.length > 0" class="space-y-2.5">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <h4 class="text-xs font-semibold tracking-wide text-(--text-main)">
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
              class="!min-h-11 !px-1.5 !text-xs"
              @click="showAllBrands = !showAllBrands"
            >
              {{
                showAllBrands
                  ? t('sales.filter.collapse', '收起')
                  : t('sales.filter.allCount', { count: filteredBrands.length })
              }}
            </AppButton>
          </div>
          <div class="flex flex-wrap gap-1.5">
            <SalesFilterChip
              v-for="brand in displayedBrands"
              :key="brand"
              :label="brand"
              :active="draft.brands.includes(brand)"
              shape="tile"
              size="sm"
              uppercase
              @click="toggleSelection(draft.brands, brand)"
            />
          </div>
        </section>

        <!-- 5. 系列 -->
        <section v-if="showSection('series') && filteredSeries.length > 0" class="space-y-2.5">
          <div class="flex items-center justify-between">
            <h4 class="text-xs font-semibold tracking-wide text-(--text-main)">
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
          <div class="flex flex-wrap gap-1.5">
            <SalesFilterChip
              v-for="item in filteredSeries"
              :key="item"
              :label="item"
              :active="draft.series.includes(item)"
              size="sm"
              @click="toggleSelection(draft.series, item)"
            />
          </div>
        </section>

        <!-- 6. 排序方式 -->
        <section v-if="showSection('sort')" class="space-y-2.5">
          <h4 class="text-xs font-semibold tracking-wide text-(--text-main)">
            {{ t('sales.filter.sortBy', '排序方式') }}
          </h4>
          <div class="grid grid-cols-2 gap-1.5">
            <SalesFilterChip
              v-for="option in sortOptions"
              :key="option.key"
              :label="option.label"
              :active="isSortOptionActive(option)"
              shape="tile"
              size="sm"
              class="w-full justify-center"
              @click="selectDraftSort(option)"
            />
          </div>
        </section>
      </div>
    </div>

    <template #footer>
      <!-- Modal bottom-sheet 已内建底部安全区，此处不再叠加 env(safe-area-inset-bottom) 避免双倍留白 -->
      <div class="flex w-full items-center gap-2.5 sm:gap-3">
        <AppButton
          variant="surface"
          size="lg"
          data-testid="filter-reset-btn"
          :disabled="activeCount === 0"
          class="sales-spring-press !h-auto min-h-12 shrink-0 !rounded-full px-5 py-2 sm:px-6"
          @click="handleReset"
        >
          {{
            activeCount > 0
              ? `${t('sales.filter.reset', '清空选择')} (${activeCount})`
              : t('sales.filter.reset', '清空选择')
          }}
        </AppButton>
        <AppButton
          variant="primary"
          size="lg"
          data-testid="filter-apply-btn"
          class="sales-spring-press !h-auto min-h-12 min-w-0 flex-1 !rounded-full py-2"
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
import { matchTextWithPinyin } from '../../../shared/utils/pinyin-match.js';
import Modal from '@/components/ui/Modal.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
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
      sortOrder: '',
      minPrice: null,
      maxPrice: null,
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
const filterPanelId = useId();
const tabPrefixId = useId();

const showAllBrands = ref(false);
const statusAnnouncement = ref('');
const showClearDraftNotice = ref(false);
const optionQuery = ref('');
const activeDimension = ref('all');
const expandedGroupKeys = ref({});
const tabRefs = ref([]);

const previewLoading = ref(false);
const livePreviewTotal = ref(null);
const livePreviewOptions = ref(null);
let previewDebounceTimer = null;
let previewSeq = 0;

const getTabId = (key) => `${tabPrefixId}-${key}`;
const setTabRef = (idx, el) => {
  const domEl = el?.$el || el;
  if (domEl) {
    tabRefs.value[idx] = domEl;
  }
};

const draft = reactive({
  stockState: 'all',
  brands: [],
  categories: [],
  series: [],
  sortBy: '',
  sortOrder: '',
  minPriceInput: '',
  maxPriceInput: '',
});

const parsePriceValue = (raw) => {
  if (raw === '' || raw === null || raw === undefined) return null;
  const num = Number(String(raw).trim());
  if (!Number.isFinite(num) || num < 0) return null;
  return num;
};

const normalizedPriceRange = computed(() => {
  let minPrice = parsePriceValue(draft.minPriceInput);
  let maxPrice = parsePriceValue(draft.maxPriceInput);
  if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) {
    [minPrice, maxPrice] = [maxPrice, minPrice];
  }
  return { minPrice, maxPrice };
});

const hasDraftPrice = computed(
  () => normalizedPriceRange.value.minPrice !== null || normalizedPriceRange.value.maxPrice !== null
);

const draftPriceLabel = computed(() => {
  const { minPrice, maxPrice } = normalizedPriceRange.value;
  if (minPrice !== null && maxPrice !== null) {
    return t('sales.filter.priceTagRange', { min: minPrice, max: maxPrice });
  }
  if (minPrice !== null) {
    return t('sales.filter.priceTagMin', { min: minPrice });
  }
  if (maxPrice !== null) {
    return t('sales.filter.priceTagMax', { max: maxPrice });
  }
  return '';
});

const pricePresets = computed(() => [
  { key: '0-500', label: t('sales.filter.priceUnder500', '¥500 以下'), min: null, max: 500 },
  { key: '500-1500', label: t('sales.filter.price500To1500', '¥500–1,500'), min: 500, max: 1500 },
  {
    key: '1500-3000',
    label: t('sales.filter.price1500To3000', '¥1,500–3,000'),
    min: 1500,
    max: 3000,
  },
  { key: '3000+', label: t('sales.filter.priceOver3000', '¥3,000 以上'), min: 3000, max: null },
]);

const isPricePresetActive = (preset) => {
  const { minPrice, maxPrice } = normalizedPriceRange.value;
  return minPrice === preset.min && maxPrice === preset.max;
};

const togglePricePreset = (preset) => {
  if (isPricePresetActive(preset)) {
    draft.minPriceInput = '';
    draft.maxPriceInput = '';
    return;
  }
  draft.minPriceInput = preset.min === null ? '' : String(preset.min);
  draft.maxPriceInput = preset.max === null ? '' : String(preset.max);
};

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
  draft.sortOrder = props.filters?.sortOrder || '';
  draft.minPriceInput =
    props.filters?.minPrice !== null && props.filters?.minPrice !== undefined
      ? String(props.filters.minPrice)
      : '';
  draft.maxPriceInput =
    props.filters?.maxPrice !== null && props.filters?.maxPrice !== undefined
      ? String(props.filters.maxPrice)
      : '';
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

const normalizedOptionQuery = computed(() => optionQuery.value.trim());

const filteredCategoryGroups = computed(() => {
  const q = normalizedOptionQuery.value;
  if (!q) return categoryGroupsList.value;
  return categoryGroupsList.value
    .map((group) => {
      const majorHit = matchTextWithPinyin(group.name, q).matched;
      const matchedChildren = (group.children || []).filter(
        (child) => matchTextWithPinyin(String(child?.name || ''), q).matched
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
  return list.filter((cat) => matchTextWithPinyin(String(cat), q).matched);
});

const filteredBrands = computed(() => {
  const list = effectiveOptions.value.brands || [];
  const q = normalizedOptionQuery.value;
  if (!q) return list;
  return list.filter((brand) => matchTextWithPinyin(String(brand), q).matched);
});

const filteredSeries = computed(() => {
  const list = effectiveOptions.value.series || [];
  const q = normalizedOptionQuery.value;
  if (!q) return list;
  return list.filter((item) => matchTextWithPinyin(String(item), q).matched);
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
  tabs.push({
    key: 'price',
    label: t('sales.filter.priceRange', '价格区间'),
    badgeCount: 0,
    hasDot: hasDraftPrice.value,
  });
  tabs.push({
    key: 'stock',
    label: t('sales.filter.stockStatus', '库存状态'),
    badgeCount: 0,
    hasDot: Boolean(draft.stockState && draft.stockState !== 'all'),
  });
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
    key: 'sort',
    label: t('sales.filter.sortBy', '排序方式'),
    badgeCount: 0,
    hasDot: Boolean(draft.sortBy),
  });
  return tabs;
});

const handleTablistKeydown = (event) => {
  const tabs = dimensionTabs.value;
  if (!tabs.length) return;
  const currentIdx = Math.max(
    0,
    tabs.findIndex((tab) => tab.key === activeDimension.value)
  );
  let nextIdx = -1;
  if (event.key === 'ArrowDown') {
    nextIdx = (currentIdx + 1) % tabs.length;
  } else if (event.key === 'ArrowUp') {
    nextIdx = (currentIdx - 1 + tabs.length) % tabs.length;
  } else if (event.key === 'Home') {
    nextIdx = 0;
  } else if (event.key === 'End') {
    nextIdx = tabs.length - 1;
  }
  if (nextIdx < 0) return;
  event.preventDefault();
  activeDimension.value = tabs[nextIdx].key;
  tabRefs.value[nextIdx]?.focus?.();
};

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
  { key: 'default', sortBy: '', sortOrder: '', label: t('sales.sort.recommended', '综合推荐') },
  {
    key: 'price:desc',
    sortBy: 'price',
    sortOrder: 'desc',
    label: t('sales.sort.priceDesc', '价格从高到低'),
  },
  {
    key: 'price:asc',
    sortBy: 'price',
    sortOrder: 'asc',
    label: t('sales.sort.priceAsc', '价格从低到高'),
  },
  { key: 'stock', sortBy: 'stock', sortOrder: 'desc', label: t('sales.sort.stock', '库存优先') },
  {
    key: 'updatedAt',
    sortBy: 'updatedAt',
    sortOrder: 'desc',
    label: t('sales.sort.latest', '最新上架'),
  },
  { key: 'name', sortBy: 'name', sortOrder: 'asc', label: t('sales.sort.name', '名称排序') },
]);

const isSortOptionActive = (option) => {
  if (!option.sortBy) return !draft.sortBy;
  if (draft.sortBy !== option.sortBy) return false;
  if (option.sortBy === 'price') {
    const resolvedOrder = draft.sortOrder || 'desc';
    return resolvedOrder === option.sortOrder;
  }
  return true;
};

const selectDraftSort = (option) => {
  draft.sortBy = option.sortBy;
  draft.sortOrder = option.sortBy ? option.sortOrder : '';
};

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
  draft.categories.forEach((v) =>
    tags.push({ id: `cat:${v}`, kind: 'categories', value: v, label: v })
  );
  if (hasDraftPrice.value) {
    tags.push({
      id: 'price:range',
      kind: 'price',
      value: 'price',
      label: draftPriceLabel.value,
    });
  }
  draft.brands.forEach((v) => tags.push({ id: `brand:${v}`, kind: 'brands', value: v, label: v }));
  draft.series.forEach((v) => tags.push({ id: `series:${v}`, kind: 'series', value: v, label: v }));
  if (draft.sortBy) {
    const found = sortOptions.value.find((o) => isSortOptionActive(o));
    tags.push({
      id: `sort:${draft.sortBy}:${draft.sortOrder || ''}`,
      kind: 'sortBy',
      value: draft.sortBy,
      label: found?.label || draft.sortBy,
    });
  }
  return tags;
});

const removeDraftTag = (tag) => {
  if (tag.kind === 'stockState') draft.stockState = 'all';
  else if (tag.kind === 'price') {
    draft.minPriceInput = '';
    draft.maxPriceInput = '';
  } else if (tag.kind === 'sortBy') {
    draft.sortBy = '';
    draft.sortOrder = '';
  } else if (Array.isArray(draft[tag.kind])) {
    draft[tag.kind] = draft[tag.kind].filter((item) => item !== tag.value);
  }
};

const activeCount = computed(() => {
  let count = 0;
  if (draft.stockState && draft.stockState !== 'all') count += 1;
  count += draft.brands.length;
  count += draft.categories.length;
  count += draft.series.length;
  if (hasDraftPrice.value) count += 1;
  if (draft.sortBy) count += 1;
  return count;
});

const serializeList = (arr) => [...(arr || [])].toSorted().join('|');
const draftSignature = computed(
  () =>
    `${draft.stockState}|${draft.sortBy}|${draft.sortOrder}|${normalizedPriceRange.value.minPrice ?? ''}|${normalizedPriceRange.value.maxPrice ?? ''}|${serializeList(draft.categories)}|${serializeList(draft.brands)}|${serializeList(draft.series)}`
);

const hasDraftChanges = computed(() => {
  const base = props.filters || {};
  return (
    (draft.stockState || 'all') !== (base.stockState || 'all') ||
    (draft.sortBy || '') !== (base.sortBy || '') ||
    (draft.sortOrder || '') !== (base.sortOrder || '') ||
    (normalizedPriceRange.value.minPrice ?? null) !== (base.minPrice ?? null) ||
    (normalizedPriceRange.value.maxPrice ?? null) !== (base.maxPrice ?? null) ||
    serializeList(draft.brands) !== serializeList(base.brands) ||
    serializeList(draft.categories) !== serializeList(base.categories) ||
    serializeList(draft.series) !== serializeList(base.series)
  );
});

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
        sortOrder: draft.sortOrder,
        minPrice: normalizedPriceRange.value.minPrice,
        maxPrice: normalizedPriceRange.value.maxPrice,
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
    return t('sales.filter.applyChanges', '确定');
  }
  if (props.resultCount !== null) {
    return t('sales.filter.applyWithCount', { count: props.resultCount });
  }
  return t('sales.filter.apply', '确定');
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
  draft.sortOrder = '';
  draft.minPriceInput = '';
  draft.maxPriceInput = '';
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
    sortOrder: draft.sortOrder,
    minPrice: normalizedPriceRange.value.minPrice,
    maxPrice: normalizedPriceRange.value.maxPrice,
  });
  emit('update:modelValue', false);
};

onBeforeUnmount(() => {
  clearPreviewTimer();
});
</script>
