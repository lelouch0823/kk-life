<template>
  <Modal
    :model-value="visible"
    size="4xl"
    :closable="!submitting"
    :close-on-backdrop="!submitting"
    :labelled-by="titleId"
    body-class="!p-0"
    @update:model-value="handleModalVisibilityChange"
  >
    <template #header>
      <div
        data-testid="purchase-order-product-picker-shell"
        class="min-w-0 flex-1"
      >
        <p class="text-xs font-semibold tracking-[0.16em] text-(--text-muted) uppercase">
          Variant Selector
        </p>
        <h2 :id="titleId" class="mt-1 text-xl font-bold text-(--text-main)">
          {{ t('purchaseOrder.selection.variantTitle', '选择变体') }}
        </h2>
        <p class="mt-1 text-sm text-(--text-secondary)">
          {{ t('purchaseOrder.selection.variantSubtitle', '仅显示 active 变体，可多选') }}
        </p>
      </div>
    </template>

    <div class="flex min-h-0 flex-col">
      <StatePanel
        variant="toolbar"
        data-testid="purchase-order-product-picker-toolbar"
        class="rounded-none border-x-0 border-t-0 px-6 py-4 shadow-none ring-0"
      >
        <div data-testid="purchase-order-product-picker-search">
          <SearchInput
            v-model="searchQuery"
            :placeholder="t('purchaseOrder.selection.searchVariant', '搜索商品名 / SKU / 变体')"
            input-class="!rounded-xl !bg-(--bg-page)"
            :debounce="0"
            @search="debouncedSearch"
          />
        </div>
        <div class="mt-3 flex flex-wrap items-center gap-2">
          <StatusBadge variant="info">
            {{ t('purchaseOrder.ui.activeVariants', '可选变体') }} {{ sortedVariants.length }}
          </StatusBadge>
          <StatusBadge variant="primary">
            {{ t('purchaseOrder.ui.selectedVariants', '已选变体') }} {{ selectedCount }}
          </StatusBadge>
          <StatusBadge v-if="existingBrands.length > 0" variant="default">
            {{ t('purchaseOrder.selection.recommendedBrand', '同品牌推荐') }}
            {{ existingBrands.length }}
          </StatusBadge>
        </div>
      </StatePanel>

      <div class="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        <StatePanel
          v-if="unavailableCount > 0"
          variant="plain"
          data-testid="purchase-order-product-picker-unavailable"
          class="mb-3 rounded-2xl border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-(--text-main)"
        >
          {{ t('purchaseOrder.selection.unavailableHint', '找不到的变体可能已被下架或归档') }} ({{
            unavailableCount
          }})
        </StatePanel>

        <StatePanel
          v-if="errorMessage"
          variant="plain"
          role="alert"
          class="mb-3 rounded-2xl border border-danger/30 bg-danger/10 px-3 py-3 text-sm text-(--text-main)"
        >
          <div class="flex items-center justify-between gap-3">
            <span>{{ errorMessage }}</span>
            <AppButton variant="outline" size="sm" @click="loadVariants">
              {{ t('common.retry', '重试') }}
            </AppButton>
          </div>
        </StatePanel>

        <div v-if="loading" class="space-y-3">
          <div
            v-for="i in 6"
            :key="'sk-' + i"
            class="flex items-center gap-3 rounded-xl border border-(--border-subtle) p-4"
          >
            <div class="size-5 animate-pulse rounded bg-(--bg-muted)"></div>
            <div class="size-10 animate-pulse rounded-lg bg-(--bg-muted)"></div>
            <div class="flex-1 space-y-2">
              <div class="h-4 w-36 animate-pulse rounded bg-(--bg-muted)"></div>
              <div class="h-3 w-52 animate-pulse rounded bg-(--bg-muted)"></div>
            </div>
          </div>
        </div>

        <StatePanel
          v-else-if="sortedVariants.length === 0"
          variant="plain"
          class="flex flex-col items-center justify-center py-12"
        >
          <div class="flex size-16 items-center justify-center rounded-2xl bg-(--bg-muted)">
            <AppIcon name="cube" class="size-8 text-(--text-muted)" />
          </div>
          <p class="mt-4 text-sm text-(--text-secondary)">
            {{ t('purchaseOrder.selection.noActiveVariants', '暂无可选 active 变体') }}
          </p>
        </StatePanel>

        <div v-else role="listbox" aria-multiselectable="true" class="space-y-2">
          <div
            v-for="variant in sortedVariants"
            :key="variant.variant_id"
            :data-testid="`purchase-order-product-picker-row-${variant.variant_id}`"
            role="option"
            :aria-selected="isSelected(variant.variant_id)"
            tabindex="0"
            class="group flex cursor-pointer items-center gap-3 rounded-2xl border p-3.5 transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
            :class="
              isSelected(variant.variant_id)
                ? 'border-primary bg-primary/5'
                : 'border-(--border-subtle) bg-(--bg-card) hover:border-(--border-color) hover:bg-(--bg-hover)'
            "
            @click="toggleSelect(variant)"
            @keydown.enter.prevent="toggleSelect(variant)"
            @keydown.space.prevent="toggleSelect(variant)"
          >
            <div class="pt-0.5" @click.stop>
              <AppCheckbox
                :data-testid="`purchase-order-product-picker-checkbox-${variant.variant_id}`"
                :checked="isSelected(variant.variant_id)"
                @change="toggleSelect(variant)"
              />
            </div>
            <div
              class="size-11 shrink-0 overflow-hidden rounded-xl border border-(--border-subtle) bg-(--bg-muted)"
            >
              <AppImage
                v-if="variant.image"
                :src="getFileUrl(variant.image)"
                :alt="variant.product_name || t('product.picker.productImage', '商品图片')"
                fit="cover"
                class="size-full"
              />
              <div v-else class="flex size-full items-center justify-center text-(--text-muted)">
                <AppIcon name="photo" class="size-5" />
              </div>
            </div>
            <div class="min-w-0 flex-1">
              <div class="flex items-center justify-between gap-2">
                <span
                  class="truncate text-sm font-medium text-(--text-main)"
                  :title="variant.product_name || '-'"
                >
                  {{ variant.product_name || '-' }}
                </span>
                <span
                  class="shrink-0 rounded-full bg-(--bg-page) px-2 py-0.5 font-mono text-xs font-semibold text-(--text-secondary)"
                >
                  {{ formatCurrency(variant.unit_cost || 0) }}
                </span>
              </div>
              <div class="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-(--text-secondary)">
                <span
                  class="max-w-[12rem] truncate rounded-lg bg-(--bg-muted) px-1.5 py-0.5 font-mono"
                  :title="variant.sku || '-'"
                >
                  {{ variant.sku || '-' }}
                </span>
                <span
                  v-if="variant.brand"
                  class="max-w-[8rem] truncate rounded-full bg-(--bg-page) px-2 py-0.5"
                  :title="variant.brand"
                >
                  {{ variant.brand }}
                </span>
                <span
                  v-if="hasEntries(variant.variant_options)"
                  class="min-w-0 flex-1 truncate"
                  :title="buildVariantOptionsLabel(variant)"
                >
                  · {{ buildVariantOptionsLabel(variant) }}
                </span>
              </div>
            </div>
            <StatusBadge
              v-if="isInitiallySelected(variant.variant_id)"
              variant="primary"
              class="shrink-0 text-xs"
            >
              {{ t('purchaseOrder.selection.alreadyAdded', '已添加') }}
            </StatusBadge>
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <ActionBar>
        <template #leading>
          <span class="text-sm text-(--text-secondary)">
            {{ t('purchaseOrder.selection.selectedCount', { count: selectedCount }) }}
          </span>
        </template>
        <AppButton variant="secondary" :disabled="submitting" @click="handleCancel">
          {{ t('common.cancel') }}
        </AppButton>
        <AppButton
          data-testid="purchase-order-product-picker-confirm"
          variant="primary"
          :loading="submitting"
          :disabled="submitting"
          @click="confirm"
        >
          {{ t('common.confirm') }} ({{ selectedCount }})
        </AppButton>
      </ActionBar>
    </template>
  </Modal>
