<template>
  <!-- 全部待办清零时：紧凑健康横幅 + 快捷工作台（与左侧趋势卡自然等高，消除死白） -->
  <div v-if="!loading && totalTodos === 0" class="flex h-full flex-col gap-4">
    <section
      class="flex items-center justify-between gap-3 rounded-2xl border border-(--border-success) bg-(--color-success-bg)/45 p-4 shadow-card"
    >
      <div class="flex min-w-0 items-center gap-3">
        <div
          class="flex size-9 shrink-0 items-center justify-center rounded-xl bg-(--color-success-bg) text-(--color-success-text)"
        >
          <AppIcon name="check-circle" class="size-5" />
        </div>
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <h3 class="text-sm font-semibold text-(--text-main)">
              {{ t('dashboard.allTodosCleared', '全链路待办清零') }}
            </h3>
            <StatusBadge variant="success">
              {{ t('dashboard.statusHealthy', '健康') }}
            </StatusBadge>
          </div>
          <p class="mt-0.5 truncate text-xs text-(--text-secondary) tabular-nums">
            {{
              t('dashboard.inProgressPipelineSummary', '{prod} 笔生产中 · {ship} 笔在途', {
                prod: inProductionCount,
                ship: shippingCount,
              })
            }}
          </p>
        </div>
      </div>
      <AppButton
        v-if="canManageOrders"
        variant="secondary"
        size="sm"
        :text="t('dashboard.viewAllOrders', '全部预订单')"
        @click="$emit('navigate', { name: 'Orders', query: { status: 'pending' } })"
      />
    </section>

    <SurfaceSection class="flex flex-1 flex-col" body-class="flex flex-1 flex-col justify-between">
      <template #header>
        <div class="flex items-center justify-between gap-2">
          <h3 class="text-sm font-semibold text-(--text-main)">
            {{ t('dashboard.quickWorkbench', '快捷工作台') }}
          </h3>
          <span class="text-xs text-(--text-muted)">
            {{ t('dashboard.quickActionsHint', '高频入口') }}
          </span>
        </div>
      </template>

      <div class="grid grid-cols-2 gap-2.5">
        <div
          v-for="item in quickWorkbenchActions"
          :key="item.key"
          role="button"
          tabindex="0"
          class="group flex cursor-pointer flex-col justify-between gap-1.5 rounded-xl border border-(--border-color) bg-(--bg-secondary) p-3 text-left transition-colors hover:border-(--border-hover) hover:bg-(--bg-hover) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
          @click="handleQuickAction(item)"
          @keydown.enter.prevent="handleQuickAction(item)"
          @keydown.space.prevent="handleQuickAction(item)"
        >
          <div class="flex items-center justify-between gap-1">
            <span class="truncate text-xs font-semibold text-(--text-main)">{{ item.title }}</span>
            <AppIcon
              name="arrow-right"
              class="size-3.5 shrink-0 text-primary transition-transform group-hover:translate-x-0.5"
            />
          </div>
          <span class="truncate text-xs text-(--text-muted)">{{ item.desc }}</span>
        </div>
      </div>

      <div
        class="mt-3 flex items-center justify-between gap-2 border-t border-(--border-subtle) pt-3 text-xs text-(--text-muted)"
      >
        <span>{{ t('dashboard.liveStatus', '实时监测') }}</span>
        <AppButton
          v-if="canManageOrders"
          variant="link"
          size="sm"
          :text="t('dashboard.viewAllPending', '查看全部')"
          @click="$emit('navigate', { name: 'Orders', query: { status: 'pending' } })"
        />
      </div>
    </SurfaceSection>
  </div>

  <!-- 存在任意待办时：统一待办工作中心 -->
  <SurfaceSection v-else class="flex h-full flex-col" body-class="flex flex-1 flex-col p-0">
    <template #header>
      <div class="flex w-full flex-col gap-2.5">
        <div class="flex items-center justify-between gap-2">
          <div class="flex min-w-0 items-center gap-2">
            <h3 class="truncate text-sm font-semibold text-(--text-main)">
              {{
                visibleTabs.length > 1
                  ? t('dashboard.actionCenterTitle', '待办工作中心')
                  : t('dashboard.pendingPreOrders', '待审预订单')
              }}
            </h3>
            <StatusBadge v-if="pendingCount > 0 && visibleTabs.length === 1" variant="danger" dot>
              {{ t('dashboard.actionNeeded', '需要处理') }}
            </StatusBadge>
          </div>
          <StatusBadge v-if="totalTodos > 0" :variant="pendingCount > 0 ? 'danger' : 'primary'">
            {{ totalTodos }}
          </StatusBadge>
        </div>

        <SegmentedControl
          v-if="visibleTabs.length > 1"
          v-model="activeTab"
          :options="tabOptions"
          :aria-label="t('dashboard.actionCenterTitle', '待办工作中心')"
          size="sm"
          block
          @update:model-value="userPickedTab = true"
        />
      </div>
    </template>

    <div v-if="loading" class="flex-1 space-y-3 p-4">
      <Skeleton v-for="i in 4" :key="`sk-action-${i}`" template="list-card" />
    </div>

    <!-- Tab 1: 待审预订单 -->
    <template v-else-if="resolvedTab === 'pending'">
      <div v-if="visiblePendingOrders.length > 0" class="flex-1 divide-y divide-(--border-color)">
        <div
          v-for="order in visiblePendingOrders"
          :key="order.id"
          :role="canManageOrders ? 'button' : undefined"
          :tabindex="canManageOrders ? 0 : undefined"
          class="group flex items-center justify-between gap-3 border-l-2 border-transparent px-4 py-3 transition-all duration-150"
          :class="
            canManageOrders
              ? 'cursor-pointer hover:border-warning/60 hover:bg-(--bg-hover) focus-visible:bg-(--bg-hover) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30'
              : ''
          "
          @click="canManageOrders && $emit('view-order', order)"
          @keydown.enter.prevent="canManageOrders && $emit('view-order', order)"
          @keydown.space.prevent="canManageOrders && $emit('view-order', order)"
        >
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5">
              <span class="font-mono text-xs font-semibold text-primary">
                {{ order.orderNo }}
              </span>
              <span
                v-if="order.salespersonName"
                class="truncate rounded bg-(--bg-muted) px-1.5 py-0.5 text-xs text-(--text-secondary)"
              >
                {{ order.salespersonName }}
              </span>
            </div>
            <div class="mt-0.5 truncate text-xs font-medium text-(--text-main)">
              {{ order.summaryName || order.name }}
            </div>
            <div v-if="order.storeName" class="mt-0.5 truncate text-xs text-(--text-muted)">
              {{ order.storeName }}
            </div>
          </div>

          <div class="flex shrink-0 flex-col items-end gap-1">
            <span class="text-xs text-(--text-muted)">
              {{ formatRelativeTime(order.createdAt, t) }}
            </span>
            <span
              v-if="canManageOrders"
              class="text-xs font-medium text-primary opacity-85 group-hover:opacity-100"
            >
              {{ t('dashboard.reviewAction', '审核') }} →
            </span>
          </div>
        </div>
      </div>

      <div v-else class="flex flex-1 flex-col items-center justify-center p-6 text-center">
        <div
          class="mb-2.5 flex size-10 items-center justify-center rounded-xl bg-(--color-success-bg) text-(--color-success-text)"
        >
          <AppIcon name="check-circle" class="size-5" />
        </div>
        <p class="text-xs font-semibold text-(--text-main)">
          {{ t('dashboard.noPendingOrders', '暂无待处理订单') }}
        </p>
        <p class="mt-1 text-xs text-(--text-muted)">
          {{ t('dashboard.switchOtherTodoHint', '可切换其他标签查看库存预警或采购跟进') }}
        </p>
      </div>

      <div
        v-if="canManageOrders"
        class="flex items-center justify-between gap-2 border-t border-(--border-color) bg-(--bg-secondary)/55 px-4 py-2.5 text-xs"
      >
        <span class="truncate text-(--text-muted)">
          {{
            hiddenPendingCount > 0
              ? t('dashboard.morePendingCount', '另有 {count} 笔待审预订单', {
                  count: hiddenPendingCount,
                })
              : t('dashboard.awaitingAction', '等待处理')
          }}
        </span>
        <AppButton
          variant="ghost"
          size="sm"
          :text="t('dashboard.viewAllPending', '查看全部')"
          @click="$emit('navigate', { name: 'Orders', query: { status: 'pending' } })"
        >
          <template #icon-right>
            <AppIcon name="arrow-right" class="size-3.5" />
          </template>
        </AppButton>
      </div>
    </template>

    <!-- Tab 2: 库存预警 -->
    <template v-else-if="resolvedTab === 'inventory'">
      <div v-if="visibleInventoryAlerts.length > 0" class="flex-1 divide-y divide-(--border-color)">
        <div
          v-for="item in visibleInventoryAlerts"
          :key="item.variantId || item.sku"
          class="flex items-center justify-between gap-2.5 px-4 py-2.5 transition-colors hover:bg-(--bg-hover)"
        >
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5">
              <StatusBadge :variant="item.level === 'zero' ? 'danger' : 'warning'">
                {{
                  item.level === 'zero'
                    ? t('dashboard.zeroStockShort', '缺货')
                    : t('dashboard.lowStockShort', '低库存')
                }}
              </StatusBadge>
              <span class="truncate text-xs font-medium text-(--text-main)">
                {{ item.productName }}
              </span>
            </div>
            <div class="mt-1 flex items-center gap-1.5 truncate text-xs text-(--text-muted)">
              <span v-if="item.sku" class="font-mono">{{ item.sku }}</span>
              <span v-if="item.sku">·</span>
              <span class="tabular-nums">
                {{ t('dashboard.availableShort', '可用') }}
                <strong class="font-mono text-(--text-main)">{{ item.available }}</strong>
                / {{ item.alertThreshold }}
              </span>
            </div>
          </div>

          <AppButton
            variant="secondary"
            size="sm"
            :text="t('dashboard.goRestock', '去采购')"
            @click="$emit('navigate', '/admin/purchase-orders')"
          />
        </div>
      </div>

      <div v-else class="flex flex-1 flex-col items-center justify-center p-6 text-center">
        <div
          class="mb-2.5 flex size-10 items-center justify-center rounded-xl bg-(--color-success-bg) text-(--color-success-text)"
        >
          <AppIcon name="check-circle" class="size-5" />
        </div>
        <p class="text-xs font-semibold text-(--text-main)">
          {{ t('dashboard.inventoryHealthy', '库存水位健康') }}
        </p>
      </div>

      <div
        class="flex items-center justify-between gap-2 border-t border-(--border-color) bg-(--bg-secondary)/55 px-4 py-2.5 text-xs"
      >
        <span class="truncate text-(--text-muted)">
          {{
            hiddenInventoryCount > 0
              ? t('dashboard.moreAlertsCount', '另有 {count} 项库存预警', {
                  count: hiddenInventoryCount,
                })
              : t('dashboard.inventoryRealtimeHint', '实时库存阈值预警')
          }}
        </span>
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
      </div>
    </template>

    <!-- Tab 3: 采购跟进 -->
    <template v-else>
      <div v-if="visiblePurchaseOrders.length > 0" class="flex-1 divide-y divide-(--border-color)">
        <div
          v-for="po in visiblePurchaseOrders"
          :key="po.id"
          role="button"
          tabindex="0"
          class="flex cursor-pointer items-center justify-between gap-2.5 px-4 py-2.5 transition-colors hover:bg-(--bg-hover) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
          @click="$emit('navigate', '/admin/purchase-orders')"
          @keydown.enter.prevent="$emit('navigate', '/admin/purchase-orders')"
          @keydown.space.prevent="$emit('navigate', '/admin/purchase-orders')"
        >
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5">
              <span class="font-mono text-xs font-semibold text-primary">{{ po.poNo }}</span>
              <StatusBadge :variant="getPurchaseStatusVariant(po.status)">
                {{ getPurchaseStatusLabel(po.status) }}
              </StatusBadge>
            </div>
            <div v-if="po.remark" class="mt-0.5 truncate text-xs text-(--text-main)">
              {{ po.remark }}
            </div>
            <div class="mt-0.5 text-xs text-(--text-muted) tabular-nums">
              {{
                t('dashboard.poLinkedSummary', '关联 {orders} 笔预定 · 共 {qty} 件', {
                  orders: po.linkedOrderCount,
                  qty: po.orderedQty,
                })
              }}
            </div>
          </div>
          <span class="shrink-0 text-xs text-(--text-muted)">
            {{ formatRelativeTime(po.updatedAt || po.createdAt, t) }}
          </span>
        </div>
      </div>

      <div v-else class="flex flex-1 flex-col items-center justify-center p-6 text-center">
        <div
          class="mb-2.5 flex size-10 items-center justify-center rounded-xl bg-(--bg-muted) text-(--text-muted)"
        >
          <AppIcon name="shopping-cart" class="size-5" />
        </div>
        <p class="text-xs font-semibold text-(--text-main)">
          {{ t('dashboard.noActivePurchaseOrders', '暂无进行中的采购单') }}
        </p>
      </div>

      <div
        class="flex items-center justify-between gap-2 border-t border-(--border-color) bg-(--bg-secondary)/55 px-4 py-2.5 text-xs"
      >
        <span class="truncate text-(--text-muted)">
          {{ t('dashboard.poSyncHint', '进行中采购单进度') }}
        </span>
        <AppButton
          variant="ghost"
          size="sm"
          :text="t('dashboard.openPurchaseOrders', '全部采购单')"
          @click="$emit('navigate', '/admin/purchase-orders')"
        >
          <template #icon-right>
            <AppIcon name="arrow-right" class="size-3.5" />
          </template>
        </AppButton>
      </div>
    </template>
  </SurfaceSection>
