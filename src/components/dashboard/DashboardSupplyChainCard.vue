<template>
  <SurfaceSection class="flex h-full flex-col" body-class="flex flex-1 flex-col justify-between gap-4">
    <template #header>
      <div class="flex flex-wrap items-center gap-2">
        <AppIcon name="archive-box" class="size-4 shrink-0 text-primary" />
        <h3 class="text-sm font-semibold text-(--text-main)">
          {{ t('dashboard.supplyChainTitle', '采购流转与库存水位') }}
        </h3>
        <StatusBadge :variant="alertTotal > 0 ? 'warning' : 'success'">
          {{
            alertTotal > 0
              ? t('dashboard.alertSkuBadge', '{count} 项预警', { count: alertTotal })
              : t('dashboard.inventoryHealthy', '水位健康')
          }}
        </StatusBadge>
      </div>
    </template>

    <template #actions>
      <AppButton
        variant="ghost"
        size="sm"
        :text="t('dashboard.openPurchaseOrders', '采购单')"
        @click="$emit('navigate', '/admin/purchase-orders')"
      />
      <AppButton
        variant="ghost"
        size="sm"
        :text="t('dashboard.openInventoryDashboard', '库存看板')"
        @click="$emit('navigate', '/admin/inventory-dashboard')"
      >
        <template #icon-right>
          <AppIcon name="arrow-right" class="size-3.5" />
        </template>
      </AppButton>
    </template>

    <!-- 采购单 4 阶段流转管道 -->
    <div>
      <div class="mb-2 flex items-center justify-between text-xs">
        <span class="font-medium text-(--text-secondary)">
          {{ t('dashboard.poPipelineTitle', '采购单活跃管道') }}
        </span>
        <span class="font-mono text-(--text-muted) tabular-nums">
          {{ t('dashboard.activePoCountLabel', '{count} 笔进行中', { count: activePoTotal }) }}
        </span>
      </div>

      <div class="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div
          v-for="stage in stages"
          :key="stage.key"
          role="button"
          tabindex="0"
          class="cursor-pointer rounded-xl border border-(--border-color) bg-(--bg-secondary) p-3 transition-colors hover:border-(--border-hover) hover:bg-(--bg-hover) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
          @click="$emit('navigate', '/admin/purchase-orders')"
          @keydown.enter.prevent="$emit('navigate', '/admin/purchase-orders')"
          @keydown.space.prevent="$emit('navigate', '/admin/purchase-orders')"
        >
          <div class="truncate text-xs text-(--text-muted)">{{ stage.label }}</div>
          <div
            class="mt-1 font-mono text-xl font-bold tabular-nums"
            :class="stage.count > 0 ? stage.valueClass : 'text-(--text-muted)'"
          >
            {{ stage.count }}
          </div>
          <div class="mt-0.5 truncate text-xs text-(--text-muted)">{{ stage.desc }}</div>
        </div>
      </div>
    </div>

    <!-- 库存水位健康条（全健康无采购时紧凑呈现） -->
    <div
      v-if="alertTotal === 0 && activePoTotal === 0"
      class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-(--border-success) bg-(--color-success-bg)/35 p-3.5"
    >
      <div class="flex min-w-0 items-center gap-2.5 text-xs">
        <AppIcon name="check-circle" class="size-4 shrink-0 text-(--color-success-text)" />
        <div class="min-w-0">
          <span class="font-semibold text-(--text-main)">
            {{
              t('dashboard.allSkusHealthy', '全部 {count} 个活跃 SKU 库存充足', {
                count: totalSkus,
              })
            }}
          </span>
          <span class="ml-1.5 text-(--text-secondary)">
            · {{ t('dashboard.noSupplyBacklog', '暂无缺货与采购积压') }}
          </span>
        </div>
      </div>
      <AppButton
        variant="secondary"
        size="sm"
        :text="t('dashboard.createPurchaseOrder', '创建采购单')"
        @click="$emit('navigate', '/admin/purchase-orders')"
      />
    </div>

    <div
      v-else
      class="space-y-2.5 rounded-xl border border-(--border-color) bg-(--bg-secondary) p-3.5"
    >
      <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span class="font-medium text-(--text-main)">
          {{ t('dashboard.skuHealthRate', '活跃 SKU 库存健康率 ({count} SKU)', { count: totalSkus }) }}
        </span>
        <div class="flex flex-wrap items-center gap-1.5 font-mono tabular-nums">
          <StatusBadge variant="danger">
            {{ t('dashboard.zeroStockShort', '缺货') }} {{ zeroStockCount }}
          </StatusBadge>
          <StatusBadge variant="warning">
            {{ t('dashboard.lowStockShort', '低库存') }} {{ lowStockCount }}
          </StatusBadge>
          <span v-if="inventoryValueText" class="text-(--text-muted)">
            {{ t('dashboard.inventoryValueShort', '货值') }} {{ inventoryValueText }}
          </span>
        </div>
      </div>

      <div class="flex h-2 w-full gap-0.5 overflow-hidden rounded-full bg-(--bg-muted)">
        <div
          v-if="healthyPct > 0"
          class="h-full bg-success transition-all duration-300"
          :style="{ width: `${healthyPct}%` }"
        />
        <div
          v-if="lowStockCount > 0"
          class="h-full bg-warning transition-all duration-300"
          :style="{ width: `${lowPct}%` }"
        />
        <div
          v-if="zeroStockCount > 0"
          class="h-full bg-danger transition-all duration-300"
          :style="{ width: `${zeroPct}%` }"
        />
      </div>
    </div>
  </SurfaceSection>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import SurfaceSection from '@/design-system/composed/SurfaceSection.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import { formatCurrencyCompact } from '@/utils/formatters';

