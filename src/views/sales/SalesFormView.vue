<template>
  <div class="mx-auto w-full max-w-2xl space-y-5 pb-6" :data-sales-order-mode="salesOrderEntry">
    <!-- Sticky Top Navigation Header (Screen 05: 固定吸顶，不随滚动消失) -->
    <SalesStickyHeader
      :stuck="isScrolled"
      :loading="hydratingFromQuery || bagRefreshingStock"
      align="center"
      bordered
    >
      <template #left>
        <AppButton
          variant="ghost"
          size="sm"
          :aria-label="t('common.back')"
          class="sales-spring-press min-h-11 min-w-11 !size-10 !rounded-full !p-0 text-(--text-main)"
          @click="handleCancel"
        >
          <template #icon-left>
            <AppIcon name="chevron-left" class="size-5" />
          </template>
        </AppButton>
      </template>

      <div class="min-w-0">
        <h1 class="sales-editorial-serif truncate text-lg leading-tight font-medium text-(--text-main)">
          {{ t('sales.preorder.title', '创建销售预订单') }}
        </h1>
        <p class="sales-editorial-mono mt-0.5 truncate text-[11px] text-(--text-muted)">
          {{ headerSubtitleText }}
        </p>
      </div>

      <template #right>
        <AppButton
          v-if="isBagMode"
          variant="link"
          size="sm"
          :disabled="bagItemCount === 0 || bagRefreshingStock"
          class="!text-xs text-(--text-secondary)"
          @click="handleRefreshBagStocks"
        >
          {{ t('sales.bag.refreshStockShort', '刷新现货') }}
        </AppButton>
        <AppButton
          v-else
          variant="link"
          size="sm"
          :disabled="!canResetForm"
          class="!text-xs text-(--text-secondary)"
          @click="handleResetAll"
        >
          {{ t('sales.filter.reset', '重置') }}
        </AppButton>
      </template>
    </SalesStickyHeader>

    <!-- =================== 模式 A：预订袋多商品统一创建预订单 =================== -->
    <template v-if="isBagMode">
      <div v-if="bagItemCount === 0" class="py-10">
        <AsyncStatePanel
          state="empty"
          :title="t('sales.bag.emptyTitle', '预订袋还没有商品')"
          :description="t('sales.bag.emptyHint', '有现货和无现货的在售规格都可以加入预订袋，一次合并创建预订单')"
        >
          <template #action>
            <div class="flex flex-wrap items-center justify-center gap-2.5">
              <AppButton
                variant="primary"
                size="md"
                @click="navigateSalesWithMotion(router, '/sales', 'backward')"
              >
                {{ t('sales.bag.goBrowse', '去选品目录看看') }}
              </AppButton>
              <AppButton
                variant="surface"
                size="md"
                @click="router.replace('/sales/create')"
              >
                {{ t('sales.preorder.switchToSingle', '改用单品 / 自由填报') }}
              </AppButton>
            </div>
          </template>
        </AsyncStatePanel>
      </div>

      <form
        v-else
        class="space-y-4"
        data-testid="bag-preorder-form"
        @submit.prevent="handleSubmitBag"
      >
        <!-- 数量语义清晰说明横幅 -->
        <div
          class="flex items-start gap-2.5 rounded-lg border border-(--border-color) bg-(--bg-card) px-3.5 py-3 text-xs leading-relaxed text-(--text-secondary)"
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

        <!-- 失效规格警告 -->
        <div
          v-if="bagHasUnavailable"
          class="flex items-start gap-2 rounded-lg border border-(--border-danger) bg-(--color-danger-bg) px-3.5 py-2.5 text-xs text-(--color-danger-text)"
        >
          <AppIcon name="exclamation-triangle" class="mt-0.5 size-4 shrink-0" />
          <span>{{
            t('sales.bag.unavailableWarning', '部分规格已下架或变更，提交预订单时将自动跳过，请先移除或重选。')
          }}</span>
        </div>

        <!-- 多款商品清单 -->
        <section class="space-y-3">
          <div class="flex items-center justify-between px-0.5">
            <h2 class="text-xs font-medium tracking-wide text-(--text-secondary)">
              {{ t('sales.preorder.bagItemsHeader', { count: bagSubmittableItems.length, total: bagSubmittableTotalQty }) }}
            </h2>
            <AppButton
              variant="link"
              size="sm"
              class="!text-xs font-medium"
              style="color: var(--sales-gold-deep)"
              @click="navigateSalesWithMotion(router, '/sales', 'backward')"
            >
              + {{ t('sales.preorder.addMoreItems', '继续挑款') }}
            </AppButton>
          </div>

          <article
            v-for="item in bagItems"
            :key="item.key"
            class="rounded-xl border bg-(--bg-card) p-3.5 sm:p-4"
            :class="
              item.unavailable
                ? 'border-(--border-danger) opacity-75'
                : 'border-(--border-color)'
            "
            style="box-shadow: var(--shadow-card)"
          >
            <div class="flex gap-3">
              <div
                class="aspect-[3/4] w-16 shrink-0 overflow-hidden rounded-md border border-(--border-subtle)"
                style="background-color: var(--sales-photo-bg)"
              >
                <img
                  v-if="item.imageUrl"
                  :src="item.imageUrl"
                  :alt="item.productName"
                  class="size-full object-cover"
                />
                <div v-else class="flex size-full items-center justify-center text-(--text-muted)">
                  <AppIcon name="photo" class="size-5 opacity-45" />
                </div>
              </div>

              <div class="min-w-0 flex-1 space-y-1.5">
                <div class="flex items-start justify-between gap-2">
                  <div class="min-w-0">
                    <p
                      v-if="item.brand"
                      class="truncate text-[10px] font-medium tracking-[0.08em] text-(--text-muted) uppercase"
                    >
                      {{ item.brand }}
                    </p>
                    <h3 class="line-clamp-1 text-sm font-semibold text-(--text-main)">
                      {{ item.productName }}
                    </h3>
                  </div>

                  <AppButton
                    variant="ghost"
                    size="sm"
                    :aria-label="t('common.delete')"
                    class="!size-8 shrink-0 !rounded-full !p-0 text-(--text-muted) hover:text-(--color-danger)"
                    @click="removeBagItem(item.key)"
                  >
                    <template #icon-left>
                      <AppIcon name="trash" class="size-4" />
                    </template>
                  </AppButton>
                </div>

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
                </div>

                <!-- 只读当前现货参考 -->
                <div class="flex flex-wrap items-center gap-1.5">
                  <span
                    v-if="item.unavailable"
                    class="inline-flex items-center rounded-full border border-(--border-danger) bg-(--color-danger-bg) px-2 py-0.5 text-[11px] font-medium text-(--color-danger-text)"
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

            <!-- 本次需额外预订数量调节 -->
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
                @update:model-value="(val) => updateBagItemQty(item.key, val)"
              />
            </div>

            <!-- 单款可选备注 -->
            <div class="mt-2.5">
              <AppInput
                :model-value="item.remark"
                :placeholder="t('sales.preorder.lineRemarkPlaceholder', '单款备注（可选，如客户特殊要求或包装说明）')"
                size="sm"
                @update:model-value="(val) => updateBagItemRemark(item.key, String(val ?? ''))"
              />
            </div>
          </article>
        </section>

        <!-- 整单公共信息（期望到货日期、整单备注、可选补充图片） -->
        <section class="space-y-4 rounded-2xl border border-(--border-color) bg-(--bg-card) p-4 sm:p-5">
          <h2 class="text-xs font-medium tracking-wide text-(--text-secondary)">
            {{ t('sales.preorder.orderSharedFieldsTitle', '整单预订信息') }}
          </h2>

          <AppInput
            v-model="bagOrderDeadline"
            :label="t('order.form.expectedArrival')"
            type="date"
            :min="minDateString"
            size="lg"
          />

          <AppInput
            v-model="bagOrderRemark"
            :label="t('order.form.remark')"
            textarea
            rows="3"
            :placeholder="t('order.form.remarkPlaceholder')"
            size="lg"
          />

          <ImageUploader
            ref="bagUploaderRef"
            v-model="bagUploadedFiles"
            :label="t('sales.preorder.optionalRefImages', '补充参考图（可选）')"
            :hint="t('sales.preorder.optionalRefImagesHint', '提交后系统将自动关联各商品主图，如有客户实拍或特殊要求可在此补充上传')"
            :upload-endpoint="API.SALES_UPLOAD"
            :check-hash-endpoint="API.SALES_CHECK_HASH"
            :deferred="true"
          />
        </section>

        <!-- 提交失败错误提示（保留预订袋内容，绝不丢失） -->
        <div
          v-if="submitError"
          class="rounded-xl border border-(--color-danger-text)/20 bg-(--color-danger-bg)/40 px-3.5 py-2.5 text-sm text-(--text-main)"
          role="alert"
          data-testid="submit-error"
        >
          {{ submitError }}
        </div>

        <!-- 固定吸底提交栏（与安全距离配合，不遮挡内容） -->
        <div class="sales-fixed-bottom-bar px-4 pt-2.5 sm:px-6">
          <div class="mx-auto w-full max-w-2xl space-y-2">
            <div class="flex items-center justify-between gap-2 text-[11px]">
              <span class="truncate text-(--text-secondary)">
                {{
                  t('sales.bag.footerBreakdown', {
                    count: bagSubmittableItems.length,
                    total: bagSubmittableTotalQty,
                  })
                }}
              </span>
              <span
                class="sales-editorial-mono shrink-0 font-medium"
                style="color: var(--sales-gold-deep)"
              >
                {{
                  t('sales.preorder.bagExtraTotalTag', {
                    total: bagSubmittableTotalQty,
                  })
                }}
              </span>
            </div>

            <div class="flex gap-2.5">
              <AppButton
                type="button"
                variant="surface"
                size="lg"
                :disabled="bagSubmitting"
                class="sales-spring-press !h-11 shrink-0 !rounded-lg px-4"
                @click="navigateSalesWithMotion(router, '/sales', 'backward')"
              >
                {{ t('sales.preorder.addMoreItems', '继续挑款') }}
              </AppButton>

              <AppButton
                type="submit"
                variant="primary"
                size="lg"
                :disabled="bagSubmitting || bagSubmittableItems.length === 0"
                :loading="bagSubmitting"
                class="sales-spring-press !h-11 flex-1 !rounded-lg"
                data-testid="submit-bag-preorder"
              >
                {{
                  bagSubmitting
                    ? t('common.submitting', '提交中...')
                    : t('sales.preorder.submitBagBtn', {
                        count: bagSubmittableItems.length,
                        total: bagSubmittableTotalQty,
                      })
                }}
              </AppButton>
            </div>
          </div>
        </div>
      </form>
    </template>

    <!-- =================== 模式 B：单品 / 自由填报创建预订单 =================== -->
    <template v-else>
      <!-- 若预订袋已有商品，顶部提供一键切换合单入口 -->
      <div
        v-if="bagItemCount > 0"
        class="flex items-center justify-between gap-3 rounded-lg border border-(--border-color) bg-(--bg-card) px-3.5 py-2.5 text-xs"
      >
        <span class="text-(--text-secondary)">
          {{ t('sales.preorder.bagAvailableBanner', { count: bagItemCount, total: bagTotalQty }) }}
        </span>
        <AppButton
          variant="link"
          size="sm"
          class="!text-xs font-medium shrink-0"
          style="color: var(--sales-gold-deep)"
          @click="router.replace({ name: 'SalesCreate', query: { source: 'bag' } })"
        >
          {{ t('sales.preorder.switchToBag', '改为预订袋合单') }} ›
        </AppButton>
      </div>

      <!-- Editorial Locked Bound Product Snapshot Card (when preselected from Catalog / Product Detail) -->
      <section
        v-if="boundProduct && !showBindingEditor"
        class="overflow-hidden rounded-lg border border-(--border-color) bg-(--bg-muted)"
        data-testid="locked-product-snapshot"
      >
        <div class="flex items-center justify-between border-b border-(--border-color) px-4 py-2.5 text-xs">
          <span class="inline-flex items-center gap-1.5 font-medium text-(--text-secondary)">
            <AppIcon name="lock-closed" class="size-3.5" />
            {{ t('sales.preorder.lockedSnapshot', '已锁定商品规格快照') }}
          </span>
          <div class="flex items-center gap-3">
            <AppButton
              variant="link"
              size="sm"
              class="!text-xs font-medium text-(--text-secondary)"
              @click="moveSingleBoundToBag"
            >
              + {{ t('sales.preorder.putIntoBagContinue', '放进预订袋继续挑') }}
            </AppButton>
            <AppButton
              variant="link"
              size="sm"
              class="!text-xs font-medium"
              style="color: var(--sales-gold-deep)"
              @click="showBindingEditor = true"
            >
              {{ t('sales.preorder.changeSpec', '更换规格') }} ›
            </AppButton>
          </div>
        </div>

        <div class="flex gap-3.5 p-4">
          <div
            class="aspect-[3/4] w-20 shrink-0 overflow-hidden rounded-md border border-(--border-color)"
            style="background-color: var(--sales-photo-bg)"
          >
            <img
              v-if="boundProduct.mainImage"
              :src="boundProduct.mainImage"
              :alt="boundProduct.name"
              class="size-full object-cover"
            />
            <div v-else class="flex size-full items-center justify-center text-(--text-muted)">
              <AppIcon name="photo" class="size-6 opacity-45" />
            </div>
          </div>

          <div class="min-w-0 flex-1 space-y-2">
            <div>
              <p v-if="boundProduct.brand" class="text-[10px] font-medium tracking-[0.08em] text-(--text-muted) uppercase">
                {{ boundProduct.brand }}
              </p>
              <h2 class="truncate text-sm font-semibold text-(--text-main)">
                {{ boundProduct.name }}
              </h2>
            </div>

            <div v-if="boundProductVariant && Object.keys(boundProductVariant).length > 0" class="flex flex-wrap gap-1.5">
              <span
                v-for="(val, key) in boundProductVariant"
                :key="key"
                class="rounded border border-(--border-color) bg-(--bg-card) px-2 py-0.5 text-[11px] text-(--text-secondary)"
              >
                {{ val }}
              </span>
            </div>

            <div class="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <span class="sales-editorial-mono text-xs text-(--text-secondary)">
                {{ boundProduct.sku }}
              </span>
              <span
                v-if="boundAvailableQty !== null"
                class="sales-editorial-mono inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium"
                :class="
                  boundAvailableQty > 0
                    ? 'border-(--border-success) bg-(--color-success-bg) text-(--color-success-text)'
                    : 'border-(--border-warning) bg-(--color-warning-bg) text-(--color-warning-text)'
                "
              >
                <span
                  class="size-1.5 rounded-full"
                  :class="boundAvailableQty > 0 ? 'bg-(--color-success)' : 'bg-(--color-warning)'"
                />
                {{
                  boundAvailableQty > 0
                    ? t('sales.preorder.currentStockCount', { count: boundAvailableQty })
                    : t('sales.preorder.currentStockZero', '当前无现货（0 件）')
                }}
              </span>
            </div>
          </div>
        </div>
      </section>

      <!-- Full Product Binding Selector (always mounted when unbound or switching specs; 允许无货在售规格预订) -->
      <div v-else class="space-y-3">
        <div class="rounded-lg border border-(--border-subtle) bg-(--bg-card) px-3.5 py-2.5">
          <p class="text-xs font-medium text-(--text-secondary)">
            {{ t('sales.preorder.bindingGuideAllowOos', '可选择任意在售商品规格（含当前无现货规格），填写本次需额外预订的数量即可提交。') }}
          </p>
        </div>

        <ProductBindingSection
          :key="productBindingKey"
          mode="sales"
          :bound-product="boundProduct"
          :variant-select-policy="'allow_out_of_stock'"
          @select="handleProductSelect"
          @unbind="unbindProduct"
          @product-fetch-error="handleProductFetchError"
          @product-fetch-success="clearProductFetchError"
        />
      </div>

      <!-- Product Fetch Error Inline Retry -->
      <div
        v-if="productFetchError"
        class="rounded-lg border border-(--border-danger) bg-(--color-danger-bg) p-3.5"
        data-testid="product-fetch-error"
      >
        <p class="text-sm text-(--color-danger-text)">{{ productFetchError }}</p>
        <AppButton
          type="button"
          variant="primary"
          size="sm"
          class="mt-2"
          data-testid="product-fetch-retry"
          @click="retryProductFetch"
        >
          {{ t('common.retry') }}
        </AppButton>
      </div>

      <!-- Order Form (preserves full validation, image upload & snapshot locking contracts; 固定吸底双按钮) -->
      <OrderForm
        :prefill="formData"
        :submit-progress="submitProgress"
        :disabled-fields="disabledFields"
        :bound-product-variant="boundProductVariant"
        :submit-error="submitError"
        :submit-handler="handleSubmit"
        :hide-header="true"
        :fixed-actions="true"
        :quantity-label="singleQuantityLabel"
        :quantity-hint="singleQuantityHint"
        :quantity-stock-context="singleStockContext"
        @submit="handleSubmit"
        @cancel="handleCancel"
      />
    </template>

    <!-- Idempotency & Inventory Reservation Trust Footer -->
    <div class="flex items-center justify-center gap-1.5 text-center text-[11px] text-(--text-muted)">
      <AppIcon name="shield-check" class="size-3.5 text-(--color-success-text)" />
      <span>{{ t('sales.preorder.idempotencyHint', '提交后自动登记预订需求并支持幂等防重提') }}</span>
    </div>
  </div>
