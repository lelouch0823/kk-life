import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import FileCards from '../FileCards.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (k) => k }),
}));

describe('FileCards mobile selection & accessibility behavior', () => {
  const sampleFiles = [
    {
      id: 'file-1',
      name: 'vase.jpg',
      originalName: '陶瓷花瓶.jpg',
      url: '/file/file-1',
      size: 2048,
      createdAt: '2026-05-01T10:00:00Z',
    },
  ];

  it('emits select when tapping card or accessible checkbox and reflects active-border selection state', async () => {
    const wrapper = mount(FileCards, {
      props: {
        files: sampleFiles,
        selectedIds: new Set(['file-1']),
      },
      global: {
        stubs: {
          AppImage: { template: '<img />' },
          AppIcon: { template: '<i />' },
        },
      },
    });

    const card = wrapper.get('[role="button"]');
    expect(card.classes()).toContain('border-primary');

    await card.trigger('click');
    expect(wrapper.emitted('select')?.[0]?.[0]).toEqual(sampleFiles[0]);

    const checkbox = wrapper.get('[role="checkbox"]');
    expect(checkbox.attributes('aria-checked')).toBe('true');
    await checkbox.trigger('keydown', { key: ' ' });
    expect(wrapper.emitted('select')).toHaveLength(2);
  });

  it('emits preview without triggering card selection when clicking thumbnail preview button', async () => {
    const wrapper = mount(FileCards, {
      props: {
        files: sampleFiles,
        selectedIds: new Set(),
      },
      global: {
        stubs: {
          AppImage: { template: '<img />' },
          AppIcon: { template: '<i />' },
        },
      },
    });

    const previewBtn = wrapper.get('button[aria-label="fileManager.preview"]');
    await previewBtn.trigger('click');
    expect(wrapper.emitted('preview')?.[0]?.[0]).toEqual(sampleFiles[0]);
    expect(wrapper.emitted('select')).toBeUndefined();
  });
});
