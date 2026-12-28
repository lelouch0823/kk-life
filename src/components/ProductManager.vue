<template>
  <ManagementListShell
    :title="t('product.manager.title')"
    :description="t('product.manager.subtitle')"
  >
    <template #actions>
      <!-- 销售端风格统一胶囊操作区：视图切换 + 分类管理 + 导入导出统计 + 创建商品 -->
      <div class="flex flex-wrap items-center gap-2">
        <!-- 表格 / 画廊视图切换胶囊（统一迁移至 SegmentedControl 原语） -->
        <SegmentedControl
          :model-value="viewMode"
          :options="viewModeOptions"
          size="sm"
          icon-only
          :aria-label="t('product.filterDrawer.viewTable')"
          @update:model-value="setViewMode"
        />

        <!-- 分类管理抽屉入口（按 products:manage 门控，只读角色不暴露分类写操作） -->
        <AppButton
          v-if="canManageProducts"
          type="button"
          variant="surface"
          size="sm"
          shape="pill"
          data-testid="product-category-manage-trigger"
          class="h-9 max-sm:size-9 max-sm:px-0"
          :title="t('product.categoryTree.manageButton')"
          :aria-label="t('product.categoryTree.manageButton')"
          @click="showCategoryDrawer = true"
        >
          <template #icon-left>
            <AppIcon name="folder" class="size-4 text-(--color-primary-text)" />
          </template>
          <span class="hidden sm:inline">{{ t('product.categoryTree.manageButton') }}</span>
        </AppButton>

        <!-- 导入 / 导出 / 统计轻量工具胶囊（导入/导出按 products:manage 门控） -->
        <div
          class="inline-flex items-center rounded-full border border-(--border-color) bg-(--bg-card) p-0.5"
        >
          <AppButton
            v-if="canManageProducts"
            type="button"
            data-testid="product-import-trigger"
            variant="ghost"
            size="sm"
            shape="circle"
            icon-only
            class="text-(--text-secondary) hover:text-info"
            :title="t('product.action.import')"
            :aria-label="t('product.action.import')"
            @click="showImportModal = true"
          >
            <AppIcon name="arrow-up-tray" class="size-4" />
          </AppButton>

          <AppButton
            v-if="canManageProducts"
            type="button"
            data-testid="product-export-trigger"
            variant="ghost"
            size="sm"
            shape="circle"
            icon-only
            class="text-(--text-secondary) hover:text-info"
            :title="t('product.action.export')"
            :aria-label="t('product.action.export')"
            @click="handleExport"
          >
            <AppIcon name="arrow-down-tray" class="size-4" />
          </AppButton>

          <AppButton
            type="button"
            variant="ghost"
            size="sm"
            shape="circle"
            icon-only
            class="text-(--text-secondary) hover:text-(--color-primary-text)"
            :title="t('product.manager.stats_overview')"
            :aria-label="t('product.manager.stats_overview')"
            @click="showStatsModal = true"
          >
            <AppIcon name="chart-bar" class="size-4" />
          </AppButton>
        </div>

        <!-- 主操作：创建商品（按 products:manage 门控并补齐移动端无障碍名称） -->
        <AppButton
          v-if="canManageProducts"
          type="button"
          data-testid="product-create-trigger"
          variant="primary"
          size="sm"
          shape="pill"
          class="h-9 px-4 whitespace-nowrap shadow-sm max-sm:size-9 max-sm:px-0"
          :title="t('product.action.create')"
          :aria-label="t('product.action.create')"
          @click="handleCreate"
        >
          <template #icon-left>
            <AppIcon name="plus" class="size-4" />
          </template>
          <span class="hidden sm:inline">{{ t('product.action.create') }}</span>
        </AppButton>
      </div>
    </template>

    <template #filters>
      <div class="w-full min-w-0 space-y-3">
        <!-- 1. 销售端同款智能搜索条（支持拼音首字母、SPU/供应商款号联想、历史搜索、猜你想搜、以图搜图与筛选抽屉入口） -->
        <ProductSearchBar
          v-model="filters.search"
          :active-filter-count="activeFilterCount"
          :visual-search-enabled="visualSearchEnabled"
          :visual-active="visualMode"
          @search="handleSearchSubmit"
          @open-filters="showFilterDrawer = true"
          @open-visual="triggerVisualFilePick"
          @select-category="handleSuggestSelectCategory"
          @select-brand="handleSuggestSelectBrand"
          @select-product="handleSuggestSelectProduct"
        />

        <!-- 2. 销售端同款横向快捷筛选胶囊栏（状态/库存 + 一级品类） -->
        <div
          class="scrollbar-hide flex items-center gap-1.5 overflow-x-auto pb-0.5 sm:flex-wrap sm:overflow-visible"
          data-testid="product-quick-filter-rail"
        >
          <AppButton
            type="button"
            size="sm"
            shape="pill"
            :variant="isAllQuickFilterActive ? 'primary' : 'surface'"
            class="px-3.5"
            @click="handleSelectAllQuickFilter"
          >
            <span>{{ t('product.filters.status.all') }}</span>
            <span
              v-if="displayAllProductsTotal > 0"
              class="ml-1 font-mono text-[11px] opacity-80"
            >
              {{ displayAllProductsTotal }}
            </span>
          </AppButton>

          <AppButton
            type="button"
            size="sm"
            shape="pill"
            :variant="filters.status === 'active' ? 'primary' : 'surface'"
            @click="toggleQuickStatus('active')"
          >
            {{ t('product.filters.status.active') }}
          </AppButton>

          <AppButton
            type="button"
            size="sm"
            shape="pill"
            :variant="filters.status === 'archived' ? 'primary' : 'surface'"
            @click="toggleQuickStatus('archived')"
          >
            {{ t('product.filters.status.archived') }}
          </AppButton>

          <AppButton
            type="button"
            size="sm"
            shape="pill"
            :variant="filters.hasStock === 'low_stock' ? 'primary' : 'surface'"
            @click="toggleQuickStock('low_stock')"
          >
            {{ t('product.stats.low_stock') }}
          </AppButton>

          <AppButton
            type="button"
            size="sm"
            shape="pill"
            :variant="filters.hasStock === 'out_of_stock' ? 'primary' : 'surface'"
            @click="toggleQuickStock('out_of_stock')"
          >
            {{ t('product.filters.outOfStock') }}
          </AppButton>

          <span
            v-if="categoryTree.length > 0"
            aria-hidden="true"
            class="mx-1 h-4 w-px shrink-0 bg-(--border-color)"
          />

          <AppButton
            v-for="node in categoryTree"
            :key="node.id"
            type="button"
            size="sm"
            shape="pill"
            :variant="activeRootCategory?.id === node.id ? 'primary' : 'surface'"
            @click="handleToggleRootCategory(node)"
          >
            <span>{{ node.name }}</span>
            <span
              v-if="Number(node.product_count) > 0"
              class="ml-1 font-mono text-[11px] opacity-80"
            >
              {{ node.product_count }}
            </span>
          </AppButton>
        </div>

        <!-- 3. 二级子分类联动脉冲条（仅当所选一级品类存在子分类时展开） -->
        <div
          v-if="activeRootCategory && activeRootCategory.children && activeRootCategory.children.length > 0"
          data-testid="product-subcategory-strip"
          class="flex flex-wrap items-center gap-1.5 rounded-xl border border-(--border-color)/70 bg-(--bg-muted)/45 px-3 py-2"
        >
          <AppButton
            type="button"
            size="xs"
            shape="pill"
            :variant="filters.category === activeRootCategory.name ? 'primary' : 'ghost'"
            @click="handleCategorySelect(activeRootCategory.id)"
          >
            {{ t('product.categoryTree.allInGroupShort', { name: activeRootCategory.name }) }}
          </AppButton>

          <AppButton
            v-for="child in activeRootCategory.children"
            :key="child.id"
            type="button"
            size="xs"
            shape="pill"
            :variant="filters.category === child.name ? 'primary' : 'surface'"
            @click="handleCategorySelect(child.id)"
          >
            <span>{{ child.name }}</span>
            <span
              v-if="Number(child.product_count) > 0"
              class="ml-1 font-mono text-[10px] opacity-75"
            >
              {{ child.product_count }}
            </span>
          </AppButton>
        </div>

        <!-- 4. 以图搜图激活态横幅 -->
        <div
          v-if="visualMode"
          data-testid="product-visual-search-banner"
          class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/30 bg-primary/5 px-3.5 py-2.5"
        >
          <div class="flex min-w-0 items-center gap-3">
            <img
              v-if="visualPreviewUrl"
              :src="visualPreviewUrl"
              :alt="t('product.search.visualBannerTitle')"
              loading="lazy"
              decoding="async"
              class="size-11 shrink-0 rounded-lg border border-(--border-color) bg-(--bg-card) object-cover"
            />
            <div class="min-w-0">
              <p class="text-xs font-semibold text-(--text-main)">
                {{ t('product.search.visualBannerTitle') }}
              </p>
              <p class="truncate text-[11px] text-(--text-secondary)">
                {{ t('product.search.visualBannerSummary', { count: visualProducts.length }) }}
              </p>
            </div>
          </div>
          <div class="flex items-center gap-2">
            <AppButton
              v-if="visualRawFile"
              type="button"
              variant="surface"
              size="sm"
              shape="pill"
              @click="showVisualCropModal = true"
            >
              {{ t('product.search.visualRecrop') }}
            </AppButton>
            <AppButton
              type="button"
              variant="ghost"
              size="sm"
              shape="pill"
              class="text-(--text-secondary)"
              @click="exitVisualSearch"
            >
              <template #icon-left>
                <AppIcon name="x-mark" class="size-3.5" />
              </template>
              {{ t('product.search.visualExit') }}
            </AppButton>
          </div>
        </div>

        <!-- 5. 当前已激活筛选摘要条 -->
        <div
          v-if="activeFilterChips.length > 0"
          data-testid="product-active-filter-chips"
          class="flex flex-wrap items-center justify-between gap-2 text-xs"
        >
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="font-mono text-[11px] text-(--text-muted)">
              {{
                t('product.filterDrawer.filteredSummary', {
                  count: visualMode ? visualProducts.length : pagination.total || displayedProducts.length,
                })
              }}
            </span>
            <AppButton
              v-for="chip in activeFilterChips"
              :key="chip.key"
              type="button"
              variant="surface"
              size="xs"
              shape="pill"
              class="max-w-full gap-1 border-primary/30 bg-primary/5 text-[11px] text-(--text-main)"
              @click="removeFilterChip(chip.key)"
            >
              <span class="min-w-0 truncate">{{ chip.label }}</span>
              <AppIcon name="x-mark" class="size-3 shrink-0 text-(--text-muted)" />
            </AppButton>
          </div>

          <AppButton
            type="button"
            variant="link"
            size="xs"
            class="h-7 px-1 text-xs text-(--text-secondary) hover:text-(--color-primary-text)"
            @click="clearAllFilters"
          >
            {{ t('product.filterDrawer.clearAll') }}
          </AppButton>
        </div>
      </div>
    </template>

    <!-- Stats Modal (Popup，首次打开时按需加载统计 chunk) -->
    <Modal v-model="showStatsModal" :title="t('product.manager.stats_overview')">
      <ProductStats
        v-if="mountedOverlays.stats || showStatsModal"
        :active="showStatsModal"
        :filters="filters"
      />
    </Modal>

    <!-- 全维筛选抽屉（首次打开按需懒加载） -->
    <ProductFilterDrawer
      v-if="mountedOverlays.filterDrawer || showFilterDrawer"
      v-model="showFilterDrawer"
      :category-tree="categoryTree"
      :category-options="categoryOptions"
      :brand-options="brandOptions"
      :filters="filters"
      @apply="handleApplyDrawerFilters"
    />

    <!-- 分类管理抽屉（按 products:manage 门控且首次打开按需懒加载） -->
    <ProductCategoryDrawer
      v-if="canManageProducts && (mountedOverlays.categoryDrawer || showCategoryDrawer)"
      v-model="showCategoryDrawer"
      :nodes="categoryTree"
      :selected-id="selectedCategoryId"
      :total-product-count="displayAllProductsTotal"
      @select="handleCategorySelect"
      @add="handleCategoryAdd"
      @edit="handleCategoryEdit"
      @add-child="handleCategoryAddChild"
      @delete="handleCategoryDelete"
    />

    <!-- 以图搜图裁切弹窗（复用销售端 SalesVisualCropModal） -->
    <SalesVisualCropModal
      v-if="visualRawFile || showVisualCropModal"
      v-model="showVisualCropModal"
      :file="visualRawFile"
      :initial-crop="visualLastCrop"
      @confirm="handleVisualCropConfirm"
      @repick="triggerVisualFilePick"
    />

    <!-- Import Modal（首次打开按需懒加载，避免首屏下载 57 kB 导入引擎） -->
    <ProductImportModal
      v-if="mountedOverlays.importModal || showImportModal"
      v-model="showImportModal"
      @success="handleModalSuccess"
    />

    <!-- Export Modal（首次打开按需懒加载） -->
    <ProductExportModal
      v-if="mountedOverlays.exportModal || showExportModal"
      v-model="showExportModal"
      :filters="filters"
      :selected-ids="selectedIds"
      :default-scope="exportDefaultScope"
    />

    <!-- 批量修改商品分类弹窗 -->
    <Modal
      v-model="showBatchCategoryModal"
      :title="t('product.batch.changeCategoryTitle')"
      size="md"
      :closable="!batchProcessing"
      :close-on-backdrop="!batchProcessing"
    >
      <div class="space-y-4">
        <p class="text-sm text-(--text-secondary)">
          {{ t('product.batch.changeCategoryDesc', { count: selectedIds.length }) }}
        </p>
        <Select
          v-model="batchTargetCategoryId"
          :options="batchCategorySelectOptions"
          :placeholder="t('product.batch.selectCategoryPlaceholder')"
          :disabled="batchProcessing"
        />
      </div>
      <template #footer>
        <AppButton
          variant="secondary"
          :disabled="batchProcessing"
          @click="showBatchCategoryModal = false"
        >
          {{ t('common.cancel', '取消') }}
        </AppButton>
        <AppButton
          variant="primary"
          :loading="batchProcessing"
          :disabled="batchProcessing || !batchTargetCategoryId"
          data-testid="product-batch-category-confirm"
          @click="confirmBatchCategoryChange"
        >
          {{ t('common.confirm', '确认') }}
        </AppButton>
      </template>
    </Modal>

    <!-- 删除商品：不可逆 + 级联，首次打开按需懒加载 -->
    <DestructiveConfirmModal
      v-if="mountedOverlays.deleteModal || showDeleteModal"
      v-model="showDeleteModal"
      :title="t('common.delete')"
      :description="t('product.action.delete_confirm_message', { name: deleteTargetProduct?.name || '' })"
      :required-text="deleteTargetProduct?.name || ''"
      :require-text-label="t('product.action.type_name_to_confirm', { name: deleteTargetProduct?.name || '' })"
      :confirm-text="t('common.delete')"
      :loading="deletingProduct"
      @confirm="confirmDeleteProduct"
    />

    <!-- Category Form Modal（首次打开按需懒加载） -->
    <CategoryFormModal
      v-if="canManageProducts && (mountedOverlays.categoryFormModal || showCategoryFormModal)"
      v-model="showCategoryFormModal"
      :category="editingCategory"
      :default-parent-id="categoryFormParentId"
      :parent-options="categoryTreeOptions"
      :parent-submitting="categorySubmitting"
      @submit="handleCategoryFormSubmit"
    />

    <!-- Create/Edit Modal（首次打开按需懒加载，大幅压缩 ProductManager 主 chunk） -->
    <ProductCreateModal
      v-if="mountedOverlays.createModal || showCreateModal"
      v-model="showCreateModal"
      :edit-mode="isEditMode"
      :initial-data="editingProduct"
      :initializing="queryEditInitializing"
      :initialization-error="queryEditError"
      @retry-init="() => route.query.edit && handleQueryEditOpen(route.query.edit)"
      @success="handleModalSuccess"
    />

    <!-- Quick Share Space Modal -->
    <SpaceCreateModal
      v-if="showShareModal"
      :initial-product="sharingProduct"
      @close="handleShareClose"
      @created="handleShareCreated"
    />

    <!-- Detail Workflow Modal（首次打开按需懒加载） -->
    <ProductWorkflowModal
      v-if="mountedOverlays.workflowModal || showDetailModal"
      v-model:show="showDetailModal"
      :product="viewingProduct"
      :can-manage="canManageProducts"
      @success="handleModalSuccess"
    />

    <!-- 100% 全宽商品主内容区（表格 / 画廊双视图） -->
    <template #content>
      <div class="relative lg:min-h-[400px] lg:overflow-hidden">
        <!-- Loading Overlay -->
        <div
          v-if="isBusyLoading"
          class="absolute inset-0 z-10 flex items-center justify-center bg-(--bg-page)/50 backdrop-blur-[1px]"
        >
          <AppIcon name="spinner" class="text-primary size-10 animate-spin" />
        </div>

        <!-- Desktop Content: Table or Gallery -->
        <div
          v-if="!isBusyLoading && !error && displayedProducts.length > 0"
          class="hidden lg:block"
        >
          <div v-if="viewMode === 'table'" class="h-full overflow-auto">
            <ProductTable
              v-model:selected-ids="selectedIds"
              :products="displayedProducts"
              :selectable="canManageProducts"
              :can-manage="canManageProducts"
              :can-share="canManageSpaces"
              :search-query="filters.search"
              :row-class="getProductRowClass"
              :sort-by="filters.sortBy"
              :sort-order="filters.sortOrder"
              @view="handleView"
              @edit="handleEditWithHydration"
              @delete="handleDelete"
              @share="handleShare"
              @sort-change="handleSortChange"
              @status-change="handleStatusChange"
            />
          </div>
          <div v-else class="p-4">
            <ProductGrid
              v-model:selected-ids="selectedIds"
              :products="displayedProducts"
              layout="gallery"
              :selectable="canManageProducts"
              :can-manage="canManageProducts"
              :can-share="canManageSpaces"
              :search-query="filters.search"
              :card-class="getProductRowClass"
              @view="handleView"
              @edit="handleEditWithHydration"
              @share="handleShare"
              @status-change="handleStatusChange"
            />
          </div>
        </div>

        <!-- Mobile Content: Gallery or Compact Grid -->
        <div
          v-if="!isBusyLoading && !error && displayedProducts.length > 0"
          class="min-w-0 lg:hidden"
        >
          <ProductGrid
            v-model:selected-ids="selectedIds"
            :products="displayedProducts"
            :layout="viewMode === 'gallery' ? 'gallery' : 'compact'"
            :selectable="canManageProducts"
            :can-manage="canManageProducts"
            :can-share="canManageSpaces"
            :search-query="filters.search"
            :card-class="getProductRowClass"
            @view="handleView"
            @edit="handleEditWithHydration"
            @share="handleShare"
            @status-change="handleStatusChange"
          />
        </div>

        <!-- Empty State / Error State -->
        <div
          v-if="!isBusyLoading && (displayedProducts.length === 0 || error)"
          class="flex h-full items-center justify-center p-8"
        >
          <PermissionDeniedState
            v-if="error && errorCode === ErrorCode.FORBIDDEN"
            :reason="error"
            @retry="reloadProducts"
          />
          <EmptyState
            v-else-if="error"
            tone="danger"
            :title="t('common.error.network_error')"
            :description="error"
          >
            <template #action>
              <AppButton variant="primary" size="sm" @click="reloadProducts">
                {{ t('common.action.retry') }}
              </AppButton>
            </template>
          </EmptyState>

          <EmptyState
            v-else-if="visualMode"
            icon="image"
            :title="t('product.search.visualBannerTitle')"
            :description="t('product.search.visualNoMatch')"
          >
            <template #action>
              <div class="flex items-center gap-2">
                <AppButton
                  v-if="visualRawFile"
                  variant="primary"
                  size="sm"
                  @click="showVisualCropModal = true"
                >
                  {{ t('product.search.visualRecrop') }}
                </AppButton>
                <AppButton variant="secondary" size="sm" @click="exitVisualSearch">
                  {{ t('product.search.visualExit') }}
                </AppButton>
              </div>
            </template>
          </EmptyState>

          <EmptyState
            v-else-if="activeFilterChips.length > 0"
            icon="search"
            :title="t('product.text.empty_title')"
            :description="t('product.filterDrawer.noMatches')"
          >
            <template #action>
              <AppButton variant="primary" size="sm" @click="clearAllFilters">
                {{ t('product.filterDrawer.clearAll') }}
              </AppButton>
            </template>
          </EmptyState>

          <EmptyState
            v-else
            icon="plus"
            :title="t('product.text.empty_title')"
            :description="t('product.text.empty_description')"
          >
            <template v-if="canManageProducts" #action>
              <AppButton variant="primary" size="sm" @click="handleCreate">
                {{ t('product.action.create') }}
              </AppButton>
            </template>
          </EmptyState>
        </div>
      </div>

      <div v-if="!visualMode" class="mt-4 border-t border-(--border-color)/70 pt-4">
        <Pagination
          v-model:current-page="pagination.page"
          :total-pages="pagination.totalPages"
          @change="(p) => loadProducts(buildProductQuery({ page: p }))"
        />
      </div>
    </template>

    <ProductBatchActions
      v-if="canManageProducts && (mountedOverlays.batchActions || selectedIds.length > 0)"
      :selected-count="selectedIds.length"
      :processing="batchProcessing"
      @cancel="selectedIds = []"
      @activate="handleBatchStatusChange('active')"
      @deactivate="handleBatchStatusChange('archived')"
      @change-category="openBatchCategoryModal"
      @export="handleBatchExport"
    />
    <ConfirmDialog
      v-model="confirmData.show"
      :title="confirmData.title"
      :message="confirmData.message"
      :type="confirmData.type"
      :loading="confirmData.loading"
      @confirm="handleConfirm"
    />
  </ManagementListShell>