</template>

<script setup>
import { ref, inject, onMounted, onUnmounted, computed, watch, nextTick } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { useOrders } from '@/composables/useOrders';
import { useSalesProducts } from '@/composables/useSalesProducts';
import { useSalesPreorderBag } from '@/composables/sales/useSalesPreorderBag';
import { navigateSalesWithMotion } from '@/composables/sales/useSalesTransition';
import { useSalesScrollChrome } from '@/composables/sales/useSalesScrollChrome';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppInput from '@/components/ui/AppInput.vue';
import AsyncStatePanel from '@/components/common/AsyncStatePanel.vue';
import ImageUploader from '@/components/common/ImageUploader.vue';
import OrderForm from '@/components/order/OrderForm.vue';
import ProductBindingSection from '@/components/order/ProductBindingSection.vue';
import SalesStickyHeader from '@/design-system/composed/sales/SalesStickyHeader.vue';
import SalesQuantityStepper from '@/design-system/composed/sales/SalesQuantityStepper.vue';
import { ORDER_BOUND_SNAPSHOT_FIELDS } from '@/utils/order-binding-fields.js';
import { parseJsonObject } from '@/utils/json.js';
import { resolveSalesImageUrl } from '@/utils/sales-editorial';
import { createIdempotencyKey } from '@/utils/idempotency';
import { API } from '@/utils/constants';

