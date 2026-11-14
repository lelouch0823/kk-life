import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import SpaceCollection from '../SpaceCollection.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key) => key }),
}));

// 空间卡片内部链接已改用 RouterLink（SPA 导航不再整页刷新），
// 挂载时需要真实 router 提供 resolve；测试断言 to 属性而非 href
const mountWithRouter = (component, options) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div/>' } }],
  });
  return mount(component, {
    ...options,
    global: {
      ...(options?.global || {}),
      plugins: [...(options?.global?.plugins || []), router],
    },
  });
};

describe('SpaceCollection contract', () => {
  it('supports authenticated sales subspace links and coverUrl fallback', () => {
    const wrapper = mountWithRouter(SpaceCollection, {
      props: {
        space: {
          id: 'space-parent-1',
          name: '合集空间',
          description: '',
          subspaces: [
            {
              id: 'sub-1',
              name: '子空间 1',
              fileCount: 3,
              coverUrl: '/file/sub-1.jpg',
            },
          ],
        },
        getSubspaceHref: (subspace) => `/sales/token-1/spaces/${subspace.id}`,
      },
      global: {
        stubs: {
          AppImage: {
            props: ['src'],
            template: '<img data-testid="sub-cover" :src="src" />',
          },
          AppIcon: true,
        },
      },
    });

    // RouterLink 内部仍渲染 <a href>；只要不是原生整页跳转即可（mounted 于
    // 真实 router，点击走 SPA 导航）
    expect(wrapper.get('a').attributes('href')).toBe('/sales/token-1/spaces/sub-1');
    expect(wrapper.get('[data-testid="sub-cover"]').attributes('src')).toBe('/file/sub-1.jpg');
  });

  it('falls back to public shareUrl when subspace shareToken is absent', () => {
    const wrapper = mountWithRouter(SpaceCollection, {
      props: {
        space: {
          id: 'space-parent-2',
          name: '公开合集空间',
          description: '',
          subspaces: [
            {
              id: 'sub-2',
              name: '公开子空间',
              fileCount: 2,
              shareUrl: '/space/public-sub-2',
              coverImage: '/file/sub-2.jpg',
            },
          ],
        },
      },
      global: {
        stubs: {
          AppImage: {
            props: ['src'],
            template: '<img data-testid="public-sub-cover" :src="src" />',
          },
          AppIcon: true,
        },
      },
    });

    expect(wrapper.get('a').attributes('href')).toBe('/space/public-sub-2');
    expect(wrapper.get('[data-testid="public-sub-cover"]').attributes('src')).toBe(
      '/file/sub-2.jpg'
    );
  });
});
