<template>
  <div ref="containerRef" class="relative w-full">
    <!-- Input Field（标准 WAI-ARIA 1.2 Combobox + Listbox 键盘导航） -->
    <div class="relative">
      <AppInput
        ref="inputRef"
        v-model="searchQuery"
        class="bg-(--bg-muted)"
        :placeholder="placeholderText"
        :label="label"
        role="combobox"
        aria-autocomplete="list"
        aria-haspopup="listbox"
        :aria-expanded="isDropdownVisible ? 'true' : 'false'"
        :aria-controls="isDropdownVisible ? listboxId : undefined"
        :aria-activedescendant="activeDescendantId"
        @focus="handleFocus"
        @update:model-value="handleInput"
        @compositionstart="handleCompositionStart"
        @compositionend="handleCompositionEnd"
        @keydown="handleInputKeydown"
      >
        <template #prepend>
          <AppIcon name="magnifying-glass" class="size-5" />
        </template>
        <template v-if="loading" #append>
          <AppIcon name="spinner" class="text-primary size-4 animate-spin" />
        </template>
      </AppInput>
    </div>

    <!-- Teleported Floating Dropdown（防弹窗/抽屉滚动容器裁切 + 语义 popover z-index） -->
    <Teleport to="body">
      <transition
        enter-active-class="transition-[transform,opacity] duration-150 ease-out-expo motion-reduce:transition-none"
        enter-from-class="translate-y-1 opacity-0 motion-reduce:translate-y-0"
        enter-to-class="translate-y-0 opacity-100"
        leave-active-class="transition-[transform,opacity] duration-120 ease-out-expo motion-reduce:transition-none"
        leave-from-class="translate-y-0 opacity-100"
        leave-to-class="translate-y-1 opacity-0 motion-reduce:translate-y-0"
      >
        <div
          v-if="isDropdownVisible"
          ref="dropdownRef"
          :data-product-select-id="selectId"
          class="fixed overflow-y-auto overscroll-contain rounded-xl border border-(--border-subtle) bg-(--bg-card)/95 p-1.5 shadow-xl ring-1 ring-(--border-color)/40 backdrop-blur-xl"
          :style="dropdownStyle"
          @mousedown.prevent
        >
          <div
            v-if="isPermissionDenied"
            data-testid="unified-product-forbidden"
            class="rounded-lg border border-warning/30 bg-warning/10 px-4 py-3 text-xs text-(--text-main)"
          >
            <p class="font-medium text-(--color-warning-text)">
              {{ t('product.select.permissionDeniedTitle', '无商品目录访问权限') }}
            </p>
            <p class="mt-1 text-(--text-secondary)">
              {{
                t(
                  'product.select.permissionDeniedDesc',
                  '当前角色缺少商品管理权限，暂无法检索商品库，请联系管理员或手动录入商品信息。'
                )
              }}
            </p>
          </div>

          <div
            v-else-if="error"
            class="rounded-lg border border-(--color-danger-text)/20 bg-(--color-danger-bg)/40 px-4 py-3"
          >
            <p class="text-sm text-(--text-main)">{{ error }}</p>
            <AppButton
              variant="primary"
              size="sm"
              class="mt-2"
              data-testid="unified-product-retry"
              @click="retryLoad"
            >
              {{ t('common.retry') }}
            </AppButton>
          </div>

          <!-- Empty State -->
          <div
            v-if="!loading && !error && items.length === 0"
            class="px-4 py-8 text-center text-sm text-(--text-muted)"
          >
            {{ t('common.noData') }}
          </div>

          <!-- List -->
          <ul
            v-else-if="!error"
            :id="listboxId"
            role="listbox"
            :aria-label="t('product.selectPlaceholder', '选择商品')"
            class="space-y-1"
          >
            <li
              v-for="(product, idx) in items"
              :id="getOptionId(idx)"
              :key="product.id"
              role="option"
              :aria-selected="props.modelValue === product.id ? 'true' : 'false'"
              :data-highlighted="highlightedIndex === idx ? 'true' : undefined"
              class="group flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-3 py-2.5 transition-colors"
              :class="
                highlightedIndex === idx
                  ? 'bg-(--bg-hover) text-(--text-main)'
                  : props.modelValue === product.id
                    ? 'bg-(--bg-muted) hover:bg-(--bg-hover)'
                    : 'hover:bg-(--bg-hover)'
              "
              @mouseenter="highlightedIndex = idx"
              @click="select(product)"
            >
              <!-- Image -->
              <div
                class="relative size-10 shrink-0 overflow-hidden rounded-md border border-(--border-color) bg-(--sales-photo-bg,var(--bg-muted)) p-0.5"
              >
                <AppImage
                  v-if="getMainImageSrc(product)"
                  :src="getMainImageSrc(product)"
                  :alt="product.name"
                  fit="contain"
                  class="size-full"
                />
                <div v-else class="flex h-full items-center justify-center text-(--text-muted)">
                  <AppIcon name="photo" class="size-5" />
                </div>
              </div>

              <!-- Info -->
              <div class="min-w-0 flex-1">
                <div class="flex items-center justify-between">
                  <span class="truncate font-medium text-(--text-main)">{{ product.name }}</span>
                  <span v-if="!isSalesMode" class="ml-2 shrink-0 text-xs text-(--text-muted)"
                    >{{ getCurrencySymbol(product.currency) }}{{ product.price }}</span
                  >
                </div>
                <div class="mt-0.5 flex items-center gap-2 text-xs text-(--text-secondary)">
                  <span v-if="product.spu" class="rounded bg-(--bg-muted) px-1.5 py-0.5 font-mono">{{
                    product.spu
                  }}</span>
                  <span class="truncate">{{ getProductSubtext(product) }}</span>
                </div>
              </div>

              <AppIcon v-if="isSalesMode" name="chevron-right" class="size-4 text-(--text-muted)" />
            </li>
          </ul>
        </div>
      </transition>
    </Teleport>
  </div>