const router = useRouter();
const route = useRoute();
const { t } = useI18n();
const { addToast } = useToast();
const { createSalesOrder } = useOrders();
const { loadSalesProduct } = useSalesProducts();
const { isScrolled } = useSalesScrollChrome({ stuckThreshold: 8 });
const {
  items: bagItems,
  refreshingStock: bagRefreshingStock,
  itemCount: bagItemCount,
  totalPreorderQty: bagTotalQty,
  hasUnavailableItems: bagHasUnavailable,
  addItem: addBagItem,
  updateQty: updateBagItemQty,
  updateRemark: updateBagItemRemark,
  removeItem: removeBagItem,
  clearBag,
  refreshLiveStocks: refreshBagLiveStocks,
  toOrderLinesPayload,
} = useSalesPreorderBag();

const salesContext = inject('salesContext', {});
const {
  prefillData = ref(null),
  setPrefillData = () => {},
  loadOrders = async () => {},
  salesOrderMode = ref('legacy'),
} = salesContext;
const salesOrderEntry = computed(() => salesOrderMode.value || 'legacy');
const isBagMode = computed(() => String(route.query?.source || '').trim() === 'bag');
const minDateString = new Date().toISOString().slice(0, 10);

const submitProgress = ref({ step: '', current: 0, total: 0 });
const bagOrderDeadline = ref('');
const bagOrderRemark = ref('');
const bagUploadedFiles = ref([]);
const bagUploaderRef = ref(null);
const bagSubmitting = ref(false);

