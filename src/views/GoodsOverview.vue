<template>
  <div class="space-y-6">
    <PermissionDeniedState
      v-if="errorCode === ErrorCode.FORBIDDEN"
      :title="t('goodsOverview.permissionDenied')"
      :description="error || t('goodsOverview.permissionDeniedDesc')"
      home-to="/admin/forbidden"
      :home-text="t('common.viewDetails')"
      @retry="() => refreshOverview({ silent: false })"
    />
    <template v-else>
      <ManagementListShell
        :title="t('sidebar.goodsOverview')"
        :description="t('goodsOverview.subtitle')"
        filters-variant="plain"
      >
        <template #actions>
          <AppButton
            variant="secondary"
            :text="t('goodsOverview.export')"
            :loading="isExportingCSV"
            :disabled="isExportingCSV"
            @click="exportCSV"
          >
            <template #icon-left>
              <AppIcon name="document-arrow-down" class="size-4" />
            </template>
          </AppButton>
        </template>

        <template #filters>
          <div class="grid w-full grid-cols-2 items-center gap-2.5 sm:flex sm:flex-wrap sm:items-center sm:gap-3">
            <FilterSelect
              v-model="filters.brand"
              :options="brandOptions"
              :placeholder="t('goodsOverview.filter.allBrands')"
              class="w-full sm:w-auto"
            />

            <FilterSelect
              v-model="filters.category"
              :options="categoryOptions"
              :placeholder="t('goodsOverview.filter.allCategories')"
              class="w-full sm:w-auto"
            />

            <label
              class="inline-flex cursor-pointer items-center gap-2 text-sm whitespace-nowrap text-(--text-secondary)"
            >
              <AppCheckbox v-model="filters.shortageOnly" />
              {{ t('goodsOverview.filter.shortageOnly') }}
            </label>

            <div class="sm:ml-auto">
              <FilterSelect
                v-model="filters.sort"
                :options="sortOptions"
                :placeholder="t('goodsOverview.sort.shortage')"
                class="w-full sm:w-auto"
              />
            </div>
          </div>
        </template>

        <template #content>
          <div
            v-if="showRequestErrorState"
            class="rounded-2xl border border-(--border-color) bg-(--bg-card) p-8"
          >
            <EmptyState
              tone="danger"
              :title="t('common.error.network_error')"
              :description="error || t('common.text.load_failed')"
            >
              <template #action>
                <AppButton variant="secondary" :text="t('common.action.retry')" @click="() => refreshOverview({ silent: false })" />
              </template>
            </EmptyState>
          </div>
          <template v-else>
            <!-- ===== 管道概览卡片：骨架屏 or 真实数据 ===== -->
            <StatGroup :columns="4">
              <template v-if="loading && !summary">
                <Skeleton v-for="i in 4" :key="'sk-card-' + i" template="stat-card" />
              </template>

              <template v-else-if="summary">
                <MetricTile
                  :label="t('goodsOverview.pipeline.confirmed')"
                  :value="summaryByStatus.confirmed.products"
                  icon="clipboard-document-check"
                  tone="warning"
                  flat
                >
                  <template #meta>
                    <span>{{
                      t('goodsOverview.orderCount', { count: summaryByStatus.confirmed.count })
                    }}</span>
                    <span class="text-(--text-muted)">·</span>
                    <span>{{ summaryByStatus.confirmed.qty }} {{ t('goodsOverview.unit') }}</span>
                  </template>
                </MetricTile>

                <MetricTile
                  :label="t('goodsOverview.pipeline.production')"
                  :value="summaryByStatus.production.products"
                  icon="beaker"
                  tone="info"
                  flat
                >
                  <template #meta>
                    <span>{{
                      t('goodsOverview.orderCount', { count: summaryByStatus.production.count })
                    }}</span>
                    <span class="text-(--text-muted)">·</span>
                    <span>{{ summaryByStatus.production.qty }} {{ t('goodsOverview.unit') }}</span>
                  </template>
                </MetricTile>

                <MetricTile
                  :label="t('goodsOverview.pipeline.shipping')"
                  :value="summaryByStatus.shipping.products"
                  icon="building-storefront"
                  tone="primary"
                  flat
                >
                  <template #meta>
                    <span>{{
                      t('goodsOverview.orderCount', { count: summaryByStatus.shipping.count })
                    }}</span>
                    <span class="text-(--text-muted)">·</span>
                    <span>{{ summaryByStatus.shipping.qty }} {{ t('goodsOverview.unit') }}</span>
                  </template>
                </MetricTile>

                <MetricTile
                  :label="t('goodsOverview.pipeline.arrived')"
                  :value="summaryByStatus.arrived.products"
                  icon="check"
                  tone="success"
                  flat
                >
                  <template #meta>
                    <span>{{
                      t('goodsOverview.orderCount', { count: summaryByStatus.arrived.count })
                    }}</span>
                    <span class="text-(--text-muted)">·</span>
                    <span>{{ summaryByStatus.arrived.qty }} {{ t('goodsOverview.unit') }}</span>
                  </template>
                </MetricTile>
              </template>
            </StatGroup>

            <!-- ===== 总需求 + 缺货摘要：骨架屏 or 真实数据 ===== -->
            <SummaryStrip v-if="loading && !summary" flat>
              <Skeleton width="7rem" height="5" />
              <div class="h-5 w-px bg-(--border-color)"></div>
              <Skeleton width="6rem" height="5" />
              <div class="h-5 w-px bg-(--border-color)"></div>
              <Skeleton width="6rem" height="5" />
            </SummaryStrip>
            <SummaryStrip v-else-if="summary" flat>
              <div class="flex items-center gap-2 whitespace-nowrap">
                <span class="text-secondary text-sm"
                  >{{ t('goodsOverview.summary.totalProducts') }}:</span
                >
                <span class="font-semibold text-(--text-main)">{{ summary.totalProducts }}</span>
              </div>
              <div class="hidden h-5 w-px bg-(--border-color) sm:block"></div>
              <div class="flex items-center gap-2 whitespace-nowrap">
                <span class="text-secondary text-sm"
                  >{{ t('goodsOverview.summary.totalDemand') }}:</span
                >
                <span class="font-semibold text-(--text-main)">{{ summary.totalDemand }}</span>
              </div>
              <div class="hidden h-5 w-px bg-(--border-color) sm:block"></div>
              <div class="flex items-center gap-2 whitespace-nowrap">
                <span class="text-secondary text-sm"
                  >{{ t('goodsOverview.summary.shortageCount') }}:</span
                >
                <span class="text-danger font-semibold">{{ summary.shortageCount }}</span>
              </div>
            </SummaryStrip>

            <!-- ===== 数据表格：AppTable（桌面端） ===== -->
            <div class="hidden lg:block">
              <AppTable
                :columns="columns"
              :data="items"
              :loading="loading"
              :aria-label="t('sidebar.goodsOverview')"
              :empty-text="t('goodsOverview.empty')"
              virtual
              virtual-height="640px"
              :estimate-size="64"
              no-border
            >
              <!-- 复选框列头 -->
              <template #header-selection>
                <AppCheckbox :checked="isAllSelected" @change="toggleSelectAll" />
              </template>

              <!-- 复选框列内容 -->
              <template #cell-selection="{ row: item }">
                <AppCheckbox :checked="isSelected(item)" @change="toggleSelect(item)" />
              </template>

              <!-- 商品名称列 -->
              <template #cell-name="{ row: item }">
                <div class="flex items-center gap-2.5">
                  <div
                    class="size-8 shrink-0 overflow-hidden rounded-lg border border-(--border-subtle) bg-(--bg-muted)"
                  >
                    <AppImage
                      v-if="getItemImageSrc(item)"
                      :src="getItemImageSrc(item)"
                      :alt="item.name"
                      class="size-full"
                    />
                    <div
                      v-else
                      class="flex size-full items-center justify-center text-(--text-muted)"
                    >
                      <AppIcon name="photo" class="size-4" />
                    </div>
                  </div>
                  <div>
                    <div class="max-w-[150px] truncate font-medium text-(--text-main)" :title="item.name">
                      {{ item.name }}
                    </div>
                    <div
                      v-if="item.variantLabel"
                      class="max-w-[180px] truncate text-xs text-(--text-secondary)"
                      :title="item.variantLabel"
                    >
                      {{ item.variantLabel }}
                    </div>
                  </div>
                </div>
              </template>

              <!-- SKU -->
              <template #cell-sku="{ row: item }">
                <AppTableCodeChip :value="item.sku" max-width="11rem" />
              </template>

              <!-- 品牌 (响应式处理) -->
              <template #cell-brand="{ row: item }">
                <span class="text-(--text-secondary)">{{ item.brand || '-' }}</span>
              </template>

              <!-- 库存 -->
              <template #cell-stockQuantity="{ row: item }">
                <span class="font-medium text-(--text-main)">{{ item.stockQuantity }}</span>
              </template>

              <!-- 待订货 -->
              <template #cell-confirmedQty="{ row: item }">
                <span v-if="item.confirmedQty > 0" class="text-warning font-medium">{{
                  item.confirmedQty
                }}</span>
                <span v-else class="text-(--text-muted)">-</span>
              </template>

              <!-- 生产中 -->
              <template #cell-productionQty="{ row: item }">
                <span v-if="item.productionQty > 0" class="text-info font-medium">{{
                  item.productionQty
                }}</span>
                <span v-else class="text-(--text-muted)">-</span>
              </template>

              <!-- 运输中 -->
              <template #cell-shippingQty="{ row: item }">
                <span v-if="item.shippingQty > 0" class="font-medium text-(--color-primary-text)">{{
                  item.shippingQty
                }}</span>
                <span v-else class="text-(--text-muted)">-</span>
              </template>

              <!-- 已到货 -->
              <template #cell-arrivedQty="{ row: item }">
                <span v-if="item.arrivedQty > 0" class="text-success font-medium">{{
                  item.arrivedQty
                }}</span>
                <span v-else class="text-(--text-muted)">-</span>
              </template>

              <!-- 总需求 -->
              <template #cell-totalDemand="{ row: item }">
                <span class="font-semibold text-(--text-main)">{{ item.totalDemand }}</span>
              </template>

              <!-- 缺口 -->
              <template #cell-shortage="{ row: item }">
                <span
                  :class="['font-bold', item.shortage > 0 ? 'text-danger' : 'text-(--text-muted)']"
                >
                  {{ item.shortage > 0 ? '+' + item.shortage : item.shortage }}
                </span>
              </template>

              <!-- 入货成本 -->
              <template #cell-avgUnitCost="{ row: item }">
                <span class="font-mono text-(--text-secondary)">
                  {{ item.avgUnitCost > 0 ? formatCurrency(item.avgUnitCost) : '-' }}
                </span>
              </template>

              <!-- 运费分摊 -->
              <template #cell-avgFreight="{ row: item }">
                <span class="font-mono text-(--text-secondary)">
                  {{ item.avgFreight > 0 ? formatCurrency(item.avgFreight) : '-' }}
                </span>
              </template>

              <!-- 到岸成本 -->
              <template #cell-landedCost="{ row: item }">
                <span v-if="item.landedCost > 0" class="font-mono font-semibold text-(--text-main)"
                  >{{ formatCurrency(item.landedCost) }}</span
                >
                <span v-else class="text-(--text-muted)">-</span>
              </template>

              <!-- 状态标签 -->
              <template #cell-status="{ row: item }">
                <AppTableStatusPill v-bind="resolveGoodsStatusPill(item)" size="sm" />
              </template>
              </AppTable>
            </div>

            <!-- ===== 移动端卡片视图 (<lg)：避免宽表横向滚动 ===== -->
            <div class="space-y-3 lg:hidden">
              <template v-if="loading && items.length === 0">
                <div
                  v-for="i in 3"
                  :key="`goods-mobile-skeleton-${i}`"
                  class="rounded-xl border border-(--border-color) bg-(--bg-card) p-4"
                >
                  <Skeleton height="4" width="2/3" />
                  <Skeleton class="mt-3" height="16" />
                </div>
              </template>
              <EmptyState v-else-if="items.length === 0" :title="t('goodsOverview.empty')" />
              <article
                v-for="item in items"
                :key="`goods-mobile-${item.id}`"
                class="rounded-xl border p-3.5 transition-colors"
                :class="
                  isSelected(item)
                    ? 'border-primary bg-primary/5 ring-primary/20 ring-1'
                    : 'border-(--border-color) bg-(--bg-card)'
                "
              >
                <div class="flex items-start gap-3">
                  <AppCheckbox
                    :checked="isSelected(item)"
                    :aria-label="item.name"
                    @change="toggleSelect(item)"
                  />
                  <div
                    class="size-10 shrink-0 overflow-hidden rounded-lg border border-(--border-subtle) bg-(--bg-muted)"
                  >
                    <AppImage
                      v-if="getItemImageSrc(item)"
                      :src="getItemImageSrc(item)"
                      :alt="item.name"
                      class="size-full"
                    />
                    <div
                      v-else
                      class="flex size-full items-center justify-center text-(--text-muted)"
                    >
                      <AppIcon name="photo" class="size-4" />
                    </div>
                  </div>
                  <div class="min-w-0 flex-1">
                    <div class="flex items-start justify-between gap-2">
                      <div class="min-w-0">
                        <div class="truncate font-medium text-(--text-main)">{{ item.name }}</div>
                        <div
                          v-if="item.variantLabel"
                          class="truncate text-xs text-(--text-secondary)"
                        >
                          {{ item.variantLabel }}
                        </div>
                      </div>
                      <AppTableStatusPill v-bind="resolveGoodsStatusPill(item)" size="sm" />
                    </div>
                    <div
                      class="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-(--text-secondary)"
                    >
                      <AppTableCodeChip v-if="item.sku" :value="item.sku" max-width="9rem" />
                      <span v-if="item.brand" class="truncate">{{ item.brand }}</span>
                    </div>
                  </div>
                </div>
                <div class="mt-3 grid grid-cols-3 gap-2 text-xs">
                  <div class="rounded-lg bg-(--bg-muted)/50 px-2.5 py-2">
                    <div class="text-(--text-secondary)">{{ t('goodsOverview.table.stock') }}</div>
                    <div class="mt-0.5 font-semibold text-(--text-main)">
                      {{ item.stockQuantity }}
                    </div>
                  </div>
                  <div class="rounded-lg bg-(--bg-muted)/50 px-2.5 py-2">
                    <div class="text-(--text-secondary)">
                      {{ t('goodsOverview.table.totalDemand') }}
                    </div>
                    <div class="mt-0.5 font-semibold text-(--text-main)">
                      {{ item.totalDemand }}
                    </div>
                  </div>
                  <div class="rounded-lg bg-(--bg-muted)/50 px-2.5 py-2">
                    <div class="text-(--text-secondary)">
                      {{ t('goodsOverview.table.shortage') }}
                    </div>
                    <div
                      class="mt-0.5 font-semibold"
                      :class="item.shortage > 0 ? 'text-danger' : 'text-(--text-muted)'"
                    >
                      {{ item.shortage > 0 ? '+' + item.shortage : item.shortage }}
                    </div>
                  </div>
                </div>
                <div
                  v-if="hasPipelineQty(item)"
                  class="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px]"
                >
                  <span
                    v-if="item.confirmedQty > 0"
                    class="bg-(--color-warning-bg) text-(--color-warning-text) rounded-full px-2 py-0.5 font-medium"
                  >
                    {{ t('goodsOverview.pipeline.confirmed') }} {{ item.confirmedQty }}
                  </span>
                  <span
                    v-if="item.productionQty > 0"
                    class="bg-(--color-info-bg) text-(--color-info-text) rounded-full px-2 py-0.5 font-medium"
                  >
                    {{ t('goodsOverview.pipeline.production') }} {{ item.productionQty }}
                  </span>
                  <span
                    v-if="item.shippingQty > 0"
                    class="bg-primary/10 text-(--color-primary-text) rounded-full px-2 py-0.5 font-medium"
                  >
                    {{ t('goodsOverview.pipeline.shipping') }} {{ item.shippingQty }}
                  </span>
                  <span
                    v-if="item.arrivedQty > 0"
                    class="bg-(--color-success-bg) text-(--color-success-text) rounded-full px-2 py-0.5 font-medium"
                  >
                    {{ t('goodsOverview.pipeline.arrived') }} {{ item.arrivedQty }}
                  </span>
                </div>
              </article>
            </div>

            <!-- ===== 浮动操作栏 ===== -->
            <FloatingSelectionBar :visible="selectedItems.length > 0">
              <template #summary>
                <span class="text-sm font-medium text-(--text-main)">
                  {{ t('product.batch.selected', { count: selectedItems.length }) }}
                </span>
              </template>
              <template #default>
                <!-- 创建采购单 -->
                <AppButton
                  variant="primary"
                  size="sm"
                  :disabled="isCreatingPO"
                  @click="handleCreatePO"
                >
                  <template #icon-left>
                    <AppIcon
                      v-if="isCreatingPO"
                      name="spinner"
                      class="size-4 animate-spin text-(--text-inverse)"
                    />
                  </template>
                  {{ t('goodsOverview.batch.createPO') }}
                </AppButton>

                <!-- 分隔线 -->
                <div class="h-6 w-px bg-(--border-color)" />

                <!-- 批量上架 -->
                <AppButton
                  variant="outline"
                  size="sm"
                  :disabled="batchStatusProcessing"
                  class="border-success/30 bg-success/10 text-success hover:border-success/40 hover:bg-success/15 hover:text-success"
                  @click="handleBatchActivate"
                >
                  <template #icon-left>
                    <AppIcon
                      v-if="batchStatusProcessing"
                      name="spinner"
                      class="size-4 animate-spin"
                    />
                    <AppIcon v-else name="check-circle" class="size-4" />
                  </template>
                  {{ t('product.batch.activate') }}
                </AppButton>

                <!-- 批量下架 -->
                <AppButton
                  variant="outline"
                  size="sm"
                  :disabled="batchStatusProcessing"
                  class="border-warning/30 bg-warning/10 text-warning hover:border-warning/40 hover:bg-warning/15 hover:text-warning"
                  @click="handleBatchDeactivate"
                >
                  <template #icon-left>
                    <AppIcon
                      v-if="batchStatusProcessing"
                      name="spinner"
                      class="size-4 animate-spin"
                    />
                    <AppIcon v-else name="x-circle" class="size-4" />
                  </template>
                  {{ t('product.batch.deactivate') }}
                </AppButton>

                <!-- 分隔线 -->
                <div class="h-6 w-px bg-(--border-color)" />

                <!-- 取消选择 -->
                <AppButton
                  variant="ghost"
                  size="sm"
                  :disabled="isCreatingPO || batchStatusProcessing"
                  @click="clearSelection"
                >
                  {{ t('product.batch.deselectAll') }}
                </AppButton>
              </template>
            </FloatingSelectionBar>
          </template>
        </template>
      </ManagementListShell>

      <!-- 批量状态变更确认弹窗 -->
      <ConfirmDialog
        v-model="batchConfirmData.show"
        :title="batchConfirmData.title"
        :message="batchConfirmData.message"
        :type="batchConfirmData.type"
        :loading="batchConfirmData.loading"
        @confirm="batchConfirmData.onConfirm"
      />
    </template>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onActivated, onDeactivated, onUnmounted, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useAuth } from '@/composables/useAuth';
