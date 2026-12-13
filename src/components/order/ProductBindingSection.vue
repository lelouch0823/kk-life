<template>
  <div class="rounded-2xl border border-(--border-subtle) bg-(--bg-card) shadow-card">
    <div
      data-testid="binding-header"
      class="rounded-t-xl border-b border-(--border-subtle) bg-(--bg-muted)/25 px-3 py-2.5 sm:px-5 sm:py-3.5"
    >
      <div class="flex items-center justify-between gap-2">
        <h4 class="flex items-center gap-2 text-sm font-semibold text-(--text-main)">
          <AppIcon name="link" class="text-primary size-4" />
          {{ isSalesMode ? t('order.binding.salesTitle') : t('order.binding.title') }}
        </h4>
        <span
          v-if="isLocked"
          data-testid="binding-locked-badge"
          class="inline-flex items-center gap-1 rounded-full border border-(--border-color) bg-(--bg-card) px-2 py-0.5 text-xs font-medium text-(--text-secondary)"
        >
          <AppIcon name="lock-closed" class="size-3" />
          {{ t('order.binding.bindingLockedBadge', '已锁定') }}
        </span>
      </div>
    </div>

    <!-- Bound Product Card -->
    <div v-if="boundProduct" class="">
      <div
        class="flex flex-col gap-3 border-b border-(--border-subtle) p-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4 sm:p-5"
      >
        <div class="flex gap-2.5 sm:gap-4">
          <div
            data-testid="bound-image-shell"
            class="size-14 flex-shrink-0 overflow-hidden rounded-lg border border-(--border-subtle) bg-(--sales-photo-bg,var(--bg-muted)) p-1 sm:size-20"
          >
            <AppImage
              v-if="boundProduct.mainImage"
              :src="boundProduct.mainImage"
              :alt="boundProduct.name || t('product.binding.productImage', '商品图片')"
              fit="contain"
              class="size-full cursor-pointer transition-transform hover:scale-[1.03]"
              @click="openLightbox"
            />
            <div v-else class="flex h-full items-center justify-center text-(--text-muted)">
              <AppIcon name="photo" class="size-8 stroke-[1.5]" />
            </div>
          </div>

          <div class="min-w-0">
            <div class="mb-1 flex flex-wrap items-center gap-1.5 sm:gap-2.5">
              <h2
                class="max-w-full min-w-0 flex-1 truncate text-[15px] font-semibold tracking-tight text-(--text-main) sm:text-lg"
                :title="boundProduct.name || ''"
              >
                {{ displayProductName }}
              </h2>
              <span
                data-testid="bound-sku"
                class="max-w-[10rem] truncate rounded-md border border-(--border-subtle)/80 bg-(--bg-muted)/45 px-1.5 py-0.5 font-mono text-xs font-medium tracking-[0.08em] text-(--text-secondary) uppercase sm:max-w-[16rem] sm:px-2 sm:text-xs"
                :title="displaySku || ''"
              >
                {{ displaySku || '-' }}
              </span>
              <span
                v-if="isSalesMode"
                class="bg-primary/10 text-primary rounded-full px-2 py-0.5 text-xs font-medium sm:text-xs"
              >
                {{ t('order.binding.bound') }}
              </span>
            </div>
            <div class="flex items-center gap-3">
              <span
                v-if="currentAvailabilityState"
                data-testid="availability-badge"
                class="flex items-center gap-1 rounded-full border border-current/10 px-2 py-0.5 text-xs font-medium sm:px-2.5 sm:text-xs"
                :class="availabilityBadgeClass"
              >
                <AppIcon
                  v-if="currentAvailabilityState === 'available'"
                  name="check-circle"
                  class="size-3.5"
                />
                {{ availabilityTextMap[currentAvailabilityState] }}
              </span>
            </div>
          </div>
        </div>

        <div class="flex gap-2 self-end sm:self-auto">
          <a
            v-if="canManageProducts"
            :href="`/admin/products?edit=${boundProduct.id}`"
            target="_blank"
            rel="noopener noreferrer"
            data-testid="edit-product"
            class="hover:bg-primary/10 hover:text-primary inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-lg p-2 text-(--text-muted) transition-colors"
            :aria-label="t('product.action.edit')"
            :title="t('product.action.edit')"
          >
            <AppIcon name="pencil-square" class="size-5" />
          </a>
          <AppButton
            v-if="!isLocked"
            variant="ghost"
            size="sm"
            data-testid="unbind-product"
            class="min-h-11 min-w-11 !h-11 !w-11 !rounded-lg !p-0 text-(--text-muted) hover:!bg-(--color-danger-bg) hover:!text-(--color-danger-text)"
            :disabled="isLocked"
            :aria-label="t('order.binding.unbind')"
            :title="t('order.binding.unbind')"
            @click="handleUnbind"
          >
            <template #icon-left>
              <AppIcon name="trash" class="size-5" />
            </template>
          </AppButton>
        </div>
      </div>

      <!-- Configuration Body -->
      <div v-if="variants.length > 0" class="relative space-y-4 p-3 sm:space-y-6 sm:p-5">
        <div
          v-if="isLoadingDetails"
          class="absolute inset-0 z-10 flex items-center justify-center bg-(--bg-card)/50 backdrop-blur-sm"
        >
          <AppIcon name="spinner" class="text-primary size-6 animate-spin" />
        </div>

        <section v-for="dimension in dimensionKeys" :key="dimension">
          <div class="mb-2.5 flex items-center justify-between gap-3">
            <label
              class="max-w-[52%] truncate pr-3 text-sm font-bold text-(--text-main)"
              :title="getDimensionLabel(dimension)"
            >
              {{ getDimensionLabelDisplay(dimension) }}
            </label>
            <span
              class="max-w-[48%] truncate text-right text-xs text-(--text-secondary) sm:text-sm"
              :title="selectedOptions[dimension] || ''"
            >
              {{ t('order.binding.selectedLabel') }}:
              {{ getSelectedOptionDisplay(dimension) || t('order.binding.unselected') }}
            </span>
          </div>

          <div
            v-if="isColorDimension(dimension)"
            :data-testid="`dimension-options-${String(dimension)}`"
            class="flex flex-wrap gap-x-3 gap-y-2.5 sm:gap-4"
          >
            <AppButton
              v-for="option in getDimensionOptions(dimension)"
              :key="option.value"
              variant="ghost"
              size="sm"
              class="group !h-auto !min-h-11 !min-w-11 !rounded-lg !bg-transparent !p-1 shadow-none"
              :class="[
                !isLocked && option.selectable ? '' : '!cursor-not-allowed !opacity-50',
                isDimensionOptionSelected(dimension, option.value)
                  ? '!text-(--text-main)'
                  : '!text-(--text-secondary)',
              ]"
              :data-testid="getDimensionTestId(dimension)"
              :disabled="isLocked || !option.selectable"
              :aria-pressed="isDimensionOptionSelected(dimension, option.value)"
              @click="selectDimensionOption(dimension, option.value)"
            >
              <div
                class="flex size-9 items-center justify-center rounded-full border-2 border-transparent shadow-sm transition-all sm:size-10"
                :class="
                  isDimensionOptionSelected(dimension, option.value)
                    ? 'border-(--bg-card) ring-2 ring-(--text-main)'
                    : ''
                "
                :style="buildColorSwatchStyle(option.value)"
              >
                <AppIcon
                  v-if="isDimensionOptionSelected(dimension, option.value)"
                  name="check"
                  class="size-4 text-(--text-inverse) mix-blend-difference drop-shadow-md sm:size-5"
                />
              </div>
              <span
                class="max-w-14 truncate text-center text-xs font-medium transition-colors sm:max-w-16 sm:text-xs"
                :class="
                  isDimensionOptionSelected(dimension, option.value)
                    ? 'font-bold text-(--text-main)'
                    : 'text-(--text-secondary)'
                "
                :title="option.label"
              >
                {{ getOptionLabelDisplay(option.label) }}
              </span>
            </AppButton>
          </div>

          <div
            v-else
            :data-testid="`dimension-options-${String(dimension)}`"
            class="grid [grid-template-columns:repeat(auto-fit,minmax(5.75rem,1fr))] gap-2 sm:[grid-template-columns:repeat(auto-fit,minmax(7.25rem,1fr))] sm:gap-2.5"
          >
            <AppButton
              v-for="option in getDimensionOptions(dimension)"
              :key="option.value"
              variant="ghost"
              size="sm"
              class="group relative min-w-0 !h-auto !rounded-lg !bg-transparent !p-0 shadow-none"
              :class="[!isLocked && option.selectable ? '' : '!cursor-not-allowed !opacity-50']"
              :data-testid="getDimensionTestId(dimension)"
              :disabled="isLocked || !option.selectable"
              :aria-pressed="isDimensionOptionSelected(dimension, option.value)"
              @click="selectDimensionOption(dimension, option.value)"
            >
              <div
                :data-testid="`dimension-option-card-${String(dimension)}`"
                class="flex min-h-11 items-center justify-center rounded-lg border-2 px-2 py-1 text-center text-xs font-semibold transition-all sm:min-h-11 sm:py-1.5 sm:text-sm"
                :class="getDimensionOptionCardClasses(dimension, option)"
              >
                <span class="line-clamp-2 break-words" :title="option.label">
                  {{ getOptionLabelDisplay(option.label) }}
                </span>
              </div>
            </AppButton>
          </div>
        </section>

        <!-- Inventory Info Footer -->
        <div
          data-testid="inventory-summary"
          class="flex flex-col justify-between gap-3 rounded-lg border border-(--border-subtle)/60 bg-(--bg-muted)/30 p-3 sm:flex-row sm:items-center sm:gap-4 sm:p-4"
        >
          <div data-testid="inventory-stats" class="flex divide-x divide-(--border-subtle)/60">
            <div class="pr-4 sm:pr-5">
              <p
                class="mb-1 text-xs font-bold tracking-[0.18em] text-(--text-secondary) uppercase sm:text-xs"
              >
                {{ t('order.binding.stockLabel') }}
              </p>
              <p class="text-sm font-semibold text-(--text-main)">
                {{ selectedStockQuantity }} {{ t('order.binding.stockUnit') }}
              </p>
            </div>
            <div class="pl-4 sm:pl-5">
              <p
                class="mb-1 text-xs font-bold tracking-[0.18em] text-(--text-secondary) uppercase sm:text-xs"
              >
                {{ t('order.binding.replenishmentLabel') }}
              </p>
              <p class="text-sm font-semibold text-(--text-main)">
                {{ selectedReplenishmentQuantity }} {{ t('order.binding.stockUnit') }}
                <span
                  v-if="selectedReplenishmentPoCount > 0"
                  class="ml-1 text-xs font-normal text-(--text-secondary)"
                  >({{ selectedReplenishmentPoCount }} {{ t('order.binding.poUnit') }})</span
                >
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Product Selector -->
    <div v-else class="p-4 sm:p-6">
      <p
        v-if="isLocked"
        data-testid="binding-locked-hint"
        class="rounded-xl border border-(--border-subtle) bg-(--bg-muted)/50 px-3 py-2.5 text-sm text-(--text-secondary)"
      >
        {{ t('order.binding.bindingLocked', '当前订单状态不允许修改商品绑定。') }}
      </p>
      <template v-else>
        <p class="mb-3 text-sm font-medium text-(--text-secondary)">
          {{ isSalesMode ? t('order.binding.salesHint') : t('order.binding.hint') }}
        </p>
        <ProductSelect
          :mode="mode"
          :token="salesToken"
          status-filter="active"
          @select="handleProductSelect"
          @load-error="handleProductFetchError"
        />
      </template>
    </div>

    <!-- Image Lightbox -->
    <Lightbox
      :visible="isLightboxVisible"
      :current-file="lightboxFile"
      :current-index="0"
      :total="1"
      @close="isLightboxVisible = false"
    />
  </div>
