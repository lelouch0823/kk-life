<template>
  <div
    v-if="normalizedLines.length > 0"
    class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-4"
    data-testid="order-lines-card"
  >
    <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
      <div>
        <h3 class="text-sm font-medium text-(--text-main)">
          {{
            mode === 'sales'
              ? t('sales.orders.detailLinesTitle', '预订商品明细')
              : t('order.detail.lineItems', '订单行')
          }}
        </h3>
        <p v-if="mode === 'sales'" class="mt-0.5 text-[11px] text-(--text-secondary)">
          {{
            t(
              'sales.orders.detailLinesHint',
              '下列数量均为本单登记的预订数量，同时对比展示下单时现货与当前实时现货'
            )
          }}
        </p>
      </div>
      <span
        class="sales-editorial-mono rounded-full px-2.5 py-0.5 text-xs font-medium"
        :style="
          mode === 'sales'
            ? { backgroundColor: 'var(--sales-gold-soft)', color: 'var(--sales-gold-deep)' }
            : undefined
        "
        :class="mode === 'sales' ? '' : 'text-(--text-secondary)'"
      >
        {{
          mode === 'sales'
            ? t('sales.orders.detailLinesSummary', {
                count: normalizedLines.length,
                total: totalOrderedQuantity,
              })
            : normalizedLines.length
        }}
      </span>
    </div>

    <div class="space-y-3">
      <div
        v-for="line in normalizedLines"
        :key="line.id"
        class="rounded-xl border border-(--border-subtle) bg-(--bg-muted)/40 p-3"
      >
        <div class="flex items-start justify-between gap-3">
          <div class="flex min-w-0 flex-1 items-start gap-3">
            <!-- 商品缩略图（销售端详情富展示） -->
            <div
              v-if="line.snapshotImageUrl"
              class="aspect-square size-12 shrink-0 overflow-hidden rounded-md border border-(--border-color) p-1"
              style="background-color: var(--sales-photo-bg, var(--bg-muted))"
            >
              <img
                :src="line.snapshotImageUrl"
                :alt="line.snapshotName || t('order.form.productName')"
                loading="lazy"
                decoding="async"
                class="size-full object-contain"
              />
            </div>

            <div class="min-w-0 flex-1">
              <p
                v-if="line.brand"
                class="truncate text-[10px] font-medium tracking-[0.08em] text-(--text-muted) uppercase"
              >
                {{ line.brand }}
              </p>
              <p class="truncate text-sm font-semibold text-(--text-main)">
                {{ line.snapshotName || t('order.form.productName') }}
              </p>
              <div class="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-(--text-secondary)">
                <span
                  v-if="line.specSummary"
                  class="rounded bg-(--bg-card) px-1.5 py-0.5 text-[11px] font-medium text-(--text-main)"
                >
                  {{ line.specSummary }}
                </span>
                <span v-if="line.sku" class="sales-editorial-mono text-[11px]">
                  SKU: {{ line.sku }}
                </span>
                <span v-if="!line.sku && !line.specSummary" class="text-[11px]">
                  #{{ line.id }}
                </span>
              </div>
            </div>
          </div>
          <OrderLineProcurementState :status="line.displayStatus" />
        </div>

        <!-- 预订数量 vs 现货对比条（让销售一眼分辨“本单预订数 / 下单时现货 / 当前实时现货”） -->
        <div
          v-if="mode === 'sales' || hasLineStockMeta(line)"
          class="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px]"
        >
          <span
            class="sales-editorial-mono inline-flex items-center rounded-full px-2.5 py-0.5 font-semibold"
            style="background-color: var(--sales-gold-soft); color: var(--sales-gold-deep)"
          >
            {{ t('sales.orders.linePreorderQtyPill', { count: line.orderedQuantity }) }}
          </span>

          <span
            v-if="line.currentAvailableStock !== null && line.currentAvailableStock !== undefined"
            class="sales-editorial-mono inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium"
            :class="
              line.currentAvailableStock > 0
                ? 'border-(--border-success) bg-(--color-success-bg) text-(--color-success-text)'
                : 'border-(--border-warning) bg-(--color-warning-bg) text-(--color-warning-text)'
            "
          >
            <span
              class="size-1.5 rounded-full"
              :class="
                line.currentAvailableStock > 0 ? 'bg-(--color-success)' : 'bg-(--color-warning)'
              "
            />
            {{
              line.currentAvailableStock > 0
                ? t('sales.orders.lineLiveStockPill', { count: line.currentAvailableStock })
                : t('sales.preorder.currentStockZero', '当前无现货（0 件）')
            }}
          </span>

          <span
            v-if="Number(line.replenishmentQuantity || 0) > 0"
            class="sales-editorial-mono inline-flex items-center rounded-full border border-(--border-color) bg-(--bg-card) px-2 py-0.5 text-(--text-secondary)"
          >
            {{ t('sales.detail.replenishing', { count: line.replenishmentQuantity }) }}
          </span>

          <span
            v-if="line.stockSnapshot !== null && line.stockSnapshot !== undefined"
            class="sales-editorial-mono inline-flex items-center rounded-full border border-(--border-subtle) bg-(--bg-card) px-2 py-0.5 text-(--text-muted)"
          >
            {{
              line.stockSnapshot > 0
                ? t('sales.orders.snapshotStockTag', { count: line.stockSnapshot })
                : t('sales.orders.zeroStockPreorderTag', '无现货预订')
            }}
          </span>
        </div>

        <p
          v-if="line.specs?.remark"
          class="mt-2 rounded-md border border-(--border-subtle) bg-(--bg-card) px-2.5 py-1.5 text-xs text-(--text-secondary)"
        >
          {{ t('order.form.remark') }}：{{ line.specs.remark }}
        </p>

        <div class="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-3 xl:grid-cols-7">
          <div class="rounded-lg bg-(--bg-card) px-2.5 py-2">
            <p class="text-(--text-secondary)">
              {{
                mode === 'sales'
                  ? t('sales.orders.metricPreordered', '预订')
                  : t('order.detail.orderedQty', '下单')
              }}
            </p>
            <p class="mt-1 font-semibold text-(--text-main)">{{ line.orderedQuantity }}</p>
          </div>
          <div class="rounded-lg bg-(--bg-card) px-2.5 py-2">
            <p class="text-(--text-secondary)">{{ t('order.detail.procuredQty', '已采') }}</p>
            <p class="mt-1 font-semibold text-(--text-main)">{{ line.procuredQuantity }}</p>
          </div>
          <div class="rounded-lg bg-(--bg-card) px-2.5 py-2">
            <p class="text-(--text-secondary)">{{ t('order.detail.receivedQty', '到货') }}</p>
            <p class="mt-1 font-semibold text-(--text-main)">{{ line.receivedQuantity }}</p>
          </div>
          <div class="rounded-lg bg-(--bg-card) px-2.5 py-2">
            <p class="text-(--text-secondary)">{{ t('order.detail.shippedQty', '出货') }}</p>
            <p class="mt-1 font-semibold text-(--text-main)">{{ line.shippedQuantity }}</p>
          </div>
          <div class="rounded-lg bg-(--bg-card) px-2.5 py-2">
            <p class="text-(--text-secondary)">{{ t('order.detail.cancelledQty', '取消') }}</p>
            <p class="mt-1 font-semibold text-(--text-main)">{{ line.cancelledQuantity }}</p>
          </div>
          <div class="rounded-lg bg-(--bg-card) px-2.5 py-2">
            <p class="text-(--text-secondary)">{{ t('order.detail.reservedQty', '已预留') }}</p>
            <p class="mt-1 font-semibold text-(--text-main)">{{ line.reservedQuantity || 0 }}</p>
          </div>
          <div class="rounded-lg bg-(--bg-card) px-2.5 py-2">
            <p class="text-(--text-secondary)">{{ t('order.detail.returnedQty', '已退回') }}</p>
            <p class="mt-1 font-semibold text-(--text-main)">{{ line.returnedQuantity || 0 }}</p>
          </div>
        </div>

        <OrderLineCommandPanel
          v-if="mode === 'admin' && canManage"
          :line="line"
          :order-status="orderStatus"
          :delivery-status="deliveryStatus"
          :loading="lineCommandState.pending && lineCommandState.lineId === line.id"
          :error="lineCommandState.lineId === line.id ? lineCommandState.error : ''"
          @command="$emit('line-command', $event)"
        />
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import OrderLineProcurementState from './OrderLineProcurementState.vue';
import OrderLineCommandPanel from './OrderLineCommandPanel.vue';

const props = defineProps({
  lines: {
    type: Array,
    default: () => [],
  },
  mode: {
    type: String,
    default: 'sales',
  },
  orderStatus: {
    type: String,
    default: '',
  },
  deliveryStatus: {
    type: String,
    default: 'not_shipped',
  },
  lineCommandState: {
    type: Object,
    default: () => ({
      pending: false,
      lineId: null,
      action: '',
      error: '',
    }),
  },
  canManage: {
    type: Boolean,
    default: true,
  },
});

defineEmits(['line-command']);

const { t } = useI18n();

const normalizedLines = computed(() => (Array.isArray(props.lines) ? props.lines : []));
const totalOrderedQuantity = computed(() =>
  normalizedLines.value.reduce((sum, line) => sum + Number(line?.orderedQuantity || 0), 0)
);

const hasLineStockMeta = (line) =>
  (line?.stockSnapshot !== null && line?.stockSnapshot !== undefined) ||
  (line?.currentAvailableStock !== null && line?.currentAvailableStock !== undefined);
</script>
