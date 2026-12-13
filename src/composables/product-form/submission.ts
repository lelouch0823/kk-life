import { extractErrorMessage } from '@/utils/api-helpers';
import { createIdempotencyKeyTracker, type IdempotencyKeyTracker } from '@/utils/idempotency';

interface ProductOption {
  id: string | null;
  name: string;
  values: string[];
  metaMap?: Record<string, unknown>;
  [key: string]: unknown;
}

interface ProductVariant {
  id?: string;
  sku: string;
  barcode?: string;
  supplier_sku?: string;
  price?: number;
  cost_price?: number;
  stock_quantity?: number;
  alert_threshold?: number;
  status: string;
  options_values: Record<string, string>;
  /** 运行时为 image 对象（GET 行 / VIMM 输出）；历史遗留也可能出现字符串 id */
  images?: Array<Record<string, unknown> | string>;
  upstream_codes?: Array<Record<string, unknown>>;
  _clientKey?: string;
  _incomplete?: boolean;
  [key: string]: unknown;
}

interface ProductForm {
  name: string;
  description: string;
  brand: string;
  series: string;
  category: string;
  currency: string;
  spu: string;
  slug: string;
  images: string[];
  options: ProductOption[];
  variants: ProductVariant[];
  [key: string]: unknown;
}

interface ImageObject {
  id: string;
  url: string;
}

interface VariantSync {
  created?: number;
  updated?: number;
  archived?: number;
  reactivated?: number;
}

interface MutationResult {
  success: boolean;
  error?: string;
  message?: string;
  data?: unknown;
  variantSync?: VariantSync;
}

interface CreateProductFormSubmitHandlerOptions {
  form: ProductForm;
  imageObjects: { value: ImageObject[] };
  editMode: { value: boolean };
  initialData: { value: Record<string, unknown> | null };
  t: (
    key: string,
    paramsOrFallback?: string | Record<string, unknown>,
    extraParams?: Record<string, unknown>
  ) => string;
  addToast: (options: { type: string; message: string }) => void;
  emit: (event: string, ...args: unknown[]) => void;
  incompleteVariantCount: { value: number };
  submitting: { value: boolean };
  nextSubmitRequestId: (() => number) & { current: () => number };
  isSubmitActionActive: (requestId: number) => boolean;
  createProduct: (payload: Record<string, unknown>) => Promise<unknown>;
  updateProduct: (id: string, payload: Record<string, unknown>) => Promise<unknown>;
  createProductWithMeta?: (payload: Record<string, unknown>, options?: { idempotencyKey?: string }) => Promise<unknown>;
  updateProductWithMeta?: (id: string, payload: Record<string, unknown>, options?: { idempotencyKey?: string }) => Promise<unknown>;
  formatSubmittedCurrency: (value: unknown) => string;
  isExistingVariantInEditMode: (editModeRef: { value: boolean }, variant: { id?: string }) => boolean;
  buildVariantSyncSummaryMessage: (sync: VariantSync, translate: unknown) => string;
  resolveActionErrorMessage: (error: unknown) => string;
  idempotencyTracker?: IdempotencyKeyTracker;
}

/**
 * 按 ProductVariantSchema 允许键白名单重建提交载荷。
 *
 * 编辑态的 form.variants 来自 GET /:id，携带后端富化字段
 * （product_id/variant_signature/created_at/updated_at/on_hand/reserved/
 * available_quantity/primaryImage/replenishment_quantity/replenishment_po_count）
 * 与完整 images 仓库行（id/variant_id/sort_order/created_at）。后端
 * ProductVariantSchema/VariantImageSchema 均为 .strict()，多余键直接 400——
 * 禁止把表单变体 spread 进载荷。
 *
 * images 统一归一为 { image_id, is_primary }：VIMM 写入的
 * {image_id, id, is_primary, sort_order} 与 GET 返回的完整行都收敛到该形状。
 */
