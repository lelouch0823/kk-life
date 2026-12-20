<template>
  <Modal
    :model-value="modelValue"
    placement="bottom-sheet"
    theme-class="sales-editorial-theme"
    auto-focus="container"
    size="lg"
    :closable="!processing"
    :close-on-backdrop="!processing"
    :title="t('sales.visualSearch.cropTitle', '框选商品主体识同款')"
    body-class="!p-4 sm:!p-5"
    @update:model-value="handleModalToggle"
  >
    <div class="space-y-3.5" data-testid="visual-crop-modal">
      <p class="text-xs leading-relaxed text-(--text-secondary)">
        {{
          t(
            'sales.visualSearch.cropHint',
            '拖动选框精准圈出单件器皿，可大幅减少桌面与展柜背景干扰，识别更准。'
          )
        }}
      </p>

      <!-- 框选画布容器 -->
      <div
        class="relative mx-auto flex max-h-[54dvh] min-h-[240px] w-full items-center justify-center overflow-hidden rounded-xl bg-(--color-gray-900)/95 p-2 select-none"
      >
        <div
          v-if="sourcePreviewUrl && !previewFailed"
          ref="stageRef"
          class="relative inline-block max-h-[50dvh] max-w-full touch-none"
          data-testid="visual-crop-stage"
        >
          <img
            :src="sourcePreviewUrl"
            :alt="t('sales.visualSearch.cropPreviewAlt', '待识别商品预览')"
            decoding="async"
            class="pointer-events-none block max-h-[50dvh] max-w-full rounded-lg object-contain select-none"
            draggable="false"
            @error="handlePreviewError"
          />

          <!-- 四周半透明遮罩 -->
          <div
            aria-hidden="true"
            class="pointer-events-none absolute inset-x-0 top-0 bg-(--color-overlay-dim)"
            :style="{ height: `${cropRect.y * 100}%` }"
          />
          <div
            aria-hidden="true"
            class="pointer-events-none absolute inset-x-0 bottom-0 bg-(--color-overlay-dim)"
            :style="{ height: `${(1 - cropRect.y - cropRect.h) * 100}%` }"
          />
          <div
            aria-hidden="true"
            class="pointer-events-none absolute left-0 bg-(--color-overlay-dim)"
            :style="{
              top: `${cropRect.y * 100}%`,
              height: `${cropRect.h * 100}%`,
              width: `${cropRect.x * 100}%`,
            }"
          />
          <div
            aria-hidden="true"
            class="pointer-events-none absolute right-0 bg-(--color-overlay-dim)"
            :style="{
              top: `${cropRect.y * 100}%`,
              height: `${cropRect.h * 100}%`,
              width: `${(1 - cropRect.x - cropRect.w) * 100}%`,
            }"
          />

          <!-- 可拖拽/缩放/键盘微调的暖金选框 -->
          <div
            data-testid="visual-crop-box"
            role="application"
            tabindex="0"
            :aria-label="t('sales.visualSearch.cropBoxAria', '商品主体选框，可使用方向键微调位置，按住 Shift 加方向键缩放')"
            class="absolute cursor-move border-2 border-(--sales-gold-deep,var(--color-primary)) shadow-[0_0_0_1px_var(--color-overlay-border)] focus-visible:ring-2 focus-visible:ring-(--sales-focus-ring) focus:outline-none"
            :style="cropBoxStyle"
            @pointerdown="startDrag($event, 'move')"
            @keydown="handleCropKeydown"
          >
            <!-- 三分参考线 -->
            <span
              aria-hidden="true"
              class="pointer-events-none absolute inset-x-0 top-1/3 h-px bg-(--color-overlay-border)"
            />
            <span
              aria-hidden="true"
              class="pointer-events-none absolute inset-x-0 top-2/3 h-px bg-(--color-overlay-border)"
            />
            <span
              aria-hidden="true"
              class="pointer-events-none absolute inset-y-0 left-1/3 w-px bg-(--color-overlay-border)"
            />
            <span
              aria-hidden="true"
              class="pointer-events-none absolute inset-y-0 left-2/3 w-px bg-(--color-overlay-border)"
            />

            <!-- 四角缩放手柄（44x44px 触控热区；键盘缩放统一由父选框 Shift+方向键处理） -->
            <span
              v-for="handle in HANDLES"
              :key="handle.id"
              aria-hidden="true"
              :data-testid="`visual-crop-handle-${handle.id}`"
              :title="handle.ariaLabel"
              :class="handle.className"
              @pointerdown.stop="startDrag($event, handle.id)"
            >
              <span
                aria-hidden="true"
                class="block size-3.5 rounded-full border-2 border-(--color-overlay-ink) bg-(--sales-gold-deep,var(--color-primary)) shadow"
              />
            </span>
          </div>
        </div>

        <div
          v-else-if="previewFailed"
          data-testid="visual-crop-preview-error"
          class="flex flex-col items-center justify-center gap-2 px-4 py-8 text-center text-(--color-overlay-ink-muted)"
        >
          <AppIcon name="exclamation-triangle" class="size-8 text-(--color-overlay-ink)" />
          <p class="text-xs">
            {{ t('sales.visualSearch.previewLoadFailed', '图片预览加载失败，请重新选图') }}
          </p>
        </div>
      </div>

      <!-- 辅助操作条 -->
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <AppButton
            variant="ghost"
            size="sm"
            :disabled="processing"
            class="!min-h-11"
            data-testid="visual-crop-repick-btn"
            @click="$emit('repick')"
          >
            <template #icon-left>
              <AppIcon name="photo" class="size-4" />
            </template>
            {{ t('sales.visualSearch.repickImage', '重新选图') }}
          </AppButton>
          <AppButton
            variant="ghost"
            size="sm"
            :disabled="processing || previewFailed"
            class="!min-h-11"
            data-testid="visual-crop-full-btn"
            @click="selectFullImage"
          >
            {{ t('sales.visualSearch.selectFullImage', '全图识别') }}
          </AppButton>
        </div>

        <span class="sales-editorial-mono text-[11px] text-(--text-muted)">
          {{ t('sales.visualSearch.autoCompressTip', '自动压缩 ≤ 640px · 零原图留存') }}
        </span>
      </div>

      <p v-if="localError" role="alert" class="text-xs text-(--color-danger-text)">
        {{ localError }}
      </p>
    </div>

    <template #footer>
      <div class="flex w-full items-center justify-end gap-2.5">
        <AppButton
          variant="secondary"
          size="md"
          :disabled="processing"
          class="!min-h-11"
          @click="handleModalToggle(false)"
        >
          {{ t('common.cancel', '取消') }}
        </AppButton>
        <AppButton
          variant="primary"
          size="md"
          :loading="processing"
          :disabled="!file || processing || previewFailed"
          class="!min-h-11"
          data-testid="visual-crop-confirm-btn"
          @click="confirmCrop"
        >
          <template #icon-left>
            <AppIcon name="magnifying-glass" class="size-4" />
          </template>
          {{
            processing
              ? t('sales.visualSearch.recognizing', '识别中...')
              : t('sales.visualSearch.confirmSearch', '确认识同款')
          }}
        </AppButton>
      </div>
    </template>
  </Modal>