const COLOR_LABELS = ['color', 'colour', '颜色', '顏色'];
const MATERIAL_LABELS = ['material', '材质', '材質'];

const boundProduct = ref(null);
const selectedProductId = ref(null);
const boundProductVariant = ref(null);
const boundAvailableQty = ref(null);
const boundReplenishmentQty = ref(0);
const showBindingEditor = ref(true);
const formData = ref({});
const productFetchError = ref('');
const submitError = ref('');
const hydratingFromQuery = ref(false);
const productBindingKey = ref(0);
let currentIdempotencyKey = createIdempotencyKey();

const bagSubmittableItems = computed(() => bagItems.value.filter((item) => !item.unavailable));
const bagSubmittableTotalQty = computed(() =>
  bagSubmittableItems.value.reduce((sum, item) => sum + Math.max(1, Number(item.preorderQty || 1)), 0)
);

const headerSubtitleText = computed(() => {
  if (isBagMode.value) {
    return t('sales.preorder.bagModeSubtitle', {
      count: bagSubmittableItems.value.length,
      total: bagSubmittableTotalQty.value,
    });
  }
  if (boundProduct.value) {
    return `${t('sales.preorder.lockedShort', '已锁规格')} · ${boundProduct.value.sku || boundProduct.value.name}`;
  }
  return t('sales.preorder.freeEntryHint', '可绑定商品或自由填报');
});

