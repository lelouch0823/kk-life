<template>
  <OverlayScaffold
    :model-value="true"
    size="6xl"
    placement="bottom-sheet"
    :title="t('order.manage.editOrder')"
    :z-index="zIndex"
    :close-on-backdrop="false"
    @update:model-value="requestClose"
  >
    <template #header="{ titleId }">
      <div class="flex flex-wrap items-center gap-3">
        <div>
          <h2 :id="titleId" class="text-lg font-semibold text-(--text-main) sm:text-xl">
            {{ t('order.manage.editOrder') }}
          </h2>
          <p v-if="order?.orderNo" class="mt-0.5 font-mono text-xs text-(--text-secondary) sm:text-sm">
            {{ order.orderNo }}
          </p>
        </div>
        <!-- 状态徽章 (只读显示) -->
        <span
          v-if="form.status"
          class="rounded-full border px-2.5 py-0.5 text-xs font-medium"
          :class="getStatusBadgeClass(form.status)"
        >
          {{ formatOrderStatusLabel(t, form.status) }}
        </span>
      </div>
    </template>

    <div class="grid grid-cols-1 gap-6 lg:grid-cols-2 lg:gap-8">
      <!-- 左侧：表单 -->
      <div class="space-y-5">
        <!-- 商品绑定区域 -->
        <ProductBindingSection
          v-if="showBindingSection"
          :bound-product="boundProduct"
          :mode="mode"
          :disabled="!canEditBinding"
          :locked="!canEditBinding"
          :variant-select-policy="variantSelectPolicy"
          @select="handleProductSelect"
          @unbind="unbindProduct"
          @product-fetch-error="onProductFetchError"
        />

        <div
          v-if="canShowLineModeToggle && !boundProduct"
          class="flex items-center justify-between rounded-xl border border-(--border-color) bg-(--bg-muted)/50 px-3 py-2"
        >
          <div>
            <div class="text-sm font-medium text-(--text-main)">
              {{
                showLineEditor
                  ? t('order.form.multilineEnabled', '当前为多商品订单模式')
                  : t('order.form.singleLineEnabled', '当前为单商品订单模式')
              }}
            </div>
            <div class="text-xs text-(--text-secondary)">
              {{
                showLineEditor
                  ? t('order.form.multilineHint', '保存时会按明细重写订单行与总数量。')
                  : t('order.form.singleLineHint', '需要多个商品时可切换到多行明细模式。')
              }}
            </div>
          </div>
          <AppButton type="button" variant="secondary" size="sm" @click="toggleLineEditor">
            {{
              showLineEditor
                ? t('order.form.backToSingleLine', '切回单行')
                : t('order.form.enableMultiline', '启用多行')
            }}
          </AppButton>
        </div>

        <OrderLinesEditor
          v-if="showLineEditor"
          :model-value="lines"
          :line-states="editLineStates"
          @add-line="addEditLineAfter(lines.length - 1)"
          @add-line-after="addEditLineAfter"
          @copy-line="copyEditLine"
          @remove-line="removeEditLine"
          @update-line="updateEditLine"
          @product-fetch-error="onProductFetchError"
        />

        <OrderFormFields
          :model-value="form"
          :show-status="mode === 'admin'"
          :statuses="editableStatuses"
          :salespersons="salespersons"
          :disabled-fields="disabledFields"
          :bound-product-variant="boundProductVariant"
          :line-mode="effectiveLineMode"
          @update:model-value="updateForm"
        />
      </div>

      <!-- 右侧：原始信息 & 图片 -->
      <div class="space-y-6">
        <!-- 图片管理 -->
        <div>
          <h4 class="mb-3 border-b border-(--border-subtle) pb-2 text-sm font-medium text-(--text-main)">
            {{ t('order.detail.images') }}
          </h4>
          <ImageUploader
            ref="uploaderRef"
            v-model="uploadedFiles"
            :upload-endpoint="uploadEndpoint"
            :check-hash-endpoint="checkHashEndpoint"
            :max-files="9"
            deferred
          />
        </div>

        <!-- 原始信息对比 -->
        <OrderOriginalInfo :data="originalData" />
      </div>
    </div>

    <!-- Danger Zone (Admin Full Only) -->
    <div
      v-if="mode === 'admin' && canDeleteOrder"
      class="border-danger/30 bg-danger/5 mt-8 rounded-2xl border p-4 sm:p-5"
    >
      <h3 class="mb-2 flex items-center gap-2 text-base font-bold text-(--text-main)">
        <AppIcon name="exclamation-triangle" class="text-danger size-4" />
        {{ t('order.detail.dangerZone') }}
      </h3>
      <div class="sm:flex sm:items-center sm:justify-between">
        <p class="mb-4 text-sm text-(--text-secondary) sm:mb-0 sm:max-w-xl">
          {{
            t('order.detail.dangerWarning')
          }}
        </p>
        <AppButton
          variant="danger"
          class="w-full shrink-0 sm:w-auto"
          @click="$emit('delete-order')"
        >
          {{ t('order.detail.deletePermanently') }}
        </AppButton>
      </div>
    </div>

    <template #footer>
      <AppButton variant="secondary" @click="requestClose">
        {{ t('common.cancel') }}
      </AppButton>
      <AppButton
        variant="primary"
        :disabled="!isValid || submitting"
        :loading="submitting"
        @click="handleSaveClick"
      >
        {{ t('common.save') }}
      </AppButton>
    </template>

    <!-- Reason Input Dialog -->
    <ConfirmDialog
      v-model="confirmData.show"
      :title="confirmData.title"
      :message="confirmData.message"
      :type="confirmData.type"
      :loading="confirmData.loading"
      :confirm-text="t('common.save')"
      show-input
      input-required
      :input-label="t('order.manage.editReason')"
      :input-placeholder="t('order.manage.editReasonPlaceholder')"
      @confirm="handleConfirmSave"
    />

    <!-- 未保存更改确认：Esc/X/取消按钮在有改动时先确认，防止误触丢失全部编辑 -->
    <ConfirmDialog
      v-model="showUnsavedConfirm"
      :title="t('order.manage.unsavedTitle')"
      :message="t('order.manage.unsavedMessage')"
      type="warning"
      :confirm-text="t('common.discard')"
      :cancel-text="t('common.keepEditing')"
      @confirm="emit('close')"
    />
  </OverlayScaffold>