import { useAI } from '@/composables/useAI';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { useGoodsOverview } from '@/composables/useGoodsOverview';
import { API } from '@/utils/constants';
import { ErrorCode } from '@/utils/error-codes';
import { extractErrorMessage } from '@/utils/api-helpers';
import AppImage from '@/components/ui/AppImage.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppCheckbox from '@/components/ui/AppCheckbox.vue';
import AppTable from '@/components/ui/AppTable.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import FilterSelect from '@/design-system/composed/FilterSelect.vue';
import MetricTile from '@/design-system/composed/MetricTile.vue';
import StatGroup from '@/design-system/composed/StatGroup.vue';
import SummaryStrip from '@/design-system/composed/SummaryStrip.vue';
import FloatingSelectionBar from '@/design-system/composed/FloatingSelectionBar.vue';
import ManagementListShell from '@/design-system/patterns/ManagementListShell.vue';
import AppTableCodeChip from '@/components/ui/AppTableCodeChip.vue';
import AppTableStatusPill from '@/components/ui/AppTableStatusPill.vue';
import { resolvePrimaryProductImageSrc } from '@/components/product/image-resolver';
import { formatCurrency } from '@/utils/formatters';

const { t } = useI18n();
const { addToast } = useToast();
const { authFetch } = useAuth();
const { setContext } = useAI();
const { publishDomainRefresh, subscribeModule, getTopicVersion } = useAppRefreshBus();
const router = useRouter();
const {
  items,
  summary,
  loading,
  error,
  errorCode,
  filters,
  availableFilters,
  selectedItems,
  isAllSelected,
  toggleSelect,
  toggleSelectAll,
  isSelected,
  clearSelection,
  exportCSV,
  isExportingCSV,
  createPOFromSelected,
  isCreatingPO,
  init,
} = useGoodsOverview();