</template>

<script setup>
import {
  ref,
  reactive,
  onMounted,
  onActivated,
  onDeactivated,
  onUnmounted,
  defineAsyncComponent,
  watch,
  computed,
} from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useKeepAliveRouteQuery } from '@/composables/useRouteQueryScope';
import { useAccessControl } from '@/composables/useAccessControl';
import { useProducts } from '@/composables/useProducts';
import { useCategories } from '@/composables/useCategories';
import { useAI } from '@/composables/useAI';
import { useToast } from '@/composables/useToast';
import { useAppRefreshBus } from '@/composables/useAppRefreshBus';
import { useManagedListSelection } from '@/composables/useManagedListSelection';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
// 低频重型弹窗与抽屉全部按需异步代码分割，压缩 ProductManager 主视图首屏 chunk
const ProductStats = defineAsyncComponent(() => import('./product/ProductStats.vue'));
const ProductImportModal = defineAsyncComponent(() => import('./product/ProductImportModal.vue'));
const ProductExportModal = defineAsyncComponent(() => import('./product/ProductExportModal.vue'));
const SalesVisualCropModal = defineAsyncComponent(() =>
  import('@/components/sales/SalesVisualCropModal.vue')
);
const ProductFilterDrawer = defineAsyncComponent(() => import('./product/ProductFilterDrawer.vue'));
const ProductCategoryDrawer = defineAsyncComponent(() =>
  import('./product/ProductCategoryDrawer.vue')
);
const ProductCreateModal = defineAsyncComponent(() => import('./product/ProductCreateModal.vue'));
const ProductWorkflowModal = defineAsyncComponent(() =>
  import('./product/ProductWorkflowModal.vue')
);
const ProductBatchActions = defineAsyncComponent(() => import('./product/ProductBatchActions.vue'));
const SpaceCreateModal = defineAsyncComponent(() => import('@/components/SpaceCreateModal.vue'));
const CategoryFormModal = defineAsyncComponent(() => import('@/components/CategoryFormModal.vue'));
const DestructiveConfirmModal = defineAsyncComponent(() =>
  import('@/components/common/DestructiveConfirmModal.vue')
);
import ProductSearchBar from './product/ProductSearchBar.vue';
import ProductTable from './product/ProductTable.vue';
import ProductGrid from './product/ProductGrid.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import Pagination from '@/components/ui/Pagination.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import Modal from '@/components/ui/Modal.vue';
import SegmentedControl from '@/components/ui/SegmentedControl.vue';
import Select from '@/components/ui/Select.vue';
import PermissionDeniedState from '@/components/ui/PermissionDeniedState.vue';
import { useI18n } from '@/composables/useI18n';
import { resolveBoundProductMainImageSrc } from '@/utils/product-image.js';
import { findDefaultCatalogActiveVariant } from '@/utils/product-variants.js';
import ManagementListShell from '@/design-system/patterns/ManagementListShell.vue';
import { ErrorCode } from '@/utils/error-codes';
import { useRecentViews } from '@/composables/useRecentViews';
import { formatProductStatusLabel } from '@/utils/display-labels';
import { extractErrorMessage } from '@/utils/api-helpers';
import { validateRawImageFile } from '@/utils/visual-search-image';