</template>

<script setup>
import { ref, reactive, computed, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useAccessControl } from '@/composables/useAccessControl';
import ProductSelect from '@/components/product/ProductSelect.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import Lightbox from '@/components/ui/Lightbox.vue';
import { useProducts } from '@/composables/useProducts';
import { useSalesProducts } from '@/composables/useSalesProducts';
import { extractErrorMessage } from '@/utils/api-helpers';
import { getVariantAvailabilityState } from '@/utils/variant-meta';
import { resolveVariantPrimaryImageSrc } from '@/utils/product-image.js';

const props = defineProps({
  boundProduct: { type: Object, default: null },
  mode: { type: String, default: 'admin' }, // 'admin' | 'sales'
  salesToken: { type: String, default: '' },
  disabled: { type: Boolean, default: false },
  locked: { type: Boolean, default: false },
  variantSelectPolicy: {
    type: String,
    default: 'allow_out_of_stock',
    validator: (value) =>
      ['allow_out_of_stock', 'in_stock_only', 'all'].includes(String(value || '')),
  },
});

const emit = defineEmits([
  'select',
  'unbind',
  'product-fetch-error',
  'product-fetch-success',
  'variant-unavailable',
]);

const { t } = useI18n();
const { hasPermission } = useAccessControl();
const { loadProduct } = useProducts();
const { loadSalesProduct } = useSalesProducts();