// 批量状态变更
const batchStatusProcessing = ref(false);
const batchConfirmData = ref({
  show: false,
  title: '',
  message: '',
  type: 'primary',
  loading: false,
  onConfirm: () => {},
});

/**
 * 批量变更变体状态
 */
const handleBatchStatusChange = async (status) => {
  if (batchStatusProcessing.value || selectedItems.value.length === 0) return;

  const variantIds = selectedItems.value.map((item) => item.variantId).filter(Boolean);

  if (variantIds.length === 0) {
    addToast({ message: t('goodsOverview.toast.selectProductWithVariant', '请选择包含规格的商品'), type: 'error' });
    return;
  }

  batchStatusProcessing.value = true;
  try {
    const res = await authFetch(API.MANAGE_PRODUCT_BATCH_STATUS, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ variantIds, status }),
    });
    const result = await res.json();

    if (result.success) {
      addToast({
        message:
          status === 'active'
            ? t('product.batch.activateSuccess')
            : t('product.batch.deactivateSuccess'),
        type: 'success',
      });
      clearSelection();
      publishDomainRefresh('products');
      await init({ silent: true });
    } else {
      addToast({
        message: result.message || result.error || t('common.operationFailed'),
        type: 'error',
      });
    }
  } catch (e) {
    addToast({ message: extractErrorMessage(e, t('common.networkError')), type: 'error' });
  } finally {
    batchStatusProcessing.value = false;
  }
};

