<template>
  <Modal
    :model-value="modelValue"
    :title="t('product.exportModal.title', '导出商品变体')"
    size="3xl"
    :closable="!isGenerating"
    :close-on-backdrop="!isGenerating"
    @update:model-value="!isGenerating && $emit('update:modelValue', $event)"
  >
    <div class="space-y-5">
      <section class="space-y-2">
        <h4 class="text-sm font-semibold text-(--text-main)">
          {{ t('product.exportModal.format', '导出格式') }}
        </h4>
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <AppCard
            clickable
            :selected="form.format === 'excel'"
            padding="p-4"
            class="text-left"
            :class="{ 'pointer-events-none opacity-60': isGenerating }"
            data-testid="export-format-excel"
            @click="!isGenerating && (form.format = 'excel')"
          >
            <div class="flex items-center gap-2">
              <AppIcon name="chart-bar" class="size-4" />
              <span class="font-medium">Excel</span>
            </div>
            <p class="mt-1 text-xs text-(--text-secondary)">
              {{
                t(
                  'product.exportModal.excel_desc',
                  '高级报表样式（分组表头、筛选、冻结、数值格式）'
                )
              }}
            </p>
          </AppCard>
          <AppCard
            clickable
            :selected="form.format === 'csv'"
            padding="p-4"
            class="text-left"
            :class="{ 'pointer-events-none opacity-60': isGenerating }"
            data-testid="export-format-csv"
            @click="!isGenerating && (form.format = 'csv')"
          >
            <div class="flex items-center gap-2">
              <AppIcon name="document-text" class="size-4" />
              <span class="font-medium">CSV</span>
            </div>
            <p class="mt-1 text-xs text-(--text-secondary)">
              {{ t('product.exportModal.csv_desc', '兼容性最佳，适合超大数据量') }}
            </p>
          </AppCard>
        </div>
      </section>

      <section class="space-y-2">
        <h4 class="text-sm font-semibold text-(--text-main)">
          {{ t('product.exportModal.scope', '导出范围') }}
        </h4>
        <div
          class="grid grid-cols-1 gap-3"
          :class="selectedIds.length > 0 ? 'sm:grid-cols-3' : 'sm:grid-cols-2'"
        >
          <AppCard
            v-if="selectedIds.length > 0"
            clickable
            :selected="form.scope === 'selected'"
            padding="p-4"
            class="text-left"
            :class="{ 'pointer-events-none opacity-60': isGenerating }"
            data-testid="export-scope-selected"
            @click="!isGenerating && (form.scope = 'selected')"
          >
            {{ t('product.exportModal.scope_selected', { count: selectedIds.length }) }}
          </AppCard>
          <AppCard
            clickable
            :selected="form.scope === 'all'"
            padding="p-4"
            class="text-left"
            :class="{ 'pointer-events-none opacity-60': isGenerating }"
            data-testid="export-scope-all"
            @click="!isGenerating && (form.scope = 'all')"
          >
            {{ t('product.exportModal.scope_all', '全部商品') }}
          </AppCard>
          <AppCard
            clickable
            :selected="form.scope === 'filtered'"
            padding="p-4"
            class="text-left"
            :class="{ 'pointer-events-none opacity-60': isGenerating }"
            data-testid="export-scope-filtered"
            @click="!isGenerating && (form.scope = 'filtered')"
          >
            {{ t('product.exportModal.scope_filtered', '当前筛选结果') }}
          </AppCard>
        </div>
      </section>

      <section class="rounded-xl border border-(--border-color) bg-(--bg-muted) p-4">
        <div class="mb-2 flex items-center justify-between">
          <p class="text-sm font-medium text-(--text-main)">
            {{ t('product.exportModal.progress', '文件生成进度') }}
          </p>
          <span class="text-xs text-(--text-secondary)">{{ progress }}%</span>
        </div>
        <div class="h-2 overflow-hidden rounded-full bg-(--bg-muted)">
          <div
            class="bg-primary h-full transition-all duration-300"
            :style="{ width: `${progress}%` }"
          ></div>
        </div>
        <div class="mt-3 space-y-1 text-xs text-(--text-secondary)">
          <p :class="stepClass(0)">{{ t('product.exportModal.step_prepare', '1. 准备数据') }}</p>
          <p :class="stepClass(1)">{{ t('product.exportModal.step_build', '2. 生成报表') }}</p>
          <p :class="stepClass(2)">{{ t('product.exportModal.step_ready', '3. 准备下载') }}</p>
        </div>
        <p v-if="statusText" class="mt-2 text-xs text-(--text-secondary)">{{ statusText }}</p>
      </section>
    </div>

    <template #footer>
      <AppButton
        variant="secondary"
        :disabled="isGenerating"
        @click="$emit('update:modelValue', false)"
      >
        {{ t('common.cancel', '取消') }}
      </AppButton>
      <AppButton
        v-if="!readyToDownload"
        variant="primary"
        :disabled="isGenerating"
        data-testid="export-generate"
        @click="handleGenerate"
      >
        <template #icon-left>
          <AppIcon v-if="isGenerating" name="spinner" class="size-4 animate-spin" />
        </template>
        {{
          isGenerating
            ? t('product.exportModal.generating', '生成中...')
            : t('product.exportModal.generate', '生成文件')
        }}
      </AppButton>
      <AppButton v-else variant="primary" data-testid="export-download" @click="downloadFile">
        <template #icon-left>
          <AppIcon name="arrow-down-tray" class="size-4" />
        </template>
        {{ t('product.exportModal.download', '下载文件') }}
      </AppButton>
    </template>
  </Modal>
