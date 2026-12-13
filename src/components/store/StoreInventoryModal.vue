<template>
  <Modal
    :model-value="modelValue"
    :title="modalTitle"
    size="xl"
    :closable="!adjustSubmitting && !quickBusyId"
    :close-on-backdrop="!adjustSubmitting && !quickBusyId"
    @update:model-value="!adjustSubmitting && !quickBusyId && $emit('update:modelValue', $event)"
  >
    <div v-if="store" class="space-y-4">
      <!-- 顶部工具栏：搜索 + 录入/盘点开关 -->
      <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div class="flex flex-1 flex-wrap items-center gap-2">
          <SearchInput
            v-model="searchQuery"
            :placeholder="t('member.storeInventorySearchPlaceholder', '搜索商品名称或 SKU')"
            class="w-full sm:w-64"
            @search="reloadInventory(1)"
          />
          <label class="flex cursor-pointer items-center gap-2 text-xs text-(--text-secondary)">
            <AppCheckbox v-model="onlyInStock" @update:model-value="reloadInventory(1)" />
            <span>{{ t('member.storeInventoryOnlyInStock', '仅看有货') }}</span>
          </label>
        </div>

        <div class="flex items-center gap-2">
          <AppButton
            variant="ghost"
            size="sm"
            :loading="inventoryLoading"
            @click="reloadInventory(currentPage)"
          >
            <template #icon-left>
              <AppIcon name="arrow-path" class="size-4" />
            </template>
            {{ t('common.refresh', '刷新') }}
          </AppButton>
          <AppButton
            v-if="canManageInventory"
            variant="primary"
            size="sm"
            @click="toggleAdjustPanel"
          >
            <template #icon-left>
              <AppIcon :name="showAdjustPanel ? 'x-mark' : 'plus'" class="size-4" />
            </template>
            {{
              showAdjustPanel
                ? t('common.cancel', '收起')
                : t('member.storeInventoryAdjustBtn', '录入 / 盘点')
            }}
          </AppButton>
        </div>
      </div>

      <!-- 录入 / 盘点表单面板 -->
      <div
        v-if="showAdjustPanel && canManageInventory"
        class="space-y-3 rounded-xl border border-(--border-color) bg-(--bg-muted) p-4"
      >
        <div class="flex flex-col gap-2 sm:flex-row sm:items-end">
          <div class="flex-1">
            <AppInput
              v-model="variantSearchKeyword"
              :label="t('member.storeInventorySearchVariant', '查找商品规格')"
              :placeholder="t('member.storeInventorySearchVariantPlaceholder', '输入商品名或 SKU 后点击查找')"
              @keyup.enter.prevent="handleSearchVariants"
            />
          </div>
          <AppButton
            type="button"
            variant="white"
            size="sm"
            class="!min-h-10"
            :loading="searchingVariants"
            @click="handleSearchVariants"
          >
            <template #icon-left>
              <AppIcon name="magnifying-glass" class="size-4" />
            </template>
            {{ t('common.search', '查找') }}
          </AppButton>
        </div>

        <div
          v-if="variantSearchError || variantSearchFeedback"
          class="text-xs"
          :class="variantSearchError ? 'text-(--color-danger-text)' : 'text-(--text-muted)'"
        >
          {{ variantSearchError || variantSearchFeedback }}
        </div>

        <div v-if="variantSelectOptions.length > 0">
          <label class="mb-1 block text-xs font-medium text-(--text-secondary)">
            {{ t('member.storeInventorySelectVariant', '选择商品规格') }}
          </label>
          <Select
            v-model="adjustForm.variantId"
            :options="variantSelectOptions"
            :placeholder="t('member.storeInventorySelectVariant', '选择商品规格')"
            size="sm"
          />
        </div>

        <form class="grid grid-cols-1 gap-3 sm:grid-cols-4" @submit.prevent="handleSubmitAdjust">
          <div>
            <label class="mb-1 block text-xs font-medium text-(--text-secondary)">
              {{ t('member.storeInventoryAdjustMode', '调整方式') }}
            </label>
            <Select v-model="adjustForm.mode" :options="modeOptions" size="sm" />
          </div>
          <AppInput
            v-model="adjustForm.quantity"
            type="number"
            numeric
            step="1"
            :min="adjustForm.mode === 'set' ? 0 : undefined"
            :label="
              adjustForm.mode === 'set'
                ? t('member.storeInventoryTargetQty', '盘点后数量')
                : t('member.storeInventoryDeltaQty', '增减数量（可负数）')
            "
            :placeholder="adjustForm.mode === 'set' ? '0' : '+1 / -1'"
            required
          />
          <AppInput
            v-model="adjustForm.note"
            :label="t('member.storeInventoryNote', '备注（选填）')"
            :placeholder="t('member.storeInventoryNotePlaceholder', '例如 门店开盘盘点')"
          />
          <div class="flex items-end">
            <AppButton
              type="submit"
              variant="primary"
              size="sm"
              class="w-full !min-h-10"
              :loading="adjustSubmitting"
              :disabled="adjustSubmitting || !adjustForm.variantId"
            >
              {{ t('common.confirm', '确认更新') }}
            </AppButton>
          </div>
        </form>
        <p v-if="adjustFormError" class="text-xs text-(--color-danger-text)">
          {{ adjustFormError }}
        </p>
      </div>

      <!-- 错误提示 -->
      <div
        v-if="inventoryError"
        class="rounded-lg border border-(--border-danger) bg-(--color-danger-bg) px-3 py-2 text-xs text-(--color-danger-text)"
      >
        {{ inventoryError }}
      </div>

      <!-- 门店本地库存列表 -->
      <div v-if="inventoryLoading && inventoryItems.length === 0" class="py-10 text-center text-sm text-(--text-muted)">
        <AppIcon name="spinner" class="mr-2 inline-block size-4 animate-spin" />
        {{ t('common.loading', '加载中...') }}
      </div>

      <div
        v-else-if="inventoryItems.length === 0"
        class="rounded-xl border border-dashed border-(--border-color) py-10 text-center text-sm text-(--text-muted)"
      >
        {{ t('member.storeInventoryEmpty', '该门店暂无独立库存记录，点击「录入 / 盘点」添加首批现货') }}
      </div>

      <div v-else class="divide-y divide-(--border-color) rounded-xl border border-(--border-color) bg-(--bg-card)">
        <div
          v-for="item in inventoryItems"
          :key="item.variantId"
          class="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
        >
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              <span class="truncate font-medium text-(--text-main)">{{ item.productName }}</span>
              <span
                v-if="item.sku"
                class="rounded-md border border-(--border-color) bg-(--bg-muted) px-1.5 py-0.5 font-mono text-[11px] text-(--text-secondary)"
              >
                {{ item.sku }}
              </span>
            </div>
            <div v-if="item.brand" class="mt-0.5 text-xs text-(--text-muted)">
              {{ item.brand }}
            </div>
          </div>

          <div class="flex items-center justify-between gap-3 sm:justify-end">
            <div class="text-right">
              <span
                class="font-mono text-base font-semibold"
                :class="item.onHand > 0 ? 'text-(--color-success-text)' : 'text-(--text-muted)'"
              >
                {{ item.onHand }}
              </span>
              <span class="ml-1 text-xs text-(--text-muted)">{{ t('member.unitPcs', '件') }}</span>
            </div>

            <div v-if="canManageInventory" class="flex items-center gap-1">
              <AppButton
                variant="white"
                size="sm"
                class="!min-h-9 !min-w-9 !px-2"
                :disabled="quickBusyId === item.variantId || item.onHand <= 0"
                :aria-label="t('common.decrease', '减少')"
                @click="handleQuickDelta(item, -1)"
              >
                <template #icon-left>
                  <AppIcon name="minus" class="size-3.5" />
                </template>
              </AppButton>
              <AppButton
                variant="white"
                size="sm"
                class="!min-h-9 !min-w-9 !px-2"
                :disabled="quickBusyId === item.variantId"
                :aria-label="t('common.increase', '增加')"
                @click="handleQuickDelta(item, 1)"
              >
                <template #icon-left>
                  <AppIcon name="plus" class="size-3.5" />
                </template>
              </AppButton>
              <AppButton
                variant="ghost"
                size="sm"
                @click="prefillAdjustForItem(item)"
              >
                {{ t('member.storeInventoryCountBtn', '盘点') }}
              </AppButton>
            </div>
          </div>
        </div>
      </div>

      <div v-if="inventoryPagination.totalPages > 1" class="pt-2">
        <Pagination
          :current-page="currentPage"
          :total-pages="inventoryPagination.totalPages"
          @change="reloadInventory"
        />
      </div>
    </div>
  </Modal>