</template>

<script setup>
import { ref, computed, watch, onUnmounted, useId } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useProducts } from '@/composables/useProducts';
import { useSalesProducts } from '@/composables/useSalesProducts';
import { useAnchoredFloating } from '@/composables/useAnchoredFloating';
import { useComboboxNavigation } from '@/composables/useComboboxNavigation';
import { useModalStack } from '@/composables/useModalStack';
import { useDebounceFn } from '@vueuse/core';
import { ErrorCode } from '@/utils/error-codes';
import { CURRENCY_SYMBOLS } from '@/constants/currency';
import AppButton from '@/components/ui/AppButton.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import {
  resolvePrimaryProductImageSrc,
  resolveProductPreviewImageSrc,
} from '@/utils/product-image.js';

const props = defineProps({
  modelValue: { type: String, default: '' },
  statusFilter: { type: String, default: '' },
  mode: { type: String, default: 'admin' }, // 'admin' | 'sales'
  token: { type: String, default: '' },
  placeholder: { type: String, default: '' },
  label: { type: String, default: '' },
});
const emit = defineEmits(['update:modelValue', 'select', 'load-error']);

const { t } = useI18n();
const selectId = useId();
const listboxId = `${selectId}-listbox`;
const getOptionId = (idx) => `${selectId}-option-${idx}`;

const isSalesMode = computed(() => props.mode === 'sales');

const {
  products: adminProducts,
  loadProducts: loadAdminProducts,
  loading: adminLoading,
  error: adminError,
  errorCode: adminErrorCode,
} = useProducts();

const {
  products: salesProducts,
  loadSalesProducts,
  retryLoadSalesProducts,
  loading: salesLoading,
  error: salesError,
} = useSalesProducts();

const { generateModalId, registerLayer } = useModalStack();
const popoverLayerId = generateModalId();
let popoverLayerHandle = null;
const popoverZIndex = ref(200);

const containerRef = ref(null);
const inputRef = ref(null);
const dropdownRef = ref(null);
const isOpen = ref(false);
const searchQuery = ref('');
const lastLoadedContextKey = ref('');

const loading = computed(() => (isSalesMode.value ? salesLoading.value : adminLoading.value));
const error = computed(() => (isSalesMode.value ? salesError.value : adminError.value));
const isPermissionDenied = computed(
  () => !isSalesMode.value && adminErrorCode?.value === ErrorCode.FORBIDDEN
);
const getCurrencySymbol = (currency) => CURRENCY_SYMBOLS[currency] ?? CURRENCY_SYMBOLS.CNY;
const items = computed(() =>
  isSalesMode.value ? salesProducts.value || [] : adminProducts.value || []
);

const isDropdownVisible = computed(
  () =>
    isOpen.value &&
    (items.value.length > 0 || loading.value || Boolean(error.value) || Boolean(searchQuery.value))
);

const MAX_DROPDOWN_HEIGHT = 288;

const { coords, floatingStyle, update } = useAnchoredFloating({
  referenceRef: containerRef,
  floatingRef: dropdownRef,
  isOpen: isDropdownVisible,
  placement: 'bottom-start',
  offset: 6,
  matchReferenceWidth: true,
  estimatedHeight: MAX_DROPDOWN_HEIGHT,
  zIndex: popoverZIndex,
});

