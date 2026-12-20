<template>
  <div class="grid grid-cols-1 gap-4 lg:grid-cols-3">
    <div class="space-y-4 lg:col-span-1">
      <div class="border-primary/30 bg-primary/8 rounded-xl border p-4">
        <h3 class="mb-1 text-sm font-semibold text-(--text-main)">
          {{ t('product.import.step1_title', '第一步：下载模板') }}
        </h3>
        <p class="mb-3 text-xs leading-5 text-(--text-secondary)">
          {{ t('product.import.step1_desc', '请下载标准 Excel 模板，按照格式填写商品信息。') }}
        </p>
        <AppButton
          variant="white"
          size="sm"
          class="border-primary/20 text-(--color-primary-text)"
          @click="downloadTemplate"
        >
          <template #icon-left>
            <AppIcon name="arrow-down-tray" class="size-4" />
          </template>
          {{ t('product.import.download_template', '下载 Excel 模板') }}
        </AppButton>
      </div>

      <div class="rounded-xl border border-(--border-color) bg-(--bg-muted) p-4">
        <p class="mb-2 text-xs font-semibold text-(--text-main)">
          {{ t('product.import.upload_rules', '导入建议') }}
        </p>
        <ul class="space-y-2 text-xs">
          <li class="flex items-center gap-2 text-(--text-secondary)">
            <AppIcon name="check-circle" class="text-success size-4" />
            <span>{{ t('product.import.upload_rule_name_sku', '商品名称、SKU、售价必填') }}</span>
          </li>
          <li class="flex items-center gap-2 text-(--text-secondary)">
            <AppIcon name="check-circle" class="text-success size-4" />
            <span>{{ t('product.import.upload_rule_spu', '同 SPU 会视为同一商品') }}</span>
          </li>
          <li class="flex items-center gap-2 text-(--text-secondary)">
            <AppIcon name="check-circle" class="text-success size-4" />
            <span>{{ t('product.import.upload_rule_formats', '支持 .xlsx / .csv') }}</span>
          </li>
        </ul>
      </div>
    </div>

    <div class="lg:col-span-2">
      <h3 class="mb-2 text-sm font-medium text-(--text-main)">
        {{ t('product.import.step2_title', '第二步：上传文件') }}
      </h3>
      <div
        role="button"
        tabindex="0"
        class="relative flex min-h-[280px] cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-10 transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
        :class="
          isDragOver
            ? 'border-primary bg-primary/10'
            : 'border-(--border-color) bg-(--bg-muted) hover:bg-(--bg-hover)'
        "
        @dragover.prevent="isDragOver = true"
        @dragleave.prevent="isDragOver = false"
        @drop.prevent="handleDrop"
        @click="$refs.fileInput.click()"
        @keydown.enter.prevent="$refs.fileInput.click()"
        @keydown.space.prevent="$refs.fileInput.click()"
      >
        <input
          ref="fileInput"
          data-testid="product-import-file-input"
          type="file"
          accept=".xlsx, .csv"
          class="hidden"
          @change="handleFileSelect"
        />

        <div class="text-center">
          <div
            class="bg-primary/10 mx-auto mb-3 flex size-14 items-center justify-center rounded-full"
          >
            <AppIcon name="cloud-arrow-up" class="text-primary size-7" />
          </div>
          <p class="text-sm font-medium text-(--text-main)">
            <span class="text-(--color-primary-text)">
              {{ t('common.click_to_upload', '点击上传') }}
            </span>
            {{ t('common.or_drag_drop', '或拖拽文件到此处') }}
          </p>
          <p class="mt-1 text-xs text-(--text-secondary)">
            {{ t('product.import.file_limits', '支持 .xlsx, .csv 格式') }}
          </p>
          <div
            class="mt-4 inline-flex items-center gap-2 rounded-full border border-(--border-color) bg-(--bg-card) px-3 py-1 text-xs text-(--text-secondary)"
          >
            <AppIcon name="shield-check" class="text-success size-3.5" />
            {{ t('product.import.upload_security', '文件仅用于本次导入，不会公开') }}
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import { triggerBlobDownload, writeSimpleExcelBlob } from '@/utils/spreadsheet';

const emit = defineEmits(['file-selected']);
const { t } = useI18n();

const isDragOver = ref(false);
const fileInput = ref(null);

// --- Template Download ---
const downloadTemplate = async () => {
  const blob = await writeSimpleExcelBlob(
    [
      ['name', 'sku', 'price', 'stock_quantity', 'image_url', 'description'],
      [
        'Example Product',
        'SKU-001',
        99.0,
        100,
        'https://example.com/img.jpg',
        'Optional desc',
      ],
    ],
    {
      sheetName: 'Products',
      columnWidths: [20, 14, 12, 16, 28, 24],
      stickyRowsCount: 1,
    }
  );
  triggerBlobDownload(blob, 'product_template.xlsx');
};

const handleFileSelect = (e) => {
  emit('file-selected', e.target.files[0]);
  // Reset input so same file can be selected again if needed (though usually we proceed to next step)
  if (fileInput.value) fileInput.value.value = '';
};

const handleDrop = (e) => {
  isDragOver.value = false;
  emit('file-selected', e.dataTransfer.files[0]);
};
</script>
