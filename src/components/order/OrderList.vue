<template>
  <div ref="containerRef" class="order-list">
    <!-- 下拉刷新提示 -->
    <div
      v-if="isPulling"
      class="flex items-center justify-center py-4 text-sm text-(--text-secondary)"
    >
      <AppIcon name="spinner" class="mr-2 size-4 animate-spin" />
      {{ t('common.loading') }}
    </div>

    <AsyncStatePanel
      v-if="!loading && error"
      state="error"
      :description="error"
      @retry="$emit('refresh')"
    />

    <AsyncStatePanel
      v-else-if="!loading && !error && orders.length === 0"
      state="empty"
      :title="
        filtered
          ? t('sales.orders.filteredEmptyTitle', '当前筛选下暂无预订单')
          : t('order.portal.emptyOrders')
      "
      :description="
        filtered
          ? t('sales.catalog.emptyDesc', '可尝试调整筛选条件或清空关键词后重新查找')
          : t('order.portal.emptyHint')
      "
    >
      <template v-if="filtered" #actions>
        <div class="mt-2">
          <AppButton
            variant="surface"
            size="md"
            class="sales-spring-press !min-h-11 !rounded-lg px-4"
            data-testid="order-list-clear-filter"
            @click="$emit('clear-filter')"
          >
            {{ t('sales.orders.clearFilterShowAll', '清除筛选查看全部') }}
          </AppButton>
        </div>
      </template>
    </AsyncStatePanel>

    <!-- 列表容器：中小单量（<=50）采用零裁切自然高度流；大单量走动态行高虚拟窗口且绝不锁死卡片高度 -->
    <div
      v-else-if="orders.length > 0"
      class="virtual-scroll-container"
      :style="enableVirtualScroll ? { height: `${totalHeight}px`, position: 'relative' } : undefined"
    >
      <!-- 可见区域偏移容器 -->
      <div
        class="virtual-scroll-content space-y-3"
        :style="enableVirtualScroll ? { transform: `translateY(${offsetTop}px)` } : undefined"
      >
        <div
          v-for="order in visibleItems"
          :key="order.id"
          :ref="(el) => setOrderItemRef(order.id, el)"
          class="order-item sales-card-surface group flex cursor-pointer flex-col justify-between rounded-xl border border-(--border-color) bg-(--bg-card) p-3 focus-visible:ring-2 focus-visible:ring-(--color-primary)/30 focus:outline-none"
          role="button"
          tabindex="0"
          :aria-label="order.orderNo || order.name"
          @click="$emit('view', order)"
          @keydown.enter.prevent="$emit('view', order)"
          @keydown.space.prevent="$emit('view', order)"
        >
          <!-- 顶部独立状态行：单号与状态徽章分列两侧，彻底消除 390px 移动端徽章遮字 -->
          <div class="flex items-center justify-between gap-2 border-b border-(--border-subtle) pb-2">
            <div class="flex min-w-0 items-center gap-1.5">
              <span
                class="sales-editorial-mono truncate text-xs tracking-wide text-(--text-secondary)"
                :title="order.orderNo"
              >
                {{ order.orderNo }}
              </span>
              <!-- New Update Red Dot -->
              <div v-if="order.hasNewFeedback" class="relative flex size-2 shrink-0">
                <span
                  class="bg-danger absolute inline-flex size-full rounded-full opacity-75 motion-safe:animate-ping"
                />
                <span class="bg-danger relative inline-flex size-2 rounded-full" />
              </div>
            </div>

            <OrderListStatusStack
              class="shrink-0 !flex-row flex-wrap !items-center justify-end gap-1"
              :status="normalizeOrderStatusForDisplay(order.status)"
              :procurement-status="resolveSafeProgressStatus(order)"
              :delivery-status="resolveSafeDeliveryStatus(order)"
              mode="list"
            />
          </div>

          <!-- 主内容行：主图 + 商品标题/预订摘要/底栏信息 -->
          <div class="mt-2.5 flex min-h-0 flex-1 items-center gap-3">
            <!-- 主图 -->
            <div
              class="size-[74px] shrink-0 overflow-hidden rounded-lg p-1 ring-1 ring-(--border-color)/20 sm:size-20"
              style="background-color: var(--sales-photo-bg, var(--bg-muted))"
            >
              <AppImage
                v-if="order.mainImage"
                :src="order.mainImage"
                :alt="order.name || order.orderNo"
                :blurhash="order.mainImageBlurhash"
                fit="contain"
                class="order-list-image size-full transition-transform duration-300 group-hover:scale-[1.03]"
                rounded="none"
              />
              <div v-else class="flex size-full items-center justify-center">
                <AppIcon name="photo" class="size-7 text-(--text-muted) opacity-55" />
              </div>
            </div>

            <!-- 信息 -->
            <div class="flex min-w-0 flex-1 flex-col justify-between self-stretch py-0.5">
              <h4
                class="truncate text-sm leading-snug font-semibold text-(--text-main)"
                :title="order.productName || t('order.form.productName')"
              >
                {{ order.productName || t('order.form.productName') }}
              </h4>

              <!-- 多款/预订数量与实时现货摘要条 -->
              <div class="mt-1 flex min-w-0 items-center gap-1.5 overflow-hidden text-[11px]">
                <span
                  class="sales-editorial-mono inline-flex shrink-0 items-center rounded px-1.5 py-0.5 font-medium"
                  style="background-color: var(--sales-gold-soft); color: var(--sales-gold-deep)"
                >
                  {{ formatOrderPreorderBadge(order) }}
                </span>
                <span
                  v-if="formatOrderPreviewSubline(order)"
                  class="min-w-0 truncate text-(--text-secondary)"
                  :title="formatOrderPreviewSubline(order)"
                >
                  {{ formatOrderPreviewSubline(order) }}
                </span>
              </div>

              <div class="mt-1.5 flex items-center justify-between gap-2">
                <div
                  class="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-(--text-secondary)"
                >
                  <template v-if="hasCustomerName(order)">
                    <AppIcon name="user" class="size-3.5 shrink-0 opacity-70" />
                    <span class="min-w-0 truncate" :title="order.customer.name">
                      {{ order.customer.name }}
                    </span>
                    <span class="shrink-0 text-(--border-color)">|</span>
                  </template>
                  <span class="sales-editorial-mono shrink-0 text-[11px] text-(--text-muted)">
                    {{ formatRelativeTime(order.createdAt, t) }}
                  </span>
                </div>

                <!-- 箭头 -->
                <AppIcon
                  name="chevron-right"
                  class="size-4 shrink-0 text-(--text-muted) opacity-60 transition-transform group-hover:translate-x-0.5 group-hover:opacity-100"
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 加载状态 -->
    <div v-if="loading" class="space-y-3">
      <Skeleton v-for="i in 3" :key="i" template="list-card" />
    </div>

    <!-- 加载更多 -->
    <div
      v-if="loadingMore"
      class="flex items-center justify-center py-4 text-xs text-(--text-secondary)"
    >
      <AppIcon name="spinner" class="mr-2 size-4 animate-spin" />
      {{ t('common.loadingMore') }}
    </div>
  </div>