export function buildVariantSubmissionPayload(
  variant: ProductVariant,
  options: { stripStockQuantity: boolean }
): Record<string, unknown> {
  const payloadVariant: Record<string, unknown> = {
    price: Number(variant.price) || 0,
    cost_price: Number(variant.cost_price) || 0,
    barcode: String(variant.barcode || '').trim() || null,
    supplier_sku: String(variant.supplier_sku || '').trim() || null,
  };
  if (variant.id) payloadVariant.id = variant.id;
  const sku = String(variant.sku || '').trim();
  if (sku) payloadVariant.sku = sku;
  if (!options.stripStockQuantity) {
    payloadVariant.stock_quantity = Number(variant.stock_quantity) || 0;
  }
  if (variant.alert_threshold !== undefined && variant.alert_threshold !== null) {
    payloadVariant.alert_threshold = Number(variant.alert_threshold);
  }
  if (variant.status) payloadVariant.status = variant.status;
  if (variant.options_values && Object.keys(variant.options_values).length > 0) {
    payloadVariant.options_values = variant.options_values;
  }
  if (Array.isArray(variant.images)) {
    const normalizedImages = variant.images
      .map((img) => {
        if (typeof img === 'string') {
          return img ? { image_id: img, is_primary: 0 } : null;
        }
        const imageId = img?.image_id ?? img?.id;
        if (!imageId) return null;
        return {
          image_id: String(imageId),
          is_primary: img?.is_primary !== undefined ? img.is_primary : 0,
        };
      })
      .filter((entry): entry is { image_id: string; is_primary: unknown } => Boolean(entry));
    // 显式保留空数组 []：允许清空变体最后一张图片并同步置空 image_id
    payloadVariant.images = normalizedImages;
    const primaryImage =
      normalizedImages.find((entry) => Number(entry.is_primary) === 1) || normalizedImages[0];
    payloadVariant.image_id = primaryImage ? primaryImage.image_id : null;
  } else {
    payloadVariant.image_id = variant.image_id ?? null;
  }
  if (Array.isArray(variant.upstream_codes)) {
    payloadVariant.upstream_codes = variant.upstream_codes
      .filter((entry) => entry && String(entry.system_code || '').trim())
      .map((entry, idx) => {
        const cleanEntry: Record<string, unknown> = {
          system_code: String(entry.system_code || '').trim(),
          supplier_code: String(entry.supplier_code || '').trim() || null,
          supplier_name: String(entry.supplier_name || '').trim() || null,
          year: entry.year != null && String(entry.year).trim() !== '' ? String(entry.year).trim() : null,
          currency: String(entry.currency || 'CNY').trim().toUpperCase(),
          is_primary: Boolean(entry.is_primary === true || Number(entry.is_primary) === 1),
          sort_order: Number.isFinite(Number(entry.sort_order)) ? Number(entry.sort_order) : idx,
          status: entry.status === 'archived' ? 'archived' : 'active',
          remark: String(entry.remark || '').trim() || null,
        };
        if (entry.id) cleanEntry.id = String(entry.id);
        if (
          entry.purchase_price !== undefined &&
          entry.purchase_price !== null &&
          entry.purchase_price !== '' &&
          Number.isFinite(Number(entry.purchase_price))
        ) {
          cleanEntry.purchase_price = Number(entry.purchase_price);
        } else {
          cleanEntry.purchase_price = null;
        }
        if (
          entry.standard_price !== undefined &&
          entry.standard_price !== null &&
          entry.standard_price !== '' &&
          Number.isFinite(Number(entry.standard_price))
        ) {
          cleanEntry.standard_price = Number(entry.standard_price);
        } else {
          cleanEntry.standard_price = null;
        }
        return cleanEntry;
      });
  }
  return payloadVariant;
}

export const createActionErrorMessageResolver = ({ t }: { t: (key: string, fallback?: string) => string }) => (error: unknown): string =>
  extractErrorMessage(error, t('common.operationFailed'));

export const normalizeProductFormMutationResult = (result: unknown): MutationResult => {
  if (result && typeof result === 'object' && Object.prototype.hasOwnProperty.call(result, 'success')) {
    return result as MutationResult;
  }
  if (result === null || result === undefined || result === false) {
    return { success: false };
  }
  if (result === true) {
    return { success: true };
  }
  return { success: true, data: result };
};

