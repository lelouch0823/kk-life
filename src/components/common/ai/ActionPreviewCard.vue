<template>
  <div class="border-primary/20 bg-primary/5 rounded-2xl border p-4 shadow-card">
    <div class="flex items-start justify-between gap-3">
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-2">
          <span class="bg-primary/12 text-primary rounded-full px-2.5 py-1 text-xs font-medium">{{
            t('ai.actionPreview.step2Chip', 'Step 2 · 确认预览')
          }}</span>
          <span
            class="rounded-full bg-(--bg-card) px-2.5 py-1 text-xs font-medium text-(--text-secondary)"
            >{{ entityLabel }}</span
          >
        </div>
        <p class="mt-3 text-sm font-semibold text-(--text-main)">{{ titleText }}</p>
        <p class="mt-1 text-sm text-(--text-secondary)">{{ confirmHintText }}</p>
      </div>
      <div class="flex shrink-0 flex-wrap items-center justify-end gap-2">
        <AppButton
          size="sm"
          class="!rounded-xl"
          :text="confirmButtonText"
          @click="$emit('confirm')"
        />
        <AppButton
          size="sm"
          variant="white"
          class="!rounded-xl"
          :text="t('ai.actionPreview.cancelAction', '取消')"
          @click="$emit('cancel')"
        />
      </div>
    </div>

    <div class="mt-4 space-y-4">
      <section
        v-for="section in sections"
        :key="section.title"
        class="rounded-2xl bg-(--bg-card) p-3 shadow-sm"
      >
        <p class="text-xs font-semibold tracking-[0.08em] text-(--text-secondary) uppercase">
          {{ section.title }}
        </p>

        <div v-if="section.layout === 'grid'" class="mt-3 grid gap-2 sm:grid-cols-2">
          <div
            v-for="row in section.rows"
            :key="row.label"
            class="rounded-xl bg-(--bg-muted) px-3 py-2"
          >
            <p class="text-xs text-(--text-secondary)">{{ row.label }}</p>
            <p class="mt-1 text-sm font-medium text-(--text-main)">{{ row.value }}</p>
          </div>
        </div>

        <div v-else class="mt-3 space-y-2">
          <div
            v-for="row in section.rows"
            :key="row.key || row.label"
            class="rounded-xl bg-(--bg-muted) px-3 py-2"
          >
            <div class="flex items-start justify-between gap-3">
              <div class="min-w-0">
                <p class="text-xs text-(--text-secondary)">{{ row.label }}</p>
                <p class="mt-1 text-sm leading-6 font-medium text-(--text-main)">{{ row.value }}</p>
              </div>
              <div v-if="row.meta" class="shrink-0 text-right">
                <p class="text-xs text-(--text-secondary)">
                  {{ t('ai.actionPreview.unitPrice', '单价') }}
                </p>
                <p class="mt-1 text-sm font-medium text-(--text-main)">{{ row.meta }}</p>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppButton from '@/components/ui/AppButton.vue';
import { formatSummaryValue } from '@/utils/event-display';

const { t } = useI18n();

defineEmits(['confirm', 'cancel']);

const props = defineProps({
  action: {
    type: Object,
    default: () => ({}),
  },
});

const titleText = computed(
  () => props.action?.title || t('ai.actionPreview.createPreview', '创建预览')
);
const entityType = computed(() => String(props.action?.entityType || '').trim());
const isNonCreateAction = computed(
  () =>
    entityType.value.includes('transition') ||
    entityType.value === 'customer_communication' ||
    entityType.value === 'store_transfer'
);
const confirmHintText = computed(() =>
  isNonCreateAction.value
    ? t('ai.actionPreview.confirmExecuteHint', '请核对以下变更信息，确认后才会正式执行。')
    : t('ai.actionPreview.confirmHint', '请确认以下信息后再创建。')
);
const confirmButtonText = computed(() =>
  isNonCreateAction.value
    ? t('ai.actionPreview.confirmExecute', '确认执行')
    : t('ai.actionPreview.confirmCreate', '确认创建')
);
const summary = computed(() => props.action?.summary || {});
const ENTITY_LABELS = computed(() => ({
  order: t('ai.actionPreview.entity.order', '订单'),
  purchase_order: t('ai.actionPreview.entity.purchaseOrder', '采购单'),
  product: t('ai.actionPreview.entity.product', '商品'),
  customer: t('ai.actionPreview.entity.customer', '客户'),
  salesperson: t('ai.actionPreview.entity.salesperson', '销售员'),
  customer_communication: t('ai.actionPreview.entity.customerCommunication', '客户沟通记录'),
  order_transition: t('ai.actionPreview.entity.orderTransition', '订单状态流转'),
  purchase_order_transition: t('ai.actionPreview.entity.purchaseOrderTransition', '采购单状态流转'),
  store_transfer: t('ai.actionPreview.entity.storeTransfer', '门店调拨单'),
  store_transfer_transition: t('ai.actionPreview.entity.storeTransferTransition', '门店调拨流转'),
}));
const entityLabel = computed(
  () => ENTITY_LABELS.value[entityType.value] || t('ai.actionPreview.entity.record', '记录')
);

