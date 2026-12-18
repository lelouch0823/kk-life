import { describe, expect, it } from 'vitest';
import {
  extractVariantMirrorFields,
  selectDimensionOption,
} from '../minisales/miniprogram/subpackages/catalog/pages/product-detail/controller.ts';

describe('minisales product binding & multi-dimension variant resolution', () => {
  it('maps bound color and material from dimension labels and auto-switches incompatible combinations', () => {
    const detail = {
      id: 'p-1',
      name: 'Tee',
      brand: 'ACME',
      series: 'S1',
      dimensionMap: {
        'dim-color': 'Color',
        'dim-material': '材质',
        'dim-size': 'Size',
      },
      dimensions: [
        { id: 'dim-color', name: 'Color', isColor: true, values: ['Red', 'Black'] },
        { id: 'dim-material', name: '材质', isColor: false, values: ['Cotton', 'Wool'] },
        { id: 'dim-size', name: 'Size', isColor: false, values: ['L', 'M'] },
      ],
      variants: [
        {
          id: 'v-1',
          sku: 'SKU-1',
          inStock: true,
          availableQuantity: 4,
          replenishmentQuantity: 0,
          optionsValues: {
            'dim-color': 'Red',
            'dim-material': 'Cotton',
            'dim-size': 'L',
          },
        },
        {
          id: 'v-2',
          sku: 'SKU-2',
          inStock: false,
          availableQuantity: 0,
          replenishmentQuantity: 2,
          optionsValues: {
            'dim-color': 'Black',
            'dim-material': 'Wool',
            'dim-size': 'M',
          },
        },
      ],
    };

    const selected = selectDimensionOption(
      detail,
      { 'dim-color': 'Red', 'dim-material': 'Cotton', 'dim-size': 'L' },
      'dim-color',
      'Black'
    );
    expect(selected.autoSwitched).toBe(true);
    expect(selected.variant?.id).toBe('v-2');

    const mirrors = extractVariantMirrorFields(detail, detail.variants[0]);
    expect(mirrors).toEqual({
      color: 'Red',
      material: 'Cotton',
      size: 'L',
    });
  });
});