const VIEW_MODE_STORAGE_KEY = 'kk_admin_product_view_mode';

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const { hasPermission, loadPermissions } = useAccessControl();
const canManageProducts = computed(() => hasPermission('products:manage'));
const canManageSpaces = computed(() => hasPermission('spaces:manage'));
const viewModeOptions = computed(() => [
  {
    value: 'table',
    icon: 'list-bullet',
    ariaLabel: t('product.filterDrawer.viewTable'),
    title: t('product.filterDrawer.viewTable'),
    testId: 'product-view-table',
  },
  {
    value: 'gallery',
    icon: 'squares-2x2',
    ariaLabel: t('product.filterDrawer.viewGallery'),
    title: t('product.filterDrawer.viewGallery'),
    testId: 'product-view-gallery',
  },
]);
const { setContext } = useAI();
const { addToast } = useToast();
const { subscribeModule, getTopicVersion } = useAppRefreshBus();
const { clearSelection, getRowClass, handleCreated, selectItem } = useManagedListSelection();
const { addView: addRecentView } = useRecentViews();

const {
  products,
  loading,
  error,
  errorCode,
  availableFilters,
  pagination,
  loadProducts,
  deleteProduct,
  loadProduct,
  updateProductStatus,
  batchUpdateProductStatus,
  batchUpdateProductCategory,
  getVisualSearchStatus,
  searchProductsByImage,
} = useProducts();

