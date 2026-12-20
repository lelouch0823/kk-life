<template>
  <div
    class="print-template"
    :class="{ 'is-pdf-export': pdfExportMode }"
    :style="accentStyleVars"
  >
    <!-- 打印页眉 -->
    <header class="print-header">
      <div class="print-header-left">
        <img
          v-if="safeCompanyLogo"
          :src="safeCompanyLogo"
          :alt="settings.companyName"
          decoding="async"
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

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from '@/composables/useI18n';
import {
  usePrintTemplate,
  sanitizePrintLogoUrl,
  sanitizePrintAccentColor,
} from '@/composables/usePrintTemplate';
import { formatDate } from '@/utils/formatters';

const props = defineProps({
  /** 文档标题 */
  title: {
    type: String,
    default: '',
  },
  /** 覆盖模板设置（用于传入特定数据而非使用全局设置） */
  overrideSettings: {
    type: Object as () => Record<string, unknown> | null,
    default: null,
  },
  /** 是否以屏幕态 PDF 导出模式渲染（与 @media print 共享双模亮色排版） */
  pdfExportMode: {
    type: Boolean,
    default: false,
  },
});

const { t } = useI18n();
const { getSettingsParsed } = usePrintTemplate();

const settings = computed(() => {
  const base = getSettingsParsed();
  return props.overrideSettings ? { ...base, ...props.overrideSettings } : base;
});

const safeCompanyLogo = computed(() => sanitizePrintLogoUrl(settings.value.companyLogo));
const safeAccentColor = computed(() => sanitizePrintAccentColor(settings.value.accentColor));

const accentStyleVars = computed(() => ({
  '--print-accent-color': safeAccentColor.value,
}));

const footerGeneratedText = computed(() =>
  t('print.generatedBy', '由 {name} 系统生成 · {date}', {
    name: settings.value.companyName || 'kk-life',
    date: formatDate(Date.now()),
  })
);
</script>

<style scoped>
/* 打印模板默认隐藏，仅在打印或屏幕态 PDF 导出（.is-pdf-export）时显示 */
.print-template {
  display: none;
}

/* 屏幕态 PDF 导出模式（html2canvas）：强制隔离为亮色纸面语义 Token，杜绝暗色主题白底浅字 */
.print-template.is-pdf-export {
  display: block !important;
  width: 100%;
  box-sizing: border-box;
  padding: 4mm 2mm;
  color-scheme: light;
  --text-main: #111827;
  --text-primary: #111827;
  --text-secondary: #4b5563;
  --text-muted: #6b7280;
  --border-color: #d1d5db;
  --border-subtle: #e5e7eb;
  --bg-card: #ffffff;
  --bg-muted: #f9fafb;
  --bg-page: #ffffff;
  background: #ffffff;
  color: #111827;
  font-family: var(--font-family-sans, system-ui, -apple-system, sans-serif);
  font-size: 13px;
  line-height: 1.5;
}

.print-template.is-pdf-export .print-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  border-bottom: 2px solid var(--print-accent-color, #111827);
  padding-bottom: 12px;
  margin-bottom: 20px;
}

.print-template.is-pdf-export .print-header-left {
  display: flex;
  align-items: center;
  gap: 12px;
}

.print-template.is-pdf-export .print-logo {
  width: 48px;
  height: 48px;
  object-fit: contain;
}

.print-template.is-pdf-export .print-company-name {
  font-size: 20px;
  font-weight: 700;
  letter-spacing: 0.05em;
  color: var(--print-accent-color, #111827);
  margin: 0;
}

.print-template.is-pdf-export .print-company-info {
  font-size: 12px;
  color: #4b5563;
  margin-top: 2px;
}

.print-template.is-pdf-export .print-header-right {
  text-align: right;
  font-size: 13px;
  color: #111827;
}

.print-template.is-pdf-export .print-title-section {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin-bottom: 16px;
  border-bottom: 1px solid #d1d5db;
  padding-bottom: 8px;
}

.print-template.is-pdf-export .print-doc-title {
  font-size: 16px;
  font-weight: 700;
  color: var(--print-accent-color, #111827);
  margin: 0;
}

.print-template.is-pdf-export .print-doc-meta {
  font-size: 12px;
  color: #4b5563;
}

.print-template.is-pdf-export .print-body {
  margin-bottom: 24px;
}

.print-template.is-pdf-export :deep(table) {
  border-collapse: collapse;
}

.print-template.is-pdf-export .print-footer {
  width: 100%;
  border-top: 1px solid #d1d5db;
  padding-top: 8px;
  text-align: center;
  font-size: 11px;
  color: #6b7280;
  background: #ffffff;
}

.print-template.is-pdf-export .print-footer-content {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.print-template.is-pdf-export .print-footer-generated {
  text-align: right;
}

@media print {
  .print-template {
    display: block !important;
    width: 100%;
    color-scheme: light;
    --text-main: #111827;
    --text-primary: #111827;
    --text-secondary: #4b5563;
    --text-muted: #6b7280;
    --border-color: #d1d5db;
    --border-subtle: #e5e7eb;
    --bg-card: #ffffff;
    --bg-muted: #f9fafb;
    color: #111827;
    background: #ffffff;
    font-family: var(--font-family-sans);
    font-size: var(--text-sm);
    line-height: 1.5;
  }

  .print-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    border-bottom: 2px solid var(--print-accent-color, #111827);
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
    color: var(--print-accent-color, #111827);
    margin: 0;
  }

  .print-company-info {
    font-size: var(--text-xs);
    color: #4b5563;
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
    border-bottom: 1px solid #d1d5db;
    padding-bottom: 8px;
  }

  .print-doc-title {
    font-size: var(--text-base);
    font-weight: 700;
    color: var(--print-accent-color, #111827);
    margin: 0;
  }

  .print-doc-meta {
    font-size: var(--text-xs);
    color: #4b5563;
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
    border-top: 1px solid #d1d5db;
    padding-top: 6px;
    text-align: center;
    font-size: var(--text-2xs);
    color: #6b7280;
    background: #ffffff;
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
