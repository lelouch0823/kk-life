<template>
  <Modal
    :model-value="show"
    size="6xl"
    :closable="!creating"
    :close-on-backdrop="!creating"
    :labelled-by="titleId"
    body-class="!p-0"
    @update:model-value="handleModalVisibilityChange"
  >
    <template #header>
      <div class="min-w-0 flex-1">
        <p class="text-xs font-semibold tracking-[0.18em] text-(--text-muted) uppercase">
          {{ t('purchaseOrder.ui.eyebrowDraftBuilder', 'Draft Builder') }}
        </p>
        <h2 :id="titleId" class="mt-1 text-xl font-bold text-(--text-main)">
          {{ t('purchaseOrder.action.create') }}
        </h2>
        <p class="mt-1 text-sm text-(--text-secondary)">
          {{ t('purchaseOrder.ui.createHint', '先设置成本策略，再补充采购商品和关联预定单。') }}
        </p>
      </div>
    </template>

    <div data-testid="purchase-order-create-shell" class="space-y-5 px-6 py-4">
      <StatePanel>
        <div class="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
          <div>
            <p class="text-xs font-semibold tracking-[0.16em] text-(--text-muted) uppercase">
              {{ t('purchaseOrder.ui.eyebrowConfiguration', 'Configuration') }}
            </p>
            <h3 class="mt-1 text-sm font-semibold text-(--text-main)">
              {{ t('purchaseOrder.ui.configurationTitle', '采购策略与费用设置') }}
            </h3>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <StatusBadge variant="info">
              {{ t('purchaseOrder.detail.items') }} {{ poItems.length }}
            </StatusBadge>
            <StatusBadge variant="success">
              {{ t('purchaseOrder.form.totalQty') }} {{ totalCreateQty }}
            </StatusBadge>
          </div>
        </div>

        <div class="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1.2fr)_minmax(22rem,1fr)]">
          <StatePanel
            variant="plain"
            class="rounded-2xl border border-(--border-subtle) bg-(--bg-card)/85 p-4"
          >
            <label class="text-xs font-medium text-(--text-secondary)">
              {{ t('purchaseOrder.form.remark') }}
            </label>
            <AppInput
              data-testid="purchase-order-create-remark"
              :model-value="createForm.remark"
              :disabled="creating"
              type="text"
              class="mt-2"
              :placeholder="t('purchaseOrder.form.remarkPlaceholder')"
              @update:model-value="updateCreateField('remark', $event)"
            />
          </StatePanel>

          <div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            <StatePanel
              variant="plain"
              class="rounded-2xl border border-(--border-subtle) bg-(--bg-card)/85 p-4"
            >
              <label :for="currencySelectId" class="text-xs font-medium text-(--text-secondary)">
                {{ t('purchaseOrder.form.currency') }}
              </label>
              <AppSelect
                :id="currencySelectId"
                :model-value="createForm.currency"
                :disabled="creating"
                :options="currencyOptions"
                :placeholder="t('purchaseOrder.form.currency')"
                size="sm"
                class="mt-2"
                @update:model-value="updateCreateField('currency', $event)"
              />
            </StatePanel>
            <StatePanel
              variant="plain"
              class="rounded-2xl border border-(--border-subtle) bg-(--bg-card)/85 p-4"
            >
              <label class="text-xs font-medium text-(--text-secondary)">
                {{ t('purchaseOrder.form.estimatedShipping') }}
              </label>
              <AppInput
                :model-value="createForm.estimated_shipping_cost"
                :disabled="creating"
                type="number"
                numeric
                step="0.01"
                min="0"
                class="mt-2"
                @update:model-value="updateCreateField('estimated_shipping_cost', $event)"
              />
            </StatePanel>
            <StatePanel
              variant="plain"
              class="rounded-2xl border border-(--border-subtle) bg-(--bg-card)/85 p-4"
            >
              <label class="text-xs font-medium text-(--text-secondary)">
                {{ t('purchaseOrder.form.estimatedTariff') }}
              </label>
              <AppInput
                :model-value="createForm.estimated_tariff_cost"
                :disabled="creating"
                type="number"
                numeric
                step="0.01"
                min="0"
                class="mt-2"
                @update:model-value="updateCreateField('estimated_tariff_cost', $event)"
              />
            </StatePanel>
            <StatePanel
              variant="plain"
              class="rounded-2xl border border-(--border-subtle) bg-(--bg-card)/85 p-4 sm:col-span-2 xl:col-span-3"
            >
              <label class="text-xs font-medium text-(--text-secondary)">
                {{ t('purchaseOrder.form.allocationMethod') }}
              </label>
              <AppSelect
                :model-value="createForm.allocation_method"
                :disabled="creating"
                :options="allocationMethodOptions"
                :placeholder="t('purchaseOrder.form.byQuantity')"
                size="sm"
                class="mt-2"
                @update:model-value="updateCreateField('allocation_method', $event)"
              />
            </StatePanel>
          </div>
        </div>
      </StatePanel>

      <StatePanel>
        <ActionBar class="mb-4 border-none bg-transparent px-0 py-0 shadow-none">
          <template #leading>
            <div>
              <p class="text-xs font-semibold tracking-[0.16em] text-(--text-muted) uppercase">
                {{ t('purchaseOrder.ui.eyebrowProcurementMix', 'Procurement Mix') }}
              </p>
              <h3 class="mt-1 text-sm font-semibold text-(--text-main)">
                {{ t('purchaseOrder.form.itemList', '采购商品') }}
                <span
                  v-if="poItems.length > 0"
                  class="ml-1 font-mono text-xs font-normal tabular-nums text-(--text-secondary)"
                >
                  ({{ poItems.length }})
                </span>
              </h3>
            </div>
          </template>
          <AppButton
            variant="outline"
            size="sm"
            :disabled="creating"
            @click="$emit('open-order-picker', 'create')"
          >
            <template #icon-left>
              <AppIcon name="clipboard-document-list" class="size-3.5" />
            </template>
            {{ t('purchaseOrder.action.linkOrders') }}
          </AppButton>
          <AppButton
            data-testid="purchase-order-open-product-picker-create"
            variant="white"
            size="sm"
            :disabled="creating"
            @click="$emit('open-product-picker', 'create')"
          >
            <template #icon-left>
              <AppIcon name="plus" class="size-3.5" />
            </template>
            {{ t('purchaseOrder.action.addProduct') }}
          </AppButton>
        </ActionBar>

        <StatePanel
          v-if="poItems.length === 0"
          variant="plain"
          class="flex flex-col items-center py-12"
        >
          <div class="flex size-16 items-center justify-center rounded-2xl bg-(--bg-muted)">
            <AppIcon name="cube" class="size-7 text-(--text-muted)" />
          </div>
          <p class="mt-3 text-sm text-(--text-secondary)">
            {{ t('purchaseOrder.form.noItems') }}
          </p>
        </StatePanel>

        <AppTable v-else :columns="itemColumns" :data="poItems" no-border table-layout="fixed">
          <template #cell-product="{ row }">
            <div class="flex items-center gap-2.5">
              <div
                class="size-8 shrink-0 overflow-hidden rounded-lg border border-(--border-subtle) bg-(--bg-muted)"
              >
                <AppImage
                  v-if="row.image"
                  :src="resolveImageUrl(row.image)"
                  :alt="row.product_name || t('purchaseOrder.table.product')"
                  class="size-full"
                />
                <div v-else class="flex size-full items-center justify-center text-(--text-muted)">
                  <AppIcon name="photo" class="size-4" />
                </div>
              </div>
              <div class="min-w-0">
                <div
                  class="truncate text-sm font-medium text-(--text-main)"
                  :title="row.product_name || '-'"
                >
                  {{ row.product_name || '-' }}
                </div>
                <div class="flex min-w-0 items-center gap-1.5 text-xs text-(--text-secondary)">
                  <span class="max-w-[8rem] truncate font-mono" :title="row.sku || '-'">
                    {{ row.sku || '-' }}
                  </span>
                  <span v-if="row.brand" class="max-w-[7rem] truncate" :title="row.brand">
                    · {{ row.brand }}
                  </span>
                </div>
              </div>
            </div>
          </template>
          <template #cell-quantity="{ row }">
            <div class="flex flex-col items-center gap-1">
              <!-- 关联预订单行数量严格锁定等于订单待采量，与后端强制校验对齐 -->
              <template v-if="row.pre_order_id">
                <div
                  data-testid="purchase-order-create-locked-qty"
                  class="inline-flex items-center gap-1 rounded-lg border border-(--border-subtle) bg-(--bg-muted)/70 px-2.5 py-1 font-mono text-sm font-semibold tabular-nums text-(--text-main)"
                  :title="t('purchaseOrder.form.preOrderQtyLockedHint', '关联预定单数量已锁定为订单待采量')"
                >
                  <AppIcon name="lock-closed" class="size-3.5 text-(--text-muted)" />
                  <span>{{ row.required_quantity ?? row.quantity }}</span>
                </div>
              </template>
              <template v-else>
                <AppInput
                  v-model="row.quantity"
                  :disabled="creating"
                  type="number"
                  numeric
                  min="1"
                  max="99999"
                  step="1"
                  class="w-20 text-center"
                  size="sm"
                />
                <span
                  v-if="formatQuantityConstraintHint(row)"
                  class="text-[11px] text-(--text-muted)"
                >
                  {{ formatQuantityConstraintHint(row) }}
                </span>
              </template>
            </div>
          </template>
          <template #cell-unitCost="{ row }">
            <div class="flex items-center justify-end gap-1">
              <span class="text-xs text-(--text-secondary)">{{ currencySymbol }}</span>
              <AppInput
                v-model="row.unit_cost"
                :disabled="creating"
                type="number"
                numeric
                step="0.01"
                min="0"
                class="w-24 text-right"
                size="sm"
              />
            </div>
          </template>
          <template #cell-source="{ row }">
            <div class="flex justify-center">
              <StatusBadge :variant="row.pre_order_id ? 'info' : 'default'">
                <template v-if="row.pre_order_id">
                  {{ row.order_no || t('purchaseOrder.form.sourceOrder') }}
                </template>
                <template v-else>
                  {{ t('purchaseOrder.form.sourceStock') }}
                </template>
              </StatusBadge>
            </div>
          </template>
          <template #cell-actions="{ index }">
            <div class="flex justify-end">
              <AppButton
                variant="ghost"
                size="sm"
                :disabled="creating"
                :aria-label="t('purchaseOrder.form.removeItem')"
                class="h-8 w-8 px-0"
                @click="$emit('remove-item', index)"
              >
                <AppIcon name="trash" class="size-4" />
              </AppButton>
            </div>
          </template>
        </AppTable>
      </StatePanel>
    </div>

    <template #footer>
      <ActionBar>
        <template #leading>
          <div class="text-sm text-(--text-secondary)">
            <span v-if="poItems.length > 0">
              {{ poItems.length }} {{ t('purchaseOrder.form.itemsCount') }} ·
              {{ t('purchaseOrder.form.totalQty') }}:
              <strong class="font-mono font-semibold tabular-nums text-(--text-main)">
                {{ totalCreateQty }}
              </strong>
            </span>
          </div>
        </template>
        <AppButton
          variant="secondary"
          :disabled="creating"
          @click="handleCancel"
        >
          {{ t('common.cancel') }}
        </AppButton>
        <AppButton
          data-testid="purchase-order-create-submit"
          :disabled="poItems.length === 0 || creating"
          :loading="creating"
          @click="$emit('submit')"
        >
          {{ t('common.create', '创建') }}
        </AppButton>
      </ActionBar>
    </template>
  </Modal>