const singleQuantityLabel = computed(() =>
  boundProduct.value
    ? t('sales.preorder.extraPreorderQtyLabel', '本次需额外预订数量')
    : ''
);

const singleStockContext = computed(() => {
  if (!boundProduct.value || boundAvailableQty.value === null) return null;
  return {
    available: boundAvailableQty.value,
    replenishment: boundReplenishmentQty.value,
  };
});

const singleQuantityHint = computed(() => {
  if (!boundProduct.value || boundAvailableQty.value === null) return '';
  if (boundAvailableQty.value > 0) {
    return t('sales.preorder.singleFormHintWithStock', { stock: boundAvailableQty.value });
  }
  return t(
    'sales.preorder.singleFormHintZeroStock',
    '当前无现货（0 件），您填写的数字将全额作为本次预订需求登记。'
  );
});

const disabledFields = computed(() => (boundProduct.value ? ORDER_BOUND_SNAPSHOT_FIELDS : []));
const canResetForm = computed(() =>
  Boolean(boundProduct.value || Object.keys(formData.value || {}).length > 0 || submitError.value)
);

const applyInitialPrefill = (data) => {
  if (!boundProduct.value) {
    formData.value = data ? { ...data } : {};
  }
};

watch(
  prefillData,
  (data) => {
    applyInitialPrefill(data);
  },
  { immediate: true }
);

