<template>
  <section
    data-testid="purchase-order-detail-items"
    class="@container rounded-[1.6rem] border border-(--border-color)/65 bg-(--bg-card) p-4 shadow-none"
  >
    <div class="mb-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
      <div>
        <p class="text-xs font-semibold tracking-[0.16em] text-(--text-muted) uppercase">
          Line Items
        </p>
        <h3 class="mt-1 text-sm font-semibold text-(--text-main)">
          {{ t('purchaseOrder.detail.items') }} ({{ detail.items?.length || 0 }})
        </h3>
      </div>
      <div v-if="detail.status === 'draft'" class="flex items-center gap-2">
        <AppButton
          type="button"
          variant="outline"
          size="sm"
          @click="$emit('open-order-picker', 'detail')"
        >
          <template #icon-left>
            <AppIcon name="plus" class="size-3.5" />
          </template>
          {{ t('purchaseOrder.action.linkOrders') }}
        </AppButton>
        <AppButton
          type="button"
          variant="white"
          size="sm"
          @click="$emit('open-product-picker', 'detail')"
        >
          <template #icon-left>
            <AppIcon name="plus" class="size-3.5" />
          </template>
          {{ t('purchaseOrder.action.addProduct') }}
        </AppButton>
      </div>
    </div>

    <div v-if="detail.items && detail.items.length > 0" class="space-y-3">
      <article
        v-for="item in detail.items"
        :key="item.id"
        data-testid="purchase-order-detail-item-card"
        class="group grid grid-cols-1 gap-3 rounded-[1.35rem] border border-(--border-subtle) bg-(--bg-card) p-3.5 transition-colors duration-200 hover:border-primary/20 hover:bg-(--bg-hover) @[42rem]:grid-cols-[minmax(0,1.35fr)_minmax(12rem,14rem)] @[42rem]:items-stretch"
      >
        <div class="flex min-w-0 items-start gap-3">
          <div
            class="size-14 shrink-0 overflow-hidden rounded-xl border border-(--border-subtle) bg-(--bg-muted) shadow-sm"
          >
            <AppImage
              v-if="item.product_images?.[0]"
              :src="getFileUrl(item.product_images[0])"
              :alt="item.product_name || t('purchaseOrder.table.product')"
              class="size-full object-cover"
            />
            <div v-else class="flex size-full items-center justify-center">
              <AppIcon name="photo" class="size-6 text-(--text-muted)" />
            </div>
          </div>

          <div class="flex min-w-0 flex-1 flex-col gap-1.5">
            <div class="flex min-w-0 items-center justify-between gap-2">
              <div
                role="button"
                tabindex="0"
                class="hover:text-primary flex min-w-0 flex-1 cursor-pointer items-center transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
                @click="$emit('view-product-detail', item.product_id)"
                @keydown.enter.prevent="$emit('view-product-detail', item.product_id)"
                @keydown.space.prevent="$emit('view-product-detail', item.product_id)"
              >
                <span
                  class="line-clamp-1 min-w-0 text-sm font-medium break-all text-(--text-main)"
                  :title="item.product_name"
                >
                  {{ item.product_name || '-' }}
                </span>
              </div>

              <!-- 触屏与键盘均常显删除按钮，且独立于商品点击区消除嵌套交互控件 -->
              <AppButton
                v-if="detail.status === 'draft'"
                type="button"
                variant="ghost"
                size="sm"
                :disabled="isItemUpdating(item.id)"
                :data-testid="`purchase-order-detail-item-remove-${item.id}`"
                :aria-label="t('purchaseOrder.form.removeItem')"
                :title="t('purchaseOrder.form.removeItem')"
                class="h-7 shrink-0 px-2 text-xs !text-danger hover:!bg-danger/10 max-sm:size-7 max-sm:px-0"
                @click="$emit('remove-item', item.id)"
              >
                <span class="inline-flex items-center gap-1">
                  <AppIcon name="trash" class="size-3.5 shrink-0" />
                  <span class="hidden sm:inline">{{ t('common.delete') }}</span>
                </span>
              </AppButton>
            </div>

            <div
              class="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-(--text-secondary)"
            >
              <span
                v-if="item.product_brand"
                class="max-w-full truncate rounded-full border border-(--border-color)/70 bg-(--bg-muted) px-2 py-0.5 text-xs font-medium text-(--text-secondary)"
                :title="item.product_brand"
              >
                {{ item.product_brand }}
              </span>
              <code
                class="max-w-[10rem] truncate rounded-md border border-(--border-color)/60 bg-(--bg-muted) px-1.5 py-0.5 font-mono text-xs"
                :title="item.variant_sku || item.product_sku || '-'"
              >
                {{ item.variant_sku || item.product_sku || '-' }}
              </code>
              <span class="text-(--text-muted)">·</span>
              <span
                v-if="item.customer_order_no"
                class="bg-info/10 text-info inline-flex max-w-[12rem] items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium"
                :title="item.customer_order_no"
              >
                <AppIcon name="shopping-bag" class="size-3" />
                {{ item.customer_order_no }}
              </span>
              <span
                v-else
                class="bg-warning/10 text-warning inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium"
              >
                <AppIcon name="building-storefront" class="size-3" />
                {{ t('purchaseOrder.detail.publicStock') }}
              </span>
            </div>

            <div
              v-if="hasEntries(item.variant_options)"
              data-testid="purchase-order-detail-item-variant-options"
              class="mt-0.5 flex min-w-0 flex-wrap gap-1"
            >
              <span
                v-for="(val, key) in item.variant_options"
                :key="`variant-${key}`"
                class="border-primary/20 bg-primary/8 text-primary rounded-full border px-2 py-0.5 text-xs font-medium break-all"
                :title="`${key}: ${val}`"
              >
                {{ key }}: {{ val }}
              </span>
            </div>

            <div
              v-if="hasEntries(item.product_specifications)"
              class="mt-0.5 flex min-w-0 flex-wrap gap-1"
            >
              <span
                v-for="(val, key) in item.product_specifications"
                :key="key"
                class="max-w-full rounded border border-(--border-subtle) bg-(--bg-page) px-1.5 py-0.5 text-xs break-all text-(--text-secondary)"
                :title="`${key}: ${val}`"
              >
                {{ key }}: {{ val }}
              </span>
            </div>

            <div
              v-if="detail.status !== 'draft'"
              data-testid="purchase-order-detail-item-progress"
              class="mt-0.5 flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-(--text-secondary)"
            >
              <StatusBadge
                :variant="
                  helpers.getProgressStatusVariant(item.display_status || detail.display_status)
                "
                class="text-xs"
              >
                {{ helpers.getProgressStatusLabel(item.display_status || detail.display_status) }}
              </StatusBadge>
              <span>{{ helpers.buildReceiptProgressSummary(item) }}</span>
              <span v-if="helpers.hasReceiptMeta(item)">{{ helpers.buildReceiptMeta(item) }}</span>
            </div>
          </div>
        </div>

        <div
          v-if="detail.status === 'draft'"
          class="@container rounded-2xl border border-(--border-subtle) bg-(--bg-page)/80 p-3"
        >
          <div class="grid grid-cols-1 gap-3 @[18rem]:grid-cols-2">
            <div class="flex flex-col">
              <span class="mb-1 text-xs text-(--text-secondary)">
                {{ t('purchaseOrder.table.quantity') }}
              </span>
              <!-- 关联预订单行数量受后端强约束锁定不可编辑 -->
              <div
                v-if="item.pre_order_id"
                :data-testid="`purchase-order-detail-item-quantity-locked-${item.id}`"
                :title="t('purchaseOrder.detail.orderLocked')"
                class="flex h-8 items-center justify-center gap-1 rounded-lg border border-(--border-subtle) bg-(--bg-muted)/70 px-2 font-mono text-sm font-semibold tabular-nums text-(--text-main)"
              >
                <AppIcon name="lock-closed" class="size-3.5 text-(--text-muted)" />
                <span>{{ item.quantity }}</span>
              </div>
              <AppInput
                v-else
                :model-value="getDraftValue(item, 'quantity')"
                :data-testid="`purchase-order-detail-item-quantity-${item.id}`"
                :disabled="isItemUpdating(item.id)"
                type="number"
                numeric
                min="1"
                max="99999"
                step="1"
                class="w-full text-center"
                size="sm"
                @update:model-value="setDraftValue(item.id, 'quantity', $event)"
                @change="commitDraftField(item, 'quantity')"
              />
            </div>
            <div class="flex flex-col">
              <span class="mb-1 text-xs text-(--text-secondary)">
                {{ t('purchaseOrder.table.unitCost') }}
              </span>
              <div class="relative">
                <span class="pointer-events-none absolute top-1.5 left-2 z-10 text-xs text-(--text-secondary)">
                  {{ currencySymbol }}
                </span>
                <AppInput
                  :model-value="getDraftValue(item, 'unit_cost')"
                  :data-testid="`purchase-order-detail-item-unit-cost-${item.id}`"
                  :disabled="isItemUpdating(item.id)"
                  type="number"
                  numeric
                  step="0.01"
                  min="0"
                  class="w-full pr-2 pl-6 text-right"
                  size="sm"
                  @update:model-value="setDraftValue(item.id, 'unit_cost', $event)"
                  @change="commitDraftField(item, 'unit_cost')"
                />
              </div>
            </div>
          </div>
          <p
            v-if="item.pre_order_id"
            class="mt-2 text-[11px] leading-4 text-(--text-muted)"
          >
            {{ t('purchaseOrder.detail.orderLocked') }}
          </p>
        </div>

        <div
          v-else
          class="flex flex-col justify-between rounded-2xl border border-(--border-subtle) bg-(--bg-page)/80 p-3"
        >
          <div class="space-y-2">
            <div class="flex items-center justify-between gap-3">
              <span class="text-xs font-medium text-(--text-secondary)">
                {{ t('purchaseOrder.table.quantity') }}
              </span>
              <span class="font-mono text-sm font-semibold text-(--text-main) tabular-nums">
                ×{{ item.quantity }}
              </span>
            </div>
            <div class="flex items-center justify-between gap-3">
              <span class="text-xs font-medium text-(--text-secondary)">
                {{ t('purchaseOrder.table.unitCost') }}
              </span>
              <span class="font-mono text-sm font-semibold text-(--text-main) tabular-nums">
                {{ helpers.formatPurchaseCurrency(item.unit_cost, detail.currency) }}
              </span>
            </div>
            <div class="flex items-center justify-between gap-3">
              <span class="text-xs font-medium text-(--text-secondary)">
                {{ t('purchaseOrder.ui.goodsSubtotal', '商品小计') }}
              </span>
              <span class="font-mono text-sm font-semibold text-(--text-main) tabular-nums">
                {{
                  helpers.formatPurchaseCurrency(
                    (item.unit_cost || 0) * (item.quantity || 0),
                    detail.currency
                  )
                }}
              </span>
            </div>
            <div class="flex items-center justify-between gap-3">
              <span class="text-xs font-medium text-(--text-secondary)">
                {{ t('purchaseOrder.ui.allocatedFreight', '分摊运费') }}
              </span>
              <span class="font-mono text-sm text-(--text-main) tabular-nums">
                {{ formatPerUnitAllocation(item.allocated_freight) }}
              </span>
            </div>
            <div class="flex items-center justify-between gap-3">
              <span class="text-xs font-medium text-(--text-secondary)">
                {{ t('purchaseOrder.ui.allocatedTariff', '分摊关税') }}
              </span>
              <span class="font-mono text-sm text-(--text-main) tabular-nums">
                {{ formatPerUnitAllocation(item.allocated_tariff) }}
              </span>
            </div>
          </div>
        </div>
      </article>
    </div>

    <div
      v-else
      class="rounded-[1.35rem] border border-dashed border-(--border-subtle) bg-(--bg-page)/60 px-4 py-10 text-center text-sm text-(--text-secondary)"
    >
      {{ t('purchaseOrder.empty') }}
    </div>
  </section>