</template>

<script setup>
import { ref, reactive, computed, watch, nextTick } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { useAccessControl } from '@/composables/useAccessControl';
import { API } from '@/utils/constants';
import { getStatusBadgeClass } from '@/utils/status';
import { generateRandomId } from '@/utils/common';
import {
  resolveHistoricalOrderProductName,
  resolveOrderQuantity,
  resolveOrderSnapshotField,
} from '@/utils/order-display';
import { resolveSelectedVariantMainImageSrc } from '@/utils/product-image.js';
import { ORDER_BOUND_SNAPSHOT_FIELDS } from '@/utils/order-binding-fields.js';
import { useToast } from '@/composables/useToast';
import { parseJsonObject } from '@/utils/json.js';
import { formatOrderStatusLabel } from '@/utils/display-labels';
import { canTransitionOrderStatus, getAllowedOrderTransitions } from '@/utils/order-state-machine';
import OverlayScaffold from '@/design-system/composed/OverlayScaffold.vue';
import AppButton from '@/components/ui/AppButton.vue';
import ConfirmDialog from '@/components/ui/ConfirmDialog.vue';
import OrderFormFields from './order/OrderFormFields.vue';
import OrderOriginalInfo from './order/OrderOriginalInfo.vue';
import ImageUploader from '@/components/common/ImageUploader.vue';
import ProductBindingSection from '@/components/order/ProductBindingSection.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import OrderLinesEditor from '@/components/order/OrderLinesEditor.vue';
import { createEmptyOrderLine } from '@/composables/useOrderForm';

const props = defineProps({
  order: { type: Object, required: true },
  submitting: Boolean,
  mode: { type: String, default: 'admin' },
  statuses: {
    type: Array,
    default: () => [
      'pending',
      'confirmed',
      'production',
      'shipping',
      'arrived',
      'fulfilled',
      'rejected',
      'void',
    ],
  },
  salespersons: {
    type: Array,
    default: () => [],
  },
  zIndex: { type: [Number, String], default: null },
  variantSelectPolicy: { type: String, default: 'in_stock_only' },
});

const emit = defineEmits(['close', 'submit', 'delete-order']);

const { t } = useI18n();
const { addToast } = useToast();
const { hasPermission } = useAccessControl();
const canDeleteOrder = computed(() => hasPermission('admin:full'));

// 已绑定商品的规格加载失败必须可感知（规格区被静默清空会误导编辑操作）
const onProductFetchError = (message) => {
  addToast({
    message: message || t('order.binding.productLoadFailed'),
    type: 'error',
  });
};
const editReason = ref('');
const uploadedFiles = ref([]);
const lines = ref([createEmptyOrderLine()]);
const lineEditorEnabled = ref(false);

