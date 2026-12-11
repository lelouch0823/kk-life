<template>
  <Modal
    :model-value="drawerOpen"
    placement="bottom-sheet"
    theme-class="sales-editorial-theme"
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
              <span :key="`bag-head-${itemCount}-${totalPreorderQty}`" class="sales-editorial-mono sales-num-pop inline-block">
                {{ t('sales.bag.summary', { count: itemCount, total: totalPreorderQty }) }}
              </span>
            </template>
            <template v-else>
              {{ t('sales.bag.emptySubtitle', '将需要预订的商品规格加入此处，统一创建预订单') }}
            </template>
          </p>
        </div>

        <AppButton
          v-if="itemCount > 0"
          variant="ghost"
          size="sm"
          :loading="refreshingStock"
          :loading-text="t('sales.bag.refreshStock', '刷新现货')"
          :aria-label="t('sales.bag.refreshStock', '刷新实时现货')"
          class="sales-spring-press !min-h-11 !min-w-11 shrink-0 !rounded-full px-3 text-xs text-(--text-secondary)"
          @click="handleRefreshStocks"
        >
          <template #icon-left>
            <AppIcon name="arrow-path" class="size-4" />
          </template>
          <span class="hidden sm:inline">{{ t('sales.bag.refreshStock', '刷新现货') }}</span>
        </AppButton>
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

      <!-- 空态（避免将 TransitionGroup 嵌套进 mode="out-in" Transition 引发卸载冲突） -->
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
          <!-- 数量语义清晰提示条：明确区分“当前现货（参考）”与“本次需额外预订数量” -->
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

          <!-- 失效规格提示 -->
          <div
            v-if="hasUnavailableItems"
            class="flex items-start gap-2 rounded-lg border border-(--border-danger) bg-(--color-danger-bg) px-3.5 py-2.5 text-xs text-(--color-danger-text)"
            role="alert"
          >
            <AppIcon name="exclamation-triangle" class="mt-0.5 size-4 shrink-0" />
            <span>{{
              t('sales.bag.unavailableWarning', '部分规格已下架或变更，提交预订单时将自动跳过，请先移除或重选。')
            }}</span>
          </div>

          <!-- 预订项卡片列表（TransitionGroup 平滑补位防跳变） -->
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
                <!-- 缩略图 -->
                <div
                  class="relative aspect-square size-16 shrink-0 cursor-pointer overflow-hidden rounded-md p-1 focus-visible:ring-2 focus-visible:ring-(--color-primary)/30 focus:outline-none"
                  style="background-color: var(--sales-photo-bg)"
                  role="button"
                  tabindex="0"
                  :aria-label="item.productName"
                  @click="openProduct(item)"
                  @keydown.enter.prevent="openProduct(item)"
                  @keydown.space.prevent="openProduct(item)"
                >
                  <img
                    v-if="item.imageUrl"
                    :src="item.imageUrl"
                    :alt="item.productName"
                    class="size-full object-contain"
                  />
                  <div v-else class="flex size-full items-center justify-center text-(--text-muted)">
                    <AppIcon name="photo" class="size-5 opacity-45" />
                  </div>
                </div>

                <!-- 商品信息与当前现货参考 -->
                <div class="min-w-0 flex-1 space-y-1.5">
                  <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0 flex-1">
                      <p
                        v-if="item.brand"
                        class="truncate text-[10px] font-medium tracking-[0.08em] text-(--text-muted) uppercase"
                      >
                        {{ item.brand }}
                      </p>
                      <h4
                        class="line-clamp-1 cursor-pointer rounded text-sm font-medium text-(--text-main) hover:underline focus-visible:ring-2 focus-visible:ring-(--color-primary)/30 focus:outline-none"
                        role="button"
                        tabindex="0"
                        @click="openProduct(item)"
                        @keydown.enter.prevent="openProduct(item)"
                        @keydown.space.prevent="openProduct(item)"
                      >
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
      <div class="w-full space-y-2.5 pb-[env(safe-area-inset-bottom)]">
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-(--text-secondary)">
          <span
            :key="`bag-foot-${itemCount}-${totalPreorderQty}`"
            class="sales-editorial-mono sales-num-pop"
          >
            {{ t('sales.bag.footerBreakdown', { count: itemCount, total: totalPreorderQty }) }}
          </span>
          <span
            v-if="formattedSubtotal"
            :key="`bag-subtotal-${formattedSubtotal}`"
            class="sales-editorial-mono sales-num-pop font-semibold"
            style="color: var(--sales-gold-deep)"
          >
            {{ t('sales.bag.estimatedSubtotal', '参考标价合计') }} {{ formattedSubtotal }}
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
            :disabled="submittableCount === 0 || proceeding"
            class="sales-spring-press !h-12 min-w-0 flex-1 !rounded-lg px-3 text-sm whitespace-nowrap"
            data-testid="bag-proceed-create"
            @click="handleProceedCreate"
          >
            <span
              :key="`bag-cta-${submittableTotalQty}`"
              class="sales-editorial-mono sales-num-pop inline-block truncate"
            >
              {{
                t('sales.bag.createUnifiedPreOrder', {
                  total: submittableTotalQty,
                })
              }}
            </span>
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
import { computed, ref, watch, useId, onBeforeUnmount } from 'vue';
import { useRouter } from 'vue-router';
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
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';
import SalesQuantityStepper from '@/design-system/composed/sales/SalesQuantityStepper.vue';

const router = useRouter();
const { t } = useI18n();
const { addToast } = useToast();
const { loadSalesProduct } = useSalesProducts();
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
  pricedItemCount,
  estimatedSubtotal,
  subtotalCurrency,
  updateQty,
  removeItem,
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

const submittableItems = computed(() => items.value.filter((item) => !item.unavailable));
const submittableCount = computed(() => submittableItems.value.length);
const submittableTotalQty = computed(() =>
  submittableItems.value.reduce((sum, item) => sum + Number(item.preorderQty || 1), 0)
);

const formattedSubtotal = computed(() => {
  if (pricedItemCount.value === 0 || estimatedSubtotal.value <= 0) return '';
  return formatEditorialPrice(estimatedSubtotal.value, subtotalCurrency.value)?.fullText || '';
});

const formatItemPrice = (item) => {
  if (!item?.unitPrice || Number(item.unitPrice) <= 0) return '';
  return formatEditorialPrice(item.unitPrice, item.currency || 'CNY')?.fullText || '';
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
  const ok = await refreshLiveStocks(loadSalesProduct);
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

// 打开抽屉时复位防连点与撤销态；若存在未刷新超过 30 秒的项，后台静默同步实时现货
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
    refreshLiveStocks(loadSalesProduct);
  }
});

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
  if (submittableCount.value === 0 || proceeding.value) return;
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
