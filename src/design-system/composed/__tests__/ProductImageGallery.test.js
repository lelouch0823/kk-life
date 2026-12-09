import { afterEach, describe, expect, it, vi } from 'vitest';
import { DOMWrapper, mount } from '@vue/test-utils';
import ProductImageGallery from '../ProductImageGallery.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (key, fallbackOrParams) => {
      if (typeof fallbackOrParams === 'string') return fallbackOrParams;
      if (fallbackOrParams && typeof fallbackOrParams === 'object') {
        return `${key}:${JSON.stringify(fallbackOrParams)}`;
      }
      return key;
    },
  }),
}));

describe('ProductImageGallery', () => {
  const mountedWrappers = [];
  const sampleImages = [
    '/file/coat-front',
    '/file/coat-side',
    { id: 'img-detail', url: '/file/coat-detail', caption: '手工双面细节' },
  ];

  const mountGallery = (props) => {
    const wrapper = mount(ProductImageGallery, {
      attachTo: document.body,
      props,
    });
    mountedWrappers.push(wrapper);
    return wrapper;
  };

  afterEach(() => {
    while (mountedWrappers.length > 0) {
      mountedWrappers.pop().unmount();
    }
    document.body.innerHTML = '';
  });

  it('normalizes mixed string/object images, opens fullscreen gallery mode on click, and syncs active index bidirectionally', async () => {
    const wrapper = mountGallery({
      images: sampleImages,
      title: '高定羊绒大衣',
      modelValue: 0,
    });
    const body = new DOMWrapper(document.body);

    // 初始主图 LCP 优先级正确，非首图懒加载低优先级
    const slideImgs = wrapper.findAll('[data-testid="gallery-slide-trigger"] img');
    expect(slideImgs).toHaveLength(3);
    expect(slideImgs[0].attributes('fetchpriority')).toBe('high');
    expect(slideImgs[0].attributes('loading')).toBeUndefined();
    expect(slideImgs[1].attributes('fetchpriority')).toBe('low');
    expect(slideImgs[1].attributes('loading')).toBe('lazy');

    // 点击第 2 张缩略图切换主图
    const thumbBtns = wrapper.findAll('[data-testid="gallery-thumbnail-btn"]');
    expect(thumbBtns).toHaveLength(3);
    await thumbBtns[1].trigger('click');
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([1]);
    expect(wrapper.get('[data-testid="gallery-counter"]').text()).toBe('2 / 3');

    // 点击当前主图进入全屏画廊模式（真实 Teleport 至 document.body）
    await wrapper.findAll('[data-testid="gallery-slide-trigger"]')[1].trigger('click');
    expect(wrapper.emitted('open-gallery')).toHaveLength(1);
    expect(wrapper.emitted('open-gallery')[0][0]).toEqual(
      expect.objectContaining({
        index: 1,
        item: expect.objectContaining({ url: '/file/coat-side', type: 'image' }),
      })
    );

    // Lightbox 弹出并渲染画廊模式缩略图胶片条（即使 URL 无扩展名也因 type='image' 正常渲染 <img>）
    const dialog = body.get('[role="dialog"]');
    expect(dialog.find('img[src="/file/coat-side"]').exists()).toBe(true);
    expect(dialog.text()).toContain('2 / 3');

    // 在画廊模式下点击底部第 3 张缩略图跳转，并同步主图索引与标题
    const filmstripButtons = dialog.findAll('nav button');
    expect(filmstripButtons).toHaveLength(3);
    await filmstripButtons[2].trigger('click');
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([2]);
    expect(dialog.text()).toContain('3 / 3');
    expect(dialog.text()).toContain('手工双面细节');

    // 在画廊模式下双击放大并可通过“重置视图”恢复 100%
    const stageImg = dialog.get('img[src="/file/coat-detail"]');
    await stageImg.trigger('dblclick');
    expect(stageImg.attributes('style')).toContain('scale(2)');
    await dialog.get('button[aria-label="重置视图"]').trigger('click');
    expect(stageImg.attributes('style')).toContain('scale(1)');

    // 点击上一张按钮后主图同步回第 2 张
    await dialog.get('button[aria-label="gallery.prev"]').trigger('click');
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([1]);
    expect(dialog.text()).toContain('2 / 3');

    // 关闭画廊模式后主图停留在第 2 张
    await dialog.get('button[aria-label="gallery.close"]').trigger('click');
    expect(wrapper.emitted('close-gallery')?.[0]).toEqual([{ index: 1 }]);
    expect(body.find('[role="dialog"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="gallery-counter"]').text()).toBe('2 / 3');
  });

  it('opens gallery mode via expand button and closes on Escape key', async () => {
    const wrapper = mountGallery({
      images: sampleImages,
      title: '高定羊绒大衣',
      allowDownload: false,
    });
    const body = new DOMWrapper(document.body);

    await wrapper.get('[data-testid="gallery-expand-btn"]').trigger('click');
    const dialog = body.get('[role="dialog"]');
    expect(dialog.find('a[download]').exists()).toBe(false);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted('close-gallery')?.[0]).toEqual([{ index: 0 }]);
    expect(body.find('[role="dialog"]').exists()).toBe(false);
  });

  it('supports keyboard activation (Enter) to open gallery mode and renders no buttons when empty', async () => {
    const body = new DOMWrapper(document.body);
    const emptyWrapper = mountGallery({
      images: [],
      emptyText: '暂无图片',
    });
    expect(emptyWrapper.text()).toContain('暂无图片');
    expect(emptyWrapper.findAll('button')).toHaveLength(0);

    const singleWrapper = mountGallery({
      images: ['/file/only-one'],
      title: '单图商品',
    });
    await singleWrapper.get('[data-testid="gallery-slide-trigger"]').trigger('keydown.enter');
    expect(body.find('[role="dialog"]').exists()).toBe(true);
  });
});