const handleProductSelect = (product) => {
  const variant = product.selectedVariant;
  if (!variant) return;

  const resolvedMainImage = resolveSalesImageUrl(
    product.mainImage || variant.primaryImage || product.primaryImage || product.images?.[0] || ''
  );

  boundProduct.value = {
    id: product.id,
    name: product.name,
    sku: variant.sku,
    brand: product.brand,
    series: product.series,
    variantId: variant.id,
    mainImage: resolvedMainImage || null,
  };
  selectedProductId.value = product.id;
  boundAvailableQty.value =
    variant.available_quantity !== undefined && variant.available_quantity !== null
      ? Number(variant.available_quantity)
      : variant.stock_quantity !== undefined && variant.stock_quantity !== null
        ? Number(variant.stock_quantity)
        : null;
  boundReplenishmentQty.value = Math.max(0, Number(variant.replenishment_quantity || 0));

  let options = variant.options_values || {};
  options = parseJsonObject(options, {});

  const dimensionMap = product.dimension_map || {};
  const mappedOptions = {};
  let extractedColor = '';
  let extractedMaterial = '';
  const otherSpecs = [];

  for (const [key, val] of Object.entries(options || {})) {
    if (!val) continue;
    const readableKey = dimensionMap[key] || key;
    mappedOptions[readableKey] = val;

    const lowerKey = String(readableKey).toLowerCase();
    if (COLOR_LABELS.includes(lowerKey)) {
      extractedColor = String(val);
    } else if (MATERIAL_LABELS.includes(lowerKey)) {
      extractedMaterial = String(val);
    } else {
      otherSpecs.push(`${readableKey}: ${val}`);
    }
  }

  const nextData = {
    ...(formData.value || {}),
    name: product.name || '',
    brand: product.brand || '',
    series: product.series || '',
    sku: variant.sku || '',
    color: extractedColor || '',
    material: extractedMaterial || '',
    size: otherSpecs.join('，') || '',
  };

  if (boundProduct.value.mainImage) {
    nextData.files = [
      {
        url: boundProduct.value.mainImage,
        isLocal: false,
      },
    ];
  }

  formData.value = nextData;
  boundProductVariant.value = mappedOptions;
  currentIdempotencyKey = createIdempotencyKey();
  clearProductFetchError();
};