// 商品绑定状态
const boundProduct = ref(null);
const selectedProductId = ref(null);

// 确认弹窗状态
const confirmData = ref({
  show: false,
  title: '',
  message: '',
  type: 'warning',
  loading: false,
});

// 未保存更改确认：hasChanges 已计算字段/绑定/行/文件的全部差异，
// Esc、X、取消按钮统一走 requestClose，避免误触直接丢弃编辑
const showUnsavedConfirm = ref(false);
const requestClose = () => {
  if (hasChanges.value && !props.submitting) {
    showUnsavedConfirm.value = true;
    return;
  }
  showUnsavedConfirm.value = false;
  emit('close');
};

// 表单数据
const form = reactive({
  status: '',
  name: '',
  brand: '',
  series: '',
  sku: '',
  size: '',
  color: '',
  material: '',
  quantity: 1,
  remark: '',
  deadline: '',
  salespersonId: '',
});

const STRUCTURAL_EDITABLE_STATUSES = new Set(['pending', 'rejected', 'void']);
const canEditBinding = computed(() =>
  STRUCTURAL_EDITABLE_STATUSES.has(
    String(props.order?.status || '')
      .trim()
      .toLowerCase()
  )
);
const supportsLineEditing = computed(() => props.mode === 'admin');
const canShowLineModeToggle = computed(() => supportsLineEditing.value && canEditBinding.value);
const QUANTITY_EDITABLE_STATUSES = new Set(['pending', 'confirmed', 'rejected', 'void']);
const canEditQuantity = computed(() =>
  QUANTITY_EDITABLE_STATUSES.has(
    String(props.order?.status || '')
      .trim()
      .toLowerCase()
  )
);

// 绑定商品后锁定的字段
const disabledFields = computed(() => {
  const fields = boundProduct.value ? [...ORDER_BOUND_SNAPSHOT_FIELDS] : [];
  if (!canEditQuantity.value) fields.push('quantity');
  return fields;
});

const boundProductVariant = ref(null);
const showLineEditor = computed(
  () => canShowLineModeToggle.value && !boundProduct.value && lineEditorEnabled.value
);

const updateForm = (newVal) => {
  Object.assign(form, newVal);
};

const hasOwnKey = (obj, key) =>
  Boolean(obj && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined);

const normalizeEditableText = (value, fallback = '') => {
  if (value === undefined) return fallback;
  if (value === null) return '';
  return String(value).trim();
};

const resolveEditableTextField = (line = {}, fallback = {}, keys = []) => {
  for (const key of keys) {
    if (hasOwnKey(line, key)) {
      return normalizeEditableText(line[key]);
    }
  }
  for (const key of keys) {
    if (hasOwnKey(fallback, key)) {
      return normalizeEditableText(fallback[key]);
    }
  }
  return '';
};

const resolveEditableNullableField = (line = {}, fallback = {}, key = '') => {
  if (hasOwnKey(line, key)) return line[key] ?? null;
  if (hasOwnKey(fallback, key)) return fallback[key] ?? null;
  return null;
};

// R2（F2）：手工行单价归一（两位小数、非负；空值 → null）
const normalizeEditableNumber = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.round(parsed * 100) / 100;
};

const buildLineBoundProduct = (line = {}, fallback = {}) => {
  if (hasOwnKey(line, 'boundProduct')) {
    return line.boundProduct ?? null;
  }
  const productId = resolveEditableNullableField(line, fallback, 'productId');
  const variantId = resolveEditableNullableField(line, fallback, 'variantId');
  if (!productId && !variantId) return null;

  if (fallback.boundProduct) return fallback.boundProduct;

  return {
    id: productId,
    name: resolveEditableTextField(line, fallback, ['name', 'snapshotName', 'productName']),
    sku: resolveEditableTextField(line, fallback, ['sku']),
    brand: resolveEditableTextField(line, fallback, ['brand']),
    series: resolveEditableTextField(line, fallback, ['series']),
    variantId,
    mainImage: line.mainImage ?? fallback.mainImage ?? null,
  };
};

