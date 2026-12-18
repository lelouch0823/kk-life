import { describe, expect, it } from 'vitest';
import { extractVariantMirrorFields } from '../minisales/miniprogram/subpackages/catalog/pages/product-detail/controller.ts';

describe('minisales product binding mirror field mapping', () => {
  it('maps color and material by dimension labels instead of raw option keys', () => {
    const mirrors = extractVariantMirrorFields(
      {
        dimensionMap: {
          'dim-color': 'Color',
          'dim-material': '材质',
          'dim-size': 'Size',
        },
      },
      {
        optionsValues: {
          'dim-color': 'Red',
          'dim-material': 'Cotton',
          'dim-size': 'L',
        },
      }
    );

    expect(mirrors).toEqual({
      color: 'Red',
      material: 'Cotton',
      size: 'L',
    });
  });

  it('falls back to raw option keys when no dimension map is present', () => {
    const mirrors = extractVariantMirrorFields(
      {
        dimensionMap: {},
      },
      {
        optionsValues: {
          color: 'Black',
          size: 'XL',
        },
      }
    );

    expect(mirrors).toEqual({
      color: 'Black',
      material: '',
      size: 'XL',
    });
  });
});
