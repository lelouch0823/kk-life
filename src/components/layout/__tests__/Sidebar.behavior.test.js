import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick, reactive, ref } from 'vue';
import Sidebar from '../Sidebar.vue';

const mockRoute = reactive({ path: '/admin/orders' });
const mockRouterPush = vi.fn();
const mockRouterReplace = vi.fn();
const mockIsDesktop = ref(true);
const mockHasOpenModals = ref(false);
const storageMap = new Map();

vi.mock('vue-router', () => ({
  useRoute: () => mockRoute,
  useRouter: () => ({
    push: mockRouterPush,
    replace: mockRouterReplace,
  }),
}));

vi.mock('@vueuse/core', () => ({
  useMediaQuery: () => mockIsDesktop,
}));

vi.mock('@/utils/storage', () => ({
  getItem: vi.fn((key) => (storageMap.has(key) ? storageMap.get(key) : null)),
  setItem: vi.fn((key, val) => storageMap.set(key, String(val))),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({
    logout: vi.fn().mockResolvedValue({ ok: true }),
    currentUser: ref({ id: 'u1', name: 'Admin', role: 'admin', isOwner: true }),
    canAccessSales: ref(true),
  }),
}));

vi.mock('@/composables/useAccessControl', () => ({
  useAccessControl: () => ({
    hasPermission: () => true,
    loadPermissions: vi.fn().mockResolvedValue(undefined),
    permissionsLoaded: ref(true),
    permissionsLoading: ref(false),
    permissionStatus: ref('ready'),
    clearPermissions: vi.fn(),
  }),
}));

vi.mock('@/composables/useModalStack', () => ({
  useModalStack: () => ({
    generateModalId: () => 'sidebar-drawer-test',
    registerLayer: vi.fn(),
    unregister: vi.fn(),
    getZIndex: () => 50,
    isTopLayer: () => true,
    hasOpenModals: mockHasOpenModals,
  }),
}));

vi.mock('@/composables/useFocusTrap', () => ({
  useFocusTrap: vi.fn(),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: vi.fn() }),
}));

const mountSidebar = () =>
  mount(Sidebar, {
    attachTo: document.body,
    global: {
      stubs: {
        RouterLink: {
          props: ['to'],
          template: '<a :href="to"><slot /></a>',
        },
        RecentViews: true,
        AccountSecurityModal: true,
        ConfirmDialog: true,
        BrandLogo: true,
        Teleport: { template: '<div><slot /></div>' },
      },
    },
  });

