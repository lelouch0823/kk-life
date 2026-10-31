<template>
  <div class="print-template">
    <!-- 打印页眉 -->
    <header class="print-header">
      <div class="print-header-left">
        <img
          v-if="settings.companyLogo"
          :src="settings.companyLogo"
          :alt="settings.companyName"
          class="print-logo"
        />
        <div>
          <h1 class="print-company-name">{{ settings.companyName }}</h1>
          <div v-if="settings.companyAddress || settings.companyPhone" class="print-company-info">
            <span v-if="settings.companyAddress">{{ settings.companyAddress }}</span>
            <span v-if="settings.companyAddress && settings.companyPhone"> · </span>
            <span v-if="settings.companyPhone">{{ settings.companyPhone }}</span>
          </div>
        </div>
      </div>
      <div class="print-header-right">
        <slot name="header-right" />
      </div>
    </header>

    <!-- 文档标题 -->
    <div v-if="title" class="print-title-section">
      <h2 class="print-doc-title">{{ title }}</h2>
      <div class="print-doc-meta">
        <slot name="title-meta" />
      </div>
    </div>

    <!-- 主体内容 -->
    <div class="print-body">
      <slot />
    </div>

    <!-- 页脚 -->
    <footer class="print-footer">
      <div class="print-footer-content">
        <span v-if="settings.footerText">{{ settings.footerText }}</span>
        <span class="print-footer-generated">
          {{ footerGeneratedText }}
        </span>
      </div>
    </footer>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import { usePrintTemplate } from '@/composables/usePrintTemplate';
import { formatDate } from '@/utils/formatters';

const props = defineProps({
  /** 文档标题 */
  title: {
    type: String,
    default: '',
  },
  /** 覆盖模板设置（用于传入特定数据而非使用全局设置） */
  overrideSettings: {
    type: Object,
    default: null,
  },
});

const { t } = useI18n();
const { getSettingsParsed } = usePrintTemplate();

const settings = computed(() => {
  const base = getSettingsParsed();
  return props.overrideSettings ? { ...base, ...props.overrideSettings } : base;
});

const footerGeneratedText = computed(() =>
  t('print.generatedBy', '由 {name} 系统生成 · {date}', {
    name: settings.value.companyName || 'KK-Image',
    date: formatDate(Date.now()),
  })
);
</script>

<style scoped>
/* 打印模板默认隐藏，仅在打印时显示 */
.print-template {
  display: none;
}

@media print {
  .print-template {
    display: block !important;
    width: 100%;
    color: black;
    font-family: var(--font-family-sans);
    font-size: var(--text-sm);
    line-height: 1.5;
  }

  .print-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    border-bottom: 2px solid v-bind('settings.accentColor');
    padding-bottom: 12px;
    margin-bottom: 20px;
  }

  .print-header-left {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .print-logo {
    width: 48px;
    height: 48px;
    object-fit: contain;
  }

  .print-company-name {
    font-size: var(--text-xl);
    font-weight: 700;
    letter-spacing: 0.05em;
    color: v-bind('settings.accentColor');
    margin: 0;
  }

  .print-company-info {
    font-size: var(--text-xs);
    color: var(--text-secondary);
    margin-top: 2px;
  }

  .print-header-right {
    text-align: right;
    font-size: var(--text-sm);
  }

  .print-title-section {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    margin-bottom: 16px;
    border-bottom: 1px solid var(--border-color);
    padding-bottom: 8px;
  }

  .print-doc-title {
    font-size: var(--text-base);
    font-weight: 700;
    color: v-bind('settings.accentColor');
    margin: 0;
  }

  .print-doc-meta {
    font-size: var(--text-xs);
    color: var(--text-secondary);
  }

  /* 每页底部为固定页脚留出空间：没有 @page margin-bottom 时，
     固定定位的页脚会重复绘制在每一页并盖住该页底部内容 */
  @page {
    margin-bottom: 18mm;
  }

  .print-body {
    margin-bottom: 24px;
  }

  /* 长表格跨页：表头在每页重复，行不被拦腰截断 */
  :deep(table) {
    border-collapse: collapse;
  }

  :deep(thead) {
    display: table-header-group;
  }

  :deep(tr) {
    break-inside: avoid;
  }

  .print-footer {
    position: fixed;
    bottom: 0;
    left: 0;
    width: 100%;
    border-top: 1px solid var(--border-color);
    padding-top: 6px;
    text-align: center;
    font-size: var(--text-[10px]);
    color: var(--text-muted);
    background: white;
  }

  .print-footer-content {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }

  .print-footer-generated {
    text-align: right;
  }
}
</style>