const normalizeEditableLine = (line = {}, fallback = {}) => {
  const productId = resolveEditableNullableField(line, fallback, 'productId');
  const variantId = resolveEditableNullableField(line, fallback, 'variantId');
  const rawUnitPrice = hasOwnKey(line, 'unitPrice')
    ? line.unitPrice
    : hasOwnKey(line, 'unit_price')
      ? line.unit_price
      : hasOwnKey(fallback, 'unitPrice')
        ? fallback.unitPrice
        : fallback.unit_price;

  return createEmptyOrderLine({
    clientId: line.clientId ?? fallback.clientId,
    name: resolveEditableTextField(line, fallback, ['name', 'snapshotName', 'productName']),
    brand: resolveEditableTextField(line, fallback, ['brand']),
    category: resolveEditableTextField(line, fallback, ['category']),
    series: resolveEditableTextField(line, fallback, ['series']),
    sku: resolveEditableTextField(line, fallback, ['sku']),
    size: resolveEditableTextField(line, fallback, ['size']),
    color: resolveEditableTextField(line, fallback, ['color']),
    material: resolveEditableTextField(line, fallback, ['material']),
    remark: resolveEditableTextField(line, fallback, ['remark']),
    deadline: resolveEditableTextField(line, fallback, ['deadline']),
    quantity: Math.max(
      1,
      Math.trunc(Number(line.quantity ?? line.orderedQuantity ?? fallback.quantity ?? 1) || 1)
    ),
    productId,
    variantId,
    // R2（F2）：手工行单价快照回显（绑定变体的行置空）
    unitPrice: variantId ? null : normalizeEditableNumber(rawUnitPrice),
    boundProduct: buildLineBoundProduct(line, fallback),
    boundProductVariant: resolveEditableNullableField(line, fallback, 'boundProductVariant'),
  });
};

const isMeaningfulEditLine = (line = {}) =>
  Boolean(
    line.productId ||
      line.variantId ||
      line.name ||
      line.brand ||
      line.series ||
      line.sku ||
      line.size ||
      line.color ||
      line.material
  );

const editLineStates = computed(() =>
  lines.value.map((line) => {
    const normalized = normalizeEditableLine(line);
    if (!isMeaningfulEditLine(normalized)) {
      return {
        line: normalized,
        completion: {
          status: 'empty',
          tone: 'neutral',
          label: t('order.form.blankLine', '空白行'),
          isMeaningful: false,
          isSubmittable: false,
        },
      };
    }
    if (normalized.name) {
      return {
        line: normalized,
        completion: {
          status: 'ready',
          tone: normalized.productId || normalized.variantId ? 'success' : 'info',
          label:
            normalized.productId || normalized.variantId
              ? t('order.form.bound', '已绑定')
              : t('order.form.manualEntry', '手工填写'),
          isMeaningful: true,
          isSubmittable: true,
        },
      };
    }
    return {
      line: normalized,
      completion: {
        status: 'pending',
        tone: 'warning',
        label: t('order.form.pending', '待完善'),
        message: t('order.form.pendingMessage', '请填写商品名称或绑定商品'),
        isMeaningful: true,
        isSubmittable: false,
      },
    };
  })
);

const addEditLineAfter = (index) => {
  const targetIndex = Number.isInteger(index) ? index : lines.value.length - 1;
  const nextLines = [...lines.value];
  nextLines.splice(targetIndex + 1, 0, createEmptyOrderLine());
  lines.value = nextLines;
};

const copyEditLine = (index) => {
  const source = normalizeEditableLine(lines.value[index]);
  const nextLines = [...lines.value];
  const { clientId: _ignoredClientId, ...rest } = source;
  nextLines.splice(
    index + 1,
    0,
    createEmptyOrderLine({
      ...rest,
      quantity: 1,
    })
  );
  lines.value = nextLines;
};

const removeEditLine = (index) => {
  if (lines.value.length <= 1) {
    lines.value = [createEmptyOrderLine()];
    return;
  }
  lines.value = lines.value.filter((_, lineIndex) => lineIndex !== index);
};

const updateEditLine = (index, nextLine) => {
  lines.value = lines.value.map((line, lineIndex) =>
    lineIndex === index
      ? normalizeEditableLine(nextLine, {
          ...line,
          clientId: line.clientId,
        })
      : line
  );
};

const serializeEditableLine = (line = {}) => {
  const normalized = normalizeEditableLine(line);
  return {
    name: normalized.name,
    brand: normalized.brand,
    category: normalizeEditableText(normalized.category),
    series: normalized.series,
    sku: normalized.sku,
    size: normalized.size,
    color: normalized.color,
    material: normalized.material,
    remark: normalizeEditableText(normalized.remark),
    deadline: normalizeEditableText(normalized.deadline),
    quantity: Math.max(1, Math.trunc(Number(normalized.quantity ?? 1) || 1)),
    productId: normalized.productId ?? null,
    variantId: normalized.variantId ?? null,
    // R2（F2）：手工行单价随行提交（绑定变体的行不携带）
    unitPrice: normalized.variantId ? null : normalized.unitPrice ?? null,
  };
};

