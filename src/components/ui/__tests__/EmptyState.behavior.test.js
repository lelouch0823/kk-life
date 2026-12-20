import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import EmptyState from '../EmptyState.vue';

describe('EmptyState tone contract', () => {
  it('defaults to danger alert semantics and exclamation-triangle icon when tone="danger"', () => {
    const wrapper = mount(EmptyState, {
      props: {
        tone: 'danger',
        title: '加载失败',
        description: '请检查网络后重试',
      },
      global: {
        stubs: {
          AppIcon: {
            props: ['name'],
            template: '<i :data-icon="name" />',
          },
        },
      },
    });

    expect(wrapper.attributes('data-tone')).toBe('danger');
    expect(wrapper.attributes('role')).toBe('alert');
    expect(wrapper.get('i').attributes('data-icon')).toBe('exclamation-triangle');
  });

  it('supports neutral/warning/info tones and explicit icons', () => {
    const neutral = mount(EmptyState, {
      props: { title: '空目录' },
      global: {
        stubs: {
          AppIcon: {
            props: ['name'],
            template: '<i :data-icon="name" />',
          },
        },
      },
    });
    expect(neutral.attributes('data-tone')).toBe('neutral');
    expect(neutral.attributes('role')).toBeUndefined();
    expect(neutral.get('i').attributes('data-icon')).toBe('folder');

    const info = mount(EmptyState, {
      props: { tone: 'info', icon: 'key', title: '暂无应用' },
      global: {
        stubs: {
          AppIcon: {
            props: ['name'],
            template: '<i :data-icon="name" />',
          },
        },
      },
    });
    expect(info.attributes('data-tone')).toBe('info');
    expect(info.get('i').attributes('data-icon')).toBe('key');
  });
});
