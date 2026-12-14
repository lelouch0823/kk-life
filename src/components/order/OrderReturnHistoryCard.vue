<template>
  <section class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-4">
    <div class="flex items-center gap-2">
      <AppIcon name="arrow-uturn-left" class="size-4 text-success" />
      <h3 class="text-sm font-semibold text-(--text-main)">
        {{ t('order.detail.returnHistoryTitle', 'Return History') }}
      </h3>
    </div>

    <div v-if="entries.length === 0" class="mt-3 text-sm text-(--text-secondary)">
      {{ t('order.detail.returnHistoryEmpty', 'No return records yet.') }}
    </div>

    <div v-else class="mt-3 space-y-3">
      <article
        v-for="entry in entries"
        :key="entry.id"
        class="rounded-2xl border border-(--border-color) bg-(--bg-muted)/55 p-3"
        :class="{ 'opacity-65': entry.status === 'cancelled' }"
      >
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <p class="text-sm font-medium text-(--text-main)">
              {{ entry.lineLabel || t('order.detail.lineItems', 'Order Lines') }}
              <span class="text-(--text-secondary)"> · {{ reasonLabel(entry.reason) }} </span>
            </p>
            <p class="mt-1 text-xs text-(--text-secondary)">
              {{
                t('order.detail.returnHistoryMeta', '{quantity} units · {status}', {
                  quantity: entry.quantity,
                  status: statusLabel(entry.status),
                })
              }}
            </p>
          </div>
          <p class="shrink-0 text-xs text-(--text-secondary)">
            {{ formatTimelineTime(entry.createdAt) }}
          </p>
        </div>

        <div class="mt-2 flex items-center justify-between gap-2">
          <p class="text-xs text-(--text-secondary)">
            {{ entry.createdBy || t('sidebar.admin', 'Admin') }}
          </p>
          <AppButton
            v-if="canCancelEntry(entry)"
            data-testid="cancel-return-button"
            variant="ghost"
            size="sm"
            class="text-danger hover:text-danger/80"
            :loading="cancellingReturnId === entry.id"
            :disabled="Boolean(cancellingReturnId)"
            @click="requestCancelReturn(entry)"
          >
            {{ t('order.detail.cancelReturnAction', '冲正退货') }}
          </AppButton>
        </div>

        <p v-if="entry.note" class="mt-2 text-sm whitespace-pre-wrap text-(--text-main)">
          {{ entry.note }}
        </p>
      </article>
    </div>

    <ConfirmDialog
      v-model="confirmData.show"
      :title="confirmData.title"
      :message="confirmData.message"
      :type="confirmData.type"
      :loading="confirmData.loading"
      @confirm="handleConfirm"
    />
  </section>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import { formatReadableLabel } from '@/utils/event-display';
import { formatTimelineTime } from '@/utils/formatters';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';

const props = defineProps({
  returns: {
    type: Array,
    default: () => [],
  },
  mode: {
    type: String,
    default: 'sales',
  },
  cancellingReturnId: {
    type: String,
    default: '',
  },
  canManage: {
    type: Boolean,
    default: true,
  },
});

const emit = defineEmits(['cancel-return']);

const { t } = useI18n();
const { confirmData, askConfirm, handleConfirm } = useConfirmDialog();

const entries = computed(() => (Array.isArray(props.returns) ? props.returns : []));

function canCancelEntry(entry) {
  return (
    props.mode === 'admin' &&
    props.canManage &&
    entry?.status === 'restocked' &&
    Boolean(entry?.id) &&
    Boolean(entry?.orderLineId || entry?.lineId)
  );
}

function requestCancelReturn(entry) {
  if (!canCancelEntry(entry) || props.cancellingReturnId) return;
  const lineId = entry.orderLineId || entry.lineId;
  const lineLabel = entry.lineLabel || t('order.detail.lineItems', 'Order Lines');
  askConfirm({
    title: t('order.detail.cancelReturnConfirmTitle', '确认冲正退货'),
    message: t(
      'order.detail.cancelReturnConfirmMessage',
      '确认冲正 {lineLabel} 的 {quantity} 件已回库退货记录吗？系统将扣回对应库存并恢复可退数量。',
      { lineLabel, quantity: entry.quantity }
    ),
    type: 'warning',
    onConfirm: () => {
      emit('cancel-return', {
        returnId: entry.id,
        lineId,
        quantity: entry.quantity,
        lineLabel,
      });
    },
  });
}

function reasonLabel(reason) {
  return t(`order.returnReasons.${reason}`, reason ? formatReadableLabel(reason) : t('order.returnReasons.other'));
}

function statusLabel(status) {
  return t(`order.detail.returnStatuses.${status}`, formatReadableLabel(status));
}
</script>