const unbindProduct = () => {
  boundProduct.value = null;
  selectedProductId.value = null;
  boundProductVariant.value = null;
  boundAvailableQty.value = null;
  boundReplenishmentQty.value = 0;
  showBindingEditor.value = true;
  currentIdempotencyKey = createIdempotencyKey();
  clearProductFetchError();
};

const moveSingleBoundToBag = () => {
  if (!boundProduct.value?.id || !boundProduct.value?.variantId) return;
  const specLabel = boundProductVariant.value
    ? Object.values(boundProductVariant.value).filter(Boolean).join(' / ')
    : '';
  const qty = Math.max(1, Math.trunc(Number(formData.value?.quantity || 1)));
  const stock = boundAvailableQty.value ?? 0;
  const res = addBagItem({
    productId: boundProduct.value.id,
    variantId: boundProduct.value.variantId,
    productName: boundProduct.value.name,
    brand: boundProduct.value.brand || '',
    series: boundProduct.value.series || '',
    sku: boundProduct.value.sku || '',
    specLabel,
    color: formData.value?.color || '',
    size: formData.value?.size || '',
    material: formData.value?.material || '',
    imageUrl: boundProduct.value.mainImage || null,
    availableStock: stock,
    replenishmentQuantity: boundReplenishmentQty.value,
    preorderQty: qty,
  });
  if (!res.ok) {
    addToast({ message: t('sales.bag.fullLimit', '预订袋最多可添加 50 项商品'), type: 'warning' });
    return;
  }
  addToast({
    message: t('sales.preorder.movedToBagToast', '已放入预订袋，可继续挑选其他商品一起下单'),
    type: 'success',
  });
  navigateSalesWithMotion(router, '/sales', 'backward');
};

const handleRefreshBagStocks = async () => {
  await refreshBagLiveStocks(loadSalesProduct);
};

const handleResetAll = () => {
  unbindProduct();
  formData.value = {};
  submitError.value = '';
  productBindingKey.value += 1;
  addToast({ message: t('sales.preorder.resetDone', '已重置预订单表单'), type: 'info' });
};

const handleProductFetchError = (message) => {
  productFetchError.value = message || t('common.loadFailed');
};

const clearProductFetchError = () => {
  productFetchError.value = '';
};

const retryProductFetch = () => {
  productFetchError.value = '';
  productBindingKey.value += 1;
};

// 从选品页 / 商品详情页携带 query (?productId=&variantId=&qty=) 进入时自动锁定规格快照（含无货在售规格）
const hydrateProductFromRouteQuery = async () => {
  if (isBagMode.value) {
    if (bagItems.value.length > 0) {
      refreshBagLiveStocks(loadSalesProduct);
    }
    return;
  }
  const qProductId = String(route.query?.productId || '').trim();
  const qVariantId = String(route.query?.variantId || '').trim();
  const qQty = Math.max(1, Math.trunc(Number(route.query?.qty || 1)));
  if (!qProductId) return;

  hydratingFromQuery.value = true;
  let fullProduct = null;
  try {
    fullProduct = await loadSalesProduct(qProductId, { includeOutOfStock: true });
  } finally {
    hydratingFromQuery.value = false;
  }
  if (!fullProduct) {
    handleProductFetchError(t('common.loadFailed'));
    return;
  }

  const activeVariants = Array.isArray(fullProduct.variants) ? fullProduct.variants : [];
  const targetVariant =
    (qVariantId && activeVariants.find((v) => v.id === qVariantId)) ||
    activeVariants[0] ||
    null;

  if (!targetVariant) {
    handleProductFetchError(t('order.binding.variantRequired'));
    return;
  }

  handleProductSelect({
    ...fullProduct,
    selectedVariant: targetVariant,
  });
  if (qQty > 1) {
    formData.value = {
      ...formData.value,
      quantity: qQty,
    };
  }
  showBindingEditor.value = false;
};