const isSalesMode = computed(() => props.mode === 'sales');
const isAdminMode = computed(() => !isSalesMode.value);
const isLocked = computed(() => Boolean(props.disabled || props.locked));
const canManageProducts = computed(() => isAdminMode.value && hasPermission('products:manage'));

const handleUnbind = () => {
  if (isLocked.value) return;
  emit('unbind');
};

const isLightboxVisible = ref(false);
const lightboxFile = ref(null);

const openLightbox = () => {
  if (!props.boundProduct?.mainImage) return;
  lightboxFile.value = {
    url: props.boundProduct.mainImage,
    name: props.boundProduct.name || 'Image Preview',
  };
  isLightboxVisible.value = true;
};

const isLoadingDetails = ref(false);
const variants = ref([]);
const selectedVariantId = ref(null);
const fullProductData = ref(null);
let productDetailRequestId = 0;
const selectedOptions = reactive({});
const normalizedVariantSelectPolicy = computed(() =>
  String(props.variantSelectPolicy || 'allow_out_of_stock')
);
const TEXT_LIMITS = Object.freeze({
  productName: 48,
  sku: 32,
  dimensionLabel: 18,
  selectedValue: 22,
  optionLabel: 24,
});
const availabilityTextMap = computed(() => ({
  available: t('product.binding.availability.available', '可下单'),
  low_stock: t('product.binding.availability.lowStock', '低库存'),
  disabled_out_of_stock:
    normalizedVariantSelectPolicy.value === 'in_stock_only'
      ? t('product.binding.availability.outOfStockNoOrder', '缺货（不可下单）')
      : t('product.binding.availability.outOfStockPreorder', '缺货（可预订）'),
  disabled_archived:
    normalizedVariantSelectPolicy.value === 'all'
      ? t('product.binding.availability.archivedOptional', '已停用（可选）')
      : t('product.binding.availability.archivedNoOrder', '已停用（不可下单）'),
}));
const COLOR_LABELS = ['color', '颜色', '顏色'];
const COLOR_VALUE_MAP = {
  white: '#ffffff',
  black: '#111827',
  red: '#ef4444',
  blue: '#3b82f6',
  green: '#10b981',
  yellow: '#f59e0b',
  gray: '#9ca3af',
  grey: '#9ca3af',
  purple: '#8b5cf6',
  pink: '#ec4899',
  orange: 'var(--color-primary)',
  // Chinese mapping
  白: '#ffffff',
  白色: '#ffffff',
  黑: '#111827',
  黑色: '#111827',
  红: '#ef4444',
  红色: '#ef4444',
  蓝: '#3b82f6',
  蓝色: '#3b82f6',
  绿: '#10b981',
  绿色: '#10b981',
  黄: '#f59e0b',
  黄色: '#f59e0b',
  灰: '#9ca3af',
  灰色: '#9ca3af',
  深灰: '#4b5563',
  浅灰: '#d1d5db',
  银色: '#e5e7eb',
  银: '#e5e7eb',
  紫: '#8b5cf6',
  紫色: '#8b5cf6',
  粉: '#ec4899',
  粉色: '#ec4899',
  橙: 'var(--color-primary)',
  橙色: 'var(--color-primary)',
};