/**
 * 批量上架（带确认）
 */
const handleBatchActivate = () => {
  if (batchStatusProcessing.value || selectedItems.value.length === 0) return;

  // 确认弹窗数量必须等于实际提交的变体数：无规格行会被 filter 掉
  const count = selectedItems.value.map((item) => item.variantId).filter(Boolean).length;
  batchConfirmData.value = {
    show: true,
    title: t('product.batch.activate'),
    message: t('product.batch.activateConfirm', { count }),
    type: 'primary',
    loading: false,
    onConfirm: async () => {
      batchConfirmData.value.loading = true;
      try {
        await handleBatchStatusChange('active');
        batchConfirmData.value.show = false;
      } finally {
        batchConfirmData.value.loading = false;
      }
    },
  };
};

/**
 * 批量下架（带确认）
 */
const handleBatchDeactivate = () => {
  if (batchStatusProcessing.value || selectedItems.value.length === 0) return;

  // 同上：确认数量与实际提交的变体数保持一致
  const count = selectedItems.value.map((item) => item.variantId).filter(Boolean).length;
  batchConfirmData.value = {
    show: true,
    title: t('product.batch.deactivate'),
    message: t('product.batch.deactivateConfirm', { count }),
    type: 'warning',
    loading: false,
    onConfirm: async () => {
      batchConfirmData.value.loading = true;
      try {
        await handleBatchStatusChange('archived');
        batchConfirmData.value.show = false;
      } finally {
        batchConfirmData.value.loading = false;
      }
    },
  };
};

