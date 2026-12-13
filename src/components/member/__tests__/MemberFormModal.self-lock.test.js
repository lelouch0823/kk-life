import { describe, it, expect, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import MemberFormModal from '../MemberFormModal.vue';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({
    t: (_key, fallback) => (typeof fallback === 'string' ? fallback : _key),
  }),
}));

const ModalStub = {
  props: ['modelValue', 'title'],
  template: '<div v-if="modelValue"><slot /></div>',
};

const adminMember = {
  id: 'u-admin-1',
  name: '创始超管',
  username: 'rootadmin',
  phone: '13800000001',
  email: 'admin@example.com',
  role: 'admin',
  roles: ['admin'],
  assignments: [{ role: 'admin', scope_type: 'global', scope_id: '*' }],
  primaryStoreId: null,
  isActive: true,
  mustChangePassword: false,
};

const sampleStores = [
  { id: 'st-hz', name: '杭州天目里', isActive: true },
  { id: 'st-sh', name: '上海静安', isActive: true },
];

describe('MemberFormModal self-edit lock behavior', () => {
  it('locks role buttons, active status checkbox, and omits protected fields when isSelf is true', async () => {
    const wrapper = mount(MemberFormModal, {
      props: {
        modelValue: true,
        member: adminMember,
        stores: sampleStores,
        isSelf: true,
        isGlobalAdmin: true,
        isDelegatedStoreManager: false,
      },
      global: {
        stubs: {
          Modal: ModalStub,
          AppIcon: true,
        },
      },
    });

    // 应展示本人编辑锁定提示横幅
    expect(wrapper.get('[data-testid="member-self-lock-banner"]').text()).toContain(
      '当前正在编辑您本人账号'
    );

    // 角色按钮与启用状态复选框必须处于 disabled
    const adminRoleBtn = wrapper.get('[data-testid="member-role-option-admin"]');
    const salesRoleBtn = wrapper.get('[data-testid="member-role-option-sales"]');
    const activeCheckbox = wrapper.get('[data-testid="member-active-checkbox"]');
    expect(adminRoleBtn.attributes('disabled')).toBeDefined();
    expect(salesRoleBtn.attributes('disabled')).toBeDefined();
    expect(activeCheckbox.attributes('disabled')).toBeDefined();

    // 即使程序触发点击也绝不能变更所选角色
    await adminRoleBtn.trigger('click');
    await salesRoleBtn.trigger('click');

    // 修改基础姓名并提交，payload 不应包含 assignments / primaryStoreId / isActive / mustChangePassword
    const nameInput = wrapper.findAll('input')[0];
    await nameInput.setValue('超管新昵称');
    await wrapper.get('form').trigger('submit.prevent');

    const submitted = wrapper.emitted('submit');
    expect(submitted).toHaveLength(1);
    const payload = submitted[0][0];
    expect(payload).toEqual({
      name: '超管新昵称',
      username: 'rootadmin',
      phone: '13800000001',
      email: 'admin@example.com',
    });
    expect(payload).not.toHaveProperty('assignments');
    expect(payload).not.toHaveProperty('primaryStoreId');
    expect(payload).not.toHaveProperty('isActive');
    expect(payload).not.toHaveProperty('mustChangePassword');
  });

  it('allows super admin to edit roles and active status for another member when isSelf is false', async () => {
    const otherAdmin = {
      ...adminMember,
      id: 'u-admin-2',
      name: '副超管',
      username: 'admin2',
    };

    const wrapper = mount(MemberFormModal, {
      props: {
        modelValue: true,
        member: otherAdmin,
        stores: sampleStores,
        isSelf: false,
        isGlobalAdmin: true,
        isDelegatedStoreManager: false,
      },
      global: {
        stubs: {
          Modal: ModalStub,
          AppIcon: true,
        },
      },
    });

    expect(wrapper.find('[data-testid="member-self-lock-banner"]').exists()).toBe(false);

    const adminRoleBtn = wrapper.get('[data-testid="member-role-option-admin"]');
    const salesRoleBtn = wrapper.get('[data-testid="member-role-option-sales"]');
    const activeCheckbox = wrapper.get('[data-testid="member-active-checkbox"]');
    expect(adminRoleBtn.attributes('disabled')).toBeUndefined();
    expect(salesRoleBtn.attributes('disabled')).toBeUndefined();
    expect(activeCheckbox.attributes('disabled')).toBeUndefined();

    // 将对方从 admin 调整为 sales 并勾选门店
    await adminRoleBtn.trigger('click');
    await salesRoleBtn.trigger('click');
    await wrapper.get('form').trigger('submit.prevent');

    const submitted = wrapper.emitted('submit');
    expect(submitted).toHaveLength(1);
    const payload = submitted[0][0];
    expect(payload.assignments).toEqual([{ role: 'sales', scopeType: 'global', scopeId: '*' }]);
    expect(payload.isActive).toBe(true);
    expect(payload.mustChangePassword).toBe(false);
  });
});
