import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('AI widget design-system migration', () => {
  it('uses shared controls inside AIChatWidget', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'src/components/common/AIChatWidget.vue'),
      'utf8'
    );

    expect(source).toContain("import AppButton from '@/components/ui/AppButton.vue'");
    expect(source).toContain("import AppInput from '@/components/ui/AppInput.vue'");
    expect(source).toContain("import AppCard from '@/components/ui/AppCard.vue'");
    expect(source).toContain("import ActionBar from '@/design-system/composed/ActionBar.vue'");
    expect(source).not.toContain('<button');
    expect(source).not.toContain('<svg');
  });

  it('保持三段式 flex 高度链贯通：消息区弹性撑满滚动、输入框固定底部不被压缩', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'src/components/common/AIChatWidget.vue'),
      'utf8'
    );

    // AppCard 的 slot 包裹 div 必须显式设为 flex 列容器并撑满剩余高度，否则消息区 flex-1 失效、输入框悬在半空
    expect(source).toContain('body-class="flex min-h-0 flex-1 flex-col"');
    // 消息滚动区 min-h-0 + flex-1，允许在固定窗口高度内收缩滚动
    expect(source).toContain('class="min-h-0 flex-1 space-y-4 overflow-y-auto p-4"');
    // 输入区固定底部（不收缩），快捷建议抵消组件内 px-4 与输入框左对齐
    expect(source).toContain(
      'class="shrink-0 border-t border-(--border-color) bg-(--bg-card) px-4 pt-1 pb-4 transition-colors duration-200"'
    );
    expect(source).toContain('<AISuggestions class="-mx-4 mb-2"');
  });
});