const columns = computed(() => [
  { key: 'selection', label: '', width: '40px' },
  { key: 'name', label: t('goodsOverview.table.name'), width: '240px', minWidth: '240px' },
  {
    key: 'sku',
    label: t('goodsOverview.table.sku'),
    kind: 'identifier',
    width: '180px',
    maxWidth: '180px',
  },
  {
    key: 'brand',
    label: t('goodsOverview.table.brand'),
    headerClass: 'hidden md:table-cell',
    cellClass: 'hidden md:table-cell',
  },
  { key: 'stockQuantity', label: t('goodsOverview.table.stock'), kind: 'numeric', align: 'center' },
  {
    key: 'confirmedQty',
    label: t('goodsOverview.pipeline.confirmed'),
    kind: 'numeric',
    align: 'center',
    class: 'text-warning',
  },
  {
    key: 'productionQty',
    label: t('goodsOverview.pipeline.production'),
    kind: 'numeric',
    align: 'center',
    class: 'text-info',
  },
  {
    key: 'shippingQty',
    label: t('goodsOverview.pipeline.shipping'),
    kind: 'numeric',
    align: 'center',
    class: 'text-(--color-primary-text)',
  },
  {
    key: 'arrivedQty',
    label: t('goodsOverview.pipeline.arrived'),
    kind: 'numeric',
    align: 'center',
    class: 'text-success',
  },
  {
    key: 'totalDemand',
    label: t('goodsOverview.table.totalDemand'),
    kind: 'numeric',
    align: 'center',
  },
  { key: 'shortage', label: t('goodsOverview.table.shortage'), kind: 'numeric', align: 'center' },
  {
    key: 'avgUnitCost',
    label: t('goodsOverview.table.unitCost'),
    kind: 'numeric',
    align: 'center',
    headerClass: 'hidden lg:table-cell',
    cellClass: 'hidden lg:table-cell',
  },
  {
    key: 'avgFreight',
    label: t('goodsOverview.table.freight'),
    kind: 'numeric',
    align: 'center',
    headerClass: 'hidden lg:table-cell',
    cellClass: 'hidden lg:table-cell',
  },
  {
    key: 'landedCost',
    label: t('goodsOverview.table.landedCost'),
    kind: 'numeric',
    align: 'center',
    headerClass: 'hidden lg:table-cell',
    cellClass: 'hidden lg:table-cell',
  },
  {
    key: 'status',
    label: t('goodsOverview.table.status'),
    kind: 'status',
    align: 'center',
    width: '96px',
    maxWidth: '96px',
  },
]);