</template>

<script setup>
import { computed, ref, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import SurfaceSection from '@/design-system/composed/SurfaceSection.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import SegmentedControl from '@/components/ui/SegmentedControl.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import { formatRelativeTime } from '@/utils/formatters';

const props = defineProps({
  pendingOrders: { type: Array, default: () => [] },
  pendingCount: { type: Number, default: 0 },
  inventoryAlerts: { type: Array, default: () => [] },
  inventoryAlertCount: { type: Number, default: 0 },
  activePurchaseOrders: { type: Array, default: () => [] },
  activePurchaseCount: { type: Number, default: 0 },
  statusDistribution: { type: Array, default: () => [] },
  canManageOrders: { type: Boolean, default: true },
  canManageProducts: { type: Boolean, default: false },
  canManageSpaces: { type: Boolean, default: false },
  isStoreScoped: { type: Boolean, default: false },
  loading: { type: Boolean, default: false },
});

const emit = defineEmits(['view-order', 'navigate', 'open-share']);

const { t } = useI18n();
const activeTab = ref('pending');
const userPickedTab = ref(false);

const visibleTabs = computed(() => {
  const list = [
    {
      id: 'pending',
      label: t('dashboard.tabPending', '待审预定'),
      count: props.pendingCount,
    },
  ];
  if (!props.isStoreScoped && props.canManageProducts) {
    list.push(
      {
        id: 'inventory',
        label: t('dashboard.tabInventory', '库存预警'),
        count: props.inventoryAlertCount,
      },
      {
        id: 'purchase',
        label: t('dashboard.tabPurchase', '采购跟进'),
        count: props.activePurchaseCount,
      }
    );
  }
  return list;
});

const totalTodos = computed(() =>
  visibleTabs.value.reduce((sum, tab) => sum + Number(tab.count || 0), 0)
);

const tabOptions = computed(() =>
  visibleTabs.value.map((tab) => ({
    value: tab.id,
    label: `${tab.label} (${tab.count})`,
  }))
);

// 首次或数据变化且用户未手工指定标签时，自动聚焦首个非空待办标签，避免默认落入空箱
watch(
  visibleTabs,
  (tabs) => {
    const exists = tabs.some((tab) => tab.id === activeTab.value);
    if (!exists) {
      activeTab.value = tabs[0]?.id || 'pending';
      userPickedTab.value = false;
    }
    if (!userPickedTab.value) {
      const firstNonEmpty = tabs.find((tab) => tab.count > 0);
      if (firstNonEmpty) {
        activeTab.value = firstNonEmpty.id;
      }
    }
  },
  { immediate: true }
);

const resolvedTab = computed(() => activeTab.value);

const visiblePendingOrders = computed(() => props.pendingOrders.slice(0, 4));
const hiddenPendingCount = computed(() =>
  Math.max(0, props.pendingCount - visiblePendingOrders.value.length)
);

const visibleInventoryAlerts = computed(() => props.inventoryAlerts.slice(0, 4));
const hiddenInventoryCount = computed(() =>
  Math.max(0, props.inventoryAlertCount - visibleInventoryAlerts.value.length)
);

const visiblePurchaseOrders = computed(() => props.activePurchaseOrders.slice(0, 4));

const inProductionCount = computed(() => {
  const hit = props.statusDistribution.find((s) => s.status === 'production');
  return hit ? Number(hit.count || 0) : 0;
});

const shippingCount = computed(() => {
  const hit = props.statusDistribution.find((s) => s.status === 'shipping');
  return hit ? Number(hit.count || 0) : 0;
});

const quickWorkbenchActions = computed(() => {
  const actions = [];
  if (props.canManageOrders) {
    actions.push({
      key: 'orders',
      title: t('dashboard.quickNewPreOrder', '预订单管理'),
      desc: t('dashboard.quickNewPreOrderDesc', '录单与状态流转'),
      to: { name: 'Orders' },
    });
  }
  if (!props.isStoreScoped && props.canManageProducts) {
    actions.push(
      {
        key: 'purchase',
        title: t('dashboard.quickPurchase', '创建采购单'),
        desc: t('dashboard.quickPurchaseDesc', '供应商补货与集采'),
        to: '/admin/purchase-orders',
      },
      {
        key: 'inventory',
        title: t('dashboard.quickInventory', '库存预警看板'),
        desc: t('dashboard.quickInventoryDesc', '检查缺货与低库存'),
        to: '/admin/inventory-dashboard',
      }
    );
  }
  if (props.canManageOrders) {
    actions.push({
      key: 'receivables',
      title: t('dashboard.quickReceivables', '应收与对账'),
      desc: t('dashboard.quickReceivablesDesc', '核对账龄与回款'),
      to: '/admin/receivables',
    });
  }
  if (!props.isStoreScoped && props.canManageSpaces && actions.length < 4) {
    actions.push({
      key: 'share',
      title: t('dashboard.quickShare', '分享文件空间'),
      desc: t('dashboard.quickShareDesc', '生成客户外链画册'),
      action: 'open-share',
    });
  }
  return actions.slice(0, 4);
});

const handleQuickAction = (item) => {
  if (item.action === 'open-share') {
    emit('open-share');
    return;
  }
  if (item.to) {
    emit('navigate', item.to);
  }
};

const getPurchaseStatusVariant = (status) => {
  const map = {
    draft: 'neutral',
    ordered: 'info',
    shipping: 'primary',
    arrived: 'warning',
    completed: 'success',
    cancelled: 'danger',
  };
  return map[status] || 'neutral';
};

const getPurchaseStatusLabel = (status) => {
  const map = {
    draft: t('purchaseOrder.status.draft', '草稿'),
    ordered: t('purchaseOrder.status.ordered', '已下单'),
    shipping: t('purchaseOrder.status.shipping', '在途'),
    arrived: t('purchaseOrder.status.arrived', '已到货'),
    completed: t('purchaseOrder.status.completed', '已完成'),
    cancelled: t('purchaseOrder.status.cancelled', '已取消'),
  };
  return map[status] || status;
};
</script>
