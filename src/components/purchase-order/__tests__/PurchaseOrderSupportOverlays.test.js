import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';

const readSource = (relativePath) => readFileSync(resolve(process.cwd(), relativePath), 'utf8');

describe('PurchaseOrderSupportOverlays', () => {
  it('delegates product detail, order picker, and product picker with parent-driven submitting state', () => {
    const source = readSource('src/components/purchase-order/PurchaseOrderSupportOverlays.vue');

    expect(source).toContain('<ProductDetailModal');
    expect(source).toContain('<OrderPickerModal');
    expect(source).toContain('<ProductPickerModal');
    expect(source).toContain(':submitting="pickerSubmitting"');
    expect(source).not.toContain('variant="warning"');
    expect(source).not.toContain('showShortageConfirm');
  });
});