const serializeEditableLineSignature = (value = []) =>
  JSON.stringify((Array.isArray(value) ? value : []).map((line) => serializeEditableLine(line)));

const buildEditableLinesFromOrder = (order = {}) => {
  const rawLines = Array.isArray(order.currentData?.lines)
    ? order.currentData.lines.filter(Boolean)
    : [];
  const persistedLines = Array.isArray(order.lines) ? order.lines.filter(Boolean) : [];
  if (rawLines.length > 0) {
    return rawLines.map((line, index) => normalizeEditableLine(line, persistedLines[index] || {}));
  }
  if (persistedLines.length > 0) {
    return persistedLines.map((line) => normalizeEditableLine(line));
  }
  return [
    normalizeEditableLine({
      name: resolveHistoricalOrderProductName(order),
      brand: resolveOrderSnapshotField(order, 'brand'),
      series: resolveOrderSnapshotField(order, 'series'),
      sku: resolveOrderSnapshotField(order, 'sku'),
      size: resolveOrderSnapshotField(order, 'size'),
      color: resolveOrderSnapshotField(order, 'color'),
      material: resolveOrderSnapshotField(order, 'material'),
      quantity: resolveOrderQuantity(order),
    }),
  ];
};

const buildNormalizedSubmitLines = (value = lines.value) =>
  (Array.isArray(value) ? value : [])
    .map((line) => serializeEditableLine(line))
    .filter((line) => Boolean(line.name || line.sku || line.brand || line.series));

const buildCurrentLineFromForm = () =>
  createEmptyOrderLine({
    name: form.name,
    brand: form.brand,
    series: form.series,
    sku: form.sku,
    size: form.size,
    color: form.color,
    material: form.material,
    quantity: form.quantity,
    productId: selectedProductId.value ?? null,
    variantId: selectedProductId.value ? (boundProduct.value?.variantId ?? null) : null,
    boundProduct: boundProduct.value ? { ...boundProduct.value } : null,
    boundProductVariant: boundProductVariant.value ?? null,
  });

const applyLineToForm = (line = {}) => {
  form.name = line.name || '';
  form.brand = line.brand || '';
  form.series = line.series || '';
  form.sku = line.sku || '';
  form.size = line.size || '';
  form.color = line.color || '';
  form.material = line.material || '';
  form.quantity = Number(line.quantity || 1);
};

const buildBoundVariantSnapshot = (currentData = {}) => {
  const snapshot = {};
  if (currentData.color) snapshot[t('order.form.color')] = currentData.color;
  if (currentData.material) snapshot[t('order.form.material')] = currentData.material;
  if (currentData.size) snapshot[t('order.form.size')] = currentData.size;
  return snapshot;
};

const handleProductSelect = (product) => {
  if (!canEditBinding.value) return;
  const variant = product.selectedVariant;
  if (!variant) return;
  boundProduct.value = {
    id: product.id,
    name: product.name,
    sku: variant.sku,
    brand: product.brand,
    series: product.series,
    variantId: variant.id,
    mainImage: getProductMainImage(product),
  };
  selectedProductId.value = product.id;

  // Extract variant specs
  let options = variant.options_values || {};
  options = parseJsonObject(options, {});

  let extractedColor = '';
  let extractedMaterial = '';
  const otherSpecs = [];
  const mappedOptions = {};
  const dimensionMap = product.dimension_map || {};

  for (const [key, val] of Object.entries(options)) {
    if (!val) continue;
    const readableKey = dimensionMap[key] || key;
    mappedOptions[readableKey] = val;
    const lowerKey = String(readableKey).toLowerCase();
    if (['color', '颜色', '顏色'].includes(lowerKey)) {
      extractedColor = String(val);
    } else if (['material', '材质', '材質'].includes(lowerKey)) {
      extractedMaterial = String(val);
    } else {
      otherSpecs.push(`${readableKey}: ${val}`);
    }
  }

  // 自动填充表单字段
  form.name = product.name || '';
  form.brand = product.brand || '';
  form.series = product.series || '';
  form.sku = variant.sku || '';
  form.color = extractedColor;
  form.material = extractedMaterial;
  form.size = otherSpecs.join('，') || '';
  boundProductVariant.value = mappedOptions;
  lines.value = [buildCurrentLineFromForm()];
  lineEditorEnabled.value = false;

  // Auto-fill image
  const mainImage = getProductMainImage(product);
  if (mainImage) {
    // Check if already exists to avoid duplicates
    const exists = uploadedFiles.value.some((f) => f.url === mainImage);
    if (!exists) {
      uploadedFiles.value.push({
        url: mainImage,
        isLocal: false, // Treat as remote/pre-filled
        isPrefill: true,
        id: generateRandomId('prefill'),
      });
    }
  }
};