// 视图切换：表格 / 销售端编辑风画廊
const readSavedViewMode = () => {
  try {
    const saved = window.localStorage.getItem(VIEW_MODE_STORAGE_KEY);
    return saved === 'gallery' ? 'gallery' : 'table';
  } catch {
    return 'table';
  }
};
const viewMode = ref(readSavedViewMode());
const setViewMode = (mode) => {
  viewMode.value = mode === 'gallery' ? 'gallery' : 'table';
  try {
    window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, viewMode.value);
  } catch {
    // 忽略无痕模式
  }
};

// 商品多选与批量操作状态
const CLEAR_CATEGORY_SENTINEL = '__CLEAR_CATEGORY__';
const selectedIds = ref([]);
const batchProcessing = ref(false);
const showBatchCategoryModal = ref(false);
const batchTargetCategoryId = ref('');
const exportDefaultScope = ref('all');

// 抽屉与以图搜图状态
const showFilterDrawer = ref(false);
const showCategoryDrawer = ref(false);
const visualSearchEnabled = ref(false);
const visualMode = ref(false);
const visualSearching = ref(false);
const visualProducts = ref([]);
const showVisualCropModal = ref(false);
const visualRawFile = ref(null);
const visualLastCrop = ref(null);
const visualLastBlob = ref(null);
const visualPreviewUrl = ref('');

const revokeVisualPreview = () => {
  if (visualPreviewUrl.value && visualPreviewUrl.value.startsWith('blob:')) {
    try {
      URL.revokeObjectURL(visualPreviewUrl.value);
    } catch {
      // ignore
    }
  }
  visualPreviewUrl.value = '';
};

const hydratingProduct = ref(false);
const isBusyLoading = computed(() =>
  Boolean(loading.value || visualSearching.value || hydratingProduct.value)
);
const displayedProducts = computed(() => (visualMode.value ? visualProducts.value : products.value));

const getProductRowClass = (row) => {
  const base = getRowClass(row);
  if (row?.id && selectedIds.value.includes(row.id)) {
    return [base, 'bg-primary/5'].filter(Boolean).join(' ');
  }
  return base;
};

// 分类树管理
const {
  tree: categoryTree,
  categoryOptions: categoryTreeOptions,
  error: categoryError,
  loadTree,
  createCategory,
  updateCategory,
  deleteCategory: deleteCategoryApi,
} = useCategories();
const selectedCategoryId = ref(null);
const allProductsTotal = ref(0);
const showCategoryFormModal = ref(false);
const categorySubmitting = ref(false);
const editingCategory = ref(null);
const categoryFormParentId = ref(null);

const findCategoryNodeById = (nodes, id) => {
  if (!id || !Array.isArray(nodes)) return null;
  for (const node of nodes) {
    if (node.id === id) return node;
    if (node.children) {
      const found = findCategoryNodeById(node.children, id);
      if (found) return found;
    }
  }
  return null;
};

const findCategoryNodeByName = (nodes, name) => {
  if (!name || !Array.isArray(nodes)) return null;
  for (const node of nodes) {
    if (node.name === name) return node;
    if (node.children) {
      const found = findCategoryNodeByName(node.children, name);
      if (found) return found;
    }
  }
  return null;
};

// 解析当前选中分类所属的一级大类（用于高亮顶部大类胶囊及渲染下挂二级子分类条）
const activeRootCategory = computed(() => {
  const targetName = String(filters.category || '').trim();
  const targetId = selectedCategoryId.value;
  if (!targetName && !targetId) return null;
  for (const group of categoryTree.value || []) {
    if ((targetId && group.id === targetId) || (targetName && group.name === targetName)) {
      return group;
    }
    const childHit = (group.children || []).find(
      (ch) => (targetId && ch.id === targetId) || (targetName && ch.name === targetName)
    );
    if (childHit) return group;
  }
  return null;
});