const parseOptionsValues = (value) => {
  if (!value || typeof value !== 'object') return {};
  const result = {};
  for (const [rawKey, rawVal] of Object.entries(value)) {
    const key = String(rawKey || '').trim();
    const val = String(rawVal || '').trim();
    if (!key || !val) continue;
    result[key] = val;
  }
  return result;
};

const getDimensionLabel = (dimensionKey) => {
  const map = fullProductData.value?.dimension_map || {};
  return map[dimensionKey] || String(dimensionKey || '');
};

const clampText = (value, maxLength) => {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
};

const getDimensionLabelDisplay = (dimensionKey) =>
  clampText(getDimensionLabel(dimensionKey), TEXT_LIMITS.dimensionLabel);
const getSelectedOptionDisplay = (dimensionKey) =>
  clampText(selectedOptions[dimensionKey] || '', TEXT_LIMITS.selectedValue);
const getOptionLabelDisplay = (value) => clampText(value, TEXT_LIMITS.optionLabel);
const displayProductName = computed(() =>
  clampText(props.boundProduct?.name || '', TEXT_LIMITS.productName)
);

const getDimensionTestId = (dimensionKey) =>
  `dimension-${String(dimensionKey || '').replace(/\s+/g, '_')}`;
const isDimensionOptionSelected = (dimension, value) => selectedOptions[dimension] === value;
const getDimensionOptionCardClasses = (dimension, option) => ({
  'border-(--border-subtle)/80 bg-(--bg-muted)/20 text-(--text-secondary)':
    !isDimensionOptionSelected(dimension, option.value),
  'border-(--text-main) bg-(--bg-muted)/45 text-(--text-main)': isDimensionOptionSelected(
    dimension,
    option.value
  ),
  'border-dashed border-(--border-subtle)/50': !option.selectable,
});

