import { defineComponent, h, reactive } from 'vue';
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { provideSettingsDirtyRegistry, useSettingsForm } from '../useSettingsForm';

describe('useSettingsForm and SettingsDirtyRegistry', () => {
  it('enforces loading/ready/error gate and tracks dirty state across parent registry', async () => {
    let parentRegistry: ReturnType<typeof provideSettingsDirtyRegistry> | null = null;
    let childFormApi: ReturnType<typeof useSettingsForm> | null = null;
    const draft = reactive({ enabled: false, text: 'hello' });

    let shouldFail = true;
    const Child = defineComponent({
      setup() {
        childFormApi = useSettingsForm({
          load: async () => {
            if (shouldFail) {
              throw new Error('D1 unavailable');
            }
            draft.enabled = true;
            draft.text = 'Brand';
          },
          getSnapshot: () => JSON.stringify({ enabled: draft.enabled, text: draft.text }),
          fallbackError: 'load failed',
        });
        return () => h('div', childFormApi!.loadStatus.value);
      },
    });

    const Parent = defineComponent({
      setup() {
        parentRegistry = provideSettingsDirtyRegistry();
        return () => h(Child);
      },
    });

    const wrapper = mount(Parent);

    // 初始加载态禁止保存且非脏
    expect(childFormApi!.loadStatus.value).toBe('loading');
    expect(childFormApi!.canSave.value).toBe(false);
    expect(parentRegistry!.hasDirty.value).toBe(false);

    // 加载失败时保持 error 门控，阻止用默认值覆写数据库
    const failedOk = await childFormApi!.reload();
    expect(failedOk).toBe(false);
    expect(childFormApi!.loadStatus.value).toBe('error');
    expect(childFormApi!.loadError.value).toBe('D1 unavailable');
    expect(childFormApi!.canSave.value).toBe(false);

    // 重试加载成功后进入 ready 并建立干净基线
    shouldFail = false;
    const readyOk = await childFormApi!.reload();
    expect(readyOk).toBe(true);
    expect(childFormApi!.loadStatus.value).toBe('ready');
    expect(childFormApi!.canSave.value).toBe(true);
    expect(childFormApi!.isDirty.value).toBe(false);
    expect(parentRegistry!.hasDirty.value).toBe(false);

    // 修改字段后父容器脏状态立即感知
    draft.text = 'Brand Updated';
    expect(childFormApi!.isDirty.value).toBe(true);
    expect(parentRegistry!.hasDirty.value).toBe(true);

    // 保存后 markClean 重置脏状态
    childFormApi!.markClean();
    expect(childFormApi!.isDirty.value).toBe(false);
    expect(parentRegistry!.hasDirty.value).toBe(false);

    // 卸载后自动注销，不残留脏标记
    draft.text = 'Unsaved';
    expect(parentRegistry!.hasDirty.value).toBe(true);
    wrapper.unmount();
    expect(parentRegistry!.hasDirty.value).toBe(false);
  });
});