</template>

<script setup>
import { computed, reactive, watch } from 'vue';
import { CURRENCY_SYMBOLS } from '@/constants/currency';
import AppButton from '@/components/ui/AppButton.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import { hasEntries } from '@/utils/object-utils';

const props = defineProps({
  detail: {
    type: Object,
    required: true,
  },
  t: {
    type: Function,
    required: true,
  },
  helpers: {
    type: Object,
    required: true,
  },
  getFileUrl: {
    type: Function,
    required: true,
  },
  updatingItemIds: {
    type: Object,
    default: () => ({}),
  },
  onUpdateItem: {
    type: Function,
    default: null,
  },
});

const emit = defineEmits([
  'open-order-picker',
  'open-product-picker',
  'view-product-detail',
  'update-item',
  'remove-item',
]);

// 本地受控行内草稿态，绝不直接 v-model 变异 detail.items prop
const itemDrafts = reactive({});
const localUpdatingIds = reactive({});

const currencySymbol = computed(() => {
  const code = String(props.detail?.currency || 'CNY').toUpperCase();
  return CURRENCY_SYMBOLS[code] || code;
});

const isItemUpdating = (itemId) =>
  Boolean(localUpdatingIds[itemId] || props.updatingItemIds?.[itemId]);

const syncDraftsFromDetail = (items) => {
  const currentIds = new Set();
  for (const item of items || []) {
    if (!item?.id) continue;
    currentIds.add(item.id);
    if (isItemUpdating(item.id)) continue;
    itemDrafts[item.id] = {
      quantity: item.quantity,
      unit_cost: item.unit_cost ?? 0,
    };
  }
  for (const key of Object.keys(itemDrafts)) {
    if (!currentIds.has(key)) {
      delete itemDrafts[key];
    }
  }
};

