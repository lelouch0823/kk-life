import { describe, it, expect, vi, afterEach } from 'vitest';
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { resetGallerySharedTransitionState } from '@/composables/useGallerySharedTransition';
import SpaceProductDetail from '../SpaceProductDetail.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (_key, fallback) => fallback || '',
  }),
}));

vi.mock('@/composables/useBatchDownload', () => ({
  useBatchDownload: () => ({
    downloading: ref(false),
    downloadProgress: ref(0),
    downloadAll: vi.fn(),
  }),
}));

describe('SpaceProductDetail lifecycle', () => {
  afterEach(() => {
    resetGallerySharedTransitionState();
    delete document.startViewTransition;
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  const createSpace = ({ name, images, coverFileId = null }) => ({
    id: `space-${name}`,
    name,
    templateData: {
      images,
    },
    files: [],
    coverFileId,
    viewCount: 0,
    downloadCount: 0,
  });

  it('resets media selection state when switching to another product space', async () => {
    const wrapper = mount(SpaceProductDetail, {
      props: {
        space: createSpace({
          name: '旧空间',
          images: ['old-a.jpg', 'old-b.jpg'],
          coverFileId: 'p-img-1',
        }),
      },
      global: {
        stubs: {
          AppImage: true,
          AppIcon: true,
        },
      },
    });

    wrapper.vm.currentIndex = 1;
    wrapper.vm.showPdfPreview = true;

    await wrapper.setProps({
      space: createSpace({
        name: '新空间',
        images: ['new-cover.jpg', 'new-detail.jpg'],
        coverFileId: 'p-img-0',
      }),
    });

    expect(wrapper.vm.currentIndex).toBe(0);
    expect(wrapper.vm.showPdfPreview).toBe(false);
    expect(wrapper.vm.currentFile).toEqual(expect.objectContaining({ url: '/file/new-cover.jpg' }));
  });

  it('preserves already resolved template image urls instead of prefixing /file again', () => {
    const wrapper = mount(SpaceProductDetail, {
      props: {
        space: createSpace({
          name: '已解析图片空间',
          images: ['/file/already-resolved.jpg', 'https://cdn.example.com/variant-main.jpg'],
        }),
      },
      global: {
        stubs: {
          AppImage: true,
          AppIcon: true,
        },
      },
    });

    expect(wrapper.vm.displayFiles).toEqual([
      expect.objectContaining({ url: '/file/already-resolved.jpg' }),
      expect.objectContaining({ url: 'https://cdn.example.com/variant-main.jpg' }),
    ]);
  });

  it('deduplicates template images already merged into space files', () => {
    const wrapper = mount(SpaceProductDetail, {
      props: {
        space: {
          id: 'space-dup',
          name: '去重空间',
          templateData: {
            images: ['variant-main.jpg'],
          },
          files: [
            {
              id: 'file-1',
              url: '/file/variant-main.jpg',
              name: 'variant-main.jpg',
              mimeType: 'image/jpeg',
              size: 0,
            },
          ],
          coverFileId: null,
          viewCount: 0,
          downloadCount: 0,
        },
      },
      global: {
        stubs: {
          AppImage: true,
          AppIcon: true,
        },
      },
    });

    expect(wrapper.vm.displayFiles).toHaveLength(1);
    expect(wrapper.vm.displayFiles[0]).toEqual(
      expect.objectContaining({ url: '/file/variant-main.jpg' })
    );
  });

  it('renders without undefined desktop state warnings', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    mount(SpaceProductDetail, {
      props: {
        space: createSpace({
          name: '警告空间',
          images: ['warn-check.jpg'],
        }),
      },
      global: {
        stubs: {
          AppImage: true,
          AppIcon: true,
        },
      },
    });

    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('opens fullscreen gallery mode for image files, skips non-images, and syncs currentIndex back', async () => {
    const wrapper = mount(SpaceProductDetail, {
      attachTo: document.body,
      props: {
        space: {
          id: 'space-mixed-gallery',
          name: '混合媒体商品空间',
          templateData: {
            images: [],
          },
          files: [
            {
              id: 'img-1',
              url: '/file/hero-1.jpg',
              name: 'hero-1.jpg',
              mimeType: 'image/jpeg',
              size: 1024,
            },
            {
              id: 'pdf-1',
              url: '/file/spec-sheet.pdf',
              name: 'spec-sheet.pdf',
              mimeType: 'application/pdf',
              size: 2048,
            },
            {
              id: 'img-2',
              url: '/file/detail-2.jpg',
              name: 'detail-2.jpg',
              mimeType: 'image/jpeg',
              size: 1024,
            },
          ],
          coverFileId: null,
          viewCount: 0,
          downloadCount: 0,
        },
      },
      global: {
        stubs: {
          AppImage: true,
          AppIcon: true,
        },
      },
    });
    const body = new DOMWrapper(document.body);

    // 点击主图进入全屏画廊模式，仅包含 2 张图片（跳过中间的 PDF）
    await wrapper.get('[data-testid="space-product-image-trigger"]').trigger('click');
    const dialog = body.get('[role="dialog"]');
    expect(dialog.text()).toContain('1 / 2');

    // 在底部画廊缩略图胶片条中点击第 2 张图片，应将 SpaceProductDetail 的 currentIndex 精准同步到原始索引 2
    const filmstripBtns = dialog.findAll('nav button');
    expect(filmstripBtns).toHaveLength(2);
    await filmstripBtns[1].trigger('click');
    expect(wrapper.vm.currentIndex).toBe(2);
    expect(dialog.text()).toContain('2 / 2');

    // 切换商品空间时自动关闭画廊模式
    await wrapper.setProps({
      space: createSpace({
        name: '切换后的新空间',
        images: ['next-space.jpg'],
      }),
    });
    expect(body.find('[role="dialog"]').exists()).toBe(false);

    wrapper.unmount();
  });

  it('triggers shared-element view transition when opening and closing space product gallery', async () => {
    const calls = [];
    document.startViewTransition = vi.fn((optionsOrCb) => {
      const update = typeof optionsOrCb === 'function' ? optionsOrCb : optionsOrCb.update;
      const types = typeof optionsOrCb === 'function' ? [] : optionsOrCb.types || [];
      calls.push({
        types,
        attr: document.documentElement.getAttribute('data-gallery-transition'),
      });
      const updateDone = Promise.resolve(update());
      return { updateCallbackDone: updateDone, finished: updateDone };
    });

    const wrapper = mount(SpaceProductDetail, {
      attachTo: document.body,
      props: {
        space: createSpace({
          name: '共享转场空间',
          images: ['space-a.jpg', 'space-b.jpg'],
        }),
      },
      global: {
        stubs: {
          AppIcon: true,
        },
      },
    });
    const body = new DOMWrapper(document.body);

    await wrapper.get('[data-testid="space-product-image-trigger"]').trigger('click');
    await flushPromises();

    expect(calls[0]).toEqual({ types: ['gallery-open'], attr: 'open' });
    expect(body.find('[role="dialog"]').exists()).toBe(true);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();

    expect(calls.some((c) => c.types.includes('gallery-close'))).toBe(true);
    expect(body.find('[role="dialog"]').exists()).toBe(false);
    expect(document.documentElement.getAttribute('data-gallery-transition')).toBeNull();

    wrapper.unmount();
  });
});
