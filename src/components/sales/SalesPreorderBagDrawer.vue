<template>
  <Modal
    :model-value="drawerOpen"
    placement="bottom-sheet"
    theme-class="sales-editorial-theme"
    auto-focus="container"
    size="lg"
    body-class="!p-0"
    :labelled-by="drawerTitleId"
    @update:model-value="handleModalToggle"
  >
    <template #header>
      <div class="flex min-w-0 flex-1 items-center justify-between gap-2.5 pr-1">
        <div class="min-w-0">
          <h3 :id="drawerTitleId" class="sales-editorial-serif text-xl font-medium text-(--text-main)">
            {{ t('sales.bag.title', '预订袋') }}
          </h3>
          <p class="mt-0.5 truncate text-xs text-(--text-secondary)">
            <template v-if="itemCount > 0">
              <RollingNumber
                :value="t('sales.bag.summary', { count: itemCount, total: totalPreorderQty })"
                class="sales-editorial-mono inline-block"
              />
            </template>
            <template v-else>
              {{ t('sales.bag.emptySubtitle', '将需要预订的商品规格加入此处，统一创建预订单') }}
            </template>
          </p>
        </div>

        <SyncRingButton
          v-if="itemCount > 0"
          variant="ghost"
          size="md"
          :syncing="refreshingStock"
          :label="t('sales.bag.refreshStock', '刷新现货')"
          :aria-label="t('sales.bag.refreshStock', '刷新实时现货')"
          hide-label-on-mobile
          @click="handleRefreshStocks"
        />
      </div>
    </template>

    <div class="bg-(--bg-page) p-4 sm:p-5">
      <!-- 误删撤销条（内联即时反馈，5 秒后自动收起） -->
      <Transition name="sales-fade">
        <div
          v-if="undoSnapshot"
          class="mb-3 flex items-center justify-between gap-2 rounded-lg border border-(--border-color) bg-(--bg-card) px-3.5 py-2 text-xs"
          style="box-shadow: var(--shadow-card)"
          role="status"
          aria-live="polite"
          data-testid="bag-undo-banner"
        >
          <span class="truncate text-(--text-main)">
            {{ t('sales.bag.removedUndoToast', { name: undoSnapshot.item.productName }) }}
          </span>
          <AppButton
            variant="ghost"
            size="sm"
            class="sales-spring-press !min-h-11 shrink-0 !rounded-lg px-3 text-xs font-semibold"
            style="color: var(--sales-gold-deep)"
            data-testid="bag-undo-btn"
            @click="handleUndoRemove"
          >
            {{ t('sales.bag.undo', '撤销') }}
          </AppButton>
        </div>
      </Transition>

      <!-- 空态 -->
      <Transition name="sales-fade">
        <div v-if="itemCount === 0" class="py-8">
          <AsyncStatePanel
            state="empty"
            :title="t('sales.bag.emptyTitle', '预订袋还没有商品')"
            :description="t('sales.bag.emptyHint', '有现货和无现货的在售规格都可以加入预订袋，一次合并创建预订单')"
          >
            <template #actions>
              <div class="mt-3 flex flex-wrap items-center justify-center gap-2.5">
                <AppButton
                  variant="primary"
                  size="md"
                  class="sales-spring-press !min-h-11 !rounded-lg px-4"
                  @click="goBrowseCatalog"
                >
                  {{ t('sales.bag.goBrowse', '去选品目录看看') }}
                </AppButton>
                <AppButton
                  variant="surface"
                  size="md"
                  class="sales-spring-press !min-h-11 !rounded-lg px-4"
                  @click="goFreeCreate"
                >
                  {{ t('sales.bag.goFreeCreate', '自由填报建单') }}
                </AppButton>
              </div>
            </template>
          </AsyncStatePanel>
        </div>
      </Transition>

      <!-- 商品清单 -->
      <div v-if="itemCount > 0" class="space-y-3.5">
        <div
          class="flex items-start gap-2.5 rounded-lg border border-(--border-color) bg-(--bg-card) px-3.5 py-2.5 text-xs leading-relaxed text-(--text-secondary)"
        >
          <AppIcon
            name="information-circle"
            class="mt-0.5 size-4 shrink-0"
            style="color: var(--sales-gold-deep)"
          />
          <p>
            {{
              t(
                'sales.bag.quantityRuleNotice',
                '下方填写的数量均为「本次需额外预订数量」（不含仓库现有现货），当前现货数已同步标出供参考。'
              )
            }}
          </p>
        </div>

        <!-- 失效规格提示 + 一键清理 -->
        <div
          v-if="hasUnavailableItems"
          class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--border-danger) bg-(--color-danger-bg) px-3.5 py-2.5 text-xs text-(--color-danger-text)"
          role="alert"
        >
          <div class="flex min-w-0 flex-1 items-start gap-2">
            <AppIcon name="exclamation-triangle" class="mt-0.5 size-4 shrink-0" />
            <span>{{
              t('sales.bag.unavailableWarning', '部分规格已下架或变更，提交预订单时将自动跳过，请先移除或重选。')
            }}</span>
          </div>
          <AppButton
            variant="surface"
            size="sm"
            data-testid="bag-remove-unavailable-btn"
            class="sales-spring-press min-h-9 shrink-0 border-(--border-danger) px-2.5 text-xs font-medium text-(--color-danger-text)"
            @click="handleRemoveUnavailable"
          >
            {{ t('sales.bag.removeUnavailable', '移除失效规格') }}
          </AppButton>
        </div>

        <!-- 预订项卡片列表 -->
        <TransitionGroup name="sales-bag-list" tag="div" class="relative space-y-3">
          <article
            v-for="item in items"
            :key="item.key"
            class="rounded-xl border bg-(--bg-card) p-3.5 transition-colors"
            :class="
              item.unavailable
                ? 'border-(--border-danger) opacity-75'
                : 'border-(--border-color)'
            "
            style="box-shadow: var(--shadow-card)"
          >
            <div class="flex gap-3">
              <!-- 缩略图（鼠标/触屏可点，键盘统一收口至标题主热区避免单卡双倍 Tab 停靠） -->
              <div
                aria-hidden="true"
                class="relative aspect-square size-16 shrink-0 cursor-pointer overflow-hidden rounded-md p-1"
                style="background-color: var(--sales-photo-bg)"
                @click="openProduct(item)"
              >
                <img
                  v-if="item.imageUrl"
                  :src="item.imageUrl"
                  :alt="item.productName"
                  loading="lazy"
                  decoding="async"
                  class="size-full object-contain"
                />
                <div v-else class="flex size-full items-center justify-center text-(--text-muted)">
                  <AppIcon name="photo" class="size-5 opacity-45" />
                </div>
              </div>

              <!-- 商品信息与当前现货参考 -->
              <div class="min-w-0 flex-1 space-y-1.5">
                <div class="flex items-start justify-between gap-2">
                  <div
                    role="button"
                    tabindex="0"
                    :aria-label="item.productName"
                    class="min-w-0 flex-1 cursor-pointer rounded focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring,var(--color-primary)) focus:outline-none"
                    @click="openProduct(item)"
                    @keydown.enter.prevent="openProduct(item)"
                    @keydown.space.prevent="openProduct(item)"
                  >
                    <p
                      v-if="item.brand"
                      class="truncate text-[10px] font-medium tracking-[0.08em] text-(--text-muted) uppercase"
                    >
                      {{ item.brand }}
                    </p>
                    <h4 class="line-clamp-1 text-sm font-medium text-(--text-main) hover:underline">
                      {{ item.productName }}
                    </h4>
                  </div>

                  <AppButton
                    variant="ghost"
                    size="sm"
                    :aria-label="t('common.delete')"
                    class="sales-spring-press -mt-1.5 -mr-1.5 min-h-11 min-w-11 !size-11 shrink-0 !rounded-full !p-0 text-(--text-muted) hover:text-(--color-danger-text)"
                    @click="handleRemoveItem(item.key)"
                  >
                    <template #icon-left>
                      <AppIcon name="trash" class="size-4" />
                    </template>
                  </AppButton>
                </div>

                <!-- 规格与 SKU + 参考单价 -->
                <div class="flex flex-wrap items-center gap-1.5 text-[11px] text-(--text-secondary)">
                  <span
                    v-if="item.specLabel"
                    class="rounded bg-(--bg-muted) px-1.5 py-0.5 font-medium text-(--text-main)"
                  >
                    {{ item.specLabel }}
                  </span>
                  <span v-if="item.sku" class="sales-editorial-mono text-(--text-muted)">
                    {{ item.sku }}
                  </span>
                  <span
                    v-if="formatItemPrice(item)"
                    class="sales-editorial-mono font-medium"
                    style="color: var(--sales-gold-deep)"
                  >
                    {{ formatItemPrice(item) }}
                  </span>
                </div>

                <!-- 明确标示当前实时现货（参考值） -->
                <div class="flex flex-wrap items-center gap-1.5 pt-0.5">
                  <span
                    v-if="item.unavailable"
                    class="inline-flex items-center gap-1 rounded-full border border-(--border-danger) bg-(--color-danger-bg) px-2 py-0.5 text-[11px] font-medium text-(--color-danger-text)"
                  >
                    {{ t('sales.bag.variantUnavailable', '该规格已下架') }}
                  </span>
                  <template v-else>
                    <span
                      class="sales-editorial-mono inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium"
                      :class="
                        item.availableStock > 0
                          ? 'border-(--border-success) bg-(--color-success-bg) text-(--color-success-text)'
                          : 'border-(--border-warning) bg-(--color-warning-bg) text-(--color-warning-text)'
                      "
                    >
                      <span
                        class="size-1.5 rounded-full"
                        :class="
                          item.availableStock > 0
                            ? 'bg-(--color-success)'
                            : 'bg-(--color-warning)'
                        "
                      />
                      {{
                        item.availableStock > 0
                          ? t('sales.preorder.currentStockCount', { count: item.availableStock })
                          : t('sales.preorder.currentStockZero', '当前无现货（0 件）')
                      }}
                    </span>
                    <span
                      v-if="item.replenishmentQuantity > 0"
                      class="sales-editorial-mono inline-flex items-center rounded-full border border-(--border-color) bg-(--bg-muted) px-2 py-0.5 text-[11px] text-(--text-secondary)"
                    >
                      {{ t('sales.detail.replenishing', { count: item.replenishmentQuantity }) }}
                    </span>
                  </template>
                </div>
              </div>
            </div>

            <!-- 额外预订数量调节行 -->
            <div
              class="mt-3 flex items-center justify-between gap-3 border-t border-(--border-subtle) pt-3"
            >
              <div class="min-w-0">
                <p class="text-xs font-medium text-(--text-main)">
                  {{ t('sales.preorder.extraPreorderQtyLabel', '本次需额外预订') }}
                </p>
                <p class="mt-0.5 text-[11px] text-(--text-muted)">
                  {{
                    item.availableStock > 0
                      ? t('sales.preorder.extraQtyShortHintWithStock', {
                          stock: item.availableStock,
                        })
                      : t('sales.preorder.extraQtyShortHintZeroStock', '无现货，全额进入预订需求')
                  }}
                </p>
              </div>

              <SalesQuantityStepper
                :model-value="item.preorderQty"
                :min="1"
                :max="99999"
                :disabled="Boolean(item.unavailable)"
                :aria-label="t('sales.preorder.extraPreorderQtyLabel', '本次需额外预订')"
                :decrease-label="t('common.decrease', '减少')"
                :increase-label="t('common.increase', '增加')"
                @update:model-value="(val) => updateQty(item.key, val)"
              />
            </div>
          </article>
        </TransitionGroup>
      </div>
    </div>

    <template v-if="itemCount > 0" #footer>
      <!-- Modal bottom-sheet 已提供安全区留白，此处不再重复叠加 -->
      <div class="w-full space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-(--text-secondary)">
          <RollingNumber
            :value="
              t('sales.bag.footerBreakdown', {
                count: submittableCount > 0 ? submittableCount : itemCount,
                total: submittableCount > 0 ? submittableTotalQty : totalPreorderQty,
              })
            "
            class="sales-editorial-mono"
          />
          <span
            v-if="formattedSubtotalsText"
            data-testid="bag-subtotal-display"
            class="sales-editorial-mono font-semibold"
            style="color: var(--sales-gold-deep)"
          >
            {{ t('sales.bag.estimatedSubtotal', '参考标价合计') }}
            <RollingNumber :value="formattedSubtotalsText" class="ml-0.5" />
          </span>
          <span
            v-else-if="inStockLineCount > 0 && outOfStockLineCount > 0"
            class="text-[11px] text-(--text-muted)"
          >
            {{
              t('sales.bag.stockMixSummary', {
                inStock: inStockLineCount,
                outOfStock: outOfStockLineCount,
              })
            }}
          </span>
        </div>

        <div class="flex w-full items-center gap-2">
          <AppButton
            variant="surface"
            size="md"
            :disabled="proceeding"
            class="sales-spring-press !h-12 shrink-0 !rounded-lg px-3.5 text-sm whitespace-nowrap"
            @click="confirmClearOpen = true"
          >
            {{ t('sales.bag.clear', '清空') }}
          </AppButton>

          <AppButton
            variant="primary"
            size="md"
            :disabled="submittableCount === 0 || proceeding || refreshingStock"
            class="sales-spring-press !h-12 min-w-0 flex-1 !rounded-lg px-3 text-sm whitespace-nowrap"
            data-testid="bag-proceed-create"
            @click="handleProceedCreate"
          >
            <RollingNumber
              :value="t('sales.bag.createUnifiedPreOrder', { total: submittableTotalQty })"
              class="sales-editorial-mono inline-block truncate"
            />
          </AppButton>
        </div>
      </div>
    </template>
  </Modal>

  <ConfirmDialog
    v-model="confirmClearOpen"
    theme-class="sales-editorial-theme"
    :title="t('sales.bag.clearConfirmTitle', '清空预订袋')"
    :message="t('sales.bag.clearConfirmDesc', '确定清空预订袋中全部已选商品吗？')"
    :confirm-text="t('sales.bag.clear', '清空')"
    type="danger"
    @confirm="handleConfirmClear"
  />
