import { describe, it, expect, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import CategoryFormModal from '../CategoryFormModal.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (_k, fallback) => fallback || _k }),
}));

describe('CategoryFormModal real-interaction tests', () => {
  const parentOptions = [
    { value: 'cat-root', label: '餐具', parentId: null },
    { value: 'cat-child', label: '  平盘', parentId: 'cat-root' },
    { value: 'cat-other', label: '饰品', parentId: null },
  ];

  it('submits numeric sort_order and respects defaultParentId for new subcategory', async () => {
    const wrapper = mount(CategoryFormModal, {
      props: {
        modelValue: true,
        category: null,
        defaultParentId: 'cat-root',
        parentOptions,
      },
      global: {
        stubs: {
          Teleport: true,
          AppIcon: { template: '<i />' },
        },
      },
    });

    await flushPromises();

    const textInputs = wrapper.findAll('input');
    const nameInput = textInputs.find((i) => i.attributes('type') !== 'number');
    const sortInput = textInputs.find((i) => i.attributes('type') === 'number');
    expect(nameInput).toBeTruthy();
    expect(sortInput).toBeTruthy();

    await nameInput.setValue('骨瓷盘');
    await sortInput.setValue('15');
    const submitBtn = wrapper.findAll('button').find((b) => b.text().includes('product.categoryTree.add'));
    expect(submitBtn).toBeTruthy();
    await submitBtn.trigger('click');
    await flushPromises();

    const submitted = wrapper.emitted('submit')?.[0]?.[0];
    expect(submitted).toEqual({
      name: '骨瓷盘',
      parent_id: 'cat-root',
      sort_order: 15,
    });
    expect(typeof submitted.sort_order).toBe('number');
  });

  it('excludes self and descendants when editing an existing parent category', async () => {
    const wrapper = mount(CategoryFormModal, {
      props: {
        modelValue: true,
        category: { id: 'cat-root', name: '餐具', parent_id: null, sort_order: 2 },
        parentOptions,
      },
      global: {
        stubs: {
          Teleport: true,
          AppIcon: { template: '<i />' },
        },
      },
    });

    await flushPromises();

    const selectComp = wrapper.findComponent({ name: 'Select' });
    const optionValues = selectComp.props('options').map((o) => o.value);
    expect(optionValues).toContain(null);
    expect(optionValues).toContain('cat-other');
    expect(optionValues).not.toContain('cat-root');
    expect(optionValues).not.toContain('cat-child');
  });

  it('resets stale draft when reopened', async () => {
    const wrapper = mount(CategoryFormModal, {
      props: {
        modelValue: true,
        category: null,
        defaultParentId: null,
        parentOptions,
      },
      global: {
        stubs: {
          Teleport: true,
          AppIcon: { template: '<i />' },
        },
      },
    });

    await flushPromises();
    const nameInput = wrapper.findAll('input').find((i) => i.attributes('type') !== 'number');
    await nameInput.setValue('临时草稿');

    await wrapper.setProps({ modelValue: false });
    await wrapper.setProps({ modelValue: true, defaultParentId: 'cat-other' });
    await flushPromises();

    const reopenedNameInput = wrapper.findAll('input').find((i) => i.attributes('type') !== 'number');
    expect(reopenedNameInput.element.value).toBe('');
  });
});