const handleSubmitBag = async () => {
  if (bagSubmitting.value) return;
  submitError.value = '';
  const validLines = toOrderLinesPayload(bagOrderDeadline.value);
  if (validLines.length === 0) {
    submitError.value = t('sales.bag.noSubmittableItems', '预订袋中暂无可提交的在售规格');
    return;
  }

  bagSubmitting.value = true;
  try {
    // 1. 如用户补充上传了参考图，先上传拿 fileIds
    let uploadedFileIds = [];
    if (bagUploaderRef.value && bagUploadedFiles.value.length > 0) {
      const ok = await bagUploaderRef.value.uploadPendingFiles();
      if (!ok) {
        return;
      }
      await nextTick();
      uploadedFileIds = bagUploadedFiles.value
        .map((f) => f?.id || f?.fileId)
        .filter(Boolean);
    }

    const firstLine = validLines[0];
    const payload = {
      name: firstLine.name,
      brand: firstLine.brand,
      series: firstLine.series,
      sku: firstLine.sku,
      deadline: bagOrderDeadline.value || '',
      remark: bagOrderRemark.value.trim(),
      fileIds: uploadedFileIds,
      lines: validLines,
    };

    const result = await createSalesOrder(
      payload,
      (step, current, total) => {
        submitProgress.value = { step, current, total };
      },
      currentIdempotencyKey
    );

    submitProgress.value = { step: '', current: 0, total: 0 };
    const isSuccess = result === true || result?.ok === true;
    if (isSuccess) {
      clearBag();
      bagOrderDeadline.value = '';
      bagOrderRemark.value = '';
      bagUploadedFiles.value = [];
      currentIdempotencyKey = createIdempotencyKey();
      if (loadOrders) await loadOrders();
      const createdId = result?.data?.id;
      navigateSalesWithMotion(
        router,
        createdId ? `/sales/orders/${createdId}` : '/sales/orders',
        'forward'
      );
      return;
    }

    submitError.value = result?.error || t('common.loadFailed');
  } finally {
    bagSubmitting.value = false;
  }
};

const handleSubmit = async (payload) => {
  submitError.value = '';
  const handleProgress = (step, current, total) => {
    submitProgress.value = { step, current, total };
  };

  const nextPayload = { ...payload };
  if (selectedProductId.value) {
    if (!boundProduct.value?.variantId) {
      addToast({ message: t('order.binding.variantRequired'), type: 'error' });
      return false;
    }
    nextPayload.productId = selectedProductId.value;
    nextPayload.variantId = boundProduct.value.variantId;
    if (boundAvailableQty.value !== null) {
      nextPayload.stockSnapshot = boundAvailableQty.value;
    }
  }

  const result = await createSalesOrder(nextPayload, handleProgress, currentIdempotencyKey);
  const isSuccess = result === true || result?.ok === true;

  submitProgress.value = { step: '', current: 0, total: 0 };

  if (isSuccess) {
    currentIdempotencyKey = createIdempotencyKey();
    if (loadOrders) await loadOrders();
    navigateSalesWithMotion(router, '/sales/orders', 'forward');
    return true;
  }

  submitError.value = result?.error || t('common.loadFailed');
  return false;
};

const handleCancel = () => {
  if (window.history.length > 1) {
    router.back();
  } else {
    navigateSalesWithMotion(router, '/sales', 'backward');
  }
};

watch(
  () => [route.query?.source, route.query?.productId, route.query?.variantId],
  () => {
    submitError.value = '';
    currentIdempotencyKey = createIdempotencyKey();
    hydrateProductFromRouteQuery();
  }
);

onMounted(() => {
  hydrateProductFromRouteQuery();
});

onUnmounted(() => {
  if (setPrefillData) setPrefillData(null);
});
</script>