const brandOptions = computed(() => [
  { value: '', label: t('goodsOverview.filter.allBrands') },
  ...(availableFilters.value?.brands || []).map((brand) => ({ value: brand, label: brand })),
]);

const categoryOptions = computed(() => [
  { value: '', label: t('goodsOverview.filter.allCategories') },
  ...(availableFilters.value?.categories || []).map((category) => ({
    value: category,
    label: category,
  })),
]);

const sortOptions = computed(() => [
  { value: 'shortage', label: t('goodsOverview.sort.shortage') },
  { value: 'demand', label: t('goodsOverview.sort.demand') },
  { value: 'name', label: t('goodsOverview.sort.name') },
  { value: 'cost', label: t('goodsOverview.sort.cost') },
]);

const summaryByStatus = computed(() => ({
  confirmed: {
    products: summary.value?.byStatus?.confirmed?.products || 0,
    count: summary.value?.byStatus?.confirmed?.count || 0,
    qty: summary.value?.byStatus?.confirmed?.qty || 0,
  },
  production: {
    products: summary.value?.byStatus?.production?.products || 0,
    count: summary.value?.byStatus?.production?.count || 0,
    qty: summary.value?.byStatus?.production?.qty || 0,
  },
  shipping: {
    products: summary.value?.byStatus?.shipping?.products || 0,
    count: summary.value?.byStatus?.shipping?.count || 0,
    qty: summary.value?.byStatus?.shipping?.qty || 0,
  },
  arrived: {
    products: summary.value?.byStatus?.arrived?.products || 0,
    count: summary.value?.byStatus?.arrived?.count || 0,
    qty: summary.value?.byStatus?.arrived?.qty || 0,
  },
}));