</template>

<script setup>
import { computed, inject, ref, watch, useId, onBeforeUnmount } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useSalesProducts } from '@/composables/useSalesProducts';
import { useSalesPreorderBag } from '@/composables/sales/useSalesPreorderBag';
import { navigateSalesWithMotion } from '@/composables/sales/useSalesTransition';
import { formatEditorialPrice } from '@/utils/sales-editorial';
import Modal from '@/components/ui/Modal.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import RollingNumber from '@/components/ui/RollingNumber.vue';
import SyncRingButton from '@/components/ui/SyncRingButton.vue';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';
import SalesQuantityStepper from '@/design-system/composed/sales/SalesQuantityStepper.vue';

const route = useRoute();
const router = useRouter();
const { t, locale } = useI18n();
const { addToast } = useToast();
const salesContext = inject('salesContext', null);
const salesProductsApi = useSalesProducts();
const productDetailFetcher =
  salesProductsApi.loadSalesProductWithStatus || salesProductsApi.loadSalesProduct;

const {
  items,
  drawerOpen,
  refreshingStock,
  lastRefreshFailedCount,
  itemCount,
  totalPreorderQty,
  inStockLineCount,
  outOfStockLineCount,
  hasUnavailableItems,
  subtotalsByCurrency,
  updateQty,
  removeItem,
  removeUnavailableItems,
  restoreItem,
  clearBag,
  closeDrawer,
  refreshLiveStocks,
} = useSalesPreorderBag();