</template>

<script setup>
import { computed, onBeforeUnmount, onDeactivated, ref, watch } from 'vue';
import { useI18n } from '@/composables/useI18n';
import Modal from '@/components/ui/Modal.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';
import {
  cropAndCompressImageFile,
  DEFAULT_SUBJECT_CROP,
  FULL_IMAGE_CROP,
  moveCropRect,
  resizeCropRect,
} from '@/utils/visual-search-image';

const props = defineProps({
  modelValue: {
    type: Boolean,
    default: false,
  },
  file: {
    type: Object,
    default: null,
  },
  initialCrop: {
    type: Object,
    default: null,
  },
});

const emit = defineEmits(['update:modelValue', 'confirm', 'repick']);

const { t } = useI18n();
const stageRef = ref(null);
const sourcePreviewUrl = ref('');
const cropRect = ref({ ...DEFAULT_SUBJECT_CROP });
const processing = ref(false);
const previewFailed = ref(false);
const localError = ref('');

const HANDLES = computed(() => [
  {
    id: 'nw',
    ariaLabel: t('sales.visualSearch.handleNw', '调整选框左上角'),
    className:
      'absolute -top-[22px] -left-[22px] flex size-11 cursor-nwse-resize items-center justify-center',
  },
  {
    id: 'ne',
    ariaLabel: t('sales.visualSearch.handleNe', '调整选框右上角'),
    className:
      'absolute -top-[22px] -right-[22px] flex size-11 cursor-nesw-resize items-center justify-center',
  },
  {
    id: 'sw',
    ariaLabel: t('sales.visualSearch.handleSw', '调整选框左下角'),
    className:
      'absolute -bottom-[22px] -left-[22px] flex size-11 cursor-nesw-resize items-center justify-center',
  },
  {
    id: 'se',
    ariaLabel: t('sales.visualSearch.handleSe', '调整选框右下角'),
    className:
      'absolute -bottom-[22px] -right-[22px] flex size-11 cursor-nwse-resize items-center justify-center',
  },
]);

