<template>
  <div
    v-if="isLoading"
    class="flex min-h-[12rem] flex-col items-center justify-center gap-3.5 rounded-2xl border border-(--border-color) bg-(--bg-card) p-6 text-center"
    role="status"
    aria-live="polite"
    data-testid="async-loading"
  >
    <div
      class="rounded-xl border border-(--border-color) bg-(--bg-page) p-3 shadow-xs"
      aria-hidden="true"
    >
      <div class="kk-studio-matrix">
        <span style="--kk-cell-d: 0" />
        <span style="--kk-cell-d: 1" />
        <span style="--kk-cell-d: 2" />
        <span style="--kk-cell-d: 1" />
        <span style="--kk-cell-d: 2" />
        <span style="--kk-cell-d: 3" />
        <span style="--kk-cell-d: 2" />
        <span style="--kk-cell-d: 3" />
        <span style="--kk-cell-d: 4" />
      </div>
    </div>
    <div class="flex items-center gap-2 text-sm text-(--text-secondary)">
      <span>{{ loadingText }}</span>
      <span class="kk-rhythm-bars scale-90" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
    </div>
  </div>

  <div
    v-else-if="isError"
    role="alert"
    class="flex min-h-[12rem] flex-col items-center justify-center gap-3 rounded-2xl border border-(--border-danger) bg-(--color-danger-bg)/40 p-6 text-center"
    data-testid="async-error"
  >
    <div
      class="flex size-12 items-center justify-center rounded-2xl border border-(--border-danger) bg-(--color-danger-bg) text-(--color-danger-text)"
    >
      <AppIcon name="exclamation-triangle" class="size-6" />
    </div>
    <p class="text-base font-semibold text-(--text-main)">{{ errorTitleText }}</p>
    <p class="max-w-md text-sm text-(--text-secondary)">{{ errorText }}</p>
    <div class="flex items-center gap-2">
      <AppButton data-testid="retry-action" :text="retryText" @click="$emit('retry')" />
      <slot name="actions"></slot>
    </div>
  </div>

  <div
    v-else-if="isEmpty"
    class="flex min-h-[12rem] flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-(--border-color) bg-(--bg-card) p-6 text-center"
    data-testid="async-empty"
  >
    <p class="text-base font-semibold text-(--text-main)">{{ emptyTitleText }}</p>
    <p v-if="description" class="text-sm text-(--text-secondary)">{{ description }}</p>
    <slot name="actions"></slot>
  </div>

  <slot v-else></slot>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import AppButton from '@/components/ui/AppButton.vue';
import AppIcon from '@/components/ui/AppIcon.vue';

const props = defineProps({
  state: { type: String, default: 'ready' },
  title: { type: String, default: '' },
  description: { type: String, default: '' },
  error: { type: String, default: '' },
  retryLabel: { type: String, default: '' },
});

defineEmits(['retry']);

const { t } = useI18n();

const isLoading = computed(() => props.state === 'loading' || props.state === 'recovering');
const isError = computed(() => props.state === 'error');
const isEmpty = computed(() => props.state === 'empty');

const loadingText = computed(() => t('common.loading'));
const retryText = computed(() => props.retryLabel || t('common.retry'));
const errorTitleText = computed(() => props.title || t('common.loadFailed'));
const emptyTitleText = computed(() => props.title || t('common.noData'));
const errorText = computed(() => props.error || props.description || t('common.networkError'));
</script>