const showRequestErrorState = computed(
  () => !loading.value && Boolean(error.value) && errorCode.value !== ErrorCode.FORBIDDEN
);

const getItemImageSrc = (item) => resolvePrimaryProductImageSrc({ images: item?.images || [] });

const resolveGoodsStatusPill = (item) => {
  if (item.shortage > 0) {
    return { variant: 'danger', label: t('goodsOverview.status.shortage') };
  }
  if ((item.availableQuantity ?? item.stockQuantity) < item.alertThreshold) {
    return { variant: 'warning', label: t('goodsOverview.status.warning') };
  }
  return { variant: 'success', label: t('goodsOverview.status.sufficient') };
};

const hasPipelineQty = (item) =>
  Number(item.confirmedQty || 0) +
    Number(item.productionQty || 0) +
    Number(item.shippingQty || 0) +
    Number(item.arrivedQty || 0) >
  0;

const handleCreatePO = async () => {
  if (isCreatingPO.value) return;
  const firstSelectedVariantId =
    selectedItems.value[0]?.variantId || selectedItems.value[0]?.id || null;
  const result = await createPOFromSelected();
  if (result.success) {
    addToast({ type: 'success', message: t('goodsOverview.toast.poCreated') });
    const query = { id: result.data.id };
    if (firstSelectedVariantId) query.variantId = firstSelectedVariantId;
    router.push({ name: 'PurchaseOrders', query });
  } else {
    addToast({ type: 'error', message: result.error || t('goodsOverview.toast.poCreateFailed', '生成采购单失败') });
  }
};