</template>

<script setup>
import { reactive, ref, watch } from 'vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppCard from '@/components/ui/AppCard.vue';
import Modal from '@/components/ui/Modal.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import { formatDate, toDateShort } from '@/utils/formatters';
import { triggerBlobDownload } from '@/utils/download';
import { extractErrorMessage } from '@/utils/api-helpers';
import { useI18n } from '@/composables/useI18n';
import { useToast } from '@/composables/useToast';
import { useProducts } from '@/composables/useProducts';
import {
  buildCsvContent,
  buildExcelWorkbook,
  exportExcelBuffer,
  EXPORT_COLUMNS,
  flattenProductsToVariantRows,
  normalizeProductExportFilters,
} from './export/export-utils';

const props = defineProps({
  modelValue: { type: Boolean, default: false },
  filters: { type: Object, default: () => ({ search: '', status: '' }) },
  selectedIds: { type: Array, default: () => [] },
  defaultScope: { type: String, default: 'all' },
});

const emit = defineEmits(['update:modelValue']);
const { t } = useI18n();
const { addToast } = useToast();
const { listProductsForExport, loadProduct } = useProducts();

const form = reactive({
  format: 'excel',
  scope: 'all',
});

const isGenerating = ref(false);
const readyToDownload = ref(false);
const progress = ref(0);
const currentStep = ref(-1);
const statusText = ref('');
const generatedBlob = ref(null);
const generatedFileName = ref('');
let generationRequestId = 0;

const invalidateReadyDownload = () => {
  if (isGenerating.value) return;
  if (!readyToDownload.value && !generatedBlob.value && !generatedFileName.value) return;
  readyToDownload.value = false;
  generatedBlob.value = null;
  generatedFileName.value = '';
  progress.value = 0;
  currentStep.value = -1;
  statusText.value = '';
};

const resetState = () => {
  isGenerating.value = false;
  readyToDownload.value = false;
  progress.value = 0;
  currentStep.value = -1;
  statusText.value = '';
  generatedBlob.value = null;
  generatedFileName.value = '';
  form.format = 'excel';
  form.scope = 'all';
};

const invalidateGeneration = () => {
  generationRequestId += 1;
};

watch(
  () => props.modelValue,
  (visible) => {
    if (visible) {
      if (props.defaultScope === 'selected' && props.selectedIds.length > 0) {
        form.scope = 'selected';
      }
      return;
    }
    invalidateGeneration();
    resetState();
  }
);

watch(
  () => JSON.stringify(props.selectedIds),
  () => {
    if (form.scope !== 'selected') return;
    if (props.selectedIds.length === 0) {
      form.scope = 'all';
    }
    invalidateReadyDownload();
  }
);

watch([() => form.format, () => form.scope], () => {
  invalidateReadyDownload();
});

watch(
  () => JSON.stringify(normalizeProductExportFilters(form.scope, props.filters)),
  () => {
    if (form.scope !== 'filtered') return;
    invalidateReadyDownload();
  }
);


const stepClass = (index) => {
  if (currentStep.value > index) return 'text-success';
  if (currentStep.value === index) return 'text-primary';
  return '';
};

const fetchAllProducts = async (requestId) => {
  if (form.scope === 'selected' && props.selectedIds.length > 0) {
    return props.selectedIds.map((id) => ({ id }));
  }

  const filterParams = normalizeProductExportFilters(form.scope, props.filters);

  const all = [];
  let page = 1;
  const limit = 100;
  while (true) {
    if (!isGenerationActive(requestId)) return null;
    const res = await listProductsForExport({
      ...filterParams,
      page,
      limit,
    });
    if (!isGenerationActive(requestId)) return null;
    if (!res?.success) {
      throw new Error(res?.error || 'Load products failed');
    }
    const items = Array.isArray(res.data) ? res.data : [];
    all.push(...items);
    if (items.length < limit) break;
    page += 1;
  }
  return all;
};

