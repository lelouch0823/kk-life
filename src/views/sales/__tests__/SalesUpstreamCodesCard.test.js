import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import SalesUpstreamCodesCard from '@/components/sales/SalesUpstreamCodesCard.vue';

const addToastMock = vi.fn();
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    addToast: addToastMock,
  }),
}));

describe('SalesUpstreamCodesCard', () => {
  const sampleCodes = [
    {
      id: 'c1',
      system_code: 'OQ6NU2620',
      supplier_code: 'TSCALX2-DL',
      year: '2026',
      standard_price: 700,
    },
    {
      id: 'c2',
      system_code: '0P5MU2040',
      supplier_code: 'TSCALX2',
      year: '2025',
      standard_price: 700,
    },
    {
      id: 'c3',
      system_code: 'AST20000031',
      supplier_code: 'TSCALX2！22',
      year: '2022',
      standard_price: 680,
    },
  ];

  let writeTextMock;

  beforeEach(() => {
    addToastMock.mockClear();
    writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
    });
  });

  it('shows only 1 system code and 1 supplier code by default, folds the rest, and copies each code individually when expanded', async () => {
    const wrapper = mount(SalesUpstreamCodesCard, {
      props: {
        codes: sampleCodes,
      },
    });

    // 默认仅展示第 1 组，折叠面板保持挂起于 Grid 0fr 动画容器内（data-expanded=false + aria-hidden + inert）
    expect(wrapper.text()).toContain('OQ6NU2620');
    expect(wrapper.text()).toContain('TSCALX2-DL');
    const foldedPanel = wrapper.get('[data-testid="upstream-codes-folded-panel"]');
    expect(foldedPanel.attributes('data-expanded')).toBe('false');
    expect(foldedPanel.attributes('aria-hidden')).toBe('true');
    expect(foldedPanel.attributes('inert')).toBeDefined();

    const toggleBtn = wrapper.find('[data-testid="toggle-more-upstream-codes"]');
    expect(toggleBtn.exists()).toBe(true);
    expect(toggleBtn.text()).toContain('2');

    // 点击展开后全部款号可见且移除 aria-hidden 与 inert，每一个都可单独点击复制
    await toggleBtn.trigger('click');
    expect(foldedPanel.attributes('data-expanded')).toBe('true');
    expect(foldedPanel.attributes('aria-hidden')).toBeUndefined();
    expect(foldedPanel.attributes('inert')).toBeUndefined();
    expect(wrapper.text()).toContain('0P5MU2040');
    expect(wrapper.text()).toContain('AST20000031');
    expect(wrapper.text()).toContain('TSCALX2！22');

    await wrapper.find('[data-testid="copy-system-code-0"]').trigger('click');
    expect(writeTextMock).toHaveBeenLastCalledWith('OQ6NU2620');

    await wrapper.find('[data-testid="copy-supplier-code-0"]').trigger('click');
    expect(writeTextMock).toHaveBeenLastCalledWith('TSCALX2-DL');

    await wrapper.find('[data-testid="copy-system-code-2"]').trigger('click');
    expect(writeTextMock).toHaveBeenLastCalledWith('AST20000031');

    await wrapper.find('[data-testid="copy-supplier-code-2"]').trigger('click');
    expect(writeTextMock).toHaveBeenLastCalledWith('TSCALX2！22');
  });

  it('auto-expands and highlights when matchedCode hits a folded code', () => {
    const wrapper = mount(SalesUpstreamCodesCard, {
      props: {
        codes: sampleCodes,
        matchedCode: 'tscalx2!22',
      },
    });

    const foldedPanel = wrapper.get('[data-testid="upstream-codes-folded-panel"]');
    expect(foldedPanel.attributes('data-expanded')).toBe('true');
    expect(foldedPanel.attributes('aria-hidden')).toBeUndefined();
    const matchedTile = wrapper.find('[data-testid="copy-supplier-code-2"]');
    expect(matchedTile.exists()).toBe(true);
    expect(matchedTile.text()).toContain('TSCALX2！22');
  });

  it('does not render toggle button when only 1 code group exists', () => {
    const wrapper = mount(SalesUpstreamCodesCard, {
      props: {
        codes: [sampleCodes[0]],
      },
    });

    expect(wrapper.text()).toContain('OQ6NU2620');
    expect(wrapper.find('[data-testid="toggle-more-upstream-codes"]').exists()).toBe(false);
    // 零售标价已迁移至详情页主标题区，查货卡内不再重复渲染价格
    expect(wrapper.text()).not.toContain('700');
  });

  it('resets expanded panel state when switching to another variant code set', async () => {
    const wrapper = mount(SalesUpstreamCodesCard, {
      props: {
        codes: sampleCodes,
      },
    });

    await wrapper.get('[data-testid="toggle-more-upstream-codes"]').trigger('click');
    expect(
      wrapper.get('[data-testid="upstream-codes-folded-panel"]').attributes('data-expanded')
    ).toBe('true');

    await wrapper.setProps({
      codes: [
        { id: 'n1', system_code: 'NEW-SYS-1', supplier_code: 'NEW-SUP-1', year: '2026' },
        { id: 'n2', system_code: 'NEW-SYS-2', supplier_code: 'NEW-SUP-2', year: '2025' },
      ],
    });

    expect(
      wrapper.get('[data-testid="upstream-codes-folded-panel"]').attributes('data-expanded')
    ).toBe('false');
    expect(wrapper.text()).toContain('NEW-SYS-1');
  });

  it('shows unregistered system code and copyable fallback supplier code when codes list is empty', async () => {
    const wrapper = mount(SalesUpstreamCodesCard, {
      props: {
        codes: [],
        fallbackSupplierCode: 'MEDAILLON4',
        matchedCode: 'medaillon4',
      },
    });

    expect(wrapper.find('[data-testid="sales-upstream-codes-card"]').exists()).toBe(true);
    const sysBtn = wrapper.get('[data-testid="copy-system-code-0"]');
    const supBtn = wrapper.get('[data-testid="copy-supplier-code-0"]');

    expect(sysBtn.attributes('disabled')).toBeDefined();
    expect(sysBtn.text()).toContain('未录入');
    expect(sysBtn.text()).not.toContain('MEDAILLON4');

    expect(supBtn.attributes('disabled')).toBeUndefined();
    expect(supBtn.text()).toContain('MEDAILLON4');
    await supBtn.trigger('click');
    expect(writeTextMock).toHaveBeenLastCalledWith('MEDAILLON4');
  });

  it('renders nothing when both codes and fallbackSupplierCode are empty', () => {
    const wrapper = mount(SalesUpstreamCodesCard, {
      props: {
        codes: [],
        fallbackSupplierCode: '',
      },
    });

    expect(wrapper.find('[data-testid="sales-upstream-codes-card"]').exists()).toBe(false);
  });
});
