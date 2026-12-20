<template>
  <div class="space-y-2.5">
    <!-- 结果态顶部整合控台（移除父级 z-20 层叠上下文锁死，排序菜单经 Teleport 脱离容器束缚） -->
    <div class="relative space-y-2">
      <div
        ref="controlBarRef"
        data-testid="search-control-bar"
        class="flex items-center justify-between gap-2 border-y border-(--border-color) py-1"
      >
        <!-- 左侧：综合 ▾ 排序下拉触发器 + 快捷状态胶囊 -->
        <div
          class="sales-editorial-scrollbar-none flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        >
          <AppButton
            v-if="!activeVisualMode"
            ref="sortTriggerRef"
            variant="ghost"
            size="sm"
            data-testid="search-sort-dropdown-trigger"
            aria-haspopup="menu"
            :aria-expanded="sortMenuOpen ? 'true' : 'false'"
            class="!h-11 min-h-11 shrink-0 !gap-1 !rounded-full !px-3 text-xs font-semibold text-(--text-main)"
            :class="sortMenuOpen ? '!bg-(--bg-muted)' : ''"
            @click="toggleSortMenu"
            @keydown="handleSortTriggerKeydown"
          >
            <span>{{ activeSortShortLabel }}</span>
            <template #icon-right>
              <AppIcon
                name="chevron-down"
                class="size-3.5 transition-transform duration-150"
                :class="sortMenuOpen ? 'rotate-180' : ''"
              />
            </template>
          </AppButton>

          <AppButton
            variant="ghost"
            size="sm"
            data-testid="search-quick-instock"
            class="!h-11 min-h-11 shrink-0 !rounded-full !px-3 text-xs transition-colors"
            :class="
              filters.stockState === 'in_stock'
                ? '!bg-(--sales-gold-soft) font-semibold text-(--sales-gold-deep)'
                : 'font-normal text-(--text-secondary) hover:text-(--text-main)'
            "
            @click="emit('toggle-quick-instock')"
          >
            {{ t('sales.filter.inStockOnly', '仅看现货') }}
          </AppButton>

          <AppButton
            v-if="!activeVisualMode"
            variant="ghost"
            size="sm"
            data-testid="search-quick-stock-sort"
            class="!h-11 min-h-11 shrink-0 !rounded-full !px-3 text-xs transition-colors"
            :class="
              filters.sortBy === 'stock'
                ? '!bg-(--bg-muted) font-semibold text-(--text-main)'
                : 'font-normal text-(--text-secondary) hover:text-(--text-main)'
            "
            @click="emit('select-sort', { sortBy: 'stock', sortOrder: 'desc' })"
          >
            {{ t('sales.sort.stock', '库存优先') }}
          </AppButton>
        </div>

        <!-- 右侧：网格/列表视图切换 + 筛选漏斗按钮 -->
        <div class="flex shrink-0 items-center gap-1 border-l border-(--border-subtle) pl-1.5">
          <AppButton
            variant="ghost"
            size="sm"
            data-testid="search-layout-toggle"
            :aria-label="
              viewMode === 'row'
                ? t('sales.search.layoutGrid', '切换双列网格视图')
                : t('sales.search.layoutRow', '切换列表详情视图')
            "
            class="sales-spring-press !size-11 min-h-11 min-w-11 !rounded-full !p-0 text-(--text-secondary) hover:text-(--text-main)"
            @click="emit('toggle-view-mode')"
          >
            <template #icon-left>
              <AppIcon
                :name="viewMode === 'row' ? 'squares-2x2' : 'list-bullet'"
                class="size-[18px]"
              />
            </template>
          </AppButton>

          <AppButton
            variant="ghost"
            size="sm"
            data-testid="search-filter-trigger"
            :aria-label="t('sales.filter.title', '全部筛选')"
            class="sales-spring-press !h-11 min-h-11 shrink-0 !gap-1 !rounded-full !px-3 text-xs font-medium"
            :class="
              activeFilterCount > 0
                ? '!bg-(--sales-gold-soft) text-(--sales-gold-deep)'
                : 'text-(--text-secondary) hover:text-(--text-main)'
            "
            @click="emit('open-filter-drawer')"
          >
            <template #icon-left>
              <AppIcon name="funnel" class="size-4" />
            </template>
            <span>{{ t('sales.nav.filter', '筛选') }}</span>
            <span
              v-if="activeFilterCount > 0"
              class="sales-editorial-mono inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold text-(--text-inverse)"
              style="background-color: var(--sales-gold-deep)"
            >
              {{ activeFilterCount }}
            </span>
          </AppButton>
        </div>
      </div>

      <!-- 综合排序下拉菜单面板（Teleport to body + useAnchoredFloating + ModalStack popover 层叠，彻底解除父级 z-20 锁死） -->
      <Teleport to="body">
        <Transition name="sales-fade">
          <div
            v-if="sortMenuOpen"
            class="sales-editorial-theme"
          >
            <div
              data-testid="search-sort-backdrop"
              aria-hidden="true"
              class="fixed inset-0 bg-(--color-overlay-dim)/50 backdrop-blur-[1px]"
              :style="{ zIndex: Math.max(10, sortPopoverZIndex - 1) }"
              @click="closeSortMenu(false)"
            />
            <div
              ref="sortMenuRef"
              role="menu"
              data-testid="search-sort-dropdown-menu"
              :aria-label="t('sales.search.sortMenuAria', '排序选项')"
              class="fixed overflow-hidden rounded-b-2xl border border-t-0 border-(--border-color) bg-(--bg-card) py-1 shadow-xl"
              :style="sortMenuStyle"
              @keydown="handleSortMenuKeydown"
            >
              <AppButton
                v-for="(option, idx) in sortOptions"
                :key="option.key"
                :ref="(el) => setSortMenuItemRef(el, idx)"
                variant="ghost"
                size="sm"
                role="menuitemradio"
                :aria-checked="isSortOptionActive(option) ? 'true' : 'false'"
                :data-testid="`sort-option-${option.key}`"
                class="!h-auto min-h-11 w-full !justify-between !rounded-none !px-4 !py-2.5 text-left !text-sm hover:!bg-(--bg-hover)/60 [&>span]:flex [&>span]:w-full [&>span]:items-center [&>span]:justify-between"
                :class="
                  isSortOptionActive(option)
                    ? 'font-semibold text-(--sales-gold-deep)'
                    : 'font-normal text-(--text-main)'
                "
                @click="emit('select-sort', option)"
              >
                <span>{{ option.label }}</span>
                <AppIcon
                  v-if="isSortOptionActive(option)"
                  name="check"
                  class="size-4 shrink-0 text-(--sales-gold-deep)"
                />
              </AppButton>
            </div>
          </div>
        </Transition>
      </Teleport>
    </div>

    <!-- 结果计数 + 轻量单行已选条件条 -->
    <div class="flex items-center justify-between gap-2 text-xs">
      <span
        v-if="displayedLoading && displayedProductsCount === 0"
        data-testid="search-loading-meta"
        class="shrink-0 text-(--text-muted)"
      >
        {{
          activeVisualMode
            ? t('sales.visualSearch.recognizing', '识别中...')
            : t('sales.search.searching', '正在检索在售商品...')
        }}
      </span>
      <span v-else data-testid="search-result-meta" class="shrink-0 text-(--text-secondary)">
        {{ t('sales.search.foundCount', { count: displayedTotal }) }}
      </span>

      <div
        v-if="activeFilterTags.length > 0"
        data-testid="search-active-filters"
        class="flex min-w-0 flex-1 items-center justify-end gap-1.5"
      >
        <div
          v-scroll-fade-x
          class="sales-editorial-scrollbar-none sales-scroll-fade-x flex min-w-0 items-center gap-1.5 overflow-x-auto py-0.5"
        >
          <SalesFilterChip
            v-for="tag in activeFilterTags"
            :key="tag.id"
            :label="`${tag.label} ×`"
            active
            size="sm"
            class="!px-2.5 !text-[11px]"
            @click="emit('remove-filter-tag', tag)"
          />
        </div>
        <AppButton
          variant="link"
          size="sm"
          class="!min-h-11 shrink-0 !px-1.5 !text-[11px] text-(--text-muted) hover:text-(--text-main)"
          @click="emit('clear-filters')"
        >
          {{ t('sales.filter.clearAll', '清除筛选') }}
        </AppButton>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onDeactivated, ref, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useModalStack } from '@/composables/useModalStack';