const displayAllProductsTotal = computed(() => {
  if (allProductsTotal.value > 0) return allProductsTotal.value;
  const hasFilter = Boolean(
    filters.search || filters.status || filters.brand || filters.category || filters.hasStock
  );
  return hasFilter ? 0 : pagination.total;
});

const batchCategorySelectOptions = computed(() => [
  { label: t('product.batch.clearCategoryOption'), value: CLEAR_CATEGORY_SENTINEL },
  ...categoryTreeOptions.value.map((opt) => ({
    label: opt.label,
    value: opt.value,
  })),
]);

const refreshCurrentView = async (overrides = {}, forceRefresh = false) => {
  if (visualMode.value && visualLastBlob.value) {
    await runVisualSearchWithBlob(visualLastBlob.value);
    return;
  }
  await reloadProducts(overrides, forceRefresh);
};

const handleCategorySelect = (categoryId) => {
  selectedCategoryId.value = categoryId;
  if (categoryId) {
    const matched = findCategoryNodeById(categoryTree.value, categoryId);
    filters.category = matched?.name || '';
  } else {
    filters.category = '';
  }
  refreshCurrentView({ page: 1 });
};

const handleToggleRootCategory = (node) => {
  if (!node) return;
  if (activeRootCategory.value?.id === node.id && filters.category === node.name) {
    handleCategorySelect(null);
    return;
  }
  handleCategorySelect(node.id);
};

const handleCategoryAdd = () => {
  if (!canManageProducts.value) return;
  editingCategory.value = null;
  categoryFormParentId.value = null;
  showCategoryFormModal.value = true;
};

const handleCategoryAddChild = (parent) => {
  if (!canManageProducts.value) return;
  editingCategory.value = null;
  categoryFormParentId.value = parent.id;
  showCategoryFormModal.value = true;
};

const handleCategoryEdit = (category) => {
  if (!canManageProducts.value) return;
  editingCategory.value = category;
  categoryFormParentId.value = null;
  showCategoryFormModal.value = true;
};

const handleCategoryDelete = async (category) => {
  if (!canManageProducts.value) return;
  askConfirm({
    title: t('product.categoryTree.delete'),
    message: t('product.categoryTree.delete_confirm', { name: category.name }),
    type: 'danger',
    onConfirm: async () => {
      const success = await deleteCategoryApi(category.id);
      if (success) {
        addToast({ type: 'success', message: t('common.action.delete_success', '删除成功') });
        if (selectedCategoryId.value === category.id) {
          selectedCategoryId.value = null;
          filters.category = '';
          refreshCurrentView({ page: 1 });
        }
      } else {
        addToast({
          type: 'error',
          message: categoryError.value || t('common.operationFailed', '操作失败'),
        });
      }
    },
  });
};

const handleCategoryFormSubmit = async (payload) => {
  if (!canManageProducts.value || categorySubmitting.value) return;
  categorySubmitting.value = true;
  try {
    await doCategoryFormSubmit(payload);
  } finally {
    categorySubmitting.value = false;
  }
};

const doCategoryFormSubmit = async (payload) => {
  let success = false;
  if (payload.id) {
    success = await updateCategory(payload.id, {
      name: payload.name,
      parent_id: payload.parent_id ?? null,
      sort_order: payload.sort_order,
    });
  } else {
    const result = await createCategory({
      name: payload.name,
      parent_id: payload.parent_id ?? null,
      sort_order: payload.sort_order,
    });
    success = !!result;
  }
  if (success) {
    addToast({ type: 'success', message: t('common.action.save_success', '保存成功') });
    showCategoryFormModal.value = false;
  } else {
    addToast({
      type: 'error',
      message: categoryError.value || t('common.operationFailed', '操作失败'),
    });
  }
};

const showStatsModal = ref(false);
const showCreateModal = ref(false);
const showDetailModal = ref(false);
const showImportModal = ref(false);
const showExportModal = ref(false);
const showShareModal = ref(false);
const isEditMode = ref(false);
const editingProduct = ref(null);
const viewingProduct = ref(null);
const sharingProduct = ref(null);
const { confirmData, askConfirm, handleConfirm } = useConfirmDialog();
const queryEditInitializing = ref(false);
const queryEditError = ref('');
const readTopicVersion = (topic) =>
  typeof getTopicVersion === 'function' ? getTopicVersion(topic) : 0;

let stopProductsRefreshSubscription = null;
let stopCategoriesRefreshSubscription = null;
let lastSeenProductsVersion = readTopicVersion('products');
let lastSeenCategoriesVersion = readTopicVersion('categories');
let hasMountedOnce = false;
let queryEditRequestId = 0;
let editHydrationRequestId = 0;
let shareHydrationRequestId = 0;

const filters = reactive({
  search: '',
  status: '',
  brand: '',
  category: '',
  hasStock: '',
  sortBy: '',
  sortOrder: '',
});

const activeFilterCount = computed(() => {
  let count = 0;
  if (filters.status) count += 1;
  if (filters.brand) count += 1;
  if (filters.category) count += 1;
  if (filters.hasStock) count += 1;
  return count;
});

const isAllQuickFilterActive = computed(
  () => !filters.status && !filters.hasStock && !filters.category
);

const formatStockFilterLabel = (val) => {
  if (val === 'in_stock') return t('product.filters.inStock');
  if (val === 'low_stock') return t('product.stats.low_stock');
  if (val === 'out_of_stock') return t('product.filters.outOfStock');
  return val;
};

const activeFilterChips = computed(() => {
  const chips = [];
  if (String(filters.search || '').trim()) {
    chips.push({ key: 'search', label: `"${filters.search.trim()}"` });
  }
  if (filters.category) {
    chips.push({ key: 'category', label: `${t('product.form.category')}: ${filters.category}` });
  }
  if (filters.status) {
    chips.push({
      key: 'status',
      label: `${t('product.filters.status.short_label')}: ${formatProductStatusLabel(t, filters.status)}`,
    });
  }
  if (filters.brand) {
    chips.push({ key: 'brand', label: `${t('order.form.brand', '品牌')}: ${filters.brand}` });
  }
  if (filters.hasStock) {
    chips.push({
      key: 'hasStock',
      label: `${t('product.filters.stock')}: ${formatStockFilterLabel(filters.hasStock)}`,
    });
  }
  return chips;
});

const handleSelectAllQuickFilter = () => {
  filters.status = '';
  filters.hasStock = '';
  filters.category = '';
  selectedCategoryId.value = null;
  refreshCurrentView({ page: 1 });
};

const toggleQuickStatus = (status) => {
  filters.status = filters.status === status ? '' : status;
  refreshCurrentView({ page: 1 });
};

const toggleQuickStock = (stockState) => {
  filters.hasStock = filters.hasStock === stockState ? '' : stockState;
  refreshCurrentView({ page: 1 });
};

const handleApplyDrawerFilters = (next) => {
  filters.status = next.status || '';
  filters.brand = next.brand || '';
  filters.category = next.category || '';
  filters.hasStock = next.hasStock || '';
  const matched = filters.category ? findCategoryNodeByName(categoryTree.value, filters.category) : null;
  selectedCategoryId.value = matched?.id || null;
  refreshCurrentView({ page: 1 });
};

const removeFilterChip = (key) => {
  if (key === 'category') {
    filters.category = '';
    selectedCategoryId.value = null;
  } else if (key in filters) {
    filters[key] = '';
  }
  refreshCurrentView({ page: 1 });
};