const drawerTitleId = useId();
const confirmClearOpen = ref(false);
const proceeding = ref(false);
const undoSnapshot = ref(null);
let undoTimer = null;

const activeStoreId = computed(() => salesContext?.activeSalesStoreId?.value || null);
const submittableItems = computed(() => items.value.filter((item) => !item.unavailable));
const submittableCount = computed(() => submittableItems.value.length);
const submittableTotalQty = computed(() =>
  submittableItems.value.reduce((sum, item) => sum + Number(item.preorderQty || 1), 0)
);

const formattedSubtotalsText = computed(() => {
  const entries = subtotalsByCurrency.value || [];
  if (entries.length === 0) return '';
  return entries
    .map(
      (entry) =>
        formatEditorialPrice(entry.amount, entry.currency, locale?.value || 'zh-CN')?.fullText || ''
    )
    .filter(Boolean)
    .join(' + ');
});

const formatItemPrice = (item) => {
  if (!item?.unitPrice || Number(item.unitPrice) <= 0) return '';
  return (
    formatEditorialPrice(item.unitPrice, item.currency || 'CNY', locale?.value || 'zh-CN')
      ?.fullText || ''
  );
};

const clearUndoState = () => {
  if (undoTimer) {
    clearTimeout(undoTimer);
    undoTimer = null;
  }
  undoSnapshot.value = null;
};

