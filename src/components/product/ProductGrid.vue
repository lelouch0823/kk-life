<template>
  <!-- 销售端同款 1:1 编辑风图鉴卡片视图（多列桌面 & 移动端） -->
  <div v-if="layout === 'gallery'" class="space-y-3">
    <div
      v-if="selectable && products.length > 0"
      class="flex items-center justify-between px-1 text-xs text-(--text-secondary)"
    >
      <div class="flex items-center gap-2">
        <AppCheckbox
          :checked="isAllSelected"
          :indeterminate="isPartialSelected"
          :aria-label="t('common.selectAll', '全选')"
          @change="toggleSelectAll"
        />
        <span>{{ t('common.selectAll', '全选') }}</span>
      </div>
      <span class="font-mono text-(--text-muted)">
        {{ t('product.categoryTree.product_count', { count: products.length }) }}
      </span>
    </div>

    <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
      <article
        v-for="product in products"
        :key="product.id"
        role="button"
        tabindex="0"
        :aria-label="product.name"
        :class="[
          'group flex cursor-pointer flex-col overflow-hidden rounded-xl border bg-(--bg-card) shadow-xs transition-all duration-200 hover:border-(--border-hover) hover:shadow-md focus-visible:ring-2 focus-visible:ring-primary/40 focus:outline-none',
          isSelected(product.id)
            ? 'border-primary ring-1 ring-primary'
            : 'border-(--border-color)',
          cardClass(product),
        ]"
        @click="$emit('view', product)"
        @keydown.enter.prevent="$emit('view', product)"
        @keydown.space.prevent="$emit('view', product)"
      >
        <!-- 1:1 无裁切器皿主图画框 -->
        <div
          class="relative aspect-square w-full overflow-hidden border-b border-(--border-color)/60 bg-(--bg-muted)/50"
        >
          <div v-if="selectable" class="absolute top-2.5 left-2.5 z-10" @click.stop>
            <AppCheckbox
              :checked="isSelected(product.id)"
              :aria-label="t('common.selectRow', '选择该行')"
              @change="toggleSelect(product.id)"
            />
          </div>

          <div class="absolute top-2.5 right-2.5 z-10">
            <StatusBadge :variant="getStatusVariant(product.status)" size="xs" :dot="true">
              {{ formatProductStatusLabel(t, product.status) }}
            </StatusBadge>
          </div>

          <AppImage
            v-if="getMainImageSrc(product)"
            :src="getMainImageSrc(product)"
            :alt="product.name"
            fit="contain"
            class="size-full transition-transform duration-500 group-hover:scale-[1.03]"
            rounded="none"
          >
            <template #placeholder>
              <div
                class="flex size-full items-center justify-center bg-(--bg-muted) text-(--text-secondary)/30"
              >
                <AppIcon name="photo" class="size-7 animate-pulse" />
              </div>
            </template>
          </AppImage>
          <div v-else class="flex size-full items-center justify-center text-(--text-muted)/40">
            <AppIcon name="photo" class="size-10" />
          </div>
        </div>

        <!-- 卡片正文信息 -->
        <div class="flex flex-1 flex-col space-y-1 p-3">
          <div class="flex items-center justify-between gap-1.5 font-mono text-[11px]">
            <span
              class="inline-flex items-center gap-1 font-medium"
              :class="
                resolveDisplayStock(product) === 0
                  ? 'text-danger'
                  : resolveDisplayStock(product) <= resolveAlertThreshold(product)
                    ? 'text-warning'
                    : 'text-success'
              "
            >
              <span
                class="size-1.5 shrink-0 rounded-full"
                :class="
                  resolveDisplayStock(product) === 0
                    ? 'bg-danger'
                    : resolveDisplayStock(product) <= resolveAlertThreshold(product)
                      ? 'bg-warning'
                      : 'bg-success'
                "
              />
              <span>{{ t('product.table.header.stock') }} {{ resolveDisplayStock(product) }}</span>
            </span>
            <span
              v-if="formatVisualScore(product)"
              class="bg-primary/12 text-primary shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
            >
              {{ formatVisualScore(product) }}
            </span>
            <span
              v-else-if="product.category"
              class="max-w-[7rem] truncate text-(--text-muted)"
              :title="product.category"
            >
              {{ product.category }}
            </span>
          </div>

          <p
            v-if="product.brand"
            class="truncate text-[10px] font-medium tracking-[0.06em] text-(--text-muted) uppercase"
            :title="product.brand"
          >
            <template v-for="(seg, idx) in getHighlightSegments(product.brand)" :key="idx">
              <mark
                v-if="seg.highlighted"
                class="bg-primary/15 rounded px-0.5 font-semibold text-(--text-main)"
              >
                {{ seg.text }}
              </mark>
              <span v-else>{{ seg.text }}</span>
            </template>
          </p>

          <h3
            class="line-clamp-2 text-xs leading-snug font-medium text-(--text-main) sm:text-sm"
            :title="product.name || '-'"
          >
            <template v-for="(seg, idx) in getHighlightSegments(product.name)" :key="idx">
              <mark
                v-if="seg.highlighted"
                class="bg-primary/15 rounded px-0.5 font-semibold text-(--text-main)"
              >
                {{ seg.text }}
              </mark>
              <span v-else>{{ seg.text }}</span>
            </template>
          </h3>

          <p
            v-if="product.spu"
            class="truncate font-mono text-[11px] text-(--text-muted)"
            :title="product.spu"
          >
            {{ product.spu }}
          </p>
        </div>

        <!-- 底部价格与快捷图标操作 -->
        <div
          class="flex items-center justify-between gap-2 border-t border-(--border-color)/60 px-3 py-2"
          @click.stop
        >
          <div class="font-mono text-sm font-semibold text-(--text-main)">
            {{ getCurrencySymbol(product.currency) }}{{ product.price }}
          </div>
          <div class="flex items-center gap-0.5">
            <AppButton
              v-if="canManage && product.status === 'active'"
              variant="ghost"
              size="xs"
              icon-only
              class="text-warning hover:bg-(--color-warning-bg) hover:text-(--color-warning-text)"
              :title="t('product.action.deactivate')"
              :aria-label="t('product.action.deactivate')"
              @click.stop="$emit('status-change', { product, status: 'archived' })"
            >
              <template #icon-left>
                <AppIcon name="arrow-down-circle" class="size-4" />
              </template>
            </AppButton>
            <AppButton
              v-else-if="canManage && (product.status === 'archived' || product.status === 'draft')"
              variant="ghost"
              size="xs"
              icon-only
              class="text-success hover:bg-(--color-success-bg) hover:text-(--color-success-text)"
              :title="t('product.action.activate')"
              :aria-label="t('product.action.activate')"
              @click.stop="$emit('status-change', { product, status: 'active' })"
            >
              <template #icon-left>
                <AppIcon name="arrow-up-circle" class="size-4" />
              </template>
            </AppButton>
            <AppButton
              v-if="canShare"
              variant="ghost"
              size="xs"
              icon-only
              class="text-(--color-primary-text) hover:bg-primary/10"
              :title="t('spaceManager.quickShare')"
              :aria-label="t('spaceManager.quickShare')"
              @click.stop="$emit('share', product)"
            >
              <template #icon-left>
                <AppIcon name="share" class="size-3.5" />
              </template>
            </AppButton>
            <AppButton
              v-if="canManage"
              variant="ghost"
              size="xs"
              icon-only
              class="text-(--text-muted) hover:bg-(--color-info-bg) hover:text-(--color-info-text)"
              :title="t('common.edit')"
              :aria-label="t('common.edit')"
              @click.stop="$emit('edit', product)"
            >
              <template #icon-left>
                <AppIcon name="pencil-square" class="size-3.5" />
              </template>
            </AppButton>
          </div>
        </div>
      </article>
    </div>
  </div>

  <!-- 紧凑横向列表卡片（移动端默认） -->
  <div v-else class="space-y-3">
    <div
      v-for="product in products"
      :key="product.id"
      role="button"
      tabindex="0"
      :aria-label="product.name"
      :class="[
        'group relative cursor-pointer overflow-hidden rounded-2xl border border-(--border-color) bg-(--bg-card) shadow-sm transition-all duration-300 focus-visible:ring-2 focus-visible:ring-primary/40 active:scale-[0.98] active:bg-(--bg-hover) active:shadow-none',
        getStatusBorderClass(product.status),
        cardClass(product),
      ]"
      @click="$emit('view', product)"
      @keydown.enter.prevent="$emit('view', product)"
      @keydown.space.prevent="$emit('view', product)"
    >
      <div class="flex items-start gap-3 p-3">
        <!-- Selection Checkbox (Mobile) -->
        <div v-if="selectable" class="pt-1" @click.stop>
          <AppCheckbox
            :checked="isSelected(product.id)"
            :aria-label="t('common.selectRow', '选择该行')"
            @change="toggleSelect(product.id)"
          />
        </div>

        <!-- Image -->
        <div
          class="size-20 shrink-0 overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-muted)"
        >
          <AppImage
            v-if="getMainImageSrc(product)"
            :src="getMainImageSrc(product)"
            :alt="product.name"
            fit="cover"
            class="size-full"
            rounded="none"
          >
            <template #placeholder>
              <div
                class="flex size-full items-center justify-center bg-(--bg-muted) text-(--text-secondary)/30"
              >
                <AppIcon name="photo" class="size-6 animate-pulse" />
              </div>
            </template>
          </AppImage>
          <div v-else class="flex size-full items-center justify-center text-(--text-secondary)/30">
            <AppIcon name="photo" class="size-8" />
          </div>
        </div>

        <!-- Info -->
        <div class="min-w-0 flex-1">
          <!-- Title -->
          <h3
            class="line-clamp-2 text-[15px] leading-snug font-medium text-(--text-main)"
            :title="product.name || '-'"
          >
            <template v-for="(seg, idx) in getHighlightSegments(product.name)" :key="idx">
              <mark
                v-if="seg.highlighted"
                class="bg-primary/15 rounded px-0.5 font-semibold text-(--text-main)"
              >
                {{ seg.text }}
              </mark>
              <span v-else>{{ seg.text }}</span>
            </template>
          </h3>

          <!-- SPU + Stock Row -->
          <div class="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5">
            <span
              class="max-w-[8.5rem] truncate rounded bg-(--bg-muted) px-1.5 py-0.5 font-mono text-xs text-(--text-secondary)"
              :title="product.spu || '-'"
            >
              {{ product.spu }}
            </span>
            <span
              class="max-w-[8rem] truncate text-xs text-(--text-secondary)"
              :title="`${t('product.table.header.stock')}: ${resolveDisplayStock(product)}`"
            >
              {{ t('product.table.header.stock') }}: {{ resolveDisplayStock(product) }}
            </span>
            <span
              v-if="resolveDisplayStock(product) <= resolveAlertThreshold(product)"
              class="bg-danger-bg text-danger-text rounded px-1.5 py-0.5 text-xs font-bold"
            >
              {{ t('product.stats.low_stock') }}
            </span>
          </div>

          <!-- Price + Status Row -->
          <div class="mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
            <div class="flex min-w-0 flex-wrap items-center gap-1.5">
              <StatusBadge :variant="getStatusVariant(product.status)" size="xs" :dot="true">
                {{ formatProductStatusLabel(t, product.status) }}
              </StatusBadge>
              <div class="font-mono text-base font-bold break-all text-(--text-main) tabular-nums">
                {{ getCurrencySymbol(product.currency) }}{{ product.price }}
              </div>
            </div>

            <div class="flex shrink-0 items-center gap-1.5">
              <AppButton
                v-if="canManage && product.status === 'active'"
                variant="ghost"
                size="sm"
                icon-only
                class="text-warning hover:bg-(--color-warning-bg) hover:text-(--color-warning-text)"
                :title="t('product.action.deactivate')"
                :aria-label="t('product.action.deactivate')"
                @click.stop="$emit('status-change', { product, status: 'archived' })"
              >
                <template #icon-left>
                  <AppIcon name="arrow-down-circle" class="size-4.5" />
                </template>
              </AppButton>
              <AppButton
                v-else-if="canManage && (product.status === 'archived' || product.status === 'draft')"
                variant="ghost"
                size="sm"
                icon-only
                class="text-success hover:bg-(--color-success-bg) hover:text-(--color-success-text)"
                :title="t('product.action.activate')"
                :aria-label="t('product.action.activate')"
                @click.stop="$emit('status-change', { product, status: 'active' })"
              >
                <template #icon-left>
                  <AppIcon name="arrow-up-circle" class="size-4.5" />
                </template>
              </AppButton>
              <AppButton
                v-if="canShare"
                variant="ghost"
                size="sm"
                icon-only
                class="text-(--color-primary-text) hover:bg-primary/10"
                :title="t('spaceManager.quickShare')"
                :aria-label="t('spaceManager.quickShare')"
                @click.stop="$emit('share', product)"
              >
                <template #icon-left>
                  <AppIcon name="share" class="size-4.5" />
                </template>
              </AppButton>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { CURRENCY_SYMBOLS } from '@/constants/currency';