</template>

<script setup>
import { computed, reactive, ref, watch } from 'vue';
import { useStoreInventory } from '@/composables/useStoreInventory';
import { useI18n } from '@/composables/useI18n';
import Modal from '@/components/ui/Modal.vue';
import Pagination from '@/components/ui/Pagination.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AppCheckbox from '@/components/ui/AppCheckbox.vue';
import SearchInput from '@/components/ui/SearchInput.vue';
import Select from '@/components/ui/Select.vue';

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  store: { type: Object, default: null },
  canManageInventory: { type: Boolean, default: false },
});

defineEmits(['update:modelValue']);

const { t } = useI18n();
const {
  inventoryItems,
  inventoryLoading,
  inventoryError,
  inventoryPagination,
  variantSearchError,
  loadStoreInventory,
  adjustStoreInventory,
  searchVariantOptions,
  resetInventoryState,
} = useStoreInventory();

const searchQuery = ref('');
const onlyInStock = ref(false);
const currentPage = ref(1);
const showAdjustPanel = ref(false);
const variantSearchKeyword = ref('');
const searchingVariants = ref(false);
const searchedVariants = ref([]);
const variantSearchFeedback = ref('');
const adjustFormError = ref('');
const adjustSubmitting = ref(false);
const quickBusyId = ref('');