import { useAnchoredFloating } from '@/composables/useAnchoredFloating';
import { vScrollFadeX } from '@/composables/sales/useHorizontalScrollFade';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import SalesFilterChip from '@/design-system/composed/sales/SalesFilterChip.vue';

const props = defineProps({
  activeVisualMode: { type: Boolean, default: false },
  filters: { type: Object, required: true },
  sortOptions: { type: Array, default: () => [] },
  activeSortShortLabel: { type: String, default: '' },
  viewMode: { type: String, default: 'row' },
  activeFilterCount: { type: Number, default: 0 },
  displayedLoading: { type: Boolean, default: false },
  displayedProductsCount: { type: Number, default: 0 },
  displayedTotal: { type: Number, default: 0 },
  activeFilterTags: { type: Array, default: () => [] },
  sortMenuOpen: { type: Boolean, default: false },
});

const emit = defineEmits([
  'update:sortMenuOpen',
  'select-sort',
  'toggle-quick-instock',
  'toggle-view-mode',
  'open-filter-drawer',
  'remove-filter-tag',
  'clear-filters',
]);

const { t } = useI18n();
const { registerLayer } = useModalStack();

const controlBarRef = ref(null);
const sortTriggerRef = ref(null);
const sortMenuRef = ref(null);
const sortMenuItemRefs = new Map();
const sortPopoverZIndex = ref(200);
let sortLayerHandle = null;