const clearAllFilters = () => {
  filters.search = '';
  filters.status = '';
  filters.brand = '';
  filters.category = '';
  filters.hasStock = '';
  selectedCategoryId.value = null;
  if (visualMode.value) {
    exitVisualSearch();
    return;
  }
  reloadProducts({ page: 1 });
};

// 智能搜索交互处理
const handleSearchSubmit = (query) => {
  filters.search = String(query || '');
  if (visualMode.value) {
    visualMode.value = false;
    visualProducts.value = [];
  }
  reloadProducts({ page: 1 });
};

const handleSuggestSelectCategory = (payload) => {
  const name = payload?.name || '';
  filters.category = name;
  const matched =
    (payload?.id && findCategoryNodeById(categoryTree.value, payload.id)) ||
    findCategoryNodeByName(categoryTree.value, name);
  selectedCategoryId.value = matched?.id || null;
  refreshCurrentView({ page: 1 });
};

const handleSuggestSelectBrand = (brandName) => {
  filters.brand = String(brandName || '');
  refreshCurrentView({ page: 1 });
};

const handleSuggestSelectProduct = async (item) => {
  if (!item?.id) return;
  const existing = displayedProducts.value.find((p) => p.id === item.id);
  if (existing) {
    handleView(existing);
    return;
  }
  try {
    const full = await loadProduct(item.id);
    if (full) {
      handleView(full);
      return;
    }
  } catch {
    // 兜底按名称触发搜索
  }
  filters.search = item.text || item.spu || '';
  handleSearchSubmit(filters.search);
};

// 以图搜图流程（使用编程式文件选择器）
const triggerVisualFilePick = () => {
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = 'image/*';
  picker.addEventListener(
    'change',
    (event) => {
      handleVisualFileSelected(event);
    },
    { once: true }
  );
  picker.click();
};

const handleVisualFileSelected = (event) => {
  const file = event?.target?.files?.[0] || null;
  if (!file) return;
  const check = validateRawImageFile(file);
  if (!check.ok) {
    addToast({
      type: 'error',
      message:
        check.reason === 'TOO_LARGE'
          ? t('product.search.visualTooLarge')
          : t('product.search.visualInvalidType'),
    });
    return;
  }
  visualRawFile.value = file;
  visualLastCrop.value = null;
  showVisualCropModal.value = true;
};

const runVisualSearchWithBlob = async (blob) => {
  if (!blob || typeof searchProductsByImage !== 'function') return;
  visualSearching.value = true;
  try {
    const formData = new FormData();
    formData.append('image', blob, 'query.jpg');
    if (filters.brand) formData.append('brand', filters.brand);
    if (filters.category) formData.append('category', filters.category);
    if (filters.hasStock) formData.append('hasStock', filters.hasStock);
    if (filters.status) formData.append('status', filters.status);
    formData.append('limit', '24');

    const res = await searchProductsByImage(formData);
    if (res?.success && res?.data) {
      visualProducts.value = Array.isArray(res.data)
        ? res.data
        : Array.isArray(res.data.products)
          ? res.data.products
          : [];
      visualMode.value = true;
      selectedIds.value = [];
    } else {
      addToast({
        type: 'error',
        message: res?.error || t('product.search.visualFailed'),
      });
    }
  } catch (e) {
    addToast({
      type: 'error',
      message: extractErrorMessage(e, t('product.search.visualFailed')),
    });
  } finally {
    visualSearching.value = false;
  }
};

const handleVisualCropConfirm = async (payload) => {
  showVisualCropModal.value = false;
  if (!payload?.blob) return;
  visualLastBlob.value = payload.blob;
  visualLastCrop.value = payload.cropRect || null;
  revokeVisualPreview();
  visualPreviewUrl.value = payload.previewUrl || URL.createObjectURL(payload.blob);
  await runVisualSearchWithBlob(payload.blob);
};

const exitVisualSearch = () => {
  visualMode.value = false;
  visualProducts.value = [];
  visualLastBlob.value = null;
  visualRawFile.value = null;
  visualLastCrop.value = null;
  revokeVisualPreview();
  reloadProducts({ page: 1 });
};

const buildProductQuery = (overrides = {}) => {
  const query = {
    page: pagination.page || 1,
    search: filters.search,
    status: filters.status,
    brand: filters.brand,
    category: filters.category,
    hasStock: filters.hasStock,
    sortBy: filters.sortBy,
    sortOrder: filters.sortOrder,
    ...overrides,
  };

  return Object.fromEntries(
    Object.entries(query).filter(
      ([, value]) => value !== '' && value !== null && value !== undefined
    )
  );
};

const reloadProducts = async (overrides = {}, forceRefresh = false) => {
  const query = buildProductQuery(overrides);
  await loadProducts(query, forceRefresh);
  lastSeenProductsVersion = readTopicVersion('products');
  const isUnfiltered =
    !query.search && !query.status && !query.brand && !query.category && !query.hasStock;
  if (isUnfiltered && Number.isFinite(Number(pagination.total))) {
    allProductsTotal.value = Number(pagination.total);
  }
};

watch(
  () => filters.category,
  (categoryName) => {
    if (!categoryName) {
      selectedCategoryId.value = null;
      return;
    }
    const matched = findCategoryNodeByName(categoryTree.value, categoryName);
    selectedCategoryId.value = matched?.id || null;
  }
);

const brandOptions = computed(() => availableFilters.value?.brands || []);

const categoryOptions = computed(() => availableFilters.value?.categories || []);

const startProductsRefreshSubscription = () => {
  if (!stopProductsRefreshSubscription) {
    stopProductsRefreshSubscription = subscribeModule('products', () => {
      if (
        !showCreateModal.value &&
        !showDetailModal.value &&
        !showImportModal.value &&
        !showExportModal.value
      ) {
        refreshCurrentView({}, true);
      }
    });
  }
  if (!stopCategoriesRefreshSubscription) {
    stopCategoriesRefreshSubscription = subscribeModule('categories', () => {
      lastSeenCategoriesVersion = readTopicVersion('categories');
      loadTree();
    });
  }
};

const stopProductsRefreshSubscriptionSafe = () => {
  stopProductsRefreshSubscription?.();
  stopProductsRefreshSubscription = null;
  stopCategoriesRefreshSubscription?.();
  stopCategoriesRefreshSubscription = null;
};

const loadManageOnlyResources = () => {
  if (!canManageProducts.value) {
    visualSearchEnabled.value = false;
    return;
  }
  lastSeenCategoriesVersion = readTopicVersion('categories');
  loadTree();
  if (typeof getVisualSearchStatus === 'function') {
    getVisualSearchStatus()
      .then((res) => {
        visualSearchEnabled.value = Boolean(res?.success && res?.data?.enabled);
      })
      .catch(() => {
        visualSearchEnabled.value = false;
      });
  }
};

onMounted(async () => {
  hasMountedOnce = true;
  startProductsRefreshSubscription();

  reloadProducts();
  await loadPermissions().catch(() => {});
  loadManageOnlyResources();
});

onActivated(() => {
  startProductsRefreshSubscription();
  if (!hasMountedOnce) return;
  const currentProductsVer = readTopicVersion('products');
  if (
    currentProductsVer !== lastSeenProductsVersion &&
    !showCreateModal.value &&
    !showDetailModal.value &&
    !showImportModal.value &&
    !showExportModal.value
  ) {
    refreshCurrentView({}, true);
  }
  const currentCategoriesVer = readTopicVersion('categories');
  if (canManageProducts.value && currentCategoriesVer !== lastSeenCategoriesVersion) {
    lastSeenCategoriesVersion = currentCategoriesVer;
    loadTree();
  }
});

