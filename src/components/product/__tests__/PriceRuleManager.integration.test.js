import { describe, it, expect, vi, beforeEach } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import PriceRuleManager from '../PriceRuleManager.vue';

const mocks = vi.hoisted(() => ({
  authFetch: vi.fn(),
  authFetchJson: vi.fn(),
  addToast: vi.fn(),
  publishDomainRefresh: vi.fn(),
}));

vi.mock('@/composables/useAuth', () => ({
  useAuth: () => ({
    authFetch: mocks.authFetch,
    authFetchJson: mocks.authFetchJson,
  }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ addToast: mocks.addToast }),
}));

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (_k, fallback) => fallback || _k }),
}));

vi.mock('@/composables/useAppRefreshBus', () => ({
  useAppRefreshBus: () => ({ publishDomainRefresh: mocks.publishDomainRefresh }),
}));

describe('PriceRuleManager real-interaction tests', () => {
  const variants = [
    {
      id: 'v-1',
      sku: 'SKU-001',
      price: 100,
      options_values: { Color: 'Red' },
    },
  ];

  const baseRulesMap = () => ({
    'v-1': [
      {
        id: 'rule-1',
        variant_id: 'v-1',
        price_type: 'retail',
        price: 120,
        valid_from: null,
        valid_to: null,
      },
    ],
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authFetchJson.mockResolvedValue({
      success: true,
      data: baseRulesMap(),
    });
    mocks.authFetch.mockResolvedValue({
      json: async () => ({ success: true }),
    });
  });

  it('keeps price rule inputs mounted when dirty and saves updates cleanly', async () => {
    const wrapper = mount(PriceRuleManager, {
      props: {
        productId: 'prod-1',
        variants,
      },
      global: {
        stubs: {
          AppIcon: { template: '<i />' },
        },
      },
    });

    await flushPromises();

    // 价格输入框可见
    const priceInputs = wrapper.findAll('input[type="number"]');
    expect(priceInputs.length).toBeGreaterThanOrEqual(1);

    // 修改价格使表单进入 dirty 状态
    await priceInputs[0].setValue('158.5');
    await flushPromises();

    // P0 回归核心断言：变脏后输入区绝不能被卸载，同时底部保存条出现
    expect(wrapper.findAll('input[type="number"]').length).toBeGreaterThanOrEqual(1);
    expect(wrapper.find('input[type="number"]').element.value).toBe('158.5');

    const saveBtn = wrapper
      .findAll('button')
      .find((btn) => btn.text().includes('保存价格变更') || btn.text().includes('product.price_rules.save'));
    expect(saveBtn).toBeTruthy();

    await saveBtn.trigger('click');
    await flushPromises();

    const postCall = mocks.authFetch.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(postCall).toBeTruthy();
    expect(JSON.parse(postCall[1].body)).toEqual({
      rules: [
        {
          variantId: 'v-1',
          priceType: 'retail',
          price: 158.5,
          validFrom: null,
          validTo: null,
        },
      ],
    });
    expect(mocks.publishDomainRefresh).toHaveBeenCalledWith('products');
    expect(wrapper.emitted('update')).toBeTruthy();
  });

  it('blocks saving when validFrom is later than validTo', async () => {
    const wrapper = mount(PriceRuleManager, {
      props: {
        productId: 'prod-1',
        variants,
      },
      global: {
        stubs: { AppIcon: { template: '<i />' } },
      },
    });

    await flushPromises();

    const dateInputs = wrapper.findAll('input[type="date"]');
    expect(dateInputs).toHaveLength(2);
    await dateInputs[0].setValue('2026-06-10');
    await dateInputs[1].setValue('2026-06-01');
    await flushPromises();

    const saveBtn = wrapper
      .findAll('button')
      .find((btn) => btn.text().includes('保存价格变更') || btn.text().includes('product.price_rules.save'));
    await saveBtn.trigger('click');
    await flushPromises();

    const postCalls = mocks.authFetch.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(postCalls).toHaveLength(0);
    expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
  });

  it('requires danger confirmation before deleting a persisted price rule and exposes accessible input labels', async () => {
    const wrapper = mount(PriceRuleManager, {
      props: {
        productId: 'prod-1',
        variants,
      },
      global: {
        stubs: {
          Teleport: true,
          AppIcon: { template: '<i />' },
        },
      },
    });

    await flushPromises();

    // 所有价格与日期输入框均须具备无障碍名称
    const numberInput = wrapper.get('input[type="number"]');
    expect(numberInput.attributes('aria-label')).toBeTruthy();
    const dateInputs = wrapper.findAll('input[type="date"]');
    expect(dateInputs).toHaveLength(2);
    expect(dateInputs[0].attributes('aria-label')).toBeTruthy();
    expect(dateInputs[1].attributes('aria-label')).toBeTruthy();

    // 点击删除按钮时仅弹二次确认，不直接发 DELETE
    const deleteBtn = wrapper.get('[data-testid="price-rule-delete"]');
    await deleteBtn.trigger('click');
    await flushPromises();

    expect(mocks.authFetch.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(
      0
    );
    const dialog = wrapper.get('[role="dialog"]');
    expect(dialog.text()).toContain('零售价');
    expect(dialog.text()).toContain('120');

    // 点击取消不发 DELETE
    const cancelBtn = dialog.findAll('button').find((btn) => btn.text().includes('取消') || btn.text().includes('common.cancel'));
    expect(cancelBtn).toBeTruthy();
    await cancelBtn.trigger('click');
    await flushPromises();
    expect(mocks.authFetch.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(
      0
    );

    // 再次点击删除并确认后才发 DELETE 并触发刷新
    await deleteBtn.trigger('click');
    await flushPromises();
    const confirmDialog = wrapper.get('[role="dialog"]');
    const confirmBtn = confirmDialog
      .findAll('button')
      .find((btn) => btn.text().includes('删除'));
    expect(confirmBtn).toBeTruthy();
    await confirmBtn.trigger('click');
    await flushPromises();

    const deleteCall = mocks.authFetch.mock.calls.find(([, init]) => init?.method === 'DELETE');
    expect(deleteCall).toBeTruthy();
    expect(wrapper.emitted('update')).toBeTruthy();
    expect(mocks.publishDomainRefresh).toHaveBeenCalledWith('products');
  });
});
