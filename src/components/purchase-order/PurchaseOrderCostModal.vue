<template>
  <OverlayScaffold
    :model-value="show"
    size="3xl"
    :eyebrow="'Settlement Config'"
    :title="t('purchaseOrder.action.settle')"
    :description="t('purchaseOrder.ui.costModalHint')"
    :closable="!costSubmitting"
    :close-on-backdrop="!costSubmitting"
    @update:model-value="handleVisibilityChange"
  >
    <div data-testid="purchase-order-cost-modal" class="space-y-4">
      <div
        v-if="isAllocationBlockedByZeroReceipt"
        data-testid="purchase-order-cost-zero-receipt-notice"
        class="flex items-start gap-2.5 rounded-2xl border border-warning/30 bg-warning/10 px-4 py-3 text-xs leading-5 text-(--text-main)"
      >
        <AppIcon name="information-circle" class="text-warning mt-0.5 size-4 shrink-0" />
        <span>
          {{
            t(
              'purchaseOrder.ui.allocateBlockedZeroReceipt',
              '当前采购单尚无已收货数量，暂无法执行成本分摊。'
            )
          }}
        </span>
      </div>

      <div class="grid gap-4 md:grid-cols-2">
        <AppCard class="p-4">
          <label class="text-xs font-medium text-(--text-secondary)">
            {{ t('purchaseOrder.form.remark') }}
          </label>
          <AppInput
            :model-value="costDraft.remark"
            :disabled="costSubmitting"
            type="text"
            class="mt-2"
            :placeholder="t('purchaseOrder.form.remarkPlaceholder')"
            @update:model-value="updateCostDraft('remark', $event)"
          />
        </AppCard>
        <div class="grid gap-4 sm:grid-cols-2">
          <AppCard class="p-4">
            <label class="text-xs font-medium text-(--text-secondary)">
              {{ t('purchaseOrder.form.currency') }}
            </label>
            <AppSelect
              :model-value="costDraft.currency"
              :disabled="costSubmitting"
              :options="currencyOptions"
              :placeholder="t('purchaseOrder.form.currency')"
              size="sm"
              class="mt-2"
              @update:model-value="updateCostDraft('currency', $event)"
            />
          </AppCard>
          <AppCard class="p-4">
            <label class="text-xs font-medium text-(--text-secondary)">
              {{ t('purchaseOrder.form.allocationMethod') }}
            </label>
            <AppSelect
              :model-value="costDraft.allocation_method"
              :disabled="costSubmitting"
              :options="allocationMethodOptions"
              :placeholder="t('purchaseOrder.form.byQuantity')"
              size="sm"
              class="mt-2"
              @update:model-value="updateCostDraft('allocation_method', $event)"
            />
          </AppCard>
        </div>
        <AppCard class="p-4">
          <label class="text-xs font-medium text-(--text-secondary)">
            {{ t('purchaseOrder.form.estimatedShipping') }}
          </label>
          <AppInput
            :model-value="costDraft.estimated_shipping_cost"
            :disabled="costSubmitting"
            type="number"
            numeric
            min="0"
            step="0.01"
            class="mt-2"
            @update:model-value="updateCostDraft('estimated_shipping_cost', $event)"
          />
        </AppCard>
        <AppCard class="p-4">
          <label class="text-xs font-medium text-(--text-secondary)">
            {{ t('purchaseOrder.form.estimatedTariff') }}
          </label>
          <AppInput
            :model-value="costDraft.estimated_tariff_cost"
            :disabled="costSubmitting"
            type="number"
            numeric
            min="0"
            step="0.01"
            class="mt-2"
            @update:model-value="updateCostDraft('estimated_tariff_cost', $event)"
          />
        </AppCard>
        <AppCard class="p-4">
          <label class="text-xs font-medium text-(--text-secondary)">
            {{ t('purchaseOrder.form.actualShipping') }}
          </label>
          <AppInput
            :model-value="costDraft.actual_shipping_cost"
            :disabled="costSubmitting"
            type="number"
            numeric
            min="0"
            step="0.01"
            class="mt-2"
            @update:model-value="updateCostDraft('actual_shipping_cost', $event)"
          />
        </AppCard>
        <AppCard class="p-4">
          <label class="text-xs font-medium text-(--text-secondary)">
            {{ t('purchaseOrder.form.actualTariff') }}
          </label>
          <AppInput
            :model-value="costDraft.actual_tariff_cost"
            :disabled="costSubmitting"
            type="number"
            numeric
            min="0"
            step="0.01"
            class="mt-2"
            @update:model-value="updateCostDraft('actual_tariff_cost', $event)"
          />
        </AppCard>
      </div>
    </div>

    <template #footer>
      <ActionBar>
        <template #leading>
          <p class="text-sm text-(--text-secondary)">
            {{ t('purchaseOrder.ui.costModalFooterHint') }}
          </p>
        </template>
        <AppButton variant="secondary" :disabled="costSubmitting" @click="handleCancel">
          {{ t('common.cancel') }}
        </AppButton>
        <AppButton
          variant="outline"
          :loading="costSubmitting"
          :disabled="costSubmitting"
          :loading-text="t('purchaseOrder.ui.costSaving')"
          @click="$emit('save')"
        >
          {{ t('common.save') }}
        </AppButton>
        <AppButton
          v-if="canAllocateCurrentPurchaseOrder || isAllocationBlockedByZeroReceipt"
          data-testid="purchase-order-cost-allocate-btn"
          :loading="costSubmitting"
          :disabled="costSubmitting || !canAllocateCurrentPurchaseOrder"
          :loading-text="t('purchaseOrder.ui.costAllocating')"
          @click="$emit('allocate')"
        >
          <template #icon-left>
            <AppIcon name="calculator" class="size-4" />
          </template>
          {{ t('purchaseOrder.action.allocate') }}
        </AppButton>
      </ActionBar>
    </template>
  </OverlayScaffold>
</template>

<script setup>
import OverlayScaffold from '@/design-system/composed/OverlayScaffold.vue';
import ActionBar from '@/design-system/composed/ActionBar.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppCard from '@/components/ui/AppCard.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AppSelect from '@/components/ui/Select.vue';

const props = defineProps({
  show: { type: Boolean, default: false },
  t: { type: Function, required: true },
  costDraft: { type: Object, required: true },
  currencyOptions: { type: Array, default: () => [] },
  allocationMethodOptions: { type: Array, default: () => [] },
  costSubmitting: { type: Boolean, default: false },
  canAllocateCurrentPurchaseOrder: { type: Boolean, default: false },
  isAllocationBlockedByZeroReceipt: { type: Boolean, default: false },
});

const emit = defineEmits(['close', 'save', 'allocate', 'update:cost-draft']);

const handleCancel = () => {
  if (props.costSubmitting) return;
  emit('close');
};

const handleVisibilityChange = (nextVisible) => {
  if (!nextVisible && !props.costSubmitting) {
    emit('close');
  }
};

const updateCostDraft = (field, value) => {
  emit('update:cost-draft', { [field]: value });
};
</script>