const sortMenuOpenRef = computed(() => Boolean(props.sortMenuOpen));

const { floatingStyle: sortFloatingStyle, update: updateSortMenuPosition } = useAnchoredFloating({
  referenceRef: controlBarRef,
  floatingRef: sortMenuRef,
  isOpen: sortMenuOpenRef,
  placement: 'bottom-start',
  offset: 0,
  viewportPadding: 0,
  matchReferenceWidth: true,
  estimatedHeight: 220,
  zIndex: sortPopoverZIndex,
});

const sortMenuStyle = computed(() => ({
  ...sortFloatingStyle.value,
  zIndex: sortPopoverZIndex.value,
}));

const isSortOptionActive = (option) => {
  if (!option.sortBy) return !props.filters.sortBy;
  if (props.filters.sortBy !== option.sortBy) return false;
  if (option.sortBy === 'price') {
    return (props.filters.sortOrder || 'desc') === option.sortOrder;
  }
  return true;
};

const setSortMenuItemRef = (el, idx) => {
  if (el) sortMenuItemRefs.set(idx, el?.$el || el);
  else sortMenuItemRefs.delete(idx);
};

const toggleSortMenu = () => {
  emit('update:sortMenuOpen', !props.sortMenuOpen);
};

const closeSortMenu = (restoreFocus = true) => {
  if (!props.sortMenuOpen) return;
  emit('update:sortMenuOpen', false);
  if (restoreFocus) {
    nextTick(() => {
      const triggerEl = sortTriggerRef.value?.$el || sortTriggerRef.value;
      triggerEl?.focus?.();
    });
  }
};

const releaseSortLayer = () => {
  if (sortLayerHandle) {
    sortLayerHandle.unregister();
    sortLayerHandle = null;
  }
};

watch(
  () => props.sortMenuOpen,
  (open) => {
    if (open) {
      releaseSortLayer();
      sortLayerHandle = registerLayer({
        id: 'sales-search-sort-menu',
        band: 'popover',
        lockScroll: false,
        onEscape: () => closeSortMenu(true),
      });
      sortPopoverZIndex.value = sortLayerHandle.zIndex.value;
      updateSortMenuPosition();
    } else {
      releaseSortLayer();
    }
  }
);

const handleSortTriggerKeydown = (e) => {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    emit('update:sortMenuOpen', true);
    nextTick(() => sortMenuItemRefs.get(0)?.focus?.());
  } else if (e.key === 'Escape') {
    closeSortMenu(true);
  }
};

const handleSortMenuKeydown = (e) => {
  const total = props.sortOptions.length;
  if (!total) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeSortMenu(true);
    return;
  }
  const activeEl = document.activeElement;
  let currentIdx = 0;
  for (const [idx, node] of sortMenuItemRefs.entries()) {
    if (node === activeEl) {
      currentIdx = idx;
      break;
    }
  }
  let nextIdx = null;
  if (e.key === 'ArrowDown') nextIdx = (currentIdx + 1) % total;
  else if (e.key === 'ArrowUp') nextIdx = (currentIdx - 1 + total) % total;
  else if (e.key === 'Home') nextIdx = 0;
  else if (e.key === 'End') nextIdx = total - 1;
  if (nextIdx !== null) {
    e.preventDefault();
    sortMenuItemRefs.get(nextIdx)?.focus?.();
  }
};

onDeactivated(releaseSortLayer);
onBeforeUnmount(releaseSortLayer);
</script>