onDeactivated(() => {
  stopProductsRefreshSubscriptionSafe();
});

onUnmounted(() => {
  stopProductsRefreshSubscriptionSafe();
  revokeVisualPreview();
});

const handleCreate = () => {
  if (!canManageProducts.value) return;
  editHydrationRequestId += 1;
  isEditMode.value = false;
  editingProduct.value = {};
  showCreateModal.value = true;
};

const handleEdit = (product) => {
  if (!canManageProducts.value) return;
  isEditMode.value = true;
  showCreateModal.value = true;
  editingProduct.value = { ...product };
};

const handleQueryEditOpen = async (productId) => {
  if (!canManageProducts.value || !productId || !routeQueryScope.isScopeActive.value) return;
  const requestId = ++queryEditRequestId;
  editHydrationRequestId += 1;
  isEditMode.value = true;
  showCreateModal.value = true;
  queryEditInitializing.value = true;
  queryEditError.value = '';
  editingProduct.value = editingProduct.value || {};

  try {
    const product = await loadProduct(productId);
    if (
      requestId !== queryEditRequestId ||
      !showCreateModal.value ||
      !routeQueryScope.isScopeActive.value
    ) {
      return;
    }
    if (product) {
      handleEdit(product);
      routeQueryScope.clearQueryParam('edit');
      return;
    }
    queryEditError.value = t(
      'product.workflow.edit_load_failed',
      'Failed to load the editor. Please try again.'
    );
  } catch (error) {
    if (requestId !== queryEditRequestId || !showCreateModal.value) {
      return;
    }
    queryEditError.value =
      error?.message ||
      t('product.workflow.edit_load_failed', 'Failed to load the editor. Please try again.');
  } finally {
    if (requestId === queryEditRequestId) {
      queryEditInitializing.value = false;
    }
  }
};

const decorateProductPreview = (product) => {
  if (!product) return null;
  const preview = { ...product };
  const variants = Array.isArray(preview.variants) ? preview.variants : [];
  if (!preview.selectedVariant && variants.length > 0) {
    preview.selectedVariant = findDefaultCatalogActiveVariant(variants) || undefined;
  }
  preview.mainImage = resolveBoundProductMainImageSrc(preview) || preview.mainImage || null;
  return preview;
};

const hydrateProductWithVariants = async (product) => {
  const full = await loadProduct(product.id);
  const hydrated = full ? { ...full } : { ...product };
  const variants = Array.isArray(hydrated.variants) ? hydrated.variants : [];
  if (!hydrated.selectedVariant && variants.length > 0) {
    hydrated.selectedVariant = findDefaultCatalogActiveVariant(variants) || undefined;
  }
  hydrated.mainImage = resolveBoundProductMainImageSrc(hydrated) || hydrated.mainImage || null;
  return hydrated;
};

const handleEditWithHydration = async (product) => {
  if (!canManageProducts.value) return;
  const requestId = ++editHydrationRequestId;
  isEditMode.value = true;
  hydratingProduct.value = true;
  try {
    const hydrated = await hydrateProductWithVariants(product);
    if (requestId !== editHydrationRequestId) {
      return;
    }
    editingProduct.value = hydrated;
    showCreateModal.value = true;
  } catch (error) {
    if (requestId !== editHydrationRequestId) {
      return;
    }
    isEditMode.value = false;
    editingProduct.value = null;
    showCreateModal.value = false;
    addToast({
      message: extractErrorMessage(
        error,
        t('product.workflow.edit_load_failed', 'Failed to load the editor. Please try again.')
      ),
      type: 'error',
    });
  } finally {
    if (requestId === editHydrationRequestId) {
      hydratingProduct.value = false;
    }
  }
};

const handleView = async (product) => {
  selectItem(product);
  viewingProduct.value = decorateProductPreview(product);
  showDetailModal.value = true;
  addRecentView(
    'product',
    product.id,
    product.name || t('product.fallbackName', '商品 {id}', { id: product.id })
  );
};

const handleShare = async (product) => {
  if (!canManageSpaces.value) return;
  const requestId = ++shareHydrationRequestId;
  try {
    const hydrated = await hydrateProductWithVariants(product);
    if (requestId !== shareHydrationRequestId) {
      return;
    }
    sharingProduct.value = hydrated;
    showShareModal.value = true;
  } catch (error) {
    if (requestId !== shareHydrationRequestId) {
      return;
    }
    sharingProduct.value = null;
    showShareModal.value = false;
    addToast({
      message: error?.message || t('common.loadFailed'),
      type: 'error',
    });
  }
};

const handleShareClose = () => {
  shareHydrationRequestId += 1;
  showShareModal.value = false;
};

const handleShareCreated = (space) => {
  handleShareClose();
  router.push({
    name: 'Spaces',
    query: { id: space.id },
  });
};

const handleModalSuccess = async (createdProduct = null) => {
  if (!createdProduct?.id || isEditMode.value) {
    await refreshCurrentView({}, true);
    return;
  }

  await handleCreated({
    createdId: createdProduct.id,
    resetToFirstPage: () => {
      pagination.page = 1;
    },
    reload: () => reloadProducts({ page: 1 }, true),
    getItems: () => products.value,
    autoOpen: true,
    openDetail: (product) => {
      handleView(product);
    },
    onHiddenByFilters: () => {
      addToast({
        message: t(
          'product.manager.createdHiddenByFilters',
          '商品已创建，但当前筛选条件未显示该项'
        ),
        type: 'info',
      });
    },
  });
};

// 商品删除不可逆且级联变体/图片，使用输入名称确认的 DestructiveConfirmModal
const showDeleteModal = ref(false);
const deletingProduct = ref(false);
const deleteTargetProduct = ref(null);

const handleDelete = (product) => {
  if (!canManageProducts.value) return;
  deleteTargetProduct.value = product;
  showDeleteModal.value = true;
};

const confirmDeleteProduct = async () => {
  if (!canManageProducts.value) return;
  const product = deleteTargetProduct.value;
  if (!product || deletingProduct.value) return;
  deletingProduct.value = true;
  try {
    const deleted = await deleteProduct(product.id);
    if (!deleted) return;
    selectedIds.value = selectedIds.value.filter((id) => id !== product.id);
    visualProducts.value = visualProducts.value.filter((item) => item.id !== product.id);
    showDeleteModal.value = false;
    deleteTargetProduct.value = null;
    await reloadProducts({}, true);
  } finally {
    deletingProduct.value = false;
  }
};

const applyLocalProductStatusUpdates = (productIds, nextStatus) => {
  const idSet = new Set((productIds || []).filter(Boolean));
  if (idSet.size === 0) return;
  const activeStatusFilter = String(filters.status || '').trim();
  const shouldRemoveFromCurrentFilter =
    Boolean(activeStatusFilter) && activeStatusFilter !== nextStatus;

  const patchList = (list) =>
    shouldRemoveFromCurrentFilter
      ? list.filter((item) => !idSet.has(item.id))
      : list.map((item) => (idSet.has(item.id) ? { ...item, status: nextStatus } : item));

  products.value = patchList(products.value);
  if (visualProducts.value.length > 0) {
    visualProducts.value = patchList(visualProducts.value);
  }

  if (viewingProduct.value?.id && idSet.has(viewingProduct.value.id)) {
    viewingProduct.value = { ...viewingProduct.value, status: nextStatus };
  }
};

