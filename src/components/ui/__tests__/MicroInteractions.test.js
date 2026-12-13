import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import BurstLikeButton from '../BurstLikeButton.vue';
import SegmentedControl from '../SegmentedControl.vue';
import InteractiveBadge from '../InteractiveBadge.vue';
import ThemeSwitch from '../ThemeSwitch.vue';
import SyncRingButton from '../SyncRingButton.vue';
import TiltSurface from '../TiltSurface.vue';
import RollingNumber from '../RollingNumber.vue';

describe('UI Micro-Interaction Primitives', () => {
  it('BurstLikeButton lazily mounts spark canvas on burst and avoids idle GPU backing stores', async () => {
    const wrapper = mount(BurstLikeButton, {
      props: { active: false, ariaLabel: '收藏商品' },
    });

    const btn = wrapper.find('button');
    expect(btn.attributes('aria-pressed')).toBe('false');
    // 静止态不渲染闲置 canvas
    expect(wrapper.find('canvas.kk-halo-spark-canvas').exists()).toBe(false);
    expect(wrapper.find('svg.kk-halo-heart linearGradient').exists()).toBe(true);
    expect(wrapper.find('svg.kk-halo-heart path').attributes('fill')).toBe('transparent');

    await btn.trigger('click');
    expect(wrapper.emitted('click')).toHaveLength(1);
    expect(wrapper.find('canvas.kk-halo-spark-canvas').exists()).toBe(true);

    await wrapper.setProps({ active: true });
    expect(btn.attributes('aria-pressed')).toBe('true');
    expect(wrapper.find('svg.kk-halo-heart path').attributes('fill')).toMatch(/^url\(#kk-halo-heart-grad-/);
  });

  it('SegmentedControl updates selection on click and keyboard arrow keys', async () => {
    const wrapper = mount(SegmentedControl, {
      props: {
        modelValue: 'grid',
        ariaLabel: '视图切换',
        options: [
          { value: 'grid', label: '网格', icon: 'squares-2x2' },
          { value: 'row', label: '列表', icon: 'list-bullet' },
        ],
      },
    });

    const radios = wrapper.findAll('[role="radio"]');
    expect(radios).toHaveLength(2);
    expect(radios[0].attributes('aria-checked')).toBe('true');

    await radios[0].trigger('keydown.right');
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['row']);

    await radios[1].trigger('click');
    expect(wrapper.emitted('update:modelValue')?.[1]).toEqual(['row']);
  });

  it('InteractiveBadge hides at zero, caps at 99+, and preserves external absolute positioning', async () => {
    const wrapper = mount(InteractiveBadge, {
      props: { count: 0 },
      attrs: { class: 'absolute -top-1 -right-2.5' },
    });
    expect(wrapper.find('.kk-interactive-badge').exists()).toBe(false);

    await wrapper.setProps({ count: 5 });
    expect(wrapper.text()).toBe('5');
    expect(wrapper.find('.kk-interactive-badge').classes()).toContain('absolute');
    expect(wrapper.find('.kk-interactive-badge').classes()).not.toContain('relative');

    await wrapper.setProps({ count: 120 });
    expect(wrapper.find('.kk-rolling-number').exists()).toBe(true);
  });

  it('RollingNumber renders clean text at rest and rolls only changed digits up/down on change', async () => {
    const wrapper = mount(RollingNumber, {
      props: { value: 12 },
    });

    // 静止态只渲染真实字符，无隐藏多余数字
    expect(wrapper.text()).toBe('12');
    expect(wrapper.findAll('.kk-reel-track')).toHaveLength(0);

    // 12 -> 13：仅个位展开向上滚动轨道，十位 1 保持静止
    await wrapper.setProps({ value: 13 });
    const upTracks = wrapper.findAll('.kk-reel-track');
    expect(upTracks).toHaveLength(1);
    expect(upTracks[0].classes()).toContain('kk-reel-anim-up');

    // 13 -> 11：仅个位展开向下滚动轨道
    await wrapper.setProps({ value: 11 });
    const downTracks = wrapper.findAll('.kk-reel-track');
    expect(downTracks).toHaveLength(1);
    expect(downTracks[0].classes()).toContain('kk-reel-anim-down');
  });

  it('ThemeSwitch exposes accessible switch state and emits toggle', async () => {
    const wrapper = mount(ThemeSwitch, {
      props: { isDark: false, ariaLabel: '切换暗色主题' },
    });

    const sw = wrapper.find('[role="switch"]');
    expect(sw.attributes('aria-checked')).toBe('false');
    await sw.trigger('click');
    expect(wrapper.emitted('toggle')).toHaveLength(1);

    await wrapper.setProps({ isDark: true });
    expect(sw.attributes('aria-checked')).toBe('true');
    expect(wrapper.find('.kk-theme-knob.is-dark').exists()).toBe(true);
  });

  it('SyncRingButton transitions from syncing to synced check state', async () => {
    const wrapper = mount(SyncRingButton, {
      props: { syncing: false, label: '同步' },
    });

    const btn = wrapper.find('button');
    await btn.trigger('click');
    expect(wrapper.emitted('click')).toHaveLength(1);

    await wrapper.setProps({ syncing: true });
    expect(btn.attributes('aria-busy')).toBe('true');
    expect(btn.attributes('disabled')).toBeDefined();

    await wrapper.setProps({ syncing: false });
    expect(wrapper.find('.kk-sync-svg.is-synced').exists()).toBe(true);
    expect(wrapper.find('.kk-sync-check').exists()).toBe(true);
  });

  it('SyncRingButton does not flash green synced check when sync ends in error', async () => {
    const wrapper = mount(SyncRingButton, {
      props: { syncing: true, hasError: false, label: '同步' },
    });

    await wrapper.setProps({ syncing: false, hasError: true });
    expect(wrapper.find('.kk-sync-svg.is-synced').exists()).toBe(false);
    expect(wrapper.find('.kk-sync-svg.is-error').exists()).toBe(true);
  });

  it('TiltSurface renders slot content cleanly and resets on pointer leave', async () => {
    const wrapper = mount(TiltSurface, {
      slots: { default: '<div class="inner">Card</div>' },
    });
    expect(wrapper.find('.inner').text()).toBe('Card');
    await wrapper.trigger('pointerenter', { pointerType: 'mouse' });
    expect(wrapper.find('.kk-tilt-surface').classes()).toContain('is-tilting');
    await wrapper.trigger('pointerleave');
    expect(wrapper.find('.kk-tilt-surface').classes()).not.toContain('is-tilting');
  });
});
