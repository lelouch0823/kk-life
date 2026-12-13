import { describe, expect, it } from 'vitest';
import { useI18n } from '../useI18n';

describe('useI18n fallback interpolation', () => {
  it('interpolates {param} placeholders inside 3-arg fallback strings when key is missing', () => {
    const { t } = useI18n();

    expect(
      t('nonexistent.key.for.test', '有 {count} 条记录失败（原因：{reason}）', {
        count: 3,
        reason: '超时',
      })
    ).toBe('有 3 条记录失败（原因：超时）');
  });

  it('resolves newly repaired keys in both zh-CN and en-US with interpolation', async () => {
    const { t, setLocale } = useI18n();

    await setLocale('zh-CN');
    expect(t('order.print.partialDetailLoaded', { count: 2 })).toBe(
      '有 2 个订单详情获取失败，仅打印其余订单'
    );
    expect(t('purchaseOrder.form.removeItem')).toBe('移除采购商品');

    await setLocale('en-US');
    expect(t('order.print.partialDetailLoaded', { count: 2 })).toBe(
      'Failed to fetch 2 order details; printing the rest only.'
    );
    expect(t('purchaseOrder.form.removeItem')).toBe('Remove item');

    await setLocale('zh-CN');
  });
});
