import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import AppButton from '../AppButton.vue';

describe('AppButton design contract', () => {
  it('does not hardcode white or gray utility colors in shared variants', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/components/ui/AppButton.vue'), 'utf8');

    expect(source).not.toContain('bg-white');
    expect(source).not.toContain('text-gray-');
    expect(source).not.toContain('border-gray-');
    expect(source).not.toContain('focus:ring-gray-');
  });

  it('applies relative and inline-flex by default but omits them when caller passes overriding position or display classes', () => {
    const defaultBtn = mount(AppButton, { slots: { default: '保存' } });
    expect(defaultBtn.classes()).toContain('relative');
    expect(defaultBtn.classes()).toContain('inline-flex');

    const floatingBtn = mount(AppButton, {
      attrs: { class: 'absolute bottom-3 left-3 hidden sm:flex' },
      slots: { default: '画廊' },
    });
    expect(floatingBtn.classes()).toContain('absolute');
    expect(floatingBtn.classes()).toContain('hidden');
    expect(floatingBtn.classes()).not.toContain('relative');
    expect(floatingBtn.classes()).not.toContain('inline-flex');
  });

  it('omits empty wrapper spans for icon-only and overlay-badge buttons so icons stay optically centered', async () => {
    const { h, ref } = await import('vue');

    const iconOnly = mount(AppButton, {
      slots: {
        'icon-left': () => h('i', { class: 'test-icon' }),
      },
    });
    expect(iconOnly.findAll('span')).toHaveLength(0);
    expect(iconOnly.find('.test-icon').exists()).toBe(true);

    const badgeCount = ref(0);
    const badgeButton = mount({
      components: { AppButton },
      setup() {
        return { badgeCount };
      },
      template: `
        <AppButton>
          <template #icon-left><i class="test-icon" /></template>
          <span v-if="badgeCount > 0" class="absolute top-1 right-1 badge-dot">{{ badgeCount }}</span>
        </AppButton>
      `,
    });
    // 0 条时注释节点不生成空 span
    expect(badgeButton.findAll('span')).toHaveLength(0);

    // 有角标时直接透传绝对定位角标，不再包裹一层 static span 触发 flex gap
    badgeCount.value = 3;
    await badgeButton.vm.$nextTick();
    const spans = badgeButton.findAll('span');
    expect(spans).toHaveLength(1);
    expect(spans[0].classes()).toContain('absolute');
    expect(spans[0].text()).toBe('3');

    // 普通文字按钮仍正常包裹 span
    const textBtn = mount(AppButton, {
      slots: {
        'icon-left': () => h('i', { class: 'test-icon' }),
        default: '确认',
      },
    });
    expect(textBtn.findAll('span')).toHaveLength(1);
    expect(textBtn.find('span').text()).toBe('确认');
  });
});
