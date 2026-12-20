<template>
  <TransitionGroup name="list" tag="div" class="space-y-3">
    <AppCard
      v-for="file in files"
      :key="file.id"
      padding="p-3"
      clickable
      :active-border="selectedIds?.has(file.id)"
      :selected="selectedIds?.has(file.id)"
      class="group relative flex items-center gap-3 active:scale-[0.98] active:bg-(--bg-muted)"
      @click.stop="$emit('select', file)"
    >
      <!-- 独立无障碍勾选态（清晰可辨且与内部预览/分享按钮互不干扰） -->
      <div
        role="checkbox"
        tabindex="0"
        :aria-checked="selectedIds?.has(file.id) ? 'true' : 'false'"
        :aria-label="file.originalName || file.name"
        class="flex size-5 shrink-0 items-center justify-center rounded border transition-colors focus-visible:ring-2 focus-visible:ring-(--color-focus-ring,var(--color-primary))/40 focus:outline-none"
        :class="
          selectedIds?.has(file.id)
            ? 'border-(--color-primary) bg-(--color-primary) text-(--text-inverse)'
            : 'border-(--border-control) bg-(--bg-card)'
        "
        @click.stop="$emit('select', file)"
        @keydown.enter.prevent.stop="$emit('select', file)"
        @keydown.space.prevent.stop="$emit('select', file)"
      >
        <AppIcon v-if="selectedIds?.has(file.id)" name="check" class="size-3.5" aria-hidden="true" />
      </div>

      <button
        type="button"
        class="relative size-14 shrink-0 overflow-hidden rounded-xl border border-(--border-color) bg-(--bg-muted) focus-visible:ring-2 focus-visible:ring-primary/40 focus:outline-none"
        :aria-label="t('fileManager.preview')"
        @click.stop="isImage(file) && $emit('preview', file)"
      >
        <AppImage
          v-if="isImage(file)"
          :src="file.url"
          :alt="file.originalName || file.name"
          class="size-full transition-transform duration-300 motion-reduce:transition-none"
          width="56"
          height="56"
          rounded="none"
        />
        <span
          v-else
          class="flex size-full items-center justify-center text-xs font-bold tracking-wider text-(--text-secondary) uppercase"
        >
          {{ getFileExtension(file.name) }}
        </span>
      </button>

      <!-- Info -->
      <div class="min-w-0 flex-1 py-0.5">
        <h4 class="truncate text-sm leading-tight font-semibold text-(--text-main)">
          {{ file.originalName || file.name }}
        </h4>
        <div class="mt-1 flex items-center gap-2 text-xs text-(--text-secondary)">
          <span>{{ formatSize(file.size) }}</span>
          <span class="size-0.5 rounded-full bg-current opacity-50"></span>
          <span>{{ formatDate(file.createdAt) }}</span>
        </div>
      </div>

      <!-- Actions -->
      <div class="flex items-center gap-1">
        <AppButton
          variant="ghost"
          size="sm"
          icon-only
          :title="t('fileManager.actions.share')"
          :aria-label="t('fileManager.actions.share')"
          @click.stop="$emit('share', file)"
        >
          <template #icon-left>
            <AppIcon name="share" class="size-5" />
          </template>
        </AppButton>
        <AppButton
          variant="ghost"
          size="sm"
          icon-only
          :title="t('fileManager.moreActions')"
          :aria-label="t('fileManager.moreActions')"
          @click.stop="$emit('context-menu', $event, file)"
        >
          <template #icon-left>
            <AppIcon name="ellipsis-vertical" class="size-5" />
          </template>
        </AppButton>
      </div>
    </AppCard>
  </TransitionGroup>
</template>

<script setup>
import { useI18n } from '@/composables/useI18n';
import { formatSize, formatDate, getFileExtension, isImage } from '@/utils/formatters';
import AppIcon from '@/components/ui/AppIcon.vue';
import AppCard from '@/components/ui/AppCard.vue';
import AppImage from '@/components/ui/AppImage.vue';
import AppButton from '@/components/ui/AppButton.vue';

defineProps({
  files: {
    type: Array,
    required: true,
  },
  selectedIds: {
    type: Object,
    default: () => new Set(),
  },
});

defineEmits(['share', 'delete', 'context-menu', 'preview', 'select']);

const { t } = useI18n();
</script>
