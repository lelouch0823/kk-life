<template>
  <AppTable
    :columns="columns"
    :data="products"
    :loading="loading"
    :no-border="true"
    :sort-by="sortBy"
    :sort-order="sortOrder"
    :row-class="rowClass"
    row-key="id"
    :empty-text="t('product.table.empty')"
    :aria-label="t('product.manager.title', '商品列表')"
    table-min-width="960px"
    :virtual="products.length > 50"
    :estimate-size="64"
    :sticky-first-column="true"
    clickable
    table-layout="auto"
    @row-click="$emit('view', $event)"
    @sort-change="$emit('sort-change', $event)"
  >
    <template #toolbar>
      <slot name="toolbar" />
    </template>
    <template #footer>
      <slot name="footer" />
    </template>
    <!-- Custom Header for Selection -->
    <template #header-selection>
      <div class="flex items-center justify-center">
        <AppCheckbox
          :checked="isAllSelected"
          :indeterminate="isPartialSelected"
          :aria-label="t('common.selectAll', '全选')"
          data-testid="product-select-all"
          @change="toggleSelectAll"
        />
      </div>
    </template>

    <!-- Selection Cell -->
    <template #cell-selection="{ row }">
      <div class="flex items-center justify-center" @click.stop>
        <AppCheckbox
          :checked="isSelected(row.id)"
          :aria-label="t('common.selectRow', '选择该行')"
          :data-testid="`product-select-${row.id}`"
          @change="toggleSelect(row.id)"
        />
      </div>
    </template>
    <!-- Product Info Cell -->
    <template #cell-product="{ row }">
      <div class="flex max-w-[200px] items-center gap-3 xl:max-w-[300px] xl:gap-4">
        <div
          class="relative size-12 shrink-0 overflow-hidden rounded-lg border border-(--border-color) bg-(--bg-muted) transition-all group-hover:shadow-md"
        >
          <AppImage
            v-if="getMainImageSrc(row)"
            :src="getMainImageSrc(row)"
            :alt="row.name"
            fit="cover"
            class="product-table-image size-full"
            rounded="none"
          >
            <template #placeholder>
              <div
                class="flex size-full items-center justify-center bg-(--bg-muted) text-(--text-muted)"
              >
                <AppIcon name="photo" class="size-4 animate-pulse" />
              </div>
            </template>
          </AppImage>
          <div v-else class="flex h-full items-center justify-center text-(--text-muted)">
            <AppIcon name="photo" class="size-6 text-(--text-muted)" />
          </div>
        </div>
        <div class="min-w-0 flex-1 text-left">
          <div class="truncate font-medium text-(--text-main)" :title="row.name">
            <template v-for="(seg, idx) in getHighlightSegments(row.name)" :key="idx">
              <mark
                v-if="seg.highlighted"
                class="bg-primary/15 rounded px-0.5 font-semibold text-(--text-main)"
              >
                {{ seg.text }}
              </mark>
              <span v-else>{{ seg.text }}</span>
            </template>
          </div>
          <div class="mt-0.5 flex min-w-0 flex-wrap items-center gap-2 text-xs text-(--text-secondary)">
            <span
              v-if="row.brand"
              class="max-w-[9rem] truncate rounded-md bg-(--bg-muted) px-1.5 py-0.5 text-(--text-secondary)"
              :title="row.brand"
            >
              <template v-for="(seg, idx) in getHighlightSegments(row.brand)" :key="idx">
                <mark
                  v-if="seg.highlighted"
                  class="bg-primary/15 rounded px-0.5 font-semibold text-(--text-main)"
                >
                  {{ seg.text }}
                </mark>
                <span v-else>{{ seg.text }}</span>
              </template>
            </span>
            <span
              v-if="formatVisualScore(row)"
              class="bg-primary/12 text-primary shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold"
            >
              {{ formatVisualScore(row) }}
            </span>
            <!-- Mobile Category fallback -->
            <span
              v-if="row.category && !isLargeScreen"
              class="max-w-[8rem] truncate lg:hidden"
              :title="row.category"
              >{{ row.category }}</span
            >
          </div>
        </div>
      </div>
    </template>

    <!-- SPU Cell -->
    <template #cell-spu="{ value }">
      <div class="flex min-w-0 flex-col items-center gap-1">
        <AppTableCodeChip :value="value" max-width="12rem" size="sm" tone="main" />
      </div>
    </template>

    <!-- Category Cell -->
    <template #cell-category="{ value }">
      <StatusBadge
        v-if="value"
        variant="info"
        class="inline-flex max-w-[10rem] truncate whitespace-nowrap align-middle"
        :label="value"
      >
        {{ value }}
      </StatusBadge>
      <span v-else class="text-(--text-muted)">-</span>
    </template>

    <!-- Price Cell -->
    <template #cell-price="{ row }">
      <div class="font-medium text-(--text-main)">
        {{ getCurrencySymbol(row.currency) }}{{ row.price }}
      </div>
      <div
        v-if="row.cost_price"
        class="text-xs text-(--text-muted) opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
      >
        {{ t('product.table.cppLabel', { cost: row.cost_price }) }}
      </div>
    </template>

    <!-- Stock Cell -->
    <template #cell-stock="{ row }">
      <div class="flex items-center justify-center gap-2">
        <div :class="getStockColor(row)" class="text-sm font-semibold">
          {{ resolveDisplayStock(row) }}
        </div>
        <!-- Low stock indicator dot -->
        <div
          v-if="resolveDisplayStock(row) <= resolveAlertThreshold(row)"
          class="size-2 animate-pulse rounded-full"
          :class="resolveDisplayStock(row) === 0 ? 'bg-danger' : 'bg-warning'"
          :title="t('product.text.lowStock')"
        ></div>
      </div>
    </template>

    <!-- Status Cell -->
    <template #cell-status="{ value }">
      <AppTableStatusPill
        :label="formatProductStatusLabel(t, value)"
        :title="formatProductStatusLabel(t, value)"
        :variant="getProductStatusVariant(value)"
        dot
        size="sm"
      />
    </template>

    <!-- Updated At Cell -->
    <template #cell-updatedAt="{ row, value }">
      <span class="text-xs text-(--text-secondary)">
        {{ formatRelativeTime(resolveUpdatedAt(row, value), t) }}
      </span>
    </template>

    <!-- Actions Cell -->
    <template #cell-actions="{ row }">
      <div
        class="flex items-center justify-center gap-1 opacity-70 transition-opacity duration-200 group-hover:opacity-100 focus-within:opacity-100 max-lg:opacity-100"
      >
        <!-- Status toggle icon button: 上架 / 下架 -->
        <AppButton
          v-if="canManage && row.status === 'active'"
          variant="ghost"
          size="sm"
          icon-only
          class="text-warning hover:bg-(--color-warning-bg) hover:text-(--color-warning-text)"
          :title="t('product.action.deactivate')"
          :aria-label="t('product.action.deactivate')"
          data-testid="product-action-deactivate"
          @click.stop="$emit('status-change', { product: row, status: 'archived' })"
        >
          <AppIcon name="arrow-down-circle" class="size-4" />
        </AppButton>
        <AppButton
          v-else-if="canManage && (row.status === 'archived' || row.status === 'draft')"
          variant="ghost"
          size="sm"
          icon-only
          class="text-success hover:bg-(--color-success-bg) hover:text-(--color-success-text)"
          :title="t('product.action.activate')"
          :aria-label="t('product.action.activate')"
          data-testid="product-action-activate"
          @click.stop="$emit('status-change', { product: row, status: 'active' })"
        >
          <AppIcon name="arrow-up-circle" class="size-4" />
        </AppButton>

        <AppButton
          v-if="canShare"
          variant="ghost"
          size="sm"
          icon-only
          class="text-(--color-primary-text) hover:bg-primary/10 hover:text-(--color-primary-text)"
          :title="t('spaceManager.quickShare')"
          :aria-label="t('spaceManager.quickShare')"
          @click.stop="$emit('share', row)"
        >
          <AppIcon name="share" class="size-4" />
        </AppButton>
        <AppButton
          v-if="canManage"
          variant="ghost"
          size="sm"
          icon-only
          class="text-(--text-muted) hover:bg-(--color-info-bg) hover:text-(--color-info-text)"
          :title="t('common.edit')"
          :aria-label="t('common.edit')"
          @click.stop="$emit('edit', row)"
        >
          <AppIcon name="pencil-square" class="size-4" />
        </AppButton>
        <AppButton
          v-if="canManage"
          variant="ghost"
          size="sm"
          icon-only
          class="text-(--text-muted) hover:bg-(--color-danger-bg) hover:text-(--color-danger-text)"
          :title="t('common.delete')"
          :aria-label="t('common.delete')"
          @click.stop="$emit('delete', row)"
        >
          <AppIcon name="trash" class="size-4" />
        </AppButton>
      </div>
    </template>
  </AppTable>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { CURRENCY_SYMBOLS } from '@/constants/currency';