function toText(value) {
  return formatSummaryValue(value);
}

function buildGridSection(title, entries) {
  const rows = entries
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([label, value]) => ({ label, value: toText(value) }));
  return rows.length > 0 ? { title, layout: 'grid', rows } : null;
}

function resolvePurchaseItemLabel(item) {
  return toText(
    item.variant_query ||
      item.product_name ||
      item.variant_name ||
      t('ai.actionPreview.selectedProduct', '已选择商品')
  );
}

function buildItemsSection(items = []) {
  if (!Array.isArray(items) || items.length === 0) return null;
  return {
    title: t('ai.actionPreview.purchaseDetails', '采购明细'),
    layout: 'list',
    rows: items
      .map((item, index) => ({
        key: `${item.product_id || item.variant_id || item.variant_query || 'item'}-${index}`,
        label: t('ai.actionPreview.detailN', '明细 {n}', { n: index + 1 }),
        value: resolvePurchaseItemLabel(item),
        meta:
          item.unit_cost !== undefined && item.unit_cost !== null ? toText(item.unit_cost) : null,
      }))
      .map((row, index) => ({
        ...row,
        value: `${row.value}${items[index]?.quantity ? ` · ${t('ai.actionPreview.quantity', '数量')} ${items[index].quantity}` : ''}`,
      })),
  };
}