describe('Sidebar collapse UX and "[" keyboard shortcut', () => {
  beforeEach(() => {
    storageMap.clear();
    mockRoute.path = '/admin/orders';
    mockIsDesktop.value = true;
    mockHasOpenModals.value = false;
    document.body.innerHTML = '';
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('renders grouped navigation sections and keeps every sidebar entry', async () => {
    const wrapper = mountSidebar();
    await nextTick();

    const nav = wrapper.get('nav');
    const text = nav.text();
    for (const heading of ['概览', '订单与客户', '商品与库存', '文件与空间', '组织管理', '系统管理']) {
      expect(text).toContain(heading);
    }
    expect(nav.findAll('ul[aria-label]')).toHaveLength(6);
    // 17 个菜单入口 + 切换至销售工作台 1 个
    expect(nav.findAll('a[href]')).toHaveLength(18);

    wrapper.unmount();
  });

  it('toggles collapse via global "[" shortcut on desktop admin route, persists state, and emits collapse-change', async () => {
    const wrapper = mountSidebar();
    await nextTick();

    const aside = wrapper.get('aside');
    expect(aside.attributes('data-collapsed')).toBe('false');
    expect(wrapper.emitted('collapse-change')?.[0]).toEqual([false]);

    // 按下 "[" 折叠侧栏
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '[', bubbles: true, cancelable: true }));
    await nextTick();

    expect(aside.attributes('data-collapsed')).toBe('true');
    expect(storageMap.get('sidebar-collapsed')).toBe('true');
    expect(wrapper.emitted('collapse-change')?.[1]).toEqual([true]);

    // 再次按下 "[" 展开侧栏
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '[', bubbles: true, cancelable: true }));
    await nextTick();

    expect(aside.attributes('data-collapsed')).toBe('false');
    expect(storageMap.get('sidebar-collapsed')).toBe('false');
    expect(wrapper.emitted('collapse-change')?.[2]).toEqual([false]);

    wrapper.unmount();
  });

  it('ignores "[" shortcut when focus is inside input, textarea, select, or contenteditable', async () => {
    const wrapper = mountSidebar();
    await nextTick();

    const aside = wrapper.get('aside');
    expect(aside.attributes('data-collapsed')).toBe('false');

    const input = document.createElement('input');
    const textarea = document.createElement('textarea');
    const select = document.createElement('select');
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    document.body.append(input, textarea, select, editable);

    for (const el of [input, textarea, select, editable]) {
      el.focus();
      el.dispatchEvent(new KeyboardEvent('keydown', { key: '[', bubbles: true, cancelable: true }));
      await nextTick();
      expect(aside.attributes('data-collapsed')).toBe('false');
    }

    wrapper.unmount();
  });

  it('ignores "[" shortcut outside /admin routes or on mobile viewport', async () => {
    const wrapper = mountSidebar();
    await nextTick();

    const aside = wrapper.get('aside');

    // 非管理端路由（如 /sales）不响应
    mockRoute.path = '/sales';
    await nextTick();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '[', bubbles: true, cancelable: true }));
    await nextTick();
    expect(aside.attributes('data-collapsed')).toBe('false');

    // 移动端视口不响应桌面折叠快捷键
    mockRoute.path = '/admin/dashboard';
    mockIsDesktop.value = false;
    await nextTick();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '[', bubbles: true, cancelable: true }));
    await nextTick();
    expect(aside.attributes('data-collapsed')).toBe('false');

    wrapper.unmount();
  });

  it('exposes collapse button with right Tooltip shortcut hint and tooltips for collapsed menu items', async () => {
    const wrapper = mountSidebar();
    await nextTick();

    const toggleBtn = wrapper.get('[data-testid="sidebar-collapse-toggle"]');
    expect(toggleBtn.attributes('aria-keyshortcuts')).toBe('[');

    // 点击折叠按钮并悬停触发右侧 Tooltip，确认展示 [ 快捷键提示
    await toggleBtn.trigger('click');
    await nextTick();
    expect(wrapper.get('aside').attributes('data-collapsed')).toBe('true');

    const tooltips = wrapper.findAllComponents({ name: 'Tooltip' });
    const collapseTooltip = tooltips.find((item) => item.props('shortcut') === '[');
    expect(collapseTooltip).toBeTruthy();
    expect(collapseTooltip.props('position')).toBe('right');
    expect(collapseTooltip.props('content')).toBeTruthy();

    // 折叠态下所有导航项均配置右侧非空 Tooltip 文案
    const rightTooltips = tooltips.filter(
      (item) => item.props('position') === 'right' && Boolean(item.props('content'))
    );
    expect(rightTooltips.length).toBeGreaterThanOrEqual(4);

    wrapper.unmount();
  });

  it('blocks "[" shortcut while any modal dialog is open and hydrates saved collapse state synchronously', async () => {
    storageMap.set('sidebar-collapsed', 'true');
    const wrapper = mountSidebar();

    // 首帧即同步匹配本地缓存的折叠态，杜绝 240px -> 72px 刷新跳变
    const aside = wrapper.get('aside');
    expect(aside.attributes('data-collapsed')).toBe('true');
    expect(aside.classes()).toContain('lg:min-h-0');
    expect(aside.classes()).toContain('lg:overflow-hidden');

    // 1. useModalStack 有活跃弹窗时阻断 "["
    mockHasOpenModals.value = true;
    await nextTick();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '[', bubbles: true, cancelable: true }));
    await nextTick();
    expect(aside.attributes('data-collapsed')).toBe('true');

    // 2. 非栈管独立模态弹窗（[role="dialog"][aria-modal="true"]）打开时同样阻断 "["
    mockHasOpenModals.value = false;
    const modalEl = document.createElement('div');
    modalEl.setAttribute('role', 'dialog');
    modalEl.setAttribute('aria-modal', 'true');
    document.body.appendChild(modalEl);
    await nextTick();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '[', bubbles: true, cancelable: true }));
    await nextTick();
    expect(aside.attributes('data-collapsed')).toBe('true');

    // 弹窗关闭后恢复 "[" 快捷键响应
    modalEl.remove();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '[', bubbles: true, cancelable: true }));
    await nextTick();
    expect(aside.attributes('data-collapsed')).toBe('false');

    wrapper.unmount();
  });
});