const unbindProduct = () => {
  if (!canEditBinding.value) return;
  boundProduct.value = null;
  selectedProductId.value = null;
  boundProductVariant.value = null;
};

const getProductMainImage = (product) => resolveSelectedVariantMainImageSrc(product);

// 存储初始值快照
const initialValues = ref({
  status: '',
  name: '',
  brand: '',
  series: '',
  sku: '',
  size: '',
  color: '',
  material: '',
  quantity: 1,
  remark: '',
  deadline: '',
  fileIds: '',
  productId: null,
  variantId: null,
  lineSignature: '',
  lineCount: 1,
  updatedAt: null,
});

const initializedId = ref(null);
const initialLineCount = computed(() => Number(initialValues.value.lineCount || 1));

// 编辑弹窗的状态选项 = 订单当前持久化状态 + 其合法迁移目标。
// 必须以 initialValues.status（订单真实状态）而非 form.status 为基准计算：
// form 会被用户改动，若按它计算，"选一步、再选一步"会拼出后端必拒的越级迁移。
// 越权/强制迁移走 OrderStatusChanger（含 admin:full 校验 + 理由确认）的专用通道。
const editableStatuses = computed(() => {
  if (props.mode !== 'admin') return props.statuses;
  const current = initialValues.value.status;
  if (!current) return props.statuses;
  return Array.from(new Set([current, ...getAllowedOrderTransitions(current)])).filter((status) =>
    props.statuses.includes(status)
  );
});
const isInitiallyMultiline = computed(() => initialLineCount.value > 1);
const showBindingSection = computed(() => props.mode === 'admin' || !isInitiallyMultiline.value);
const effectiveLineMode = computed(
  () => showLineEditor.value || (props.mode === 'sales' && isInitiallyMultiline.value)
);
const getStructuralSubmitLines = () => {
  if (showLineEditor.value) return buildNormalizedSubmitLines(lines.value);
  if (supportsLineEditing.value && isInitiallyMultiline.value) {
    return buildNormalizedSubmitLines([buildCurrentLineFromForm()]);
  }
  return [];
};
const hasExplicitLineMutation = computed(() => {
  const structuralLines = getStructuralSubmitLines();
  if (structuralLines.length === 0) return false;
  return serializeEditableLineSignature(structuralLines) !== initialValues.value.lineSignature;
});

// 初始化数据
watch(
  () => props.order,
  (newOrder) => {
    if (newOrder && newOrder.id !== initializedId.value) {
      initializedId.value = newOrder.id;
      // Ensure currentData exists
      const current = newOrder.currentData || {};
      const historicalProductName = resolveHistoricalOrderProductName(newOrder);
      const historicalBrand = resolveOrderSnapshotField(newOrder, 'brand');
      const historicalSeries = resolveOrderSnapshotField(newOrder, 'series');
      const historicalSku = resolveOrderSnapshotField(newOrder, 'sku');
      const historicalSize = resolveOrderSnapshotField(newOrder, 'size');
      const historicalColor = resolveOrderSnapshotField(newOrder, 'color');
      const historicalMaterial = resolveOrderSnapshotField(newOrder, 'material');
      const historicalRemark = resolveOrderSnapshotField(newOrder, 'remark');
      const historicalDeadline = resolveOrderSnapshotField(newOrder, 'deadline');

      form.status = newOrder.status || 'pending';
      form.name = historicalProductName;
      form.brand = historicalBrand;
      form.series = historicalSeries;
      form.sku = historicalSku;
      form.size = historicalSize;
      form.color = historicalColor;
      form.material = historicalMaterial;
      form.quantity = resolveOrderQuantity(newOrder);
      form.remark = historicalRemark;
      form.deadline = historicalDeadline;
      const editableLines = buildEditableLinesFromOrder(newOrder);
      lines.value = editableLines;
      lineEditorEnabled.value = editableLines.length > 1;

      // 初始化已绑定商品
      if (newOrder.productId) {
        selectedProductId.value = newOrder.productId;
        // 已绑定时显示基本信息
        boundProduct.value = {
          id: newOrder.productId,
          name: historicalProductName,
          sku: historicalSku,
          brand: historicalBrand,
          series: historicalSeries,
          variantId: newOrder.variantId || null,
          mainImage: newOrder.mainImage || null, // Assuming this comes from order join
        };
        // 编辑已有绑定订单时，规格字段也必须进入只读锁定状态
        boundProductVariant.value = buildBoundVariantSnapshot(current);
      } else {
        selectedProductId.value = null;
        boundProduct.value = null;
        boundProductVariant.value = null;
      }

      initialValues.value = {
        status: newOrder.status || 'pending',
        name: historicalProductName,
        brand: historicalBrand,
        series: historicalSeries,
        sku: historicalSku,
        size: historicalSize,
        color: historicalColor,
        material: historicalMaterial,
        quantity: resolveOrderQuantity(newOrder),
        remark: historicalRemark,
        deadline: historicalDeadline,
        fileIds: (newOrder.files || [])
          .map((f) => f.id)
          .sort()
          .join(','),
        productId: newOrder.productId || null,
        variantId: newOrder.variantId || null,
        salespersonId: newOrder.salespersonId || '',
        lineSignature: serializeEditableLineSignature(editableLines),
        lineCount: editableLines.length,
        updatedAt: newOrder.updatedAt ?? newOrder.updated_at ?? null,
      };

      form.salespersonId = newOrder.salespersonId || '';

      uploadedFiles.value = (newOrder.files || []).map((f) => ({
        id: f.id,
        url: f.url,
      }));
    }
  },
  { immediate: true }
);

