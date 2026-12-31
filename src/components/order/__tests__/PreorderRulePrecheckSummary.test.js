import { describe, it, expect, beforeAll } from 'vitest';
import { mount } from '@vue/test-utils';
import PreorderRulePrecheckSummary from '@/components/order/PreorderRulePrecheckSummary.vue';
import { registerLocaleScopeMessages } from '@/composables/useI18n';
import zhOrder from '@/locales/zh-CN/order';

beforeAll(() => {
  registerLocaleScopeMessages('zh-CN', 'sales', { order: zhOrder });
});

const makeLine = (overrides = {}) => ({
  lineKey: 'line-1',
  lineId: null,
  productId: 'p-1',
  variantId: 'v-1',
  sku: 'SKU-001',
  name: '羊绒大衣',
  quantity: 3,
  displayStatus: null,
  transfer: {
    status: 'available',
    visibilityMode: 'exact_quantity',
    peerStoreCount: 1,
    totalAvailableQty: 20,
    stores: [{ storeId: 's2', storeName: '上海店', storeCode: 'SH', inStock: true, onHand: 20 }],
  },
  quantityRule: {
    status: 'warning',
    applicable: true,
    valid: false,
    moq: 5,
    orderStep: 2,
    packSize: 5,
    requestedQuantity: 3,
    suggestedQuantity: 5,
    reasonCode: 'MOQ_STEP_PACK_MISMATCH',
    message: '数量不满足 MOQ',
  },
  deadline: {
    status: 'redline',
    deadlineDate: '2026-12-20',
    leadTimeDays: 10,
    leadTimeSource: 'default',
    remainingDays: 4,
    reasonCode: 'INSUFFICIENT_LEAD_TIME',
    message: '剩余时间不足前置期',
  },
  ...overrides,
});

const makeResult = (lines, summaryOverrides = {}) => ({
  summary: {
    totalLines: lines.length,
    checkedLines: lines.length,
    warningCount: 1,
    redlineCount: 1,
    transferableLineCount: 1,
    moqWarningCount: 1,
    deadlineWarningCount: 1,
    maxSeverity: 'redline',
    hasWarnings: true,
    ...summaryOverrides,
  },
  defaultLeadTimeDays: 7,
  serverTime: 1767200000000,
  lines,
});

