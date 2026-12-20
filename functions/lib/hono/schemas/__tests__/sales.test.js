import { describe, it, expect } from 'vitest';
import {
  AddCommentSchema,
  CreateOrderSchema,
  SalesLoginSchema,
  UpdateSalesOrderSchema,
} from '../sales.js';

describe('Sales Schemas', () => {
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

  it('accepts expectedUpdatedAt optimistic lock in UpdateSalesOrderSchema while remaining strict against unknown keys', () => {
    const parsed = UpdateSalesOrderSchema.parse({
      reason: '  客户修改尺码  ',
      expectedUpdatedAt: 1710000000000,
      updates: { size: 'M', remark: '加急' },
    });
    expect(parsed.reason).toBe('客户修改尺码');
    expect(parsed.expectedUpdatedAt).toBe(1710000000000);

    expect(() =>
      UpdateSalesOrderSchema.parse({
        reason: '   ',
        updates: { size: 'M' },
      })
    ).toThrow();

    expect(() =>
      UpdateSalesOrderSchema.parse({
        reason: 'valid',
        unexpectedField: true,
      })
    ).toThrow();
  });

  it('trims AddCommentSchema and rejects whitespace-only comments or oversized login passwords', () => {
    expect(AddCommentSchema.parse({ comment: '  需要尽快确认  ' })).toEqual({
      comment: '需要尽快确认',
    });
    expect(() => AddCommentSchema.parse({ comment: '    ' })).toThrow();
    expect(() => AddCommentSchema.parse({ comment: 'x'.repeat(2001) })).toThrow();

    expect(() =>
      SalesLoginSchema.parse({
        username: '13800138000',
        password: 'p'.repeat(257),
      })
    ).toThrow();
  });
});