const handleModalToggle = (val) => {
  if (!val) closeDrawer();
};

const handleRefreshStocks = async () => {
  const ok = await refreshLiveStocks(productDetailFetcher, { storeId: activeStoreId.value });
  if (!ok) return;
  if (lastRefreshFailedCount.value > 0) {
    addToast({
      message: t('sales.bag.refreshPartialFailToast', '部分商品现货刷新失败，请稍后重试'),
      type: 'warning',
    });
  } else {
    addToast({
      message: t('sales.bag.refreshedToast', '实时现货已同步'),
      type: 'success',
    });
  }
};

// 打开抽屉时复位防连点与撤销态；若存在未刷新超过 30 秒的项，按当前门店后台静默同步实时现货
watch(drawerOpen, (open) => {
  if (!open) {
    proceeding.value = false;
    clearUndoState();
    return;
  }
  proceeding.value = false;
  if (items.value.length === 0) return;
  const now = Date.now();
  const stale = items.value.some((item) => now - Number(item.stockSyncedAt || 0) > 30000);
  if (stale) {
    void refreshLiveStocks(productDetailFetcher, { storeId: activeStoreId.value });
  }
});

// 浏览器物理返回/手势切换路由时自动收起抽屉，避免遮罩与滚动锁跨页残留
watch(
  () => route?.fullPath,
  (nextPath, prevPath) => {
    if (prevPath !== undefined && nextPath !== prevPath && drawerOpen.value) {
      closeDrawer();
    }
  }
);