const adjustForm = reactive({
  variantId: '',
  mode: 'set',
  quantity: '',
  note: '',
});

const modalTitle = computed(() =>
  props.store
    ? t('member.storeInventoryModalTitle', '{name} · 门店现货库存', { name: props.store.name })
    : t('member.storeInventoryTitle', '门店现货库存')
);

const modeOptions = computed(() => [
  { value: 'set', label: t('member.storeInventoryModeSet', '盘点设为目标数') },
  { value: 'delta', label: t('member.storeInventoryModeDelta', '按增量调整 (+/-)') },
]);

const variantSelectOptions = computed(() => {
  const map = new Map();
  for (const opt of searchedVariants.value) {
    map.set(opt.variantId, { value: opt.variantId, label: opt.label });
  }
  for (const item of inventoryItems.value) {
    if (!map.has(item.variantId)) {
      map.set(item.variantId, {
        value: item.variantId,
        label: `${item.productName}${item.sku ? ` · ${item.sku}` : ''}`,
      });
    }
  }
  return Array.from(map.values());
});

const reloadInventory = async (page = currentPage.value) => {
  if (!props.store?.id) return;
  const targetPage = typeof page === 'number' && page >= 1 ? page : 1;
  currentPage.value = targetPage;
  await loadStoreInventory(props.store.id, {
    page: targetPage,
    search: searchQuery.value,
    onlyInStock: onlyInStock.value,
    limit: 50,
  });
};

const toggleAdjustPanel = () => {
  showAdjustPanel.value = !showAdjustPanel.value;
};

const handleSearchVariants = async () => {
  if (!variantSearchKeyword.value.trim() || searchingVariants.value) return;
  searchingVariants.value = true;
  variantSearchFeedback.value = '';
  try {
    const results = await searchVariantOptions(variantSearchKeyword.value);
    searchedVariants.value = results;
    if (results.length > 0) {
      adjustForm.variantId = results[0].variantId;
    } else if (!variantSearchError.value) {
      variantSearchFeedback.value = t(
        'member.storeInventoryNoVariantFound',
        '未找到匹配的商品规格，请更换商品名或 SKU 重试'
      );
    }
  } finally {
    searchingVariants.value = false;
  }
};

const prefillAdjustForItem = (item) => {
  adjustFormError.value = '';
  adjustForm.variantId = item.variantId;
  adjustForm.mode = 'set';
  adjustForm.quantity = String(item.onHand ?? 0);
  adjustForm.note = '';
  showAdjustPanel.value = true;
};

const handleQuickDelta = async (item, delta) => {
  if (!props.store?.id || quickBusyId.value) return;
  quickBusyId.value = item.variantId;
  try {
    const updated = await adjustStoreInventory(props.store.id, {
      variantId: item.variantId,
      mode: 'delta',
      quantity: delta,
    });
    if (updated) {
      await reloadInventory(currentPage.value);
    }
  } finally {
    quickBusyId.value = '';
  }
};

const handleSubmitAdjust = async () => {
  if (!props.store?.id || !adjustForm.variantId || adjustSubmitting.value) return;
  adjustFormError.value = '';
  // 严禁空串隐式转为 0 导致盘点误清零，亦禁止小数被静默截断
  const rawQty = String(adjustForm.quantity ?? '').trim();
  const parsedQty = rawQty === '' ? Number.NaN : Number(rawQty);
  if (
    rawQty === '' ||
    !Number.isFinite(parsedQty) ||
    !Number.isInteger(parsedQty) ||
    (adjustForm.mode === 'set' && parsedQty < 0) ||
    (adjustForm.mode === 'delta' && parsedQty === 0)
  ) {
    adjustFormError.value = t(
      'member.storeInventoryInvalidQty',
      '请输入有效整数数量（盘点需 ≥ 0，增量调整不能为 0）'
    );
    return;
  }
  adjustSubmitting.value = true;
  try {
    const updated = await adjustStoreInventory(props.store.id, {
      variantId: adjustForm.variantId,
      mode: adjustForm.mode,
      quantity: parsedQty,
      note: adjustForm.note.trim() || undefined,
    });
    if (updated) {
      adjustForm.note = '';
      await reloadInventory(currentPage.value);
    }
  } finally {
    adjustSubmitting.value = false;
  }
};

watch(
  () => [props.modelValue, props.store?.id],
  ([open, storeId]) => {
    // 切换门店或关闭/重开时立即清空旧门店库存列表与检索草稿，防短暂闪现上一门店数据
    resetInventoryState();
    searchQuery.value = '';
    onlyInStock.value = false;
    currentPage.value = 1;
    showAdjustPanel.value = false;
    variantSearchKeyword.value = '';
    searchedVariants.value = [];
    variantSearchFeedback.value = '';
    adjustFormError.value = '';
    adjustForm.variantId = '';
    adjustForm.mode = 'set';
    adjustForm.quantity = '';
    adjustForm.note = '';

    if (open && storeId) {
      void reloadInventory(1);
    }
  }
);
</script>
