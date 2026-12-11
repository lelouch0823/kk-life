import { afterEach, describe, expect, it, vi } from 'vitest';
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils';
import {
  GALLERY_SHARED_TRANSITION_NAME,
  resetGallerySharedTransitionState,
} from '@/composables/useGallerySharedTransition';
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
    resetGallerySharedTransitionState();
    delete document.startViewTransition;
    vi.restoreAllMocks();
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
    // 单图隐藏无意义的 1 / 1 页码胶囊
    expect(singleWrapper.find('[data-testid="gallery-counter"]').exists()).toBe(false);
    await singleWrapper.get('[data-testid="gallery-slide-trigger"]').trigger('keydown.enter');
    expect(body.find('[role="dialog"]').exists()).toBe(true);
  });

  it('runs bidirectional shared-element view transitions with strictly unique view-transition-name per snapshot', async () => {
    const snapshots = [];
    const finishedResolvers = [];
    const updateDonePromises = [];

    const startViewTransitionSpy = vi.fn((optionsOrCb) => {
      const update = typeof optionsOrCb === 'function' ? optionsOrCb : optionsOrCb.update;
      const types = typeof optionsOrCb === 'function' ? [] : optionsOrCb.types || [];

      const captureNamedElements = () =>
        Array.from(document.querySelectorAll('img')).filter(
          (el) => el.style.viewTransitionName === GALLERY_SHARED_TRANSITION_NAME
        );

      const beforeNamed = captureNamedElements();
      const beforeAttr = document.documentElement.getAttribute('data-gallery-transition');

      let resolveFinished;
      const finished = new Promise((resolve) => {
        resolveFinished = resolve;
      });
      finishedResolvers.push(resolveFinished);

      const updateDone = Promise.resolve(update()).then(() => {
        snapshots.push({
          types,
          beforeAttr,
          beforeCount: beforeNamed.length,
          beforeSrc: beforeNamed[0]?.getAttribute('src') || null,
          beforeIsLightbox: beforeNamed[0]?.hasAttribute('data-gallery-lightbox-img') || false,
          afterNamed: captureNamedElements().map((el) => ({
            src: el.getAttribute('src'),
            isLightbox: el.hasAttribute('data-gallery-lightbox-img'),
          })),
        });
      });
      updateDonePromises.push(updateDone);

      return { updateCallbackDone: updateDone, finished };
    });

    document.startViewTransition = startViewTransitionSpy;

    const wrapper = mountGallery({
      images: sampleImages,
      title: '高定羊绒大衣',
      modelValue: 0,
    });
    const body = new DOMWrapper(document.body);

    // 1. 点击第 1 张主图进入画廊模式
    const openPromise = wrapper.vm.openGallery(0);
    await flushPromises();
    await updateDonePromises.shift();

    expect(startViewTransitionSpy).toHaveBeenCalledTimes(1);
    expect(snapshots[0]).toEqual({
      types: ['gallery-open'],
      beforeAttr: 'open',
      beforeCount: 1,
      beforeSrc: '/file/coat-front',
      beforeIsLightbox: false,
      afterNamed: [{ src: '/file/coat-front', isLightbox: true }],
    });

    // 完成开启转场后清理全部临时 view-transition-name 与 html 属性
    finishedResolvers.shift()();
    await openPromise;
    await flushPromises();

    const namedAfterOpen = Array.from(document.querySelectorAll('img')).filter(
      (el) => el.style.viewTransitionName === GALLERY_SHARED_TRANSITION_NAME
    );
    expect(namedAfterOpen).toHaveLength(0);
    expect(document.documentElement.getAttribute('data-gallery-transition')).toBeNull();
    expect(body.find('[role="dialog"]').exists()).toBe(true);

    // 2. 在画廊内切换到第 3 张图，再关闭画廊：关闭动画应精准退回第 3 张源图
    const dialog = body.get('[role="dialog"]');
    const filmstripButtons = dialog.findAll('nav button');
    await filmstripButtons[2].trigger('click');

    const closePromise = wrapper.vm.closeGallery();
    await flushPromises();
    await updateDonePromises.shift();

    expect(startViewTransitionSpy).toHaveBeenCalledTimes(2);
    expect(snapshots[1]).toEqual({
      types: ['gallery-close'],
      beforeAttr: 'close',
      beforeCount: 1,
      beforeSrc: '/file/coat-detail',
      beforeIsLightbox: true,
      afterNamed: [{ src: '/file/coat-detail', isLightbox: false }],
    });

    finishedResolvers.shift()();
    await closePromise;
    await flushPromises();

    const namedAfterClose = Array.from(document.querySelectorAll('img')).filter(
      (el) => el.style.viewTransitionName === GALLERY_SHARED_TRANSITION_NAME
    );
    expect(namedAfterClose).toHaveLength(0);
    expect(document.documentElement.getAttribute('data-gallery-transition')).toBeNull();
    expect(body.find('[role="dialog"]').exists()).toBe(false);
  });

  it('skips native view transition when prefers-reduced-motion is enabled', async () => {
    const startViewTransitionSpy = vi.fn();
    document.startViewTransition = startViewTransitionSpy;
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    const wrapper = mountGallery({
      images: sampleImages,
      title: '无动效测试商品',
    });
    const body = new DOMWrapper(document.body);

    await wrapper.findAll('[data-testid="gallery-slide-trigger"]')[0].trigger('click');
    expect(startViewTransitionSpy).not.toHaveBeenCalled();
    expect(body.find('[role="dialog"]').exists()).toBe(true);
  });

  it('supports keyboard ArrowRight/ArrowLeft slide switching and image load retry on error', async () => {
    const wrapper = mountGallery({
      images: sampleImages,
      title: '羊绒围巾',
      modelValue: 0,
    });

    const section = wrapper.get('[data-testid="product-image-gallery"]');
    await section.trigger('keydown', { key: 'ArrowRight' });
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([1]);
    expect(wrapper.get('[data-testid="gallery-counter"]').text()).toBe('2 / 3');

    await section.trigger('keydown', { key: 'ArrowLeft' });
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([0]);

    // 首图加载失败时展示错误占位与重试按钮，点击重试后恢复 <img>
    const firstImg = wrapper.findAll('[data-testid="gallery-slide-trigger"] img')[0];
    await firstImg.trigger('error');
    expect(wrapper.find('[data-testid="gallery-slide-error"]').exists()).toBe(true);
    await wrapper.get('[data-testid="gallery-slide-error"] button').trigger('click');
    expect(wrapper.find('[data-testid="gallery-slide-error"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-testid="gallery-slide-trigger"] img')).toHaveLength(3);
  });

  it('deduplicates touch double-tap vs synthetic dblclick, handles pinch zoom, wheel deltaX, swipe-down dismiss, and skips VT close when zoomed', async () => {
    const startViewTransitionSpy = vi.fn((opts) => {
      const update = typeof opts === 'function' ? opts : opts.update;
      const done = Promise.resolve(update());
      return { updateCallbackDone: done, finished: done };
    });
    document.startViewTransition = startViewTransitionSpy;

    const wrapper = mountGallery({
      images: sampleImages,
      title: '双面羊绒大衣',
      modelValue: 0,
    });
    const body = new DOMWrapper(document.body);

    await wrapper.vm.openGallery(0);
    await flushPromises();
    expect(startViewTransitionSpy).toHaveBeenCalledTimes(1);

    const dialog = body.get('[role="dialog"]');
    const stageImg = dialog.get('[data-gallery-lightbox-img="true"]');

    // 1. 触控双击放大后，紧随的合成 dblclick 应被抑制（停留在 scale(2) 而不弹回 scale(1)）
    const tapStart = { touches: [{ clientX: 180, clientY: 320 }] };
    const tapEnd = { changedTouches: [{ clientX: 180, clientY: 320 }] };
    await stageImg.trigger('touchstart', tapStart);
    await stageImg.trigger('touchend', tapEnd);
    await stageImg.trigger('touchstart', tapStart);
    await stageImg.trigger('touchend', tapEnd);
    expect(stageImg.attributes('style')).toContain('scale(2)');

    await stageImg.trigger('dblclick');
    expect(stageImg.attributes('style')).toContain('scale(2)');

    // 2. 放大状态下滚轮不误触发下一张切图
    await dialog.trigger('wheel', { deltaY: 120, deltaX: 0 });
    expect(dialog.text()).toContain('1 / 3');

    // 3. 处于放大状态关闭灯箱时跳过共享元素转场，避免带 transform 硬缩回跳裁
    await dialog.get('button[aria-label="gallery.close"]').trigger('click');
    await flushPromises();
    expect(startViewTransitionSpy).toHaveBeenCalledTimes(1);
    expect(body.find('[role="dialog"]').exists()).toBe(false);

    // 4. 再次打开：未放大态水平滚轮 deltaX 切图 + 双指捏合缩放 + 重置后跟手下滑关闭
    await wrapper.vm.openGallery(0);
    await flushPromises();
    const dialog2 = body.get('[role="dialog"]');

    await dialog2.trigger('wheel', { deltaX: 80, deltaY: 0 });
    await flushPromises();
    expect(dialog2.text()).toContain('2 / 3');

    // 双指捏合放大（距离翻倍 -> scale 约 2）
    await dialog2.trigger('touchstart', {
      touches: [
        { clientX: 100, clientY: 200 },
        { clientX: 200, clientY: 200 },
      ],
    });
    await dialog2.trigger('touchmove', {
      touches: [
        { clientX: 50, clientY: 200 },
        { clientX: 250, clientY: 200 },
      ],
    });
    await dialog2.trigger('touchend', { touches: [], changedTouches: [] });
    expect(dialog2.get('[data-gallery-lightbox-img="true"]').attributes('style')).toContain('scale(2)');

    // 复位后下滑 > 90px 关闭灯箱
    await dialog2.get('button[aria-label="重置视图"]').trigger('click');
    await dialog2.trigger('touchstart', { touches: [{ clientX: 180, clientY: 200 }] });
    await dialog2.trigger('touchmove', { touches: [{ clientX: 182, clientY: 330 }] });
    await dialog2.trigger('touchend', { changedTouches: [{ clientX: 182, clientY: 330 }] });
    await flushPromises();
    expect(body.find('[role="dialog"]').exists()).toBe(false);
    expect(body.find('[data-gallery-lightbox-img="true"]').exists()).toBe(false);
  });
});