describe('PreorderRulePrecheckSummary', () => {
  it('renders nothing when result is null or lines is empty and not loading', () => {
    const w1 = mount(PreorderRulePrecheckSummary);
    expect(w1.find('[data-testid="preorder-rule-precheck"]').exists()).toBe(false);
    expect(w1.text()).toBe('');

    const w2 = mount(PreorderRulePrecheckSummary, {
      props: { result: makeResult([]) },
    });
    expect(w2.find('[data-testid="preorder-rule-precheck"]').exists()).toBe(false);
    expect(w2.text()).toBe('');
  });

  it('renders summary badge, stats, transfer stores, MOQ suggestion and deadline redline', () => {
    const wrapper = mount(PreorderRulePrecheckSummary, {
      props: { result: makeResult([makeLine()]), adoptable: true },
    });
    expect(wrapper.get('[data-testid="preorder-rule-precheck"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="precheck-severity-badge"]').text()).toContain('存在交期红线');
    expect(wrapper.text()).toContain('上海店');
    expect(wrapper.text()).toContain('20 件');
    expect(wrapper.text()).toContain('他店可调拨合计 20 件');
    expect(wrapper.text()).toContain('MOQ 5 · 步长 2 · 箱规 5');
    expect(wrapper.text()).toContain('建议数量 5');
    expect(wrapper.text()).toContain('剩余 4 天 · 前置期 10 天');
  });

  it('emits adopt with lineKey, variantId and suggestedQuantity when adopt button clicked', async () => {
    const wrapper = mount(PreorderRulePrecheckSummary, {
      props: { result: makeResult([makeLine()]), adoptable: true },
    });
    const btn = wrapper.get('[data-testid="precheck-adopt-line-1"]');
    expect(btn.text()).toBe('采纳建议数量');
    await btn.trigger('click');
    expect(wrapper.emitted('adopt')).toHaveLength(1);
    expect(wrapper.emitted('adopt')[0][0]).toEqual({
      lineKey: 'line-1',
      variantId: 'v-1',
      suggestedQuantity: 5,
    });
  });

  it('does not show adopt button when adoptable=false, suggestion equals quantity or rule is ok', () => {
    const noAdoptProp = mount(PreorderRulePrecheckSummary, {
      props: { result: makeResult([makeLine()]), adoptable: false },
    });
    expect(noAdoptProp.find('[data-testid="precheck-adopt-line-1"]').exists()).toBe(false);

    const equalQty = mount(PreorderRulePrecheckSummary, {
      props: {
        result: makeResult([makeLine({ quantity: 5 })]),
        adoptable: true,
      },
    });
    expect(equalQty.find('[data-testid="precheck-adopt-line-1"]').exists()).toBe(false);

    const okLine = makeLine({
      quantityRule: {
        status: 'ok',
        reasonCode: 'OK',
        suggestedQuantity: 3,
        message: 'ok',
      },
    });
    const okWrap = mount(PreorderRulePrecheckSummary, {
      props: { result: makeResult([okLine]), adoptable: true },
    });
    expect(okWrap.find('[data-testid="precheck-adopt-line-1"]').exists()).toBe(false);
    expect(okWrap.text()).toContain('起订量/步长/箱规合规');
  });

  it('never leaks exact quantities in availability_only mode and omits not_visible transfer row', () => {
    const availOnlyLine = makeLine({
      lineKey: 'avail-only',
      transfer: {
        status: 'available',
        visibilityMode: 'availability_only',
        peerStoreCount: 2,
        totalAvailableQty: null,
        stores: [
          { storeId: 's2', storeName: '北京店', storeCode: 'BJ', inStock: true, onHand: null },
          { storeId: 's3', storeName: '杭州店', storeCode: 'HZ', inStock: true, onHand: null },
        ],
      },
      quantityRule: { status: 'ok', reasonCode: 'OK', suggestedQuantity: null },
      deadline: { status: 'ok', remainingDays: 20, leadTimeDays: 7, reasonCode: 'OK' },
    });
    const wrapper = mount(PreorderRulePrecheckSummary, {
      props: { result: makeResult([availOnlyLine], { maxSeverity: 'ok' }) },
    });
    expect(wrapper.text()).toContain('北京店');
    expect(wrapper.text()).toContain('有现货');
    expect(wrapper.text()).toContain('2 家他店有现货可调拨');
    expect(wrapper.text()).not.toContain('可调拨合计');

    // 防御性测试：即便异常返回了 onHand，availability_only 模式也不展示精确件数
    const defensiveLine = makeLine({
      lineKey: 'avail-only-2',
      transfer: {
        status: 'available',
        visibilityMode: 'availability_only',
        peerStoreCount: 1,
        totalAvailableQty: 42,
        stores: [
          { storeId: 's2', storeName: '苏州店', storeCode: 'SZ', inStock: true, onHand: 42 },
        ],
      },
    });
    const defensiveWrap = mount(PreorderRulePrecheckSummary, {
      props: { result: makeResult([defensiveLine]) },
    });
    expect(defensiveWrap.text()).not.toContain('42');
    expect(defensiveWrap.text()).toContain('苏州店');

    const hiddenLine = makeLine({
      lineKey: 'hidden-line',
      transfer: {
        status: 'not_visible',
        visibilityMode: 'off',
        peerStoreCount: 0,
        totalAvailableQty: null,
        stores: [],
      },
      quantityRule: { status: 'skipped', reasonCode: 'UNBOUND_LINE' },
      deadline: {
        status: 'unknown',
        remainingDays: null,
        leadTimeDays: 7,
        reasonCode: 'NO_DEADLINE',
      },
    });
    const hiddenWrap = mount(PreorderRulePrecheckSummary, {
      props: { result: makeResult([hiddenLine]) },
    });
    expect(hiddenWrap.text()).not.toContain('他店共享现货可调拨');
    expect(hiddenWrap.text()).not.toContain('暂无他店共享现货');
    expect(hiddenWrap.text()).toContain('未绑定商品规格');
  });

  it('shows line name as title and hides duplicate SKU subtitle', () => {
    const wrapper = mount(PreorderRulePrecheckSummary, {
      props: { result: makeResult([makeLine({ name: '羊绒大衣', sku: 'SKU-001' })]) },
    });
    const item = wrapper.get('[data-testid="precheck-line-line-1"]');
    expect(wrapper.get('[data-testid="precheck-line-name-line-1"]').text()).toBe('羊绒大衣');
    expect(item.findAll('p').some((p) => p.text() === 'SKU-001')).toBe(true);

    const sameWrap = mount(PreorderRulePrecheckSummary, {
      props: { result: makeResult([makeLine({ name: 'SKU-001', sku: 'SKU-001' })]) },
    });
    const sameItem = sameWrap.get('[data-testid="precheck-line-line-1"]');
    expect(sameItem.findAll('p').filter((p) => p.text() === 'SKU-001')).toHaveLength(1);
  });

  it('shows infeasible MOQ notice and hides adopt button when suggestedQuantity is null', () => {
    const line = makeLine({
      quantityRule: {
        ...makeLine().quantityRule,
        suggestedQuantity: null,
        constraintsFeasible: false,
      },
    });
    const wrapper = mount(PreorderRulePrecheckSummary, {
      props: { result: makeResult([line]), adoptable: true },
    });
    expect(wrapper.get('[data-testid="precheck-moq-infeasible"]').text()).toContain(
      '约束组合无整数解'
    );
    expect(wrapper.find('[data-testid="precheck-adopt-line-1"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('建议数量');
  });

  it('shows truncation notice and polite live summary when summary.truncated is true', () => {
    const wrapper = mount(PreorderRulePrecheckSummary, {
      props: {
        result: makeResult([makeLine()], {
          truncated: true,
          totalInputLines: 80,
          totalLines: 50,
        }),
      },
    });
    expect(wrapper.get('[data-testid="precheck-truncated-notice"]').text()).toContain('80');
    expect(wrapper.get('[data-testid="precheck-truncated-notice"]').text()).toContain('50');
    expect(wrapper.get('[data-testid="precheck-live-summary"]').attributes('aria-live')).toBe(
      'polite'
    );
  });

  it('interpolates deadline reason placeholders and renders INVALID_DEADLINE label', () => {
    const okWrap = mount(PreorderRulePrecheckSummary, {
      props: {
        result: makeResult([
          makeLine({
            deadline: { status: 'ok', remainingDays: 20, leadTimeDays: 7, reasonCode: 'OK' },
          }),
        ]),
      },
    });
    expect(okWrap.get('[data-testid="precheck-deadline-reason-line-1"]').text()).toContain(
      '剩余 20 天'
    );
    expect(okWrap.get('[data-testid="precheck-deadline-reason-line-1"]').text()).toContain('7 天');

    const invalidWrap = mount(PreorderRulePrecheckSummary, {
      props: {
        result: makeResult([
          makeLine({
            deadline: {
              status: 'unknown',
              remainingDays: null,
              leadTimeDays: 7,
              reasonCode: 'INVALID_DEADLINE',
            },
          }),
        ]),
      },
    });
    expect(invalidWrap.get('[data-testid="precheck-deadline-reason-line-1"]').text()).toContain(
      '期望交期格式无效'
    );
  });

  it('renders neutral loading badge instead of green ok badge when loading with no result', () => {
    const loadingWrap = mount(PreorderRulePrecheckSummary, {
      props: { loading: true, result: null },
    });
    expect(loadingWrap.find('[data-testid="preorder-rule-precheck"]').exists()).toBe(true);
    const badge = loadingWrap.get('[data-testid="precheck-severity-badge"]');
    expect(badge.text()).toContain('加载中');
    expect(badge.text()).not.toContain('规则检查通过');
    expect(badge.classes()).toContain('bg-(--bg-muted)');
    expect(badge.classes()).not.toContain('bg-(--color-success-bg)');

    // 已有结果且处于重新加载时，保持原结果严重度徽章，不误退回中性态
    const refreshingWrap = mount(PreorderRulePrecheckSummary, {
      props: { loading: true, result: makeResult([makeLine()], { maxSeverity: 'warning' }) },
    });
    expect(refreshingWrap.get('[data-testid="precheck-severity-badge"]').text()).toContain(
      '存在提醒项'
    );
  });
});