</template>

<script setup>
import { computed, useId } from 'vue';
import { CURRENCY_SYMBOLS } from '@/constants/currency';
import { resolvePurchaseOrderMediaUrl } from '@/utils/purchase-order-request';
import ActionBar from '@/design-system/composed/ActionBar.vue';
import StatePanel from '@/design-system/composed/StatePanel.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AppInput from '@/components/ui/AppInput.vue';
import Modal from '@/components/ui/Modal.vue';
import AppSelect from '@/components/ui/Select.vue';
import AppTable from '@/components/ui/AppTable.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';

const titleId = useId();
const currencySelectId = useId();

const props = defineProps({
  show: { type: Boolean, default: false },
  t: { type: Function, required: true },
  createForm: { type: Object, required: true },
  currencyOptions: { type: Array, default: () => [] },
  allocationMethodOptions: { type: Array, default: () => [] },
  poItems: { type: Array, default: () => [] },
  totalCreateQty: { type: Number, default: 0 },
  creating: { type: Boolean, default: false },
  getFileUrl: { type: Function, default: resolvePurchaseOrderMediaUrl },
});

const emit = defineEmits([
  'close',
  'open-order-picker',
  'open-product-picker',
  'remove-item',
  'submit',
  'update:create-form',
]);

const currencySymbol = computed(() => {
  const code = String(props.createForm?.currency || 'CNY').toUpperCase();
  return CURRENCY_SYMBOLS[code] || code;
});

