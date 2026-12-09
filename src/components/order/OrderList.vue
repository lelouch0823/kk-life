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
      :title="t('order.portal.emptyOrders')"
      :description="t('order.portal.emptyHint')"
    />

    <!-- 虚拟滚动容器 -->
    <div
      v-else-if="orders.length > 0"
      class="virtual-scroll-container"
      :style="{ height: `${totalHeight}px`, position: 'relative' }"
    >
      <!-- 可见区域偏移容器 -->
      <div
        class="virtual-scroll-content space-y-3"
        :style="{ transform: `translateY(${offsetTop}px)` }"
      >
        <div
          v-for="order in visibleItems"
          :key="order.id"
          class="order-item group relative cursor-pointer overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-card) p-3 shadow-card transition-all duration-300 hover:-translate-y-1 hover:shadow-md active:scale-[0.98]"
          :style="{ height: `${ITEM_HEIGHT - 12}px` }"
          role="button"
          tabindex="0"
          :aria-label="order.orderNo || order.name"
          @click="$emit('view', order)"
          @keydown.enter.prevent="$emit('view', order)"
          @keydown.space.prevent="$emit('view', order)"
        >
          <!-- 状态 Badge (右上角) -->
          <div class="absolute top-3 right-3 z-10">
            <OrderListStatusStack
              :status="order.status"
              :procurement-status="resolveOrderProgressStatus(order)"
              :delivery-status="resolveOrderDeliveryStatus(order)"
              mode="list"
            />
          </div>

          <div class="flex h-full gap-3">
            <!-- 主图 -->
            <div
              class="size-20 shrink-0 overflow-hidden rounded-lg bg-(--bg-muted) ring-1 ring-(--border-color)/10"
            >
              <AppImage
                v-if="order.mainImage"
                :src="order.mainImage"
                :alt="order.name || order.orderNo"
                :blurhash="order.mainImageBlurhash"
                fit="cover"
                class="order-list-image size-full transition-transform duration-500 group-hover:scale-110"
                rounded="none"
              />
              <div v-else class="flex size-full items-center justify-center">
                <AppIcon name="photo" class="size-8 text-(--text-muted)" />
              </div>
            </div>

            <!-- 信息 -->
            <div class="flex min-w-0 flex-1 flex-col justify-between py-0.5">
              <div class="flex items-center gap-2">
                <span
                  class="truncate font-mono text-xs tracking-wide text-(--text-secondary)"
                  :title="order.orderNo"
                  >{{ order.orderNo }}</span
                >
                <!-- New Update Red Dot -->
                <div v-if="order.hasNewFeedback" class="relative flex size-2 shrink-0">
                  <span
                    class="bg-danger absolute inline-flex size-full animate-ping rounded-full opacity-75"
                  ></span>
                  <span class="bg-danger relative inline-flex size-2 rounded-full"></span>
                </div>
              </div>
              <!-- 预留右侧 Badge 空间，防止文字重叠 -->
              <h4
                class="text-primary mt-0.5 truncate pr-16 text-sm leading-tight font-bold"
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

              <div class="mt-1 flex items-end justify-between">
                <div
                  class="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-(--text-secondary)"
                >
                  <AppIcon name="user" class="size-3.5 shrink-0 opacity-70" />
                  <span
                    class="min-w-0 flex-1 truncate"
                    :title="order.customer?.name || t('common.unknown')"
                    >{{ order.customer?.name || t('common.unknown') }}</span
                  >
                  <span class="shrink-0 text-(--border-color)">|</span>
                  <span class="shrink-0">{{ formatRelativeTime(order.createdAt, t) }}</span>
                </div>

                <!-- 箭头 -->
                <AppIcon
                  name="chevron-down"
                  class="size-4 shrink-0 -rotate-90 text-(--text-muted) opacity-50 transition-transform group-hover:translate-x-1 group-hover:opacity-100"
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
import { ref, computed, toRef, onMounted, onUnmounted } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { formatRelativeTime } from '@/utils/formatters';
import { resolveOrderDeliveryStatus, resolveOrderProgressStatus } from '@/utils/order-display';
import OrderListStatusStack from '@/components/order/OrderListStatusStack.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';

// 常量：每个订单项的高度 (包含 margin)
// Card Height (134px) + Margin Bottom (12px) = 146px（容纳多款商品摘要与预订/现货标签，不裁切）
const ITEM_HEIGHT = 146;
const BUFFER_SIZE = 5; // 上下各多渲染 5 个项目

const props = defineProps({
  orders: { type: Array, default: () => [] },
  loading: Boolean,
  isPulling: Boolean,
  loadingMore: Boolean,
  error: { type: String, default: '' },
});

defineEmits(['refresh', 'view']);

const { t } = useI18n();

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

// 虚拟滚动状态
const containerRef = ref(null);
const scrollTop = ref(0);
const containerHeight = ref(0);

// 使用 toRef 确保响应式
const ordersRef = toRef(props, 'orders');

// 计算可见范围
const visibleRange = computed(() => {
  const total = ordersRef.value.length;
  if (total === 0) return { start: 0, end: 0 };

  const startIdx = Math.max(0, Math.floor(scrollTop.value / ITEM_HEIGHT) - BUFFER_SIZE);
  const visibleCount = Math.ceil(containerHeight.value / ITEM_HEIGHT);
  const endIdx = Math.min(total, startIdx + visibleCount + BUFFER_SIZE * 2);

  return { start: startIdx, end: endIdx };
});

// 可见项目
const visibleItems = computed(() => {
  const { start, end } = visibleRange.value;
  return ordersRef.value.slice(start, end);
});

// 占位高度 (上方)
const offsetTop = computed(() => visibleRange.value.start * ITEM_HEIGHT);

// 总高度
const totalHeight = computed(() => ordersRef.value.length * ITEM_HEIGHT);

// 滚动处理
const handleScroll = () => {
  scrollTop.value = window.scrollY || document.documentElement.scrollTop;
};

// 容器大小处理
const handleResize = () => {
  containerHeight.value = window.innerHeight;
};

onMounted(() => {
  handleResize();
  handleScroll();
  window.addEventListener('scroll', handleScroll, { passive: true });
  window.addEventListener('resize', handleResize);
});

onUnmounted(() => {
  window.removeEventListener('scroll', handleScroll);
  window.removeEventListener('resize', handleResize);
});
</script>

<style scoped>
.order-list {
  /* 确保列表占据合适的空间 */
}

.virtual-scroll-container {
  /* 容器必须有相对定位以支持绝对定位的内容 */
}

.virtual-scroll-content {
  /* 内容区域使用 transform 进行偏移，性能更好 */
  will-change: transform;
}

.order-item {
  /* 固定高度确保虚拟滚动计算正确 */
  box-sizing: border-box;
}
</style>