const isGenerationActive = (requestId) => requestId === generationRequestId && props.modelValue;

// 限并发拉取详情：串行 N+1 在大表（上千商品）下不可用；
// 并发池同时保留逐个失败检测与进度推进
const DETAIL_CONCURRENCY = 5;

const hydrateProducts = async (products, requestId) => {
  const result = new Array(products.length);
  const total = products.length || 1;
  let completed = 0;
  let nextIndex = 0;
  let firstFailure = null;

  const worker = async () => {
    while (firstFailure === null) {
      const i = nextIndex;
      if (i >= products.length) return;
      nextIndex += 1;

      const base = products[i];
      const detail = await loadProduct(base.id);
      if (!isGenerationActive(requestId)) return;
      if (!detail) {
        firstFailure = new Error(
          t(
            'product.exportModal.detail_load_failed',
            '导出拉取商品详情失败: {name}',
            { name: base?.name || base?.id || '-' }
          )
        );
        return;
      }
      result[i] = detail;
      completed += 1;
      progress.value = 15 + Math.round((completed / total) * 55);
      statusText.value = t('product.exportModal.loading_rows', { current: completed, total });
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(DETAIL_CONCURRENCY, products.length) }, () => worker())
  );

  if (firstFailure) throw firstFailure;
  if (!isGenerationActive(requestId)) return null;
  return result;
};

const createBlobFromRows = async (rows) => {
  const date = toDateShort();
  if (form.format === 'csv') {
    const csv = buildCsvContent(rows, EXPORT_COLUMNS);
    return {
      blob: new Blob([csv], { type: 'text/csv;charset=utf-8;' }),
      fileName: `products_variants_${date}.csv`,
    };
  }
  const wb = await buildExcelWorkbook(rows, EXPORT_COLUMNS, {
    generatedAt: formatDate(Date.now()),
    scopeLabel:
      form.scope === 'selected'
        ? t('product.exportModal.scope_selected', { count: props.selectedIds.length })
        : form.scope === 'filtered'
          ? t('product.exportModal.scope_filtered', '当前筛选结果')
          : t('product.exportModal.scope_all', '全部商品'),
    filtersLabel:
      form.scope === 'filtered'
        ? `search=${props.filters?.search || '-'}, status=${props.filters?.status || '-'}, brand=${props.filters?.brand || '-'}, category=${props.filters?.category || '-'}, hasStock=${props.filters?.hasStock || '-'}`
        : '-',
  });
  const buffer = await exportExcelBuffer(wb);
  return {
    blob: new Blob([buffer], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }),
    fileName: `products_variants_${date}.xlsx`,
  };
};

const handleGenerate = async () => {
  if (isGenerating.value) return;
  const requestId = ++generationRequestId;
  isGenerating.value = true;
  readyToDownload.value = false;
  generatedBlob.value = null;

  try {
    currentStep.value = 0;
    progress.value = 5;
    statusText.value = t('product.exportModal.step_prepare_detail', '正在拉取商品数据...');
    if (!isGenerationActive(requestId)) return;
    const products = await fetchAllProducts(requestId);
    if (!isGenerationActive(requestId) || !products) return;

    currentStep.value = 1;
    statusText.value = t('product.exportModal.step_build_detail', '正在加载变体详情...');
    const detailProducts = await hydrateProducts(products, requestId);
    if (!isGenerationActive(requestId) || !detailProducts) return;
    const rows = flattenProductsToVariantRows(
      detailProducts,
      form.scope === 'selected'
        ? {}
        : normalizeProductExportFilters(form.scope, props.filters)
    );

    statusText.value = t('product.exportModal.step_render_detail', '正在生成文件...');
    progress.value = 85;
    if (!isGenerationActive(requestId)) return;
    const generatedFile = await createBlobFromRows(rows);
    if (!isGenerationActive(requestId)) return;
    generatedBlob.value = generatedFile.blob;
    generatedFileName.value = generatedFile.fileName;

    currentStep.value = 2;
    progress.value = 100;
    statusText.value = t('product.exportModal.ready_desc', { count: rows.length });
    readyToDownload.value = true;
  } catch (error) {
    if (!isGenerationActive(requestId)) return;
    statusText.value = extractErrorMessage(error, t('common.operationFailed', '生成失败'));
    addToast({ type: 'error', message: statusText.value });
  } finally {
    if (requestId === generationRequestId) {
      isGenerating.value = false;
    }
  }
};

const downloadFile = () => {
  if (!generatedBlob.value) return;
  triggerBlobDownload(
    generatedBlob.value,
    null,
    generatedFileName.value || 'products_export.xlsx'
  );
  addToast({ type: 'success', message: t('common.success', '成功') });
  emit('update:modelValue', false);
};
</script>
