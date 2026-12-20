import { describe, expect, it, vi } from 'vitest';
import { KeepAlive, defineComponent, h, nextTick, reactive, ref } from 'vue';
import type { RouteLocationRaw } from 'vue-router';
import { mount } from '@vue/test-utils';
import { useKeepAliveRouteQuery } from '../useRouteQueryScope';

function applyMockReplace(
  route: { query: Record<string, string | undefined> },
  to: RouteLocationRaw
): void {
  if (typeof to === 'object' && to && 'query' in to && to.query && typeof to.query === 'object') {
    route.query = { ...(to.query as Record<string, string | undefined>) };
  }
}

describe('useKeepAliveRouteQuery (Keep-Alive & routePath dual-lock)', () => {
  it('ignores cross-route query mutations while deactivated and prevents zombie modals or cross-route URL cleanup', async () => {
    const route = reactive<{ path: string; query: Record<string, string | undefined> }>({
      path: '/admin/orders',
      query: { salesperson: 'sp-1' },
    });
    const routerReplace = vi.fn((to: RouteLocationRaw) => {
      applyMockReplace(route, to);
    });
    const router = { replace: routerReplace };

    const onIdReceived = vi.fn();
    const onSalespersonReceived = vi.fn();
    const showDetailModal = ref(false);
    const activeTab = ref<'orders' | 'products'>('orders');

    const OrdersView = defineComponent({
      name: 'OrdersView',
      setup() {
        const scope = useKeepAliveRouteQuery({
          routePath: '/admin/orders',
          route,
          router,
        });

        scope.watchQueryParam('salesperson', (val) => {
          onSalespersonReceived(val);
        });
        scope.watchQueryParam(
          'id',
          (id) => {
            showDetailModal.value = true;
            onIdReceived(id);
          },
          { immediate: true, ignoreEmpty: true }
        );
        scope.bindModalQueryCleanup(showDetailModal, 'id');

        return () => h('div', { 'data-testid': 'orders-view' }, 'orders');
      },
    });

    const ProductsView = defineComponent({
      name: 'ProductsView',
      setup() {
        return () => h('div', { 'data-testid': 'products-view' }, 'products');
      },
    });

    const Host = defineComponent({
      setup() {
        return () =>
          h(KeepAlive, null, {
            default: () => (activeTab.value === 'orders' ? h(OrdersView) : h(ProductsView)),
          });
      },
    });

    const wrapper = mount(Host);
    await nextTick();

    // 1. 在订单页活跃态接收 ?id=ord-1
    route.query = { salesperson: 'sp-1', id: 'ord-1' };
    await nextTick();
    expect(onIdReceived).toHaveBeenCalledTimes(1);
    expect(onIdReceived).toHaveBeenCalledWith('ord-1');
    expect(showDetailModal.value).toBe(true);

    // 2. 切往商品页深链 /admin/products?id=prod-99（订单页进入 Keep-Alive 失活态）
    route.path = '/admin/products';
    route.query = { id: 'prod-99' };
    activeTab.value = 'products';
    await nextTick();

    // 失活订单视图绝不能响应商品页 ?id=prod-99，也绝不能误清 salesperson 触发后台重拉
    expect(onIdReceived).toHaveBeenCalledTimes(1);
    expect(onSalespersonReceived).not.toHaveBeenCalled();

    // 3. 失活期间即便订单详情弹窗状态被关闭，绝不能跨路由删掉商品页的 ?id=prod-99
    showDetailModal.value = false;
    await nextTick();
    expect(routerReplace).not.toHaveBeenCalled();
    expect(route.query.id).toBe('prod-99');

    // 4. 切回订单页并带上新参数 /admin/orders?id=ord-2（无 salesperson）
    route.path = '/admin/orders';
    route.query = { id: 'ord-2' };
    activeTab.value = 'orders';
    await nextTick();

    expect(onIdReceived).toHaveBeenCalledTimes(2);
    expect(onIdReceived).toHaveBeenLastCalledWith('ord-2');
    expect(onSalespersonReceived).toHaveBeenCalledTimes(1);
    expect(onSalespersonReceived).toHaveBeenLastCalledWith('');

    // 5. 在订单页活跃态关闭详情弹窗 -> 正常清理本页 ?id=
    showDetailModal.value = false;
    await nextTick();
    expect(routerReplace).toHaveBeenCalledWith({ path: '/admin/orders', query: {} });
    expect(route.query.id).toBeUndefined();

    wrapper.unmount();
  });

  it('supports two-way syncQueryRef with whitelist validation gated by active route scope', async () => {
    const route = reactive<{ path: string; query: Record<string, string | undefined> }>({
      path: '/admin/settings',
      query: { tab: 'backup' },
    });
    const routerReplace = vi.fn((to: RouteLocationRaw) => {
      applyMockReplace(route, to);
    });
    const router = { replace: routerReplace };
    const currentTab = ref('general');
    const allowedTabs = new Set(['general', 'backup', 'webhooks']);

    const SettingsView = defineComponent({
      setup() {
        const scope = useKeepAliveRouteQuery({
          routePath: '/admin/settings',
          route,
          router,
        });
        scope.syncQueryRef('tab', currentTab, {
          validate: (v) => allowedTabs.has(v),
        });
        return () => h('div', currentTab.value);
      },
    });

    const wrapper = mount(SettingsView);
    await nextTick();
    expect(currentTab.value).toBe('backup');

    // 合法切换同步写回 URL
    currentTab.value = 'webhooks';
    await nextTick();
    expect(routerReplace).toHaveBeenCalledWith({
      path: '/admin/settings',
      query: { tab: 'webhooks' },
    });

    // 非法 tab 不覆盖本地态
    route.query = { tab: 'invalid-tab' };
    await nextTick();
    expect(currentTab.value).toBe('webhooks');

    // 路由切离后本地修改不污染目标页 URL
    routerReplace.mockClear();
    route.path = '/admin/products';
    route.query = { tab: 'other' };
    await nextTick();
    currentTab.value = 'general';
    await nextTick();
    expect(routerReplace).not.toHaveBeenCalled();
    expect(route.query.tab).toBe('other');

    wrapper.unmount();
  });
});
