import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import AppLoadingStage from '../AppLoadingStage.vue';
import DownloadProgressPanel from '../DownloadProgressPanel.vue';
import SalesStickyHeader from '@/design-system/composed/sales/SalesStickyHeader.vue';
import {
  clearDownloadTasks,
  completeDownloadTask,
  startDownloadTask,
} from '@/composables/useDownloadProgress';

const mockRoute = { path: '/sales' };

vi.mock('vue-router', () => ({
  useRoute: () => mockRoute,
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (_key, fallback) => (typeof fallback === 'string' ? fallback : _key),
  }),
}));

vi.mock('@/composables/useUploadQueue', () => ({
  useUploadQueue: () => ({
    hasItems: { value: false },
  }),
}));

describe('Loading & Download Motion Components', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearDownloadTasks();
    mockRoute.path = '/sales';
  });

  afterEach(() => {
    clearDownloadTasks();
    vi.useRealTimers();
  });

  it('renders editorial lookbook stage for sales and studio matrix stage for admin', () => {
    const editorial = mount(AppLoadingStage, { props: { variant: 'editorial' } });
    expect(editorial.get('[data-testid="app-loading-stage"]').attributes('data-variant')).toBe(
      'editorial'
    );
    expect(editorial.find('.sales-atelier-frame').exists()).toBe(true);
    expect(editorial.text()).toContain('B1OCK INDEX');

    const studio = mount(AppLoadingStage, { props: { variant: 'studio', compact: true } });
    expect(studio.find('.kk-studio-matrix').exists()).toBe(true);
    expect(studio.text()).not.toContain('B1OCK INDEX');
  });

  it('renders native progress ring card in DownloadProgressPanel and dismisses on click', async () => {
    const taskId = startDownloadTask({
      kind: 'zip',
      title: '正在打包图鉴素材',
      subtitle: '4 / 12 · B1OCK-004.jpg',
      progress: 33,
      stage: 'fetching',
    });

    const wrapper = mount(DownloadProgressPanel, {
      global: {
        stubs: {
          Teleport: true,
          AppIcon: true,
        },
      },
    });

    expect(wrapper.find('[data-testid="download-progress-panel"]').exists()).toBe(true);
    const progressEl = wrapper.get('progress.kk-progress-ring');
    expect(progressEl.attributes('value')).toBe('33');
    expect(wrapper.text()).toContain('33%');
    expect(wrapper.text()).toContain('4 / 12 · B1OCK-004.jpg');

    completeDownloadTask(taskId, { title: '素材包已开始保存' }, 0);
    await nextTick();
    expect(wrapper.get('progress.kk-progress-ring').classes()).toContain('is-done');
    expect(wrapper.text()).toContain('100%');

    await wrapper.get('button').trigger('click');
    await nextTick();
    expect(wrapper.find('[data-testid="download-progress-panel"]').exists()).toBe(false);
  });

  it('delays slow loading pill in SalesStickyHeader to avoid flashes on fast responses', async () => {
    const wrapper = mount(SalesStickyHeader, {
      props: { loading: true },
    });

    expect(wrapper.find('.sales-refetch-track').exists()).toBe(true);
    expect(wrapper.find('[data-testid="sales-header-loading-pill"]').exists()).toBe(false);

    vi.advanceTimersByTime(260);
    await nextTick();
    expect(wrapper.find('[data-testid="sales-header-loading-pill"]').exists()).toBe(true);

    await wrapper.setProps({ loading: false });
    await nextTick();
    expect(wrapper.find('[data-testid="sales-header-loading-pill"]').exists()).toBe(false);
  });
});