</template>

<script setup>
import { computed, ref, watch, useId } from 'vue';
import { useSearchState } from '@/composables/useSearchState';
import { useDebounceFn } from '@vueuse/core';
import { useI18n } from '@/composables/useI18n';
import { hasEntries } from '@/utils/object-utils';
import { useProducts } from '@/composables/useProducts';
import { countUnavailableSelectedVariants } from '@/utils/purchase-order-variant-selection';
import { resolvePurchaseOrderMediaUrl } from '@/utils/purchase-order-request';
import { extractErrorMessage } from '@/utils/api-helpers';
import ActionBar from '@/design-system/composed/ActionBar.vue';
import StatePanel from '@/design-system/composed/StatePanel.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppCheckbox from '@/components/ui/AppCheckbox.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import Modal from '@/components/ui/Modal.vue';
import SearchInput from '@/components/ui/SearchInput.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import { formatCurrency } from '@/utils/formatters';

const VARIANT_PAGE_LIMIT = 80;

const props = defineProps({
  visible: { type: Boolean, default: false },
  existingBrands: { type: Array, default: () => [] },
  initialSelectedVariantIds: { type: Array, default: () => [] },
  submitting: { type: Boolean, default: false },
});

const emit = defineEmits(['close', 'confirm']);

const titleId = useId();
const { t } = useI18n();
const { loadActiveVariants } = useProducts();

const handleCancel = () => {
  if (props.submitting) return;
  emit('close');
};

const handleModalVisibilityChange = (nextVisible) => {
  if (!nextVisible) {
    handleCancel();
  }
};

const { searchQuery } = useSearchState();
const activeSearchQuery = ref('');
const isResultTruncated = ref(false);
const hasLoadedFullCatalog = ref(false);
const variants = ref([]);
const loading = ref(false);
const errorMessage = ref('');
const selectedVariantIds = ref([]);
const selectedVariantSnapshots = ref(new Map());
let variantsRequestId = 0;

const invalidateVariantLoads = () => {
  variantsRequestId += 1;
  loading.value = false;
};