const resolveImageUrl = (raw) => {
  const normalized = resolvePurchaseOrderMediaUrl(raw);
  if (!normalized) return '';
  if (
    normalized.startsWith('/file/') ||
    normalized.startsWith('http://') ||
    normalized.startsWith('https://') ||
    normalized.startsWith('data:') ||
    normalized.startsWith('blob:')
  ) {
    return normalized;
  }
  return props.getFileUrl(raw);
};

const formatQuantityConstraintHint = (row) => {
  const parts = [];
  if (Number(row?.moq || 0) > 1) parts.push(`MOQ ${row.moq}`);
  if (Number(row?.pack_size || 0) > 1) parts.push(`×${row.pack_size}`);
  if (Number(row?.order_step || 0) > 1) parts.push(`+${row.order_step}`);
  return parts.join(' · ');
};

const handleCancel = () => {
  if (props.creating) return;
  emit('close');
};

const handleModalVisibilityChange = (nextVisible) => {
  if (!nextVisible) {
    handleCancel();
  }
};

const itemColumns = computed(() => [
  { key: 'product', label: props.t('purchaseOrder.table.product'), width: '38%' },
  {
    key: 'quantity',
    label: props.t('purchaseOrder.table.quantity'),
    width: '18%',
    headerClass: 'text-center',
    cellClass: 'text-center',
  },
  {
    key: 'unitCost',
    label: props.t('purchaseOrder.table.unitCost'),
    width: '18%',
    headerClass: 'text-right',
    cellClass: 'text-right',
  },
  {
    key: 'source',
    label: props.t('purchaseOrder.form.source'),
    width: '18%',
    headerClass: 'text-center',
    cellClass: 'text-center',
  },
  { key: 'actions', label: '', width: '8%', headerClass: 'text-right', cellClass: 'text-right' },
]);

const updateCreateField = (field, value) => {
  emit('update:create-form', { [field]: value });
};
</script>