import AppButton from '@/components/ui/AppButton.vue';
import AppCheckbox from '@/components/ui/AppCheckbox.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import { resolvePrimaryProductImageSrc } from './image-resolver';
import { formatProductStatusLabel } from '@/utils/display-labels';
import { resolveDisplayStock, resolveAlertThreshold } from '@/utils/product-display';
import {
  buildHighlightSegmentsFromIndices,
  matchTextWithPinyinReactive,
} from '@/composables/usePinyinMatcher';

const { t } = useI18n();
const getCurrencySymbol = (currencyCode) => CURRENCY_SYMBOLS[currencyCode] ?? CURRENCY_SYMBOLS.CNY;

const props = defineProps({
  products: {
    type: Array,
    default: () => [],
  },
  cardClass: {
    type: Function,
    default: () => '',
  },
  selectable: {
    type: Boolean,
    default: false,
  },
  selectedIds: {
    type: Array,
    default: () => [],
  },
  layout: {
    type: String,
    default: 'compact', // 'compact' | 'gallery'
  },
  searchQuery: {
    type: String,
    default: '',
  },
  canManage: {
    type: Boolean,
    default: true,
  },
  canShare: {
    type: Boolean,
    default: true,
  },
});
const emit = defineEmits(['view', 'edit', 'share', 'status-change', 'update:selectedIds']);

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

const getMainImageSrc = (product) => resolvePrimaryProductImageSrc(product);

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

const getStatusVariant = (status) => {
  switch (status) {
    case 'active':
      return 'success';
    case 'draft':
      return 'warning';
    case 'archived':
      return 'default';
    default:
      return 'default';
  }
};

const getStatusBorderClass = (status) => {
  const variant = getStatusVariant(status);
  switch (variant) {
    case 'success':
      return 'border-l-4 border-l-success';
    case 'warning':
      return 'border-l-4 border-l-warning';
    case 'info':
      return 'border-l-4 border-l-info';
    case 'error':
      return 'border-l-4 border-l-danger';
    default:
      return 'border-l-4 border-l-(--border-strong)';
  }
};
</script>