const sections = computed(() => {
  if (entityType.value === 'order_transition') {
    return [
      buildGridSection(t('ai.actionPreview.coreInfo', '核心信息'), [
        [t('ai.actionPreview.orderNo', '订单号'), summary.value.orderNo],
        [t('ai.actionPreview.currentStatus', '当前状态'), summary.value.currentStatus],
        [t('ai.actionPreview.targetStatus', '目标状态'), summary.value.targetStatus],
        [t('ai.actionPreview.remark', '备注'), summary.value.note],
      ]),
      buildGridSection(t('ai.actionPreview.specAndQty', '规格与数量'), [
        [t('ai.actionPreview.inventoryImpact', '库存/预留影响'), summary.value.inventoryImpact],
      ]),
    ].filter(Boolean);
  }

  if (entityType.value === 'purchase_order_transition') {
    return [
      buildGridSection(t('ai.actionPreview.coreInfo', '核心信息'), [
        [t('ai.actionPreview.poNo', '采购单号'), summary.value.poNo],
        [t('ai.actionPreview.currentStatus', '当前状态'), summary.value.currentStatus],
        [t('ai.actionPreview.targetStatus', '目标状态'), summary.value.targetStatus],
        [t('ai.actionPreview.status', '状态'), summary.value.statusFlow],
      ]),
    ].filter(Boolean);
  }

  if (entityType.value === 'store_transfer') {
    return [
      buildGridSection(t('ai.actionPreview.coreInfo', '核心信息'), [
        [t('ai.actionPreview.fromStore', '调出仓'), summary.value.fromStoreName],
        [t('ai.actionPreview.toStore', '调入仓'), summary.value.toStoreName],
        [
          t('ai.actionPreview.variantSkuLabel', '变体/SKU'),
          summary.value.variantSku || summary.value.variantLabel,
        ],
        [t('ai.actionPreview.quantity', '数量'), summary.value.quantity],
        [t('ai.actionPreview.remark', '备注'), summary.value.note],
      ]),
    ].filter(Boolean);
  }

  if (entityType.value === 'store_transfer_transition') {
    return [
      buildGridSection(t('ai.actionPreview.coreInfo', '核心信息'), [
        [t('ai.actionPreview.transferNo', '调拨单号'), summary.value.transferNo],
        [
          t('ai.actionPreview.transferRoute', '调出仓 → 调入仓'),
          summary.value.routeLabel ||
            `${summary.value.fromStoreName || '-'} → ${summary.value.toStoreName || '-'}`,
        ],
        [
          t('ai.actionPreview.variantSkuLabel', '变体/SKU'),
          summary.value.variantLabel || summary.value.variantSku,
        ],
        [t('ai.actionPreview.quantity', '数量'), summary.value.quantity],
      ]),
      buildGridSection(t('ai.actionPreview.transferChange', '流转与库存影响'), [
        [
          t('ai.actionPreview.transferActionLabel', '执行操作'),
          summary.value.actionLabel || summary.value.action,
        ],
        [t('ai.actionPreview.statusFlowLabel', '状态流转'), summary.value.statusFlow],
        [t('ai.actionPreview.inventoryImpact', '库存影响说明'), summary.value.inventoryImpact],
        [t('ai.actionPreview.cancelReasonLabel', '取消原因'), summary.value.cancelReason],
      ]),
    ].filter(Boolean);
  }

  if (entityType.value === 'customer_communication') {
    return [
      buildGridSection(t('ai.actionPreview.coreInfo', '核心信息'), [
        [t('ai.actionPreview.customerNameLabel', '客户'), summary.value.customerName],
        [t('ai.actionPreview.commType', '沟通方式'), summary.value.type],
        [t('ai.actionPreview.storeLabel', '归属门店'), summary.value.storeId],
        [t('ai.actionPreview.commContent', '沟通内容'), summary.value.content],
      ]),
    ].filter(Boolean);
  }

  if (entityType.value === 'order') {
    return [
      buildGridSection(t('ai.actionPreview.coreInfo', '核心信息'), [
        [t('ai.actionPreview.product', '商品'), summary.value.productName],
        [t('ai.actionPreview.salesperson', '销售员'), summary.value.salespersonId],
      ]),
      buildGridSection(t('ai.actionPreview.specAndQty', '规格与数量'), [
        [t('ai.actionPreview.quantity', '数量'), summary.value.quantity],
        [t('ai.actionPreview.color', '颜色'), summary.value.color],
        [t('ai.actionPreview.size', '尺码'), summary.value.size],
        [t('ai.actionPreview.material', '材质'), summary.value.material],
      ]),
      buildGridSection(t('ai.actionPreview.supplementary', '补充说明'), [
        [t('ai.actionPreview.remark', '备注'), summary.value.remark],
        [t('ai.actionPreview.deadline', '交期'), summary.value.deadline],
        [t('ai.actionPreview.status', '状态'), summary.value.status],
      ]),
    ].filter(Boolean);
  }

  if (entityType.value === 'purchase_order') {
    return [
      buildGridSection(t('ai.actionPreview.createMethod', '创建方式'), [
        [t('ai.actionPreview.mode', '模式'), summary.value.mode],
        [t('ai.actionPreview.remark', '备注'), summary.value.remark],
        [t('ai.actionPreview.currency', '币种'), summary.value.currency],
      ]),
      buildItemsSection(summary.value.items),
      buildGridSection(t('ai.actionPreview.feeInfo', '费用信息'), [
        [t('ai.actionPreview.allocationMethod', '分摊方式'), summary.value.allocation_method],
        [
          t('ai.actionPreview.estimatedShipping', '预计运费'),
          summary.value.estimated_shipping_cost,
        ],
        [t('ai.actionPreview.estimatedTariff', '预计关税'), summary.value.estimated_tariff_cost],
      ]),
    ].filter(Boolean);
  }

  if (entityType.value === 'product') {
    return [
      buildGridSection(t('ai.actionPreview.basicInfo', '基础信息'), [
        [t('ai.actionPreview.productName', '商品名称'), summary.value.name],
        ['SPU', summary.value.spu],
        [t('ai.actionPreview.brand', '品牌'), summary.value.brand],
        [t('ai.actionPreview.category', '分类'), summary.value.category],
        [t('ai.actionPreview.currency', '币种'), summary.value.currency],
      ]),
      buildGridSection(t('ai.actionPreview.specStructure', '规格结构'), [
        [
          t('ai.actionPreview.specDimensions', '规格维度'),
          Array.isArray(summary.value.dimensions)
            ? t('ai.actionPreview.nDimensions', '{n} 个维度', {
                n: summary.value.dimensions.length,
              })
            : t('ai.actionPreview.nDimensions', '{n} 个维度', { n: 0 }),
        ],
        [
          t('ai.actionPreview.variantCount', '变体数量'),
          Array.isArray(summary.value.variants) ? summary.value.variants.length : 0,
        ],
      ]),
      Array.isArray(summary.value.variants) && summary.value.variants.length > 0
        ? {
            title: t('ai.actionPreview.variantSamples', '变体样本'),
            layout: 'list',
            rows: summary.value.variants.slice(0, 3).map((variant, index) => ({
              key: `variant-${index}`,
              label: t('ai.actionPreview.variantN', '变体 {n}', { n: index + 1 }),
              value:
                Object.entries(variant.options_values || {})
                  .map(([, item]) => item)
                  .filter(Boolean)
                  .join(' / ') || t('ai.actionPreview.unnamedVariant', '未命名变体'),
              meta: variant.price !== undefined ? toText(variant.price) : null,
            })),
          }
        : null,
    ].filter(Boolean);
  }

  return [
    buildGridSection(
      t('ai.actionPreview.previewInfo', '预览信息'),
      Object.entries(summary.value).map(([key, value]) => [key, value])
    ),
  ].filter(Boolean);
});
</script>
