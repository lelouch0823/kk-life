<template>
  <div
    class="flex flex-col items-center justify-center text-center"
    :class="compact ? 'py-8' : 'min-h-[68dvh] px-6 py-12'"
    role="status"
    aria-live="polite"
    data-testid="app-loading-stage"
    :data-variant="variant"
  >
    <!-- 销售端专属：画册扉页翻叠 + 四角香槟金裁切角标 -->
    <div v-if="variant === 'editorial'" class="sales-atelier-frame mb-5" aria-hidden="true">
      <span class="sales-atelier-corner is-tl" />
      <span class="sales-atelier-corner is-tr" />
      <span class="sales-atelier-corner is-bl" />
      <span class="sales-atelier-corner is-br" />
      <div class="sales-atelier-sheet is-back" />
      <div class="sales-atelier-sheet">
        <span class="sales-atelier-gold-bar" />
        <span class="sales-atelier-line top-[22px] w-[62%]" />
        <span class="sales-atelier-line top-[30px] w-[46%]" />
      </div>
      <div class="sales-atelier-sheet is-flipping">
        <span class="sales-atelier-gold-bar" />
        <span class="sales-atelier-line top-[22px] w-[54%]" />
        <span class="sales-atelier-line top-[30px] w-[38%]" />
      </div>
    </div>

    <!-- 管理端专属：3x3 精密索引矩阵波浪呼吸 -->
    <div
      v-else
      class="mb-4 rounded-2xl border border-(--border-color) bg-(--bg-card) p-3.5 shadow-sm"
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

    <!-- 品牌刊头（仅非紧凑首屏展示） -->
    <p
      v-if="brandTitle"
      class="text-base font-medium tracking-[0.2em] text-(--text-main)"
      :class="variant === 'editorial' ? 'sales-editorial-serif text-lg' : 'font-semibold'"
    >
      {{ brandTitle }}
    </p>

    <div v-if="!compact" class="kk-editorial-rule my-3" aria-hidden="true" />

    <div class="flex items-center gap-2 text-xs text-(--text-muted)">
      <span :class="variant === 'editorial' ? 'sales-editorial-mono tracking-wide' : ''">
        {{ resolvedLabel }}
      </span>
      <span class="kk-rhythm-bars" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';

const props = defineProps({
  variant: {
    type: String,
    default: 'studio', // 'editorial' | 'studio'
  },
  title: {
    type: String,
    default: '',
  },
  label: {
    type: String,
    default: '',
  },
  compact: {
    type: Boolean,
    default: false,
  },
});

const { t } = useI18n();

const brandTitle = computed(() => {
  if (props.title) return props.title;
  if (props.compact) return '';
  return 'B1OCK INDEX';
});

const resolvedLabel = computed(() => {
  if (props.label) return props.label;
  return props.variant === 'editorial'
    ? t('loadingStage.editorialBoot', '正在展开当季选品图鉴')
    : t('common.loading', '加载中...');
});
</script>