const initialSelectedSet = computed(() => new Set(props.initialSelectedVariantIds || []));
const selectedSet = computed(() => new Set(selectedVariantIds.value || []));

const recommendedBrandSet = computed(
  () => new Set((props.existingBrands || []).map((brand) => String(brand || '').toLowerCase()))
);

const sortedVariants = computed(() => {
  const list = [...(variants.value || [])];
  return list.sort((a, b) => {
    const aSelected = selectedSet.value.has(a.variant_id) ? 0 : 1;
    const bSelected = selectedSet.value.has(b.variant_id) ? 0 : 1;
    if (aSelected !== bSelected) return aSelected - bSelected;

    const aRecommended = recommendedBrandSet.value.has(String(a.brand || '').toLowerCase()) ? 0 : 1;
    const bRecommended = recommendedBrandSet.value.has(String(b.brand || '').toLowerCase()) ? 0 : 1;
    if (aRecommended !== bRecommended) return aRecommended - bRecommended;

    return String(a.product_name || '').localeCompare(String(b.product_name || ''));
  });
});

// 仅在无搜索词且全量加载未截断时才判定缺失变体，避免搜索过滤/分页截断时误报下架或归档
const unavailableCount = computed(() => {
  if (loading.value || errorMessage.value || !hasLoadedFullCatalog.value) {
    return 0;
  }
  return countUnavailableSelectedVariants(props.initialSelectedVariantIds || [], variants.value || [], {
    searchQuery: activeSearchQuery.value,
    isTruncated: isResultTruncated.value,
  });
});

const selectedCount = computed(() => selectedVariantIds.value.length);

const isSelected = (variantId) => selectedSet.value.has(variantId);
const isInitiallySelected = (variantId) => initialSelectedSet.value.has(variantId);

const rememberSelectedVariant = (variant) => {
  const variantId = variant?.variant_id;
  if (!variantId) return;
  const next = new Map(selectedVariantSnapshots.value);
  next.set(variantId, variant);
  selectedVariantSnapshots.value = next;
};

const forgetSelectedVariant = (variantId) => {
  if (!variantId || !selectedVariantSnapshots.value.has(variantId)) return;
  const next = new Map(selectedVariantSnapshots.value);
  next.delete(variantId);
  selectedVariantSnapshots.value = next;
};

const toggleSelect = (variant) => {
  if (props.submitting) return;
  const next = new Set(selectedVariantIds.value);
  if (next.has(variant.variant_id)) {
    next.delete(variant.variant_id);
    forgetSelectedVariant(variant.variant_id);
  } else {
    next.add(variant.variant_id);
    rememberSelectedVariant(variant);
  }
  selectedVariantIds.value = Array.from(next);
};

const loadVariants = async () => {
  const requestId = ++variantsRequestId;
  const querySnapshot = String(searchQuery.value || '').trim();
  loading.value = true;
  errorMessage.value = '';
  try {
    const result = await loadActiveVariants({
      search: querySnapshot,
      page: 1,
      limit: VARIANT_PAGE_LIMIT,
    });
    if (requestId !== variantsRequestId || !props.visible) return;
    const loadedItems = result?.items || [];
    const total = Number(result?.meta?.total || 0);
    variants.value = loadedItems;
    activeSearchQuery.value = querySnapshot;
    isResultTruncated.value =
      (total > 0 && total > loadedItems.length) || loadedItems.length >= VARIANT_PAGE_LIMIT;
    hasLoadedFullCatalog.value = !querySnapshot;
  } catch (error) {
    if (requestId !== variantsRequestId || !props.visible) return;
    variants.value = [];
    hasLoadedFullCatalog.value = false;
    errorMessage.value = extractErrorMessage(
      error,
      t('common.error.network_error', '加载变体失败，请稍后重试')
    );
  } finally {
    if (requestId === variantsRequestId) {
      loading.value = false;
    }
  }
};

const debouncedSearch = useDebounceFn(loadVariants, 250);
const buildVariantOptionsLabel = (variant) =>
  Object.values(variant?.variant_options || {})
    .map((value) => String(value || '').trim())
    .filter(Boolean)
    .join(' / ');

const confirm = () => {
  if (props.submitting) return;
  const variantMap = new Map(
    (variants.value || []).map((variant) => [variant.variant_id, variant])
  );
  const selectedVariants = selectedVariantIds.value
    .map((variantId) => selectedVariantSnapshots.value.get(variantId) || variantMap.get(variantId))
    .filter(Boolean);

  emit('confirm', {
    selectedVariantIds: [...selectedVariantIds.value],
    selectedVariants,
  });
};

watch(
  () => props.visible,
  async (isVisible) => {
    if (!isVisible) {
      invalidateVariantLoads();
      return;
    }
    searchQuery.value = '';
    activeSearchQuery.value = '';
    isResultTruncated.value = false;
    hasLoadedFullCatalog.value = false;
    selectedVariantIds.value = [...(props.initialSelectedVariantIds || [])];
    selectedVariantSnapshots.value = new Map();
    await loadVariants();
  }
);

const getFileUrl = (id) => resolvePurchaseOrderMediaUrl(id);
</script>