// 右侧原始信息对比严格读取 order.originalData，避免被已编辑的 currentData 覆盖；
// 仅在历史遗留订单缺失 originalData.name 时兜底取行快照名或订单商品名。
const originalData = computed(() => {
  const raw = props.order?.originalData || {};
  return {
    ...raw,
    name:
      raw.name ||
      props.order?.lines?.[0]?.snapshotName ||
      props.order?.productName ||
      '',
    brand: raw.brand || '',
    series: raw.series || '',
    sku: raw.sku || '',
    size: raw.size || '',
    color: raw.color || '',
    material: raw.material || '',
    remark: raw.remark || '',
    deadline: raw.deadline || '',
  };
});

const getCurrentBindingState = () => {
  const productId = selectedProductId.value ?? null;
  const variantId = productId ? (boundProduct.value?.variantId ?? null) : null;
  return { productId, variantId };
};

// 检查是否有变更
const hasChanges = computed(() => {
  if (!props.order) return false;
  const init = initialValues.value;
  const currentBinding = getCurrentBindingState();

  // 检查商品绑定变更
  if (currentBinding.productId !== init.productId) return true;
  if (currentBinding.variantId !== init.variantId) return true;
  if (hasExplicitLineMutation.value) return true;

  const fieldsChanged =
    form.name !== init.name ||
    form.brand !== init.brand ||
    form.series !== init.series ||
    form.sku !== init.sku ||
    form.size !== init.size ||
    form.color !== init.color ||
    form.material !== init.material ||
    form.quantity !== init.quantity ||
    form.remark !== init.remark ||
    form.deadline !== init.deadline;

  if (props.mode === 'admin' && form.status !== init.status) return true;
  if (props.mode === 'admin' && form.salespersonId !== init.salespersonId) return true;
  if (fieldsChanged) return true;

  // Check for new files (no ID) or count mismatch
  const currentFiles = uploadedFiles.value;
  const newLocalFiles = currentFiles.some((f) => !f.id && f.isLocal);
  if (newLocalFiles) return true;

  // Check for removed files (ID mismatch)
  const newIds = currentFiles
    .filter((f) => f.id && !f.isLocal && !f.isPrefill)
    .map((f) => f.id)
    .sort()
    .join(',');
  return init.fileIds !== newIds;
});

const uploadEndpoint = computed(() => {
  const orderId = props.order?.id;
  if (props.mode === 'sales') {
    const base = API.SALES_UPLOAD;
    return orderId ? `${base}?orderId=${orderId}` : base;
  }
  return orderId ? `${API.MANAGE_UPLOAD}?orderId=${orderId}` : API.MANAGE_UPLOAD;
});

// F8：check-hash 仅有管理端接口；销售端传空跳过预检查（否则必 401）
const checkHashEndpoint = computed(() =>
  props.mode === 'sales' ? '' : API.CHECK_HASH
);

const isValid = computed(() => {
  if (!hasChanges.value) return false;
  if (showLineEditor.value) {
    return lines.value.some((line) => String(line?.name || '').trim());
  }
  if (hasExplicitLineMutation.value) {
    return getStructuralSubmitLines().length > 0;
  }
  return true;
});