let initialized = false;
let lastGoodsVersion = getTopicVersion('goodsOverview');
let lastOrdersVersion = getTopicVersion('orders');
let stopGoodsSubscription = null;
let stopOrdersSubscription = null;

const syncSeenVersions = () => {
  lastGoodsVersion = getTopicVersion('goodsOverview');
  lastOrdersVersion = getTopicVersion('orders');
};

const refreshOverview = async ({ silent = false } = {}) => {
  syncSeenVersions();
  await init({ silent });
  syncSeenVersions();
};

const startRefreshSubscriptions = () => {
  if (!stopGoodsSubscription) {
    stopGoodsSubscription = subscribeModule('goodsOverview', () => {
      void refreshOverview({ silent: true });
    });
  }
  if (!stopOrdersSubscription) {
    stopOrdersSubscription = subscribeModule('orders', () => {
      void refreshOverview({ silent: true });
    });
  }
};

const stopRefreshSubscriptions = () => {
  stopGoodsSubscription?.();
  stopGoodsSubscription = null;
  stopOrdersSubscription?.();
  stopOrdersSubscription = null;
};

onMounted(() => {
  startRefreshSubscriptions();
  if (!initialized) {
    initialized = true;
    void refreshOverview({ silent: false });
  }
});

// Keep-Alive 切回仅在失活期间有业务领域版本变更时静默补刷，避免无意义全量重载与骨架闪烁
onActivated(() => {
  startRefreshSubscriptions();
  if (!initialized) {
    initialized = true;
    void refreshOverview({ silent: false });
    return;
  }
  const dirty =
    getTopicVersion('goodsOverview') !== lastGoodsVersion ||
    getTopicVersion('orders') !== lastOrdersVersion;
  if (dirty) {
    void refreshOverview({ silent: true });
  }
});

watch(selectedItems, (items) => {
  const first = (items || [])[0] || null;
  if (first) {
    setContext({
      selectedId: first.variantId || first.id || null,
      selectedType: 'variant',
    });
    return;
  }
  setContext({
    selectedId: null,
    selectedType: null,
  });
});

onDeactivated(() => {
  stopRefreshSubscriptions();
  setContext({
    selectedId: null,
    selectedType: null,
  });
});

onUnmounted(() => {
  stopRefreshSubscriptions();
});
</script>

