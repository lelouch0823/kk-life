import { describe, expect, it, vi } from 'vitest';
import { useOrderForm } from '@/composables/useOrderForm';

vi.mock('@/composables/useI18n', () => ({
  useI18n: () => ({ t: (key) => key }),
}));

vi.mock('@/composables/useRecentInputs', () => ({
  useRecentInputs: () => ({
    getRecent: () => [],
    saveMultiple: vi.fn(),
  }),
}));

describe('useOrderForm multiline helpers', () => {
  it('derives summary metrics and copies a line with quantity reset', () => {
    const state = useOrderForm({ isSalesMode: false });

    state.fillForm({
      files: [{ id: 'file-1', url: '/file-1' }],
      lines: [
        { name: 'Desk', sku: 'SKU-DESK', quantity: 2 },
        { sku: 'SKU-PENDING', quantity: 3 },
      ],
    });

    expect(state.summaryMetrics.value.lineCount).toBe(2);
    expect(state.summaryMetrics.value.totalQuantity).toBe(5);
    expect(state.summaryMetrics.value.pendingLineCount).toBe(1);

    state.copyLine(0);

    expect(state.lines.value).toHaveLength(3);
    expect(state.lines.value[1]).toMatchObject({
      name: 'Desk',
      sku: 'SKU-DESK',
      quantity: 1,
    });

    state.updateLine(1, {
      ...state.lines.value[1],
      name: 'Desk Pro',
    });
    state.updateLine(2, {
      ...state.lines.value[2],
      name: 'Chair',
    });

    expect(state.summaryMetrics.value.pendingLineCount).toBe(0);

    expect(state.getSubmitData()).toMatchObject({
      name: 'Desk',
      quantity: 6,
      fileIds: ['file-1'],
      lines: [
        expect.objectContaining({ name: 'Desk', quantity: 2, sku: 'SKU-DESK' }),
        expect.objectContaining({ name: 'Desk Pro', quantity: 1, sku: 'SKU-DESK' }),
        expect.objectContaining({ name: 'Chair', quantity: 3, sku: 'SKU-PENDING' }),
      ],
    });
  });

  it('does not advance the client id sequence when normalizing an existing line', () => {
    const state = useOrderForm({ isSalesMode: false });
    const originalLine = { ...state.lines.value[0] };
    const originalIdNumber = Number(String(originalLine.clientId).split('-').pop());

    state.setLines([originalLine]);
    state.addLineAfter(0);

    const nextIdNumber = Number(String(state.lines.value[1].clientId).split('-').pop());

    expect(nextIdNumber).toBe(originalIdNumber + 1);
  });

  it('allows explicit null unbind and empty string clearing in updateLine without falling back to stale values', () => {
    const state = useOrderForm({ isSalesMode: false });

    state.fillForm({
      name: 'Top Form Legacy Name',
      sku: 'TOP-LEGACY-SKU',
      files: [{ id: 'file-1', url: '/file-1' }],
      lines: [
        {
          name: 'Bound Chair',
          sku: 'SKU-CHAIR',
          color: 'Walnut',
          quantity: 2,
          productId: 'prod-1',
          variantId: 'var-1',
          boundProduct: { id: 'prod-1', name: 'Bound Chair' },
          boundProductVariant: { color: 'Walnut' },
        },
      ],
    });

    // 1. 显式传 null 解绑商品与变体，绝不回退旧 productId/variantId
    state.updateLine(0, {
      ...state.lines.value[0],
      productId: null,
      variantId: null,
      boundProduct: null,
      boundProductVariant: null,
    });
    expect(state.lines.value[0].productId).toBeNull();
    expect(state.lines.value[0].variantId).toBeNull();
    expect(state.lines.value[0].boundProduct).toBeNull();
    expect(state.lines.value[0].boundProductVariant).toBeNull();

    // 2. 显式传空串清空文本字段，绝不回退旧值或顶层 form
    state.updateLine(0, {
      ...state.lines.value[0],
      name: '',
      sku: '',
      color: '',
    });
    expect(state.lines.value[0].name).toBe('');
    expect(state.lines.value[0].sku).toBe('');
    expect(state.lines.value[0].color).toBe('');
    expect(state.lineStates.value[0].line.name).toBe('');
    expect(state.lineStates.value[0].completion.status).toBe('empty');
  });

  it('does not pollute newly added blank lines with top-level form fields', () => {
    const state = useOrderForm({ isSalesMode: false });
    state.form.name = 'Top Level Name';
    state.form.brand = 'Top Brand';
    state.updateLine(0, { name: 'Line 1 Desk', quantity: 2 });

    state.addLineAfter(0);

    expect(state.lines.value).toHaveLength(2);
    expect(state.lineStates.value[1].line.name).toBe('');
    expect(state.lineStates.value[1].line.brand).toBe('');
    expect(state.lineStates.value[1].completion.status).toBe('empty');
  });
});