const props = defineProps({
  inventorySummary: { type: Object, default: null },
  procurementStats: { type: Object, default: null },
});

defineEmits(['navigate']);

const { t } = useI18n();

const totalSkus = computed(() => Number(props.inventorySummary?.totalSkus || 0));
const zeroStockCount = computed(() => Number(props.inventorySummary?.zeroStockCount || 0));
const lowStockCount = computed(() => Number(props.inventorySummary?.lowStockCount || 0));
const alertTotal = computed(() => zeroStockCount.value + lowStockCount.value);

const inventoryValueText = computed(() => {
  const val = props.inventorySummary?.totalInventoryValue;
  if (val == null || !Number.isFinite(Number(val))) return '';
  return formatCurrencyCompact(Number(val));
});

const healthyCount = computed(() => Math.max(0, totalSkus.value - alertTotal.value));
const healthyPct = computed(() =>
  totalSkus.value > 0 ? Math.round((healthyCount.value / totalSkus.value) * 100) : 100
);
const lowPct = computed(() =>
  totalSkus.value > 0 && lowStockCount.value > 0
    ? Math.max(4, Math.round((lowStockCount.value / totalSkus.value) * 100))
    : 0
);
const zeroPct = computed(() =>
  totalSkus.value > 0 && zeroStockCount.value > 0
    ? Math.max(4, Math.round((zeroStockCount.value / totalSkus.value) * 100))
    : 0
);

const stages = computed(() => {
  const stats = props.procurementStats || {};
  return [
    {
      key: 'draft',
      label: t('dashboard.poStageDraft', '待下单草稿'),
      desc: t('dashboard.poStageDraftDesc', '选品确认中'),
      count: Number(stats.draftCount || 0),
      valueClass: 'text-(--text-main)',
    },
    {
      key: 'ordered',
      label: t('dashboard.poStageOrdered', '已向海外下单'),
      desc: t('dashboard.poStageOrderedDesc', '供应商排产'),
      count: Number(stats.orderedCount || 0),
      valueClass: 'text-(--color-info-text)',
    },
    {
      key: 'shipping',
      label: t('dashboard.poStageShipping', '国际在途'),
      desc: t('dashboard.poStageShippingDesc', '物流干线'),
      count: Number(stats.shippingCount || 0),
      valueClass: 'text-primary',
    },
    {
      key: 'arrived',
      label: t('dashboard.poStageArrived', '已到货待结'),
      desc: t('dashboard.poStageArrivedDesc', '待分摊入账'),
      count: Number(stats.arrivedCount || 0),
      valueClass: 'text-(--color-warning-text)',
    },
  ];
});

const activePoTotal = computed(() => stages.value.reduce((sum, s) => sum + s.count, 0));
</script>
