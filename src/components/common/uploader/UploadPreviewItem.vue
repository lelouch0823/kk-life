<template>
  <div
    class="group relative aspect-square cursor-move overflow-hidden rounded-lg border-2 bg-(--sales-photo-bg,var(--bg-muted)) p-1 transition-[border-color,box-shadow,transform,opacity]"
    :class="dragClass"
    :data-sortable-index="index"
    draggable="true"
    @dragstart="$emit('drag-start', $event)"
    @dragend="$emit('drag-end')"
    @dragover.prevent="$emit('drag-over')"
    @dragleave="$emit('drag-leave')"
    @drop.prevent="$emit('drop')"
    @touchstart="$emit('touch-start', $event)"
    @touchmove="$emit('touch-move', $event)"
    @touchend="$emit('touch-end')"
  >
    <AppImage
      :src="file.url"
      :alt="file.name || t('uploader.uploadFile', '上传文件')"
      :lazy="false"
      fit="contain"
      class="pointer-events-none size-full"
    />

    <!-- 隐藏替换文件 input（供桌面悬浮层与移动端轻触角标共享调用） -->
    <input
      v-if="!readonly"
      ref="replaceInputEl"
      type="file"
      accept="image/*"
      class="hidden"
      @change="$emit('replace', $event)"
    />

    <!-- 桌面端操作遮罩层（仅 lg+ 悬停/键盘聚焦时浮现，移动端不盖黑罩遮挡图片） -->
    <div
      v-if="!readonly"
      class="absolute inset-0 hidden items-center justify-center gap-2 bg-(--color-overlay-dim) opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-within:opacity-100 lg:flex"
    >
      <AppButton
        variant="ghost"
        size="sm"
        icon-only
        shape="pill"
        class="size-9 bg-(--bg-card)/90 text-(--text-main) hover:bg-(--bg-card)"
        :aria-label="t('common.replace', '替换图片')"
        :title="t('common.replace', '替换图片')"
        @click="replaceInputEl?.click()"
      >
        <AppIcon name="arrow-path" class="size-4" />
      </AppButton>
      <AppButton
        variant="danger"
        size="sm"
        icon-only
        shape="pill"
        class="size-9"
        :aria-label="t('common.delete', '删除图片')"
        :title="t('common.delete', '删除图片')"
        @click="$emit('remove')"
      >
        <template #icon-left>
          <AppIcon name="trash" class="size-4 text-(--text-inverse)" />
        </template>
      </AppButton>
    </div>

    <!-- 移动端无遮罩边角操作钮（44x44 透明触控热区 + 紧凑高对比角标，完整露出缩略图主体） -->
    <template v-if="!readonly">
      <AppButton
        variant="ghost"
        size="sm"
        shape="pill"
        class="absolute -top-1 -right-1 z-10 size-11 min-h-11 min-w-11 items-start justify-end bg-transparent p-1.5 hover:bg-transparent lg:hidden"
        :aria-label="t('common.delete', '删除图片')"
        :title="t('common.delete', '删除图片')"
        @click.stop="$emit('remove')"
      >
        <span class="flex size-6 items-center justify-center rounded-full bg-(--color-danger) text-(--text-inverse) shadow-sm">
          <AppIcon name="x-mark" class="size-3.5" />
        </span>
      </AppButton>

      <AppButton
        variant="ghost"
        size="sm"
        shape="pill"
        class="absolute -right-1 -bottom-1 z-10 size-11 min-h-11 min-w-11 items-end justify-end bg-transparent p-1.5 hover:bg-transparent lg:hidden"
        :aria-label="t('common.replace', '替换图片')"
        :title="t('common.replace', '替换图片')"
        @click.stop="replaceInputEl?.click()"
      >
        <span class="flex size-6 items-center justify-center rounded-full border border-(--border-color) bg-(--bg-card)/95 text-(--text-main) shadow-sm">
          <AppIcon name="arrow-path" class="size-3.5" />
        </span>
      </AppButton>
    </template>

    <!-- 主图/封面标记 -->
    <div
      v-if="isCover"
      class="bg-primary pointer-events-none absolute bottom-1 left-1 rounded px-1.5 py-0.5 text-[10px] leading-tight text-(--text-inverse) shadow-sm"
    >
      {{ coverText }}
    </div>

    <!-- 拖拽序号（移至左上角，避免与右上角删除热区重叠） -->
    <div
      class="pointer-events-none absolute top-1 left-1 flex size-5 items-center justify-center rounded-full bg-(--color-overlay-dim) text-[10px] font-medium text-(--color-overlay-ink)"
    >
      {{ index + 1 }}
    </div>
  </div>
</template>

<script setup>
import { ref } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppImage from '@/components/ui/AppImage.vue';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const { t } = useI18n();

const replaceInputEl = ref(null);

defineProps({
  file: { type: Object, required: true },
  index: { type: Number, required: true },
  dragClass: { type: String, default: '' },
  readonly: { type: Boolean, default: false },
  isCover: { type: Boolean, default: false },
  coverText: { type: String, default: '' },
});

defineEmits([
  'drag-start',
  'drag-end',
  'drag-over',
  'drag-leave',
  'drop',
  'touch-start',
  'touch-move',
  'touch-end',
  'replace',
  'remove',
]);
</script>