</template>

<script setup>
import {
  ref,
  reactive,
  computed,
  toRef,
  onMounted,
  onUnmounted,
  onActivated,
  onDeactivated,
} from 'vue';
import { useI18n } from '@/composables/useI18n';
import { formatRelativeTime } from '@/utils/formatters';
import { resolveOrderDeliveryStatus, resolveOrderProgressStatus } from '@/utils/order-display';
import { PROCUREMENT_STATUS_OPTIONS } from '@/utils/procurement-status';
import OrderListStatusStack from '@/components/order/OrderListStatusStack.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';

// 动态高度虚拟列表参数：<=50 单走原生自然高度流，>50 单走动态实测高度 + 容器顶部偏移补偿
const VIRTUAL_SCROLL_THRESHOLD = 50;
const ESTIMATED_ITEM_HEIGHT = 168; // 预估单卡高度（含 12px 间距）
const ITEM_GAP = 12;
const BUFFER_SIZE = 5; // 上下各多渲染 5 个项目

const props = defineProps({
  orders: { type: Array, default: () => [] },
  loading: Boolean,
  isPulling: Boolean,
  loadingMore: Boolean,
  error: { type: String, default: '' },
  filtered: { type: Boolean, default: false },
});

defineEmits(['refresh', 'view', 'clear-filter']);

