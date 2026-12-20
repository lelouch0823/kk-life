import { beforeEach, describe, expect, it, vi } from 'vitest';
import { KeepAlive, defineComponent, h, nextTick, ref } from 'vue';
import { mount } from '@vue/test-utils';
import { resetAppRefreshBusForTests, useAppRefreshBus } from '../useAppRefreshBus';
import { useKeepAliveRefresh } from '../useAsyncView';

describe('useKeepAliveRefresh (active bus subscription + __global__ dirty detection)', () => {
  beforeEach(() => {
    resetAppRefreshBusForTests();
  });

  it('refreshes immediately on Header global refresh and matching topic while active, unsubscribes when deactivated, and catches __global__ & topic dirty versions on reactivation', async () => {
    const loadSpy = vi.fn();
    const activeTab = ref<'target' | 'other'>('target');
    const { publishRefresh, publishDomainRefresh } = useAppRefreshBus();

    const TargetView = defineComponent({
      name: 'TargetView',
      setup() {
        useKeepAliveRefresh({
          topics: ['receivables', 'oauth'],
          load: (isInitial) => {
            loadSpy(isInitial);
          },
        });
        return () => h('div', 'target');
      },
    });

    const OtherView = defineComponent({
      name: 'OtherView',
      setup() {
        return () => h('div', 'other');
      },
    });

    const Host = defineComponent({
      setup() {
        return () =>
          h(KeepAlive, null, {
            default: () => (activeTab.value === 'target' ? h(TargetView) : h(OtherView)),
          });
      },
    });

    const wrapper = mount(Host);
    await nextTick();

    // 1. 首进只触发一次 load(true)，不因紧随其后的 onActivated 双拉
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(loadSpy).toHaveBeenNthCalledWith(1, true);

    // 2. 活跃态点击顶栏全局刷新（module: ''）立即触发 load(false)
    publishRefresh({ module: '' });
    expect(loadSpy).toHaveBeenCalledTimes(2);
    expect(loadSpy).toHaveBeenNthCalledWith(2, false);

    // 3. 活跃态触发关联领域 orders -> 依赖矩阵包含 receivables -> 立即触发一次
    publishDomainRefresh('orders');
    expect(loadSpy).toHaveBeenCalledTimes(3);

    // 4. 活跃态触发无关领域 files -> 不误刷当前页
    publishDomainRefresh('files');
    expect(loadSpy).toHaveBeenCalledTimes(3);

    // 5. 切离进入 Keep-Alive 失活态 -> 自动退订，不触发后台请求
    activeTab.value = 'other';
    await nextTick();

    publishRefresh({ module: '' });
    publishDomainRefresh('orders');
    expect(loadSpy).toHaveBeenCalledTimes(3);

    // 6. 切回激活：失活期间 __global__ 与 receivables 均已变脏 -> 自动补刷一次
    activeTab.value = 'target';
    await nextTick();
    expect(loadSpy).toHaveBeenCalledTimes(4);

    // 7. 再次切离并切回，期间无任何相关变更 -> 跳过重复拉取
    activeTab.value = 'other';
    await nextTick();
    activeTab.value = 'target';
    await nextTick();
    expect(loadSpy).toHaveBeenCalledTimes(4);

    // 8. 失活期间仅触发全局刷新（publishRefresh({ module: '' })）-> 激活时经 __global__ 脏标触发补刷
    activeTab.value = 'other';
    await nextTick();
    publishRefresh({ module: '' });
    activeTab.value = 'target';
    await nextTick();
    expect(loadSpy).toHaveBeenCalledTimes(5);

    wrapper.unmount();
  });
});