const displaySku = computed(() => {
  if (variants.value.length > 0 && selectedVariantId.value) {
    const v = variants.value.find((x) => x.id === selectedVariantId.value);
    if (v && v.sku) return clampText(v.sku, TEXT_LIMITS.sku);
  }
  return clampText(props.boundProduct?.sku || '', TEXT_LIMITS.sku);
});

const normalizedVariants = computed(() => {
  return variants.value.map((variant) => {
    let rawOptions = variant.options_values || {};
    if (typeof rawOptions === 'string') {
      try {
        rawOptions = JSON.parse(rawOptions);
      } catch {
        rawOptions = {};
      }
    }
    const optionsMap = parseOptionsValues(rawOptions);
    const availabilityState = getVariantAvailabilityState(variant);
    return {
      ...variant,
      optionsMap,
      displayName: Object.values(optionsMap).join(' / ') || '-',
      availabilityState,
      selectable: isVariantSelectableByMode(variant),
    };
  });
});

const dimensionKeys = computed(() => {
  const keysFromVariants = [];
  for (const variant of normalizedVariants.value) {
    for (const key of Object.keys(variant.optionsMap || {})) {
      if (!keysFromVariants.includes(key)) keysFromVariants.push(key);
    }
  }

  const dimensions = Array.isArray(fullProductData.value?.dimensions)
    ? fullProductData.value.dimensions
    : [];
  const orderedByDimensions = dimensions
    .map((dimension) => String(dimension?.id || '').trim())
    .filter((id) => id && keysFromVariants.includes(id));

  const remainder = keysFromVariants.filter((key) => !orderedByDimensions.includes(key));
  return [...orderedByDimensions, ...remainder];
});

const currentSelectedVariant = computed(() => {
  if (!selectedVariantId.value) return null;
  return normalizedVariants.value.find((v) => v.id === selectedVariantId.value) || null;
});

const currentAvailabilityState = computed(
  () => currentSelectedVariant.value?.availabilityState || ''
);
const selectedStockQuantity = computed(() =>
  Number(
    currentSelectedVariant.value?.available_quantity ??
      currentSelectedVariant.value?.available ??
      currentSelectedVariant.value?.stock_quantity ??
      0
  )
);
const selectedReplenishmentQuantity = computed(() =>
  Number(currentSelectedVariant.value?.replenishment_quantity || 0)
);
const selectedReplenishmentPoCount = computed(() =>
  Number(currentSelectedVariant.value?.replenishment_po_count || 0)
);
const availabilityBadgeClass = computed(() => {
  if (currentAvailabilityState.value === 'available') return 'bg-(--color-success-bg) text-success';
  if (currentAvailabilityState.value === 'low_stock') return 'bg-(--color-warning-bg) text-warning';
  if (currentAvailabilityState.value === 'disabled_out_of_stock')
    return 'bg-(--color-danger-bg) text-(--color-danger-text)';
  return 'bg-(--bg-muted) text-(--text-secondary)';
});

const isColorDimension = (dimensionKey) => {
  const label = getDimensionLabel(dimensionKey).toLowerCase();
  const key = String(dimensionKey || '').toLowerCase();
  return COLOR_LABELS.includes(label) || COLOR_LABELS.includes(key);
};

const buildColorSwatchStyle = (rawValue) => {
  const value = String(rawValue || '')
    .trim()
    .toLowerCase();
  const isHex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value);
  const color = isHex ? value : COLOR_VALUE_MAP[value] || 'var(--text-muted)';
  return { backgroundColor: color };
};