const toggleLineEditor = () => {
  if (!canShowLineModeToggle.value || boundProduct.value) return;
  if (showLineEditor.value) {
    const collapsedLine = normalizeEditableLine(lines.value[0] || buildCurrentLineFromForm());
    applyLineToForm(collapsedLine);
    lines.value = [collapsedLine];
    lineEditorEnabled.value = false;
    return;
  }

  lines.value = [buildCurrentLineFromForm(), createEmptyOrderLine()];
  lineEditorEnabled.value = true;
};

const handleSaveClick = () => {
  if (!isValid.value) return;

  // Reset reason and show dialog
  editReason.value = '';
  confirmData.value = {
    show: true,
    title: t('order.manage.saveChanges'),
    message: t('order.manage.editReasonRequired'),
    type: 'warning',
    loading: false,
  };
};

const handleConfirmSave = (reason) => {
  editReason.value = reason;
  handleSubmit();
};

const uploaderRef = ref(null);

const handleSubmit = async () => {
  if (!isValid.value) return;

  confirmData.value.loading = true;

  try {
    if (uploaderRef.value) {
      const uploadSuccess = await uploaderRef.value.uploadPendingFiles();
      if (!uploadSuccess) return;
      await nextTick();
    }

    const updates = {};
    const init = initialValues.value;
    const structuralLines = getStructuralSubmitLines();
    if (hasExplicitLineMutation.value) {
      const primaryLine = structuralLines[0];
      updates.name = primaryLine.name;
      updates.brand = primaryLine.brand;
      updates.category = primaryLine.category;
      updates.series = primaryLine.series;
      updates.sku = primaryLine.sku;
      updates.size = primaryLine.size;
      updates.color = primaryLine.color;
      updates.material = primaryLine.material;
      updates.quantity = structuralLines.reduce((sum, line) => sum + Number(line.quantity || 0), 0);
      updates.lines = structuralLines;
    } else {
      if (form.name !== init.name) updates.name = form.name;
      if (form.brand !== init.brand) updates.brand = form.brand;
      if (form.series !== init.series) updates.series = form.series;
      if (form.sku !== init.sku) updates.sku = form.sku;
      if (form.size !== init.size) updates.size = form.size;
      if (form.color !== init.color) updates.color = form.color;
      if (form.material !== init.material) updates.material = form.material;
      if (form.quantity !== init.quantity) updates.quantity = form.quantity;
    }
    if (form.remark !== init.remark) updates.remark = form.remark;
    if (form.deadline !== init.deadline) updates.deadline = form.deadline;

    // 状态变更随编辑一起提交（PATCH /:id 统一走后端状态机校验）。
    // 选择器已按 initialValues.status 的合法迁移过滤，这里再用状态机兜底，
    // 防止非法值绕过 UI 直接进入 updates；越权/强制迁移走 OrderStatusChanger。
    if (props.mode === 'admin' && form.status !== init.status) {
      if (canTransitionOrderStatus(init.status, form.status)) {
        updates.status = form.status;
      } else {
        addToast({
          message: t('order.edit.invalidStatusTransition', '状态迁移不被允许，请使用列表内的状态切换'),
          type: 'warning',
        });
      }
    }
    if (props.mode === 'admin' && form.salespersonId !== init.salespersonId) {
      updates.salespersonId = form.salespersonId;
    }

    const oldIds = (props.order.files || [])
      .map((f) => f.id)
      .sort()
      .join(',');
    const currentFiles = uploadedFiles.value.filter((f) => f.id && !f.isLocal && !f.isPrefill);

    const newIds = currentFiles
      .map((f) => f.id)
      .sort()
      .join(',');

    const payload = {
      updates,
      reason: editReason.value,
      ...(init.updatedAt != null ? { expectedUpdatedAt: init.updatedAt } : {}),
    };

    // 商品绑定变更：绑定时要求 variantId，解绑时显式传 null
    const currentBinding = getCurrentBindingState();
    if (currentBinding.productId && !currentBinding.variantId) {
      // 确认弹窗已关闭，此处静默 return 会让"点击保存无反应"
      addToast({
        message: t('order.binding.variantRequired'),
        type: 'warning',
      });
      return;
    }
    if (currentBinding.productId !== init.productId) {
      payload.productId = currentBinding.productId;
    }
    if (currentBinding.variantId !== init.variantId) {
      payload.variantId = currentBinding.variantId;
    }

    if (oldIds !== newIds) {
      payload.fileIds = currentFiles.map((f) => f.id);
    }

    emit('submit', payload);
  } finally {
    confirmData.value.loading = false;
    confirmData.value.show = false;
  }
};
</script>