watch(
  () => props.detail?.items,
  (items) => {
    syncDraftsFromDetail(items);
  },
  { immediate: true, deep: true }
);

const getDraftValue = (item, field) => {
  if (itemDrafts[item.id] && Object.prototype.hasOwnProperty.call(itemDrafts[item.id], field)) {
    return itemDrafts[item.id][field];
  }
  return item[field];
};

const setDraftValue = (itemId, field, value) => {
  if (!itemDrafts[itemId]) {
    itemDrafts[itemId] = {};
  }
  itemDrafts[itemId][field] = value;
};

const rollbackDraftField = (item, field) => {
  if (!itemDrafts[item.id]) {
    itemDrafts[item.id] = {};
  }
  itemDrafts[item.id][field] = field === 'unit_cost' ? (item.unit_cost ?? 0) : item.quantity;
};

const commitDraftField = async (item, field) => {
  if (!item?.id || isItemUpdating(item.id)) return;
  if (field === 'quantity' && item.pre_order_id) {
    rollbackDraftField(item, field);
    return;
  }

  const nextValue = getDraftValue(item, field);
  const currentValue = field === 'unit_cost' ? (item.unit_cost ?? 0) : item.quantity;
  if (String(nextValue) === String(currentValue)) return;

  if (typeof props.onUpdateItem === 'function') {
    localUpdatingIds[item.id] = true;
    try {
      const ok = await props.onUpdateItem(item.id, field, nextValue);
      if (!ok) {
        rollbackDraftField(item, field);
      }
    } catch {
      rollbackDraftField(item, field);
    } finally {
      delete localUpdatingIds[item.id];
    }
    return;
  }

  emit('update-item', {
    itemId: item.id,
    field,
    value: nextValue,
  });
};

const formatPerUnitAllocation = (amount) => {
  if (amount === undefined || amount === null || amount === '') return '-';
  const formatted = props.helpers.formatPurchaseCurrency(amount, props.detail?.currency);
  if (formatted === '-') return '-';
  return `${formatted}${props.t('purchaseOrder.allocation.perUnit', '/件')}`;
};
</script>