import AppButton from '@/components/ui/AppButton.vue';
import AppCheckbox from '@/components/ui/AppCheckbox.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppTable from '@/components/ui/AppTable.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AppTableCodeChip from '@/components/ui/AppTableCodeChip.vue';
import AppTableStatusPill from '@/components/ui/AppTableStatusPill.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import { formatRelativeTime } from '@/utils/formatters';
import { useBreakpoints, breakpointsTailwind } from '@vueuse/core';
import { resolvePrimaryProductImageSrc } from './image-resolver';
import { getProductStatusVariant } from '@/utils/product-status';
import { formatProductStatusLabel } from '@/utils/display-labels';
import { resolveDisplayStock, resolveAlertThreshold } from '@/utils/product-display';
import {
  buildHighlightSegmentsFromIndices,
  matchTextWithPinyinReactive,
} from '@/composables/usePinyinMatcher';

const { t } = useI18n();

// 列表价格列跟随商品结算币种（详情页 ProductDetail 同款逻辑），
// 非默认币种不再错误显示 ¥
const getCurrencySymbol = (currencyCode) => CURRENCY_SYMBOLS[currencyCode] ?? CURRENCY_SYMBOLS.CNY;
const props = defineProps({
  products: { type: Array, default: () => [] },
  loading: { type: Boolean, default: false },
  rowClass: { type: Function, default: () => '' },
  sortBy: { type: String, default: '' },
  sortOrder: { type: String, default: '' },
  selectable: { type: Boolean, default: false },
  selectedIds: { type: Array, default: () => [] },
  searchQuery: { type: String, default: '' },
  canManage: { type: Boolean, default: true },
  canShare: { type: Boolean, default: true },
});
const emit = defineEmits([
  'edit',
  'delete',
  'view',
  'share',
  'sort-change',
  'status-change',
  'update:selectedIds',
]);