const dropdownStyle = computed(() => {
  const available = coords.value.maxHeight;
  const maxHeight = available ? Math.min(MAX_DROPDOWN_HEIGHT, available) : MAX_DROPDOWN_HEIGHT;
  return {
    ...floatingStyle.value,
    maxHeight: `${maxHeight}px`,
  };
});

const currentContextKey = computed(() =>
  JSON.stringify({
    mode: props.mode,
    token: props.token,
    statusFilter: props.statusFilter,
  })
);

const placeholderText = computed(() => {
  if (props.placeholder) return props.placeholder;
  return isSalesMode.value
    ? t('order.binding.salesSearchPlaceholder')
    : t('product.filters.search_placeholder');
});

let unmounted = false;

const releasePopoverLayer = () => {
  if (popoverLayerHandle) {
    popoverLayerHandle.unregister();
    popoverLayerHandle = null;
  }
};

const handleSearch = async (query) => {
  if (unmounted) return;
  const contextKey = currentContextKey.value;
  if (isSalesMode.value) {
    await loadSalesProducts({ search: query, page: 1, limit: 12 });
  } else {
    const params = { search: query, limit: 10, page: 1, includeFilters: false };
    if (props.statusFilter) params.status = props.statusFilter;
    await loadAdminProducts(params);
  }
  if (!unmounted) {
    lastLoadedContextKey.value = contextKey;
  }
};

const open = () => {
  isOpen.value = true;
  update();
  if (isPermissionDenied.value) return;
  if (
    !searchQuery.value &&
    (items.value.length === 0 || lastLoadedContextKey.value !== currentContextKey.value)
  ) {
    handleSearch('');
  }
};

const close = () => {
  isOpen.value = false;
  resetHighlight();
};

const select = (product) => {
  if (!product) return;
  emit('select', product);
  emit('update:modelValue', product.id);
  close();
  searchQuery.value = '';
};

const {
  highlightedIndex,
  activeDescendantId,
  resetHighlight,
  handleCompositionStart,
  handleCompositionEnd,
  handleKeydown: handleComboboxKeydown,
} = useComboboxNavigation({
  items,
  isOpen: isDropdownVisible,
  getOptionId,
  onSelect: (product) => select(product),
  onOpen: open,
  onClose: close,
});

const handleInputKeydown = (event) => {
  if (!isDropdownVisible.value && event.key === 'Escape' && isOpen.value) {
    event.preventDefault();
    event.stopPropagation();
    close();
    return;
  }
  handleComboboxKeydown(event);
};

const handleFocus = () => {
  open();
  if (typeof window !== 'undefined' && window.innerWidth < 640) {
    containerRef.value?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }
};

const handleClickOutside = (event) => {
  const target = event.target;
  if (containerRef.value?.contains(target)) return;
  if (dropdownRef.value?.contains(target)) return;
  close();
};

watch(isDropdownVisible, (visible) => {
  if (visible) {
    releasePopoverLayer();
    popoverLayerHandle = registerLayer({
      id: popoverLayerId,
      band: 'popover',
      lockScroll: false,
      onEscape: close,
    });
    popoverZIndex.value = popoverLayerHandle.zIndex.value;
    if (typeof document !== 'undefined') {
      document.addEventListener('click', handleClickOutside, true);
    }
  } else {
    releasePopoverLayer();
    if (typeof document !== 'undefined') {
      document.removeEventListener('click', handleClickOutside, true);
    }
  }
});

onUnmounted(() => {
  unmounted = true;
  releasePopoverLayer();
  if (typeof document !== 'undefined') {
    document.removeEventListener('click', handleClickOutside, true);
  }
});

const debouncedSearch = useDebounceFn(handleSearch, 300);

const handleInput = () => {
  isOpen.value = true;
  resetHighlight();
  debouncedSearch(searchQuery.value);
};

const retryLoad = async () => {
  if (isSalesMode.value) {
    const result = await retryLoadSalesProducts();
    if (!result.ok) {
      emit('load-error', result.error || t('common.loadFailed'));
    }
    return;
  }
  await handleSearch(searchQuery.value);
};

const getMainImageSrc = (product) => {
  if (isSalesMode.value) {
    return resolveProductPreviewImageSrc(product);
  }
  return resolvePrimaryProductImageSrc(product);
};

const getProductSubtext = (product) => {
  if (isSalesMode.value) {
    return [product.brand, product.series].filter(Boolean).join(' · ') || '';
  }
  return product.category || '';
};

watch(error, (message) => {
  if (message) {
    emit('load-error', message);
  }
});

watch(currentContextKey, () => {
  lastLoadedContextKey.value = '';
  if (isOpen.value) {
    void handleSearch(searchQuery.value);
  }
});
</script>
