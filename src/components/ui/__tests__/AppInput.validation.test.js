import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import AppInput from '../AppInput.vue';

describe('AppInput 实时验证', () => {
  describe('validation prop', () => {
    it('blur 时触发验证并显示错误', async () => {
      const wrapper = mount(AppInput, {
        props: {
          modelValue: '',
          validation: (v) => (!v ? '不能为空' : null),
        },
      });

      const input = wrapper.get('input');

      // blur 前不显示错误
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);

      // 触发 blur
      await input.trigger('blur');

      // 显示错误
      expect(wrapper.find('[role="alert"]').exists()).toBe(true);
      expect(wrapper.find('[role="alert"]').text()).toBe('不能为空');
    });

    it('有效输入时显示成功状态', async () => {
      const wrapper = mount(AppInput, {
        props: {
          modelValue: 'test',
          validation: (v) => (!v ? '不能为空' : null),
        },
      });

      const input = wrapper.get('input');
      await input.trigger('blur');

      // 应该有高对比度成功状态指示
      expect(wrapper.find('[data-validation-state="success"]').exists()).toBe(true);
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    });

    it('无效输入时显示错误样式', async () => {
      const wrapper = mount(AppInput, {
        props: {
          modelValue: '',
          validation: (v) => (!v ? '不能为空' : null),
        },
      });

      const input = wrapper.get('input');
      await input.trigger('blur');

      // 应该有高对比度错误状态指示
      expect(wrapper.find('[data-validation-state="error"]').exists()).toBe(true);
      // 输入框应有错误边框样式
      expect(input.classes()).toContain('border-danger');
    });

    it('validateOnChange 时输入即验证', async () => {
      const wrapper = mount(AppInput, {
        props: {
          modelValue: '',
          validation: (v) => (String(v).length < 3 ? '至少3个字符' : null),
          validateOnChange: true,
          debounceMs: 0, // 测试时禁用防抖
        },
      });

      // 先触发 blur 以启用验证
      const input = wrapper.get('input');
      await input.trigger('blur');

      // 使用 setValue 模拟输入
      await input.setValue('abc');

      // 等待防抖
      await new Promise((r) => setTimeout(r, 10));
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    });
  });

  describe('error prop 优先级', () => {
    it('外部 error 优先于 validation', async () => {
      const wrapper = mount(AppInput, {
        props: {
          modelValue: 'valid',
          error: '外部错误',
          validation: (v) => (!v ? '不能为空' : null),
        },
      });

      const input = wrapper.get('input');
      await input.trigger('blur');

      expect(wrapper.find('[role="alert"]').text()).toBe('外部错误');
    });
  });

  describe('validation-change 事件', () => {
    it('验证后触发 validation-change 事件', async () => {
      const wrapper = mount(AppInput, {
        props: {
          modelValue: '',
          validation: (v) => (!v ? '不能为空' : null),
        },
      });

      const input = wrapper.get('input');
      await input.trigger('blur');

      expect(wrapper.emitted('validation-change')).toBeTruthy();
      expect(wrapper.emitted('validation-change')[0][0]).toEqual({
        valid: false,
        error: '不能为空',
      });
    });

    it('有效值时触发正确的事件数据', async () => {
      const wrapper = mount(AppInput, {
        props: {
          modelValue: 'test',
          validation: (v) => (!v ? '不能为空' : null),
        },
      });

      const input = wrapper.get('input');
      await input.trigger('blur');

      expect(wrapper.emitted('validation-change')).toBeTruthy();
      expect(wrapper.emitted('validation-change')[0][0]).toEqual({
        valid: true,
        error: null,
      });
    });
  });

  describe('暴露方法', () => {
    it('validate 方法手动触发验证', async () => {
      const wrapper = mount(AppInput, {
        props: {
          modelValue: '',
          validation: (v) => (!v ? '不能为空' : null),
        },
      });

      const result = wrapper.vm.validate();
      await wrapper.vm.$nextTick();
      expect(result).toBe(false);
      expect(wrapper.find('[role="alert"]').text()).toBe('不能为空');
    });

    it('resetValidation 重置验证状态', async () => {
      const wrapper = mount(AppInput, {
        props: {
          modelValue: '',
          validation: (v) => (!v ? '不能为空' : null),
        },
      });

      // 先验证
      const input = wrapper.get('input');
      await input.trigger('blur');
      expect(wrapper.find('[role="alert"]').exists()).toBe(true);

      // 重置
      wrapper.vm.resetValidation();
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    });
  });

  describe('无障碍访问', () => {
    it('错误时设置 aria-invalid="true"', async () => {
      const wrapper = mount(AppInput, {
        props: {
          modelValue: '',
          validation: (v) => (!v ? '不能为空' : null),
        },
      });

      const input = wrapper.get('input');
      await input.trigger('blur');

      expect(input.attributes('aria-invalid')).toBe('true');
    });

    it('无错误时设置 aria-invalid="false"', () => {
      const wrapper = mount(AppInput, {
        props: {
          modelValue: 'valid',
          validation: (v) => (!v ? '不能为空' : null),
        },
      });

      const input = wrapper.get('input');
      expect(input.attributes('aria-invalid')).toBe('false');
    });
  });

  describe('向后兼容', () => {
    it('无 validation prop 时行为不变', async () => {
      const wrapper = mount(AppInput, {
        props: {
          modelValue: '',
          error: '外部错误',
        },
      });

      expect(wrapper.find('[role="alert"]').text()).toBe('外部错误');
      expect(wrapper.get('input').attributes('aria-invalid')).toBe('true');
    });

    it('blur 事件仍然正常触发', async () => {
      const wrapper = mount(AppInput, {
        props: {
          modelValue: 'test',
        },
      });

      const input = wrapper.get('input');
      await input.trigger('blur');

      expect(wrapper.emitted('blur')).toBeTruthy();
    });

    it('change 事件透传给依赖提交时保存的表单', async () => {
      const wrapper = mount(AppInput, {
        props: {
          modelValue: '1',
        },
      });

      const input = wrapper.get('input');
      input.element.value = '6';
      await input.trigger('change');

      expect(wrapper.emitted('change')).toBeTruthy();
      expect(wrapper.emitted('change')[0][0].target.value).toBe('6');
    });

    it('父组件传入新引用内联 validation 函数时不清空既有验证错误', async () => {
      const wrapper = mount(AppInput, {
        props: {
          modelValue: '',
          validation: (v) => (!v ? '不能为空' : null),
        },
      });

      await wrapper.get('input').trigger('blur');
      expect(wrapper.find('[role="alert"]').text()).toBe('不能为空');

      // 模拟父组件重渲染生成新的内联箭头函数引用
      await wrapper.setProps({ validation: (v) => (!v ? '不能为空' : null) });
      expect(wrapper.find('[role="alert"]').text()).toBe('不能为空');
    });

    it('numeric 模式下输入与失焦均向 validation 传入归一化 Number', async () => {
      const received = [];
      const wrapper = mount(AppInput, {
        props: {
          modelValue: 10,
          numeric: true,
          validateOnChange: true,
          debounceMs: 0,
          validation: (v) => {
            received.push(typeof v);
            return typeof v === 'number' && v > 0 ? null : '须为正数';
          },
        },
      });

      const input = wrapper.get('input');
      await input.trigger('blur');
      await input.setValue('42');
      await new Promise((r) => setTimeout(r, 10));

      expect(received).toEqual(['number', 'number']);
      expect(wrapper.emitted('update:modelValue')?.[0]).toEqual([42]);
    });

    it('将外层布局 class 路由到根容器而非内部 input', () => {
      const wrapper = mount(AppInput, {
        props: { modelValue: '' },
        attrs: { class: 'flex-1 mb-4', placeholder: '请输入' },
      });

      expect(wrapper.classes()).toContain('flex-1');
      expect(wrapper.classes()).toContain('mb-4');
      expect(wrapper.get('input').classes()).not.toContain('mb-4');
      expect(wrapper.get('input').attributes('placeholder')).toBe('请输入');
    });
  });
});