const { t } = useI18n();

const hasCustomerName = (order) => Boolean(String(order?.customer?.name || '').trim());

const normalizeOrderStatusForDisplay = (status) => {
  const raw = String(status || '')
    .trim()
    .toLowerCase();
  if (raw === 'completed') return 'fulfilled';
  return raw || 'pending';
};

const VALID_DELIVERY_STATUSES = new Set([
  'not_shipped',
  'in_transit',
  'delivered',
  'partially_returned',
  'returned',
]);

const resolveSafeProgressStatus = (order) => {
  const raw = String(resolveOrderProgressStatus(order) || '')
    .trim()
    .toLowerCase();
  return PROCUREMENT_STATUS_OPTIONS.includes(raw) ? raw : 'none';
};

const resolveSafeDeliveryStatus = (order) => {
  const raw = String(resolveOrderDeliveryStatus(order) || '')
    .trim()
    .toLowerCase();
  return VALID_DELIVERY_STATUSES.has(raw) ? raw : 'not_shipped';
};

const formatOrderPreorderBadge = (order) => {
  const lineCount = Number(order?.lineCount || 1);
  const totalQty = Number(order?.totalQuantity || order?.quantity || 1);
  if (lineCount > 1) {
    return t('sales.orders.multiLineBadge', { count: lineCount, total: totalQty });
  }
  return t('sales.orders.singleQtyBadge', { total: totalQty });
};

const formatOrderPreviewSubline = (order) => {
  const previews = Array.isArray(order?.linePreviews) ? order.linePreviews : [];
  if (previews.length > 1) {
    const snippets = previews.slice(0, 2).map((line) => {
      const label = line.spec ? `${line.name}(${line.spec})` : line.name;
      return `${label} ×${line.quantity}`;
    });
    return snippets.join(' · ');
  }
  if (previews.length === 1) {
    const [first] = previews;
    const parts = [];
    if (first.spec) parts.push(first.spec);
    else if (first.sku) parts.push(first.sku);
    if (first.stockSnapshot !== null && first.stockSnapshot !== undefined) {
      parts.push(
        first.stockSnapshot > 0
          ? t('sales.orders.snapshotStockTag', { count: first.stockSnapshot })
          : t('sales.orders.zeroStockPreorderTag', '无现货预订')
      );
    } else if (
      first.currentAvailableStock !== null &&
      first.currentAvailableStock !== undefined
    ) {
      parts.push(
        first.currentAvailableStock > 0
          ? t('sales.preorder.currentStockCount', { count: first.currentAvailableStock })
          : t('sales.preorder.currentStockZero', '当前无现货（0 件）')
      );
    }
    return parts.join(' · ');
  }
  return order?.sku || '';
};

// 虚拟滚动状态与实测行高缓存
const containerRef = ref(null);
const scrollTop = ref(0);
const containerHeight = ref(800);
const measuredHeights = reactive({});
const observedElements = new Map();
let cardResizeObserver = null;

// 使用 toRef 确保响应式
const ordersRef = toRef(props, 'orders');
const enableVirtualScroll = computed(() => ordersRef.value.length > VIRTUAL_SCROLL_THRESHOLD);

const ensureCardResizeObserver = () => {
  if (cardResizeObserver || typeof ResizeObserver === 'undefined') return cardResizeObserver;
  cardResizeObserver = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const el = entry.target;
      const orderId = el?.dataset?.virtualOrderId;
      if (!orderId) continue;
      const boxHeight = Math.ceil(el.getBoundingClientRect().height);
      if (boxHeight > 0 && measuredHeights[orderId] !== boxHeight) {
        measuredHeights[orderId] = boxHeight;
      }
    }
  });
  return cardResizeObserver;
};

