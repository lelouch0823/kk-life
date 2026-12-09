import { describe, it, expect } from 'vitest';
import { CreateOrderSchema } from '../sales.js';

describe('CreateOrderSchema', () => {
  it('accepts variantId for variant-bound orders', () => {
    const payload = CreateOrderSchema.parse({
      name: 'Product A',
      quantity: 1,
      fileIds: [],
      productId: 'p1',
      variantId: 'v1',
    });

    expect(payload.variantId).toBe('v1');
    expect(payload.productId).toBe('p1');
  });

  it('accepts multiline pre-order payloads with stockSnapshot and rejects empty lines', () => {
    const payload = CreateOrderSchema.parse({
      fileIds: [],
      lines: [
        { name: 'Line A', productId: 'p1', variantId: 'v1', quantity: 2, stockSnapshot: 12 },
        { name: 'Line B', productId: 'p2', variantId: 'v2', quantity: 3, stockSnapshot: 0 },
      ],
    });
    expect(payload.lines).toHaveLength(2);
    expect(payload.lines[0].stockSnapshot).toBe(12);
    expect(payload.lines[1].stockSnapshot).toBe(0);

    expect(() =>
      CreateOrderSchema.parse({
        name: 'Product A',
        quantity: 1,
        fileIds: [],
        lines: [],
      })
    ).toThrow();
  });
});