const handleRemoveUnavailable = () => {
  clearUndoState();
  const removedCount = removeUnavailableItems();
  if (removedCount > 0) {
    addToast({
      message: t('sales.bag.removedUnavailableToast', { count: removedCount }),
      type: 'info',
    });
  }
};

const handleRemoveItem = (key) => {
  const removed = removeItem(key);
  if (!removed) return;
  clearUndoState();
  undoSnapshot.value = removed;
  undoTimer = setTimeout(() => {
    undoSnapshot.value = null;
    undoTimer = null;
  }, 5000);
};

const handleUndoRemove = () => {
  if (!undoSnapshot.value) return;
  const { item, index } = undoSnapshot.value;
  clearUndoState();
  restoreItem(item, index);
};

const handleConfirmClear = () => {
  clearUndoState();
  clearBag();
  confirmClearOpen.value = false;
};

const openProduct = (item) => {
  closeDrawer();
  navigateSalesWithMotion(router, `/sales/products/${item.productId}`, 'forward');
};

const goBrowseCatalog = () => {
  closeDrawer();
  navigateSalesWithMotion(router, '/sales', 'backward');
};

const goFreeCreate = () => {
  closeDrawer();
  navigateSalesWithMotion(router, '/sales/create', 'forward');
};

const handleProceedCreate = async () => {
  if (submittableCount.value === 0 || proceeding.value || refreshingStock.value) return;
  proceeding.value = true;
  try {
    closeDrawer();
    await navigateSalesWithMotion(
      router,
      {
        name: 'SalesCreate',
        query: { source: 'bag' },
      },
      'forward'
    );
  } finally {
    proceeding.value = false;
  }
};

onBeforeUnmount(() => {
  clearUndoState();
});
</script>