const setOrderItemRef = (orderId, el) => {
  if (!orderId) return;
  const prevEl = observedElements.get(orderId);
  if (prevEl && prevEl !== el) {
    cardResizeObserver?.unobserve(prevEl);
    observedElements.delete(orderId);
  }
  if (!el || !(el instanceof HTMLElement)) return;
  el.dataset.virtualOrderId = String(orderId);
  const measured = Math.ceil(el.getBoundingClientRect().height);
  if (measured > 0 && measuredHeights[orderId] !== measured) {
    measuredHeights[orderId] = measured;
  }
  if (enableVirtualScroll.value) {
    const observer = ensureCardResizeObserver();
    if (observer && prevEl !== el) {
      observer.observe(el);
      observedElements.set(orderId, el);
    }
  }
};

const layoutMetrics = computed(() => {
  const list = ordersRef.value;
  const count = list.length;
  const offsets = new Array(count + 1);
  offsets[0] = 0;
  for (let i = 0; i < count; i += 1) {
    const id = list[i]?.id;
    const cardHeight = (id && measuredHeights[id]) ? measuredHeights[id] + ITEM_GAP : ESTIMATED_ITEM_HEIGHT;
    offsets[i + 1] = offsets[i] + cardHeight;
  }
  const total = count > 0 ? Math.max(0, offsets[count] - ITEM_GAP) : 0;
  return { offsets, total };
});

const findIndexAtOffset = (offsets, targetOffset) => {
  let low = 0;
  let high = Math.max(0, offsets.length - 2);
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (offsets[mid] <= targetOffset) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low;
};

// 计算可见范围
const visibleRange = computed(() => {
  const total = ordersRef.value.length;
  if (total === 0) return { start: 0, end: 0 };
  if (!enableVirtualScroll.value) return { start: 0, end: total };

  const { offsets } = layoutMetrics.value;
  const firstVisible = findIndexAtOffset(offsets, scrollTop.value);
  const lastVisible = findIndexAtOffset(offsets, scrollTop.value + Math.max(containerHeight.value, 400));
  const startIdx = Math.max(0, firstVisible - BUFFER_SIZE);
  const endIdx = Math.min(total, lastVisible + 1 + BUFFER_SIZE);

  return { start: startIdx, end: endIdx };
});

// 可见项目
const visibleItems = computed(() => {
  if (!enableVirtualScroll.value) return ordersRef.value;
  const { start, end } = visibleRange.value;
  return ordersRef.value.slice(start, end);
});

// 占位高度 (上方)
const offsetTop = computed(() => {
  if (!enableVirtualScroll.value) return 0;
  return layoutMetrics.value.offsets[visibleRange.value.start] || 0;
});

// 总高度
const totalHeight = computed(() => layoutMetrics.value.total);

// 滚动处理（扣除列表容器距页面顶部偏移，防止上方头部/搜索栏导致虚拟窗口起算行错位）
const handleScroll = () => {
  const rawScrollY = window.scrollY || document.documentElement.scrollTop || 0;
  const containerTop = containerRef.value
    ? containerRef.value.getBoundingClientRect().top + rawScrollY
    : 0;
  scrollTop.value = Math.max(0, rawScrollY - containerTop);
};

// 容器大小处理
const handleResize = () => {
  containerHeight.value = window.innerHeight || 800;
  handleScroll();
};

let listenersAttached = false;
const attachListeners = () => {
  if (listenersAttached) return;
  listenersAttached = true;
  handleResize();
  handleScroll();
  window.addEventListener('scroll', handleScroll, { passive: true });
  window.addEventListener('resize', handleResize);
};

const detachListeners = () => {
  if (!listenersAttached) return;
  listenersAttached = false;
  window.removeEventListener('scroll', handleScroll);
  window.removeEventListener('resize', handleResize);
  cardResizeObserver?.disconnect();
  cardResizeObserver = null;
  observedElements.clear();
};

onMounted(attachListeners);
onActivated(attachListeners);
onDeactivated(detachListeners);
onUnmounted(detachListeners);
</script>

<style scoped>
.virtual-scroll-content {
  will-change: transform;
}

.order-item {
  box-sizing: border-box;
}
</style>
