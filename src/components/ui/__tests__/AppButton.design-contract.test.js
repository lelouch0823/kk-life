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
});