const buildMainImagePath = (variant) => resolveVariantPrimaryImageSrc(variant);

const normalizeVariantStatus = (variant) =>
  String(variant?.status ?? '')
    .trim()
    .toLowerCase();
const getVariantStockQuantity = (variant) =>
  Number(
    variant?.available_quantity ??
      variant?.available ??
      variant?.stock_quantity ??
      variant?.stockQuantity ??
      0
  );

const isVariantSelectableByMode = (variant) => {
  const policy = normalizedVariantSelectPolicy.value;
  if (policy === 'all') return true;

  const isArchived = normalizeVariantStatus(variant) === 'archived';
  if (isArchived) return false;

  if (policy === 'in_stock_only') {
    return getVariantStockQuantity(variant) > 0;
  }

  // Default for preorder/admin: allow active variants even when out of stock.
  return true;
};

const clearSelectionState = () => {
  selectedVariantId.value = null;
  for (const dimension of Object.keys(selectedOptions)) {
    selectedOptions[dimension] = '';
  }
};

const matchBySelectedOptions = (variant) => {
  return dimensionKeys.value.every((dimension) => {
    const selected = selectedOptions[dimension];
    return !selected || variant.optionsMap[dimension] === selected;
  });
};

const applyVariantSelection = (variant, { emitSelection = true } = {}) => {
  if (!variant) return;
  selectedVariantId.value = variant.id;
  for (const dimension of dimensionKeys.value) {
    selectedOptions[dimension] = variant.optionsMap[dimension] || '';
  }
  if (!emitSelection || !variant.selectable) return;
  const rawVariant = variants.value.find((v) => v.id === variant.id) || variant;
  emit('select', {
    ...fullProductData.value,
    selectedVariant: rawVariant,
    mainImage: buildMainImagePath(rawVariant),
  });
};

const emitVariantSelection = (variant) => {
  applyVariantSelection(variant, { emitSelection: true });
};

const syncSelection = () => {
  const candidates = normalizedVariants.value.filter(matchBySelectedOptions);
  const picked = candidates.find((v) => v.selectable) || null;
  if (!picked) {
    selectedVariantId.value = null;
    emit('variant-unavailable', { reason: 'no_selectable_variant' });
    emit('product-fetch-error', t('order.binding.variantRequired'));
    return;
  }
  emitVariantSelection(picked);
};

const findPreferredVariant = (boundProduct) => {
  const preferredVariantId = String(boundProduct?.variantId || '').trim();
  if (preferredVariantId) {
    const matchedById = normalizedVariants.value.find(
      (variant) => variant.id === preferredVariantId
    );
    if (matchedById) return matchedById;
  }

  const preferredSku = String(boundProduct?.sku || '').trim();
  if (preferredSku) {
    const matchedBySku = normalizedVariants.value.find(
      (variant) => String(variant?.sku || '').trim() === preferredSku
    );
    if (matchedBySku) return matchedBySku;
  }

  return (
    normalizedVariants.value.find((variant) => variant.selectable) ||
    normalizedVariants.value[0] ||
    null
  );
};

const getDimensionOptions = (dimension) => {
  const dimIndex = dimensionKeys.value.indexOf(dimension);
  const prefixDimensions = dimensionKeys.value.filter((_, idx) => idx < dimIndex);
  const scoped = normalizedVariants.value.filter((variant) =>
    prefixDimensions.every(
      (d) => !selectedOptions[d] || variant.optionsMap[d] === selectedOptions[d]
    )
  );
  const values = [...new Set(scoped.map((v) => v.optionsMap[dimension]).filter(Boolean))];
  return values.map((value) => ({
    value,
    label: value,
    selectable: scoped.some(
      (variant) => variant.optionsMap[dimension] === value && variant.selectable
    ),
  }));
};

const onDimensionChange = (changedDimension) => {
  const changedIndex = dimensionKeys.value.indexOf(changedDimension);
  if (changedIndex >= 0) {
    for (let i = changedIndex + 1; i < dimensionKeys.value.length; i++) {
      selectedOptions[dimensionKeys.value[i]] = '';
    }
  }
  syncSelection();
};

const selectDimensionOption = (dimension, value) => {
  if (isLocked.value) return;
  selectedOptions[dimension] = value;
  onDimensionChange(dimension);
};

const initSelectionFromVariants = () => {
  const firstSelectable = normalizedVariants.value.find((variant) => variant.selectable);
  if (!firstSelectable) {
    clearSelectionState();
    return;
  }
  emitVariantSelection(firstSelectable);
};

