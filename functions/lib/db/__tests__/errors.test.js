import { describe, expect, it } from 'vitest';
import {
  isUniqueConstraintError,
  isForeignKeyError,
  isNotNullError,
  isMissingColumnError,
} from '../errors.js';

describe('lib/db/errors', () => {
  it('matches only UNIQUE constraint failures in isUniqueConstraintError', () => {
    expect(
      isUniqueConstraintError(new Error('D1_ERROR: UNIQUE constraint failed: users.email'))
    ).toBe(true);
    expect(
      isUniqueConstraintError(new Error('D1_ERROR: CHECK constraint failed: on_hand >= 0'))
    ).toBe(false);
    expect(
      isUniqueConstraintError(new Error('D1_ERROR: NOT NULL constraint failed: orders.order_no'))
    ).toBe(false);
    expect(
      isUniqueConstraintError(new Error('D1_ERROR: FOREIGN KEY constraint failed'))
    ).toBe(false);
  });

  it('keeps helper classifications for foreign key, not null, and missing column errors', () => {
    expect(isForeignKeyError(new Error('FOREIGN KEY constraint failed'))).toBe(true);
    expect(isNotNullError(new Error('NOT NULL constraint failed'))).toBe(true);
    expect(isMissingColumnError(new Error('no such column: foo'), ['foo'])).toBe(true);
  });
});
