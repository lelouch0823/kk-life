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

  it('allows system owner to edit roles and active status for another admin when isSelf is false', async () => {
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
        isOwner: true,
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

  it('hides admin role and owner-only direct permissions for ordinary super admin', async () => {
    const wrapper = mount(MemberFormModal, {
      props: {
        modelValue: true,
        member: null,
        stores: sampleStores,
        isSelf: false,
        isOwner: false,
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

    // 普通超管新建成员时不可见 admin 角色模板
    expect(wrapper.find('[data-testid="member-role-option-admin"]').exists()).toBe(false);
    // 可见 buyer 买手模板
    expect(wrapper.find('[data-testid="member-role-option-buyer"]').exists()).toBe(true);

    // 选择 buyer 并取消默认 sales，展开自定义附加权限
    await wrapper.get('[data-testid="member-role-option-sales"]').trigger('click');
    await wrapper.get('[data-testid="member-role-option-buyer"]').trigger('click');
    await wrapper.get('[data-testid="toggle-custom-permissions"]').trigger('click');

    // 普通超管不可见 admin:full 与 users:write 直授选项
    expect(wrapper.find('[data-testid="custom-perm-admin:full"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="custom-perm-users:write"]').exists()).toBe(false);
    // buyer 模板自带的 products:manage 自动锁定勾选
    const productsManage = wrapper.get('[data-testid="custom-perm-products:manage"]');
    expect(productsManage.attributes('disabled')).toBeDefined();
    expect(productsManage.element.checked).toBe(true);
  });

  it('supports buyer role template with incremental orders:read custom permission and store-only hint', async () => {
    const wrapper = mount(MemberFormModal, {
      props: {
        modelValue: true,
        member: null,
        stores: sampleStores,
        isSelf: false,
        isOwner: true,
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

    const inputs = wrapper.findAll('input');
    await inputs[0].setValue('买手小周');
    await inputs[3].setValue('BuyerPass#123');

    // 取消默认 sales，选择 buyer 模板
    await wrapper.get('[data-testid="member-role-option-sales"]').trigger('click');
    await wrapper.get('[data-testid="member-role-option-buyer"]').trigger('click');
    await wrapper.get('[data-testid="toggle-custom-permissions"]').trigger('click');

    // 勾选自定义附加权限 orders:read
    const ordersReadCheckbox = wrapper.get('[data-testid="custom-perm-orders:read"]');
    await ordersReadCheckbox.setValue(true);
    expect(wrapper.get('[data-testid="custom-permissions-count"]').text()).toBe('+1');

    await wrapper.get('form').trigger('submit.prevent');
    const submitted = wrapper.emitted('submit');
    expect(submitted).toHaveLength(1);
    expect(submitted[0][0]).toMatchObject({
      name: '买手小周',
      assignments: [{ role: 'buyer', scopeType: 'global', scopeId: '*' }],
      permissions: ['orders:read'],
    });

    // 切换为纯门店角色（store_manager + 杭州天目里）后，应提示仅支持叠加在全局模板上
    await wrapper.get('[data-testid="member-role-option-buyer"]').trigger('click');
    await wrapper.get('[data-testid="member-role-option-store_manager"]').trigger('click');
    expect(wrapper.find('[data-testid="custom-permissions-store-only-hint"]').exists()).toBe(true);
  });

  it('preserves existing global direct permissions when editing composite buyer + store_manager and treats store-less sales as store-only', async () => {
    const compositeMember = {
      id: 'u-composite-1',
      name: '买手兼店长',
      username: 'buyer_mgr',
      phone: '',
      email: '',
      role: 'buyer',
      roles: ['buyer', 'store_manager'],
      assignments: [
        { role: 'buyer', scope_type: 'global', scope_id: '*' },
        { role: 'store_manager', scope_type: 'store', scope_id: 'st-hz' },
      ],
      permissions: ['orders:read'],
      primaryStoreId: 'st-hz',
      isActive: true,
      mustChangePassword: false,
    };

    const wrapper = mount(MemberFormModal, {
      props: {
        modelValue: true,
        member: compositeMember,
        stores: sampleStores,
        isSelf: false,
        isOwner: true,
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

    // store_manager 门店级 orders:read 不应污染全局模板集：orders:read 必须保留在附加权限中且可勾选
    expect(wrapper.get('[data-testid="custom-permissions-count"]').text()).toBe('+1');
    const ordersReadCheckbox = wrapper.get('[data-testid="custom-perm-orders:read"]');
    expect(ordersReadCheckbox.attributes('disabled')).toBeUndefined();
    expect(ordersReadCheckbox.element.checked).toBe(true);

    // 仅修改姓名保存，不应静默丢失已有全局直授 orders:read
    const inputs = wrapper.findAll('input');
    await inputs[0].setValue('买手兼店长（更新）');
    await wrapper.get('form').trigger('submit.prevent');

    const submitted = wrapper.emitted('submit');
    expect(submitted).toHaveLength(1);
    expect(submitted[0][0].permissions).toEqual(['orders:read']);

    // 新建模式下默认选中无绑定门店的 sales，也必须被判定为纯门店角色（不可叠加全局直授权限）
    const createWrapper = mount(MemberFormModal, {
      props: {
        modelValue: true,
        member: null,
        stores: sampleStores,
        isSelf: false,
        isOwner: true,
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
    await createWrapper.get('[data-testid="toggle-custom-permissions"]').trigger('click');
    expect(
      createWrapper.find('[data-testid="custom-permissions-store-only-hint"]').exists()
    ).toBe(true);
  });
});
