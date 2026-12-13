import { ref, computed } from 'vue';
import { PRODUCT_FIELDS } from '@/utils/import-validators';
import { extractErrorMessage } from '@/utils/api-helpers';

const CHUNK_SIZE = 200;

export function useImportExecution({ t, addToast, parsedItems, importMode, workflow, emit }) {
  const loading = ref(false);
  const importError = ref(null);
  const importResult = ref(null);

  const _importStats = ref({
    processed: 0,
    total: 0,
    success: 0,
    failed: 0,
    errors: [],
    conflicts: [],
    createdProducts: 0,
    updatedProducts: 0,
    createdVariants: 0,
    updatedVariants: 0,
    ignoredStockVariants: 0,
    conflictCount: 0,
  });

  const importStats = computed(() => _importStats.value);

  const resetExecution = () => {
    loading.value = false;
    importError.value = null;
    importResult.value = null;
    _importStats.value = {
      processed: 0,
      total: 0,
      success: 0,
      failed: 0,
      errors: [],
      conflicts: [],
      createdProducts: 0,
      updatedProducts: 0,
      createdVariants: 0,
      updatedVariants: 0,
      ignoredStockVariants: 0,
      conflictCount: 0,
    };
  };

  // --- Grouping helpers ---
  const buildGroupKey = (row, idx) => {
    const spu = String(row.spu || '').trim();
    return spu ? `spu:${spu}` : `row:${idx}`;
  };

  const normalizeVariantFromRow = (row) => {
    const variant = { ...row };
    PRODUCT_FIELDS.forEach((key) => {
      delete variant[key];
    });
    if (
      variant.image_url &&
      typeof variant.image_url === 'string' &&
      !variant.image_url.match(/^https?:\/\//i)
    ) {
      delete variant.image_url;
    }
    if (!variant.image_id && Array.isArray(variant.images) && variant.images.length > 0) {
      const firstImg = variant.images[0];
      variant.image_id =
        typeof firstImg === 'string' ? firstImg : firstImg?.image_id || undefined;
    }
    return variant;
  };

  /**
   * 单遍 O(N) 按 SPU 分组并聚合维度与商品主图，避免 O(N^2) 过滤
   */
  const groupRowsToProductPayload = (rows) => {
    const groups = new Map();
    const dimensionMaps = new Map();

    rows.forEach((row, idx) => {
      const key = buildGroupKey(row, idx);
      let product = groups.get(key);
      let dimMap = dimensionMaps.get(key);

      if (!product) {
        product = {
          name: row.name,
          spu: String(row.spu || '').trim() || undefined,
          currency: row.currency,
          category: row.category,
          brand: row.brand,
          series: row.series,
          description: row.description,
          dimensions: [],
          variants: [],
        };
        dimMap = new Map();
        groups.set(key, product);
        dimensionMaps.set(key, dimMap);
      }

      Object.entries(row?.options_values || {}).forEach(([name, value]) => {
        const cleanName = String(name || '').trim();
        const cleanValue = String(value || '').trim();
        if (!cleanName || !cleanValue) return;
        let valueSet = dimMap.get(cleanName);
        if (!valueSet) {
          valueSet = new Set();
          dimMap.set(cleanName, valueSet);
        }
        valueSet.add(cleanValue);
      });

      const variant = normalizeVariantFromRow(row);
      if (variant.image_id && (!Array.isArray(product.images) || product.images.length === 0)) {
        product.images = [variant.image_id];
      }
      product.variants.push(variant);
    });

    return Array.from(groups.entries()).map(([key, product]) => {
      const dimMap = dimensionMaps.get(key);
      product.dimensions = Array.from(dimMap.entries()).map(([name, valueSet]) => ({
        name,
        values: Array.from(valueSet),
      }));
      return product;
    });
  };

  // --- Import execution ---
  const handleImport = async ({ importProducts }) => {
    if (loading.value || !parsedItems.value.length) return;
    const requestId = workflow.getImportRequestId();

    loading.value = true;
    importError.value = null;
    importResult.value = null;

    // Reset stats
    _importStats.value = {
      processed: 0,
      total: 0,
      success: 0,
      failed: 0,
      errors: [],
      conflicts: [],
      createdProducts: 0,
      updatedProducts: 0,
      createdVariants: 0,
      updatedVariants: 0,
      ignoredStockVariants: 0,
      conflictCount: 0,
    };

    try {
      const toFiniteCount = (value, fallback = 0) =>
        Number.isFinite(Number(value)) ? Number(value) : fallback;

      const totalItems = groupRowsToProductPayload(parsedItems.value);
      _importStats.value.total = totalItems.length;
      const totalChunks = Math.ceil(totalItems.length / CHUNK_SIZE);

      for (let i = 0; i < totalChunks; i++) {
        const start = i * CHUNK_SIZE;
        const end = start + CHUNK_SIZE;
        const chunk = totalItems.slice(start, end);

        try {
          const result = await importProducts(chunk, { importMode: importMode.value });
          if (!workflow.isImportRequestActive(requestId)) return;
          const batchFailedCount = toFiniteCount(result?.summary?.failedProducts);
          const batchConflictCount = toFiniteCount(
            result?.summary?.conflicts,
            Array.isArray(result?.conflicts) ? result.conflicts.length : 0
          );
          if (result?.summary) {
            _importStats.value.createdProducts += toFiniteCount(result.summary.createdProducts);
            _importStats.value.updatedProducts += toFiniteCount(result.summary.updatedProducts);
            _importStats.value.createdVariants += toFiniteCount(result.summary.createdVariants);
            _importStats.value.updatedVariants += toFiniteCount(result.summary.updatedVariants);
            _importStats.value.ignoredStockVariants += toFiniteCount(
              result.summary.ignoredStockVariants
            );
            _importStats.value.conflictCount += batchConflictCount;
            _importStats.value.failed += batchFailedCount;
          }
          if (Array.isArray(result?.errors) && result.errors.length > 0) {
            _importStats.value.errors.push(...result.errors);
          }
          if (Array.isArray(result?.conflicts) && result.conflicts.length > 0) {
            const tagged = result.conflicts.map((conflict) => ({ batch: i + 1, ...conflict }));
            _importStats.value.conflicts.push(...tagged);
          }

          if (result.success) {
            _importStats.value.success += toFiniteCount(result.count, chunk.length);
          } else {
            const hasStructuredOutcome = batchFailedCount > 0 || batchConflictCount > 0;
            if (!hasStructuredOutcome) {
              _importStats.value.failed += chunk.length;
            }
            if (result?.error) {
              const errorMsg = `Batch ${i + 1} failed: ${result.error}`;
              _importStats.value.errors.push(errorMsg);
            } else if (!hasStructuredOutcome) {
              const errorMsg = `Batch ${i + 1} failed: Unknown error`;
              _importStats.value.errors.push(errorMsg);
            }
          }
        } catch (e) {
          if (!workflow.isImportRequestActive(requestId)) return;
          _importStats.value.failed += chunk.length;
          const errorMsg = `Batch ${i + 1} Exception: ${extractErrorMessage(e, t('common.operationFailed'))}`;
          _importStats.value.errors.push(errorMsg);
        }

        _importStats.value.processed += chunk.length;
      }

      // Final result construction
      if (!workflow.isImportRequestActive(requestId)) return;
      const hasSuccess = _importStats.value.success > 0;
      importResult.value = {
        success: hasSuccess,
        count: _importStats.value.success,
        failed: _importStats.value.failed,
        errors: _importStats.value.errors,
        conflicts: _importStats.value.conflicts.slice(0, 500),
        summary: {
          createdProducts: _importStats.value.createdProducts,
          updatedProducts: _importStats.value.updatedProducts,
          createdVariants: _importStats.value.createdVariants,
          updatedVariants: _importStats.value.updatedVariants,
          ignoredStockVariants: _importStats.value.ignoredStockVariants,
          conflicts: _importStats.value.conflictCount,
        },
      };

      if (_importStats.value.failed > 0) {
        if (hasSuccess) {
          addToast({
            message: t('product.import.stats_summary', {
              success: _importStats.value.success,
              failed: _importStats.value.failed,
            }),
            type: 'warning',
          });
        } else {
          addToast({
            message: t(
              'product.import.stats.all_failed',
              '导入失败: 全部 {failed} 条数据导入失败',
              { failed: _importStats.value.failed }
            ),
            type: 'error',
          });
        }
      } else if (_importStats.value.conflictCount > 0) {
        addToast({
          message: t(
            'product.import.conflicts.summary',
            '导入完成，检测到 {count} 条冲突并已跳过',
            { count: _importStats.value.conflictCount }
          ),
          type: 'warning',
        });
      } else if (_importStats.value.ignoredStockVariants > 0) {
        addToast({
          message: t(
            'product.import.ignored_stock_warning',
            '导入完成；已按库存单一真源规则忽略 {count} 个已有变体的库存列（请通过盘点/调库修改库存）',
            { count: _importStats.value.ignoredStockVariants }
          ),
          type: 'warning',
        });
      } else {
        addToast({ message: t('common.success'), type: 'success' });
      }

      if (hasSuccess) {
        emit('success');
      }
    } catch (e) {
      if (!workflow.isImportRequestActive(requestId)) return;
      importError.value = extractErrorMessage(e, t('common.operationFailed'));
    } finally {
      loading.value = false;
    }
  };

  return {
    loading,
    importError,
    importResult,
    importStats,
    CHUNK_SIZE,
    handleImport,
    resetExecution,
  };
}