const breakpoints = useBreakpoints(breakpointsTailwind);
const isLargeScreen = breakpoints.greater('lg');

const columns = computed(() => {
  const cols = [
    {
      key: 'product',
      label: t('product.table.header.product'),
      align: 'left',
      minWidth: '196px',
      maxWidth: '300px',
    },
    {
      key: 'spu',
      label: t('product.form.spu'),
      kind: 'identifier',
      align: 'center',
      minWidth: '124px',
      maxWidth: '156px',
      headerClass: 'hidden xl:table-cell',
      cellClass: 'hidden xl:table-cell',
    },
    {
      key: 'category',
      label: t('product.table.header.category'),
      align: 'center',
      minWidth: '108px',
      maxWidth: '140px',
      headerClass: 'hidden xl:table-cell',
      cellClass: 'hidden xl:table-cell',
      nowrap: true,
    },
    {
      key: 'price',
      label: t('product.table.header.price'),
      kind: 'numeric',
      align: 'center',
      minWidth: '76px',
      sortable: true,
    },
    {
      key: 'stock',
      label: t('product.table.header.stock'),
      kind: 'numeric',
      align: 'center',
      minWidth: '72px',
      sortable: true,
    },
    {
      key: 'status',
      label: t('product.table.header.status'),
      kind: 'status',
      align: 'center',
      minWidth: '84px',
    },
    {
      key: 'updatedAt',
      label: t('product.table.header.updated'),
      kind: 'datetime',
      align: 'center',
      minWidth: '96px',
      headerClass: 'hidden xl:table-cell',
      cellClass: 'hidden xl:table-cell',
    },
    {
      key: 'actions',
      label: t('product.table.header.actions'),
      align: 'center',
      minWidth: '132px',
      nowrap: true,
    },
  ];

  if (props.selectable) {
    cols.unshift({
      key: 'selection',
      label: '',
      align: 'center',
      width: '44px',
      minWidth: '44px',
      headerClass: 'px-0',
      cellClass: 'px-0',
    });
  }

  return cols;
});