export function createProductFormSubmitHandler({
  form,
  imageObjects,
  editMode,
  initialData,
  t,
  addToast,
  emit,
  incompleteVariantCount,
  submitting,
  nextSubmitRequestId,
  isSubmitActionActive,
  createProduct,
  updateProduct,
  createProductWithMeta,
  updateProductWithMeta,
  formatSubmittedCurrency,
  isExistingVariantInEditMode,
  buildVariantSyncSummaryMessage,
  resolveActionErrorMessage,
  idempotencyTracker,
}: CreateProductFormSubmitHandlerOptions) {
  const submitIdem = idempotencyTracker || createIdempotencyKeyTracker();

  const isBlankOrInvalidNonNegativeNumber = (value: unknown): boolean => {
    if (value === undefined || value === null || value === '') return true;
    const n = Number(value);
    return !Number.isFinite(n) || n < 0;
  };

  const isBlankOrInvalidNonNegativeInt = (value: unknown): boolean => {
    if (value === undefined || value === null || value === '') return true;
    const n = Number(value);
    return !Number.isFinite(n) || !Number.isInteger(n) || n < 0;
  };

  return async function handleSubmit(): Promise<void> {
    if (submitting.value) return;
    const trimmedName = String(form.name || '').trim();
    if (!trimmedName) {
      addToast({
        message: t('common.validation_error', '请填写必填项 (商品名称)'),
        type: 'error',
      });
      return;
    }
    if (!Array.isArray(form.variants) || form.variants.length === 0) {
      addToast({
        message: t('common.validation_error', '请至少添加一个变体'),
        type: 'error',
      });
      return;
    }
    if (form.variants.length > 200) {
      addToast({
        message: t(
          'product.form.variants_limit_exceeded',
          '单次最多支持 {max} 个变体，当前组合为 {count} 个，请减少规格选项',
          { max: 200, count: form.variants.length }
        ),
        type: 'error',
      });
      return;
    }
    const invalidVariant = form.variants.find((variant) => {
      const existingInEdit = isExistingVariantInEditMode(editMode, variant);
      return (
        (!editMode.value && !String(variant.sku || '').trim()) ||
        isBlankOrInvalidNonNegativeNumber(variant.price) ||
        isBlankOrInvalidNonNegativeNumber(variant.cost_price) ||
        (!existingInEdit && isBlankOrInvalidNonNegativeInt(variant.stock_quantity)) ||
        isBlankOrInvalidNonNegativeInt(variant.alert_threshold) ||
        !variant.status
      );
    });
    if (invalidVariant) {
      addToast({
        message: t(
          'common.validation_error',
          'Please complete each variant SKU/price/cost/inventory/alert/status'
        ),
        type: 'error',
      });
      return;
    }
    if (incompleteVariantCount.value > 0) {
      addToast({
        message: t(
          'product.form.incomplete_variants_block_submit',
          'Remove or archive incomplete legacy variants before saving'
        ),
        type: 'error',
      });
      return;
    }

    const requestId = nextSubmitRequestId();
    submitting.value = true;
    try {
      const currentImageIds = imageObjects.value.map((file) => file.id).filter(Boolean);
      const payload: Record<string, unknown> = {
        name: trimmedName,
        description: form.description,
        brand: form.brand,
        series: form.series,
        category: form.category,
        currency: formatSubmittedCurrency(form.currency),
        spu: String(form.spu || '').trim() || undefined,
        slug: String(form.slug || '').trim() || undefined,
        images: currentImageIds,
        options: form.options.map((option) => ({ name: option.name, values: option.values })),
        dimensions: form.options
          .filter((option) => option.name)
          .map((option) => ({
            id: option.id || undefined,
            name: option.name,
            values: option.values.map((value) => ({
              value,
              meta: option.metaMap?.[value] || undefined,
            })),
          })),
        variants: form.variants.map((variant) =>
          buildVariantSubmissionPayload(variant, {
            stripStockQuantity: isExistingVariantInEditMode(editMode, variant),
          })
        ),
      };

      const idempotencyKey = submitIdem.resolve({
        action: editMode.value ? 'update' : 'create',
        productId: editMode.value ? initialData.value?.id : null,
        payload,
      });

      let response;
      if (editMode.value) {
        if (typeof updateProductWithMeta === 'function') {
          response = await updateProductWithMeta(initialData.value?.id as string, payload, { idempotencyKey });
        } else {
          response = await updateProduct(initialData.value?.id as string, payload);
        }
      } else if (typeof createProductWithMeta === 'function') {
        response = await createProductWithMeta(payload, { idempotencyKey });
      } else {
        response = await createProduct(payload);
      }

      const normalized = normalizeProductFormMutationResult(response);
      if (!isSubmitActionActive(requestId)) return;
      if (!normalized.success) {
        addToast({
          message: normalized.error || normalized.message || t('common.operationFailed'),
          type: 'error',
        });
        return;
      }

      submitIdem.reset();

      if (normalized.variantSync) {
        addToast({
          message: buildVariantSyncSummaryMessage(normalized.variantSync, t),
          type: 'success',
        });
      } else {
        addToast({
          message: editMode.value ? t('common.updated') : t('common.created'),
          type: 'success',
        });
      }

      emit('success', normalized.data || null);
      emit('update:modelValue', false);
    } catch (error) {
      if (!isSubmitActionActive(requestId)) return;
      // 明确 4xx 业务拒单后轮换幂等键，避免后端 failedReplay 永久锁死同参重试
      const status = Number((error as { status?: unknown })?.status);
      if (Number.isFinite(status) && status >= 400 && status < 500) {
        submitIdem.reset();
      }
      addToast({
        message: resolveActionErrorMessage(error),
        type: 'error',
      });
    } finally {
      if (requestId === nextSubmitRequestId.current()) {
        submitting.value = false;
      }
    }
  };
}