let dragState = null;

const revokeSourcePreview = () => {
  if (sourcePreviewUrl.value && sourcePreviewUrl.value.startsWith('blob:')) {
    try {
      URL.revokeObjectURL(sourcePreviewUrl.value);
    } catch {
      // ignore
    }
  }
  sourcePreviewUrl.value = '';
};

const handleModalToggle = (val) => {
  if (!val && processing.value) return;
  emit('update:modelValue', val);
};

const handlePreviewError = () => {
  previewFailed.value = true;
  localError.value = t('sales.visualSearch.previewLoadFailed', '图片预览加载失败，请重新选图');
};

watch(
  () => [props.file, props.modelValue],
  ([nextFile, isOpen]) => {
    localError.value = '';
    previewFailed.value = false;
    if (!isOpen || !nextFile) {
      if (!isOpen) revokeSourcePreview();
      return;
    }
    revokeSourcePreview();
    sourcePreviewUrl.value = URL.createObjectURL(nextFile);
    cropRect.value = props.initialCrop
      ? { ...props.initialCrop }
      : { ...DEFAULT_SUBJECT_CROP };
  },
  { immediate: true }
);

const cropBoxStyle = computed(() => ({
  left: `${cropRect.value.x * 100}%`,
  top: `${cropRect.value.y * 100}%`,
  width: `${cropRect.value.w * 100}%`,
  height: `${cropRect.value.h * 100}%`,
}));

const onPointerMove = (event) => {
  if (!dragState) return;
  if (
    dragState.pointerId !== undefined &&
    event.pointerId !== undefined &&
    event.pointerId !== dragState.pointerId
  ) {
    return;
  }
  const dx = (event.clientX - dragState.startX) / dragState.stageWidth;
  const dy = (event.clientY - dragState.startY) / dragState.stageHeight;
  if (dragState.mode === 'move') {
    cropRect.value = moveCropRect(dragState.originRect, dx, dy);
  } else {
    cropRect.value = resizeCropRect(dragState.originRect, dragState.mode, dx, dy);
  }
};

const stopDrag = (event) => {
  if (
    dragState &&
    event &&
    dragState.pointerId !== undefined &&
    event.pointerId !== undefined &&
    event.pointerId !== dragState.pointerId
  ) {
    return;
  }
  dragState = null;
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', stopDrag);
  window.removeEventListener('pointercancel', stopDrag);
};

const startDrag = (event, mode) => {
  if (processing.value || dragState) return;
  const stage = stageRef.value;
  if (!stage) return;
  const rect = stage.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;

  dragState = {
    mode,
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    stageWidth: rect.width,
    stageHeight: rect.height,
    originRect: { ...cropRect.value },
  };
  try {
    event.currentTarget?.setPointerCapture?.(event.pointerId);
  } catch {
    // ignore in non-pointer environments
  }
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', stopDrag);
  window.addEventListener('pointercancel', stopDrag);
};

const handleCropKeydown = (event) => {
  if (processing.value) return;
  const step = 0.03;
  let dx = 0;
  let dy = 0;
  if (event.key === 'ArrowLeft') dx = -step;
  else if (event.key === 'ArrowRight') dx = step;
  else if (event.key === 'ArrowUp') dy = -step;
  else if (event.key === 'ArrowDown') dy = step;
  else return;

  event.preventDefault();
  if (event.shiftKey) {
    cropRect.value = resizeCropRect(cropRect.value, 'se', dx, dy);
  } else {
    cropRect.value = moveCropRect(cropRect.value, dx, dy);
  }
};

const selectFullImage = () => {
  cropRect.value = { ...FULL_IMAGE_CROP };
};

const confirmCrop = async () => {
  if (!props.file || processing.value || previewFailed.value) return;
  processing.value = true;
  localError.value = '';
  try {
    const result = await cropAndCompressImageFile(props.file, cropRect.value);
    emit('confirm', {
      ...result,
      cropRect: { ...cropRect.value },
    });
  } catch (err) {
    localError.value =
      err?.message || t('sales.visualSearch.compressFailed', '图片处理失败，请重试');
  } finally {
    processing.value = false;
  }
};

onDeactivated(() => {
  stopDrag();
  if (!processing.value) {
    revokeSourcePreview();
    if (props.modelValue) {
      emit('update:modelValue', false);
    }
  }
});

onBeforeUnmount(() => {
  stopDrag();
  revokeSourcePreview();
});
</script>