const handleStatusChange = ({ product, status }) => {
  if (!canManageProducts.value) return;
  const statusLabel = formatProductStatusLabel(t, status);
  askConfirm({
    title: t('product.action.status_change_title', '状态变更'),
    message: t('product.action.status_change_confirm', { name: product.name, status: statusLabel }),
    type: status === 'archived' ? 'warning' : 'info',
    onConfirm: async () => {
      try {
        await updateProductStatus(product.id, status);
        applyLocalProductStatusUpdates([product.id], status);
        addToast({
          type: 'success',
          message: t('product.action.status_change_success', { status: statusLabel }),
        });
        await refreshCurrentView({}, true);
      } catch (e) {
        addToast({
          type: 'error',
          message: extractErrorMessage(e, t('common.operationFailed')),
        });
      }
    },
  });
};

const handleExport = () => {
  if (!canManageProducts.value) return;
  exportDefaultScope.value = 'all';
  showExportModal.value = true;
};

const handleBatchExport = () => {
  if (!canManageProducts.value || selectedIds.value.length === 0) return;
  exportDefaultScope.value = 'selected';
  showExportModal.value = true;
};

const handleBatchStatusChange = (status) => {
  if (!canManageProducts.value || selectedIds.value.length === 0 || batchProcessing.value) return;
  const count = selectedIds.value.length;
  const isActivate = status === 'active';
  askConfirm({
    title: isActivate ? t('product.batch.activate') : t('product.batch.deactivate'),
    message: isActivate
      ? t('product.batch.activateProductsConfirm', { count })
      : t('product.batch.deactivateProductsConfirm', { count }),
    type: isActivate ? 'info' : 'warning',
    onConfirm: async () => {
      if (batchProcessing.value) return;
      batchProcessing.value = true;
      try {
        const targetIds = [...selectedIds.value];
        await batchUpdateProductStatus(targetIds, status);
        applyLocalProductStatusUpdates(targetIds, status);
        addToast({
          type: 'success',
          message: isActivate
            ? t('product.batch.activateSuccess')
            : t('product.batch.deactivateSuccess'),
        });
        selectedIds.value = [];
        await refreshCurrentView({}, true);
      } catch (e) {
        addToast({
          type: 'error',
          message: extractErrorMessage(e, t('common.operationFailed')),
        });
      } finally {
        batchProcessing.value = false;
      }
    },
  });
};

const openBatchCategoryModal = () => {
  if (!canManageProducts.value || selectedIds.value.length === 0 || batchProcessing.value) return;
  batchTargetCategoryId.value = selectedCategoryId.value || '';
  showBatchCategoryModal.value = true;
};

const confirmBatchCategoryChange = async () => {
  if (
    !canManageProducts.value ||
    selectedIds.value.length === 0 ||
    !batchTargetCategoryId.value ||
    batchProcessing.value
  )
    return;
  batchProcessing.value = true;
  try {
    const categoryId =
      batchTargetCategoryId.value === CLEAR_CATEGORY_SENTINEL
        ? null
        : batchTargetCategoryId.value;
    const count = selectedIds.value.length;
    await batchUpdateProductCategory([...selectedIds.value], categoryId);
    addToast({
      type: 'success',
      message: t('product.batch.categoryUpdated', { count }),
    });
    showBatchCategoryModal.value = false;
    batchTargetCategoryId.value = '';
    selectedIds.value = [];
    await Promise.all([refreshCurrentView({}, true), loadTree()]);
  } catch (e) {
    addToast({
      type: 'error',
      message: extractErrorMessage(e, t('common.networkError')),
    });
  } finally {
    batchProcessing.value = false;
  }
};

const handleSortChange = async ({ sortBy, sortOrder }) => {
  filters.sortBy = sortBy;
  filters.sortOrder = sortOrder;
  await reloadProducts({ page: 1 });
};

watch([showDetailModal, viewingProduct], ([isOpen, product]) => {
  if (!isOpen) {
    clearSelection();
  }
  if (isOpen && product?.id) {
    setContext({
      selectedId: product.id,
      selectedType: 'product',
    });
    return;
  }
  setContext({
    selectedId: null,
    selectedType: null,
  });
});

const routeQueryScope = useKeepAliveRouteQuery({
  routePath: '/admin/products',
  route,
  router,
});
let queryDetailRequestId = 0;

watch(showCreateModal, (isOpen) => {
  if (!isOpen) {
    queryEditRequestId += 1;
    editHydrationRequestId += 1;
    queryEditInitializing.value = false;
    queryEditError.value = '';
    editingProduct.value = null;
    isEditMode.value = false;
  }
});

// SOTA: Keep-Alive 双锁清理弹窗对应 query 参数，杜绝切页失活期间误删目标路由 query
routeQueryScope.bindModalQueryCleanup(showCreateModal, 'edit');
routeQueryScope.bindModalQueryCleanup(showDetailModal, 'id');

// SOTA: 仅在当前商品页活跃、路径匹配且具备 products:manage 时消费 ?edit=
routeQueryScope.watchQueryParam(
  'edit',
  (newEditId) => {
    if (!canManageProducts.value || !newEditId) return;
    if (!showCreateModal.value || editingProduct.value?.id !== newEditId) {
      handleQueryEditOpen(newEditId);
    }
  },
  { immediate: true, ignoreEmpty: true, extraSources: [canManageProducts] }
);

// SOTA: 仅在当前商品页活跃且路径匹配时消费 ?id=（杜绝后台失活期间被他页 ?id= 唤醒僵尸详情弹窗）
routeQueryScope.watchQueryParam(
  'id',
  async (newId) => {
    if (!newId || !routeQueryScope.isScopeActive.value) return;
    const reqId = ++queryDetailRequestId;
    const product = products.value.find((p) => p.id === newId);
    if (product) {
      handleView(product);
      return;
    }
    try {
      const full = await loadProduct(newId);
      if (
        reqId !== queryDetailRequestId ||
        !routeQueryScope.isScopeActive.value ||
        routeQueryScope.getQueryValue('id') !== newId
      ) {
        return;
      }
      if (full) {
        handleView(full);
      }
    } catch {
      // 目标商品可能已删除或无权查看，静默跳过
    }
  },
  { immediate: true, ignoreEmpty: true }
);
// 低频弹窗首次打开锁存：首次打开前零下载，打开后保活以保留关闭离场动画
const mountedOverlays = reactive({
  stats: false,
  filterDrawer: false,
  categoryDrawer: false,
  importModal: false,
  exportModal: false,
  deleteModal: false,
  categoryFormModal: false,
  createModal: false,
  workflowModal: false,
  batchActions: false,
});

watch(
  [
    showStatsModal,
    showFilterDrawer,
    showCategoryDrawer,
    showImportModal,
    showExportModal,
    showDeleteModal,
    showCategoryFormModal,
    showCreateModal,
    showDetailModal,
    () => selectedIds.value.length > 0,
  ],
  ([
    stats,
    filterDrawer,
    categoryDrawer,
    importModal,
    exportModal,
    deleteModal,
    categoryFormModal,
    createModal,
    workflowModal,
    batchActions,
  ]) => {
    if (stats) mountedOverlays.stats = true;
    if (filterDrawer) mountedOverlays.filterDrawer = true;
    if (categoryDrawer) mountedOverlays.categoryDrawer = true;
    if (importModal) mountedOverlays.importModal = true;
    if (exportModal) mountedOverlays.exportModal = true;
    if (deleteModal) mountedOverlays.deleteModal = true;
    if (categoryFormModal) mountedOverlays.categoryFormModal = true;
    if (createModal) mountedOverlays.createModal = true;
    if (workflowModal) mountedOverlays.workflowModal = true;
    if (batchActions) mountedOverlays.batchActions = true;
  },
  { immediate: true }
);
</script>