const hydrateBoundProduct = async (boundProduct) => {
  const productId = boundProduct?.id || boundProduct?.productId;
  if (!productId) return;

  const requestId = ++productDetailRequestId;
  isLoadingDetails.value = true;
  variants.value = [];
  clearSelectionState();
  fullProductData.value = null;

  try {
    const fullProduct = isSalesMode.value
      ? await loadSalesProduct(productId)
      : await loadProduct(productId);
    if (requestId !== productDetailRequestId) return;

    if (!fullProduct) {
      clearSelectionState();
      fullProductData.value = null;
      variants.value = [];
      emit('product-fetch-error', t('common.loadFailed'));
      return;
    }

    fullProductData.value = fullProduct;
    const nextVariants = Array.isArray(fullProduct?.variants) ? fullProduct.variants : [];
    variants.value = nextVariants;

    if (nextVariants.length === 0) {
      clearSelectionState();
      emit('variant-unavailable', { reason: 'no_variants' });
      emit('product-fetch-error', t('order.binding.variantRequired'));
      return;
    }

    const preferredVariant = findPreferredVariant(boundProduct);
    if (preferredVariant) {
      applyVariantSelection(preferredVariant, { emitSelection: false });
      return;
    }

    clearSelectionState();
    emit('variant-unavailable', { reason: 'no_selectable_variant' });
    emit('product-fetch-error', t('order.binding.variantRequired'));
  } catch (err) {
    if (requestId !== productDetailRequestId) return;
    variants.value = [];
    clearSelectionState();
    fullProductData.value = null;
    // 已绑定商品规格 hydrate 失败不能无声清空，与 handleProductSelect 保持一致
    emit('product-fetch-error', extractErrorMessage(err, t('order.binding.productLoadFailed')));
  } finally {
    if (requestId === productDetailRequestId) {
      isLoadingDetails.value = false;
    }
  }
};

const handleProductSelect = async (product) => {
  if (isLocked.value) return;
  const requestId = ++productDetailRequestId;
  isLoadingDetails.value = true;
  variants.value = [];
  clearSelectionState();
  fullProductData.value = null;

  try {
    const productId = product.id || product.productId;
    const fullProduct = isSalesMode.value
      ? await loadSalesProduct(productId)
      : await loadProduct(productId);
    if (requestId !== productDetailRequestId) return;
    if (!fullProduct) {
      variants.value = [];
      selectedVariantId.value = null;
      fullProductData.value = null;
      emit('product-fetch-error', t('common.loadFailed'));
      return;
    }

    fullProductData.value = fullProduct;
    if (fullProduct.variants && fullProduct.variants.length > 0) {
      variants.value = fullProduct.variants;
      initSelectionFromVariants();
      if (selectedVariantId.value) {
        emit('product-fetch-success');
      } else {
        emit('variant-unavailable', { reason: 'no_selectable_variant' });
        emit('product-fetch-error', t('order.binding.variantRequired'));
      }
    } else {
      variants.value = [];
      selectedVariantId.value = null;
      emit('variant-unavailable', { reason: 'no_variants' });
      emit('product-fetch-error', t('order.binding.variantRequired'));
    }
  } catch (err) {
    if (requestId !== productDetailRequestId) return;
    variants.value = [];
    selectedVariantId.value = null;
    emit('product-fetch-error', extractErrorMessage(err, t('common.loadFailed')));
  } finally {
    if (requestId === productDetailRequestId) {
      isLoadingDetails.value = false;
    }
  }
};

const handleProductFetchError = (message) => {
  emit('product-fetch-error', message || t('common.loadFailed'));
};

watch(
  () => props.boundProduct,
  (newVal) => {
    if (!newVal) {
      productDetailRequestId += 1;
      isLoadingDetails.value = false;
      variants.value = [];
      clearSelectionState();
      fullProductData.value = null;
      return;
    }
    const boundProductId = newVal.id || newVal.productId;
    if (!boundProductId) return;

    if (fullProductData.value?.id === boundProductId && variants.value.length > 0) {
      const preferredVariant = findPreferredVariant(newVal);
      if (preferredVariant) {
        applyVariantSelection(preferredVariant, { emitSelection: false });
      }
      return;
    }

    void hydrateBoundProduct(newVal);
  },
  { immediate: true }
);
</script>