// 跨页多选安全：仅基于当前页数据计算全选/半选状态，合并/差集更新，避免翻页清空其他页已选项
const selectedOnPageCount = computed(
  () => props.selectedIds.filter((id) => props.products.some((product) => product.id === id)).length
);

const isAllSelected = computed(
  () => props.products.length > 0 && selectedOnPageCount.value === props.products.length
);

const isPartialSelected = computed(
  () => selectedOnPageCount.value > 0 && selectedOnPageCount.value < props.products.length
);

const toggleSelectAll = (checked) => {
  const pageIds = props.products.map((product) => product.id);
  if (checked) {
    const merged = new Set(props.selectedIds);
    for (const id of pageIds) merged.add(id);
    emit('update:selectedIds', [...merged]);
  } else {
    const pageIdSet = new Set(pageIds);
    emit(
      'update:selectedIds',
      props.selectedIds.filter((id) => !pageIdSet.has(id))
    );
  }
};

const isSelected = (id) => props.selectedIds.includes(id);

const toggleSelect = (id) => {
  const next = [...props.selectedIds];
  const idx = next.indexOf(id);
  if (idx === -1) {
    next.push(id);
  } else {
    next.splice(idx, 1);
  }
  emit('update:selectedIds', next);
};

// Note: For AppTable data access, we use slot scopes which give us `row`.
// So key names in `columns` correspond to slots like `#cell-spu`.
// Column `key` is mostly for slot naming.

const getMainImageSrc = (product) => resolvePrimaryProductImageSrc(product);

const resolveUpdatedAt = (row, value) => row?.updated_at ?? value ?? row?.updatedAt ?? row?.created_at ?? null;

const getHighlightSegments = (rawText) => {
  const source = String(rawText || '');
  const q = String(props.searchQuery || '').trim();
  if (!source || !q) return [{ text: source, highlighted: false }];
  const hit = matchTextWithPinyinReactive(source, q);
  if (hit.matched && hit.indices.length > 0) {
    return buildHighlightSegmentsFromIndices(source, hit.indices);
  }
  return [{ text: source, highlighted: false }];
};

const formatVisualScore = (row) => {
  const score = Number(row?.visualMatch?.score);
  if (!Number.isFinite(score) || score <= 0) return '';
  const pct = score <= 1 ? Math.round(score * 100) : Math.round(score);
  return t('product.search.visualSimilarity', { score: pct });
};

const getStockColor = (p) => {
  const qty = resolveDisplayStock(p);
  const threshold = resolveAlertThreshold(p);
  if (qty === 0) return 'text-danger font-bold';
  if (qty <= threshold) return 'text-warning font-bold';
  return 'text-(--text-main)';
};
</script>

<style scoped>
:deep(.product-table-image .app-image__img) {
  @apply transform transition-transform duration-500 group-hover:scale-110;
}
</style>
