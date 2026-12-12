import { describe, expect, it } from 'vitest';
import {
  isUniqueConstraintError,
  isForeignKeyError,
  isNotNullError,
  isMissingColumnError,
  isPreviousWriteAssertionError,
  isCheckConstraintError,
  isBusyError,
  isD1QuotaExceededError,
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

  it('uses identifier boundary matching in isMissingColumnError to prevent substring false positives', () => {
    expect(isMissingColumnError(new Error('no such column: foo'), ['foo'])).toBe(true);
    expect(isMissingColumnError(new Error('D1_ERROR: no such column: orders.id'), ['id'])).toBe(
      true
    );
    expect(isMissingColumnError(new Error('no such column: "receiver"'), ['receiver'])).toBe(true);
    expect(isMissingColumnError(new Error('no such column: any_col'))).toBe(true);
    // 边界回归：id 不得误命中 order_id / product_id / identity
    expect(isMissingColumnError(new Error('no such column: order_id'), ['id'])).toBe(false);
    expect(isMissingColumnError(new Error('no such column: product_id'), ['id'])).toBe(false);
    expect(isMissingColumnError(new Error('no such column: identity'), ['id'])).toBe(false);
    // 不得误命中前缀本身中的 "column"
    expect(isMissingColumnError(new Error('no such column: foo'), ['column'])).toBe(false);
    expect(isMissingColumnError(new Error('syntax error near foo'), ['foo'])).toBe(false);
  });

  it('classifies foreign key, not null, previous-write assertion, check constraint, and busy errors', () => {
    expect(isForeignKeyError(new Error('FOREIGN KEY constraint failed'))).toBe(true);
    expect(isNotNullError(new Error('NOT NULL constraint failed'))).toBe(true);

    expect(isPreviousWriteAssertionError(new Error('D1_ERROR: malformed JSON'))).toBe(true);
    expect(isPreviousWriteAssertionError('malformed json')).toBe(true);
    expect(isPreviousWriteAssertionError(new Error('UNIQUE constraint failed'))).toBe(false);

    expect(
      isCheckConstraintError(new Error('D1_ERROR: CHECK constraint failed: on_hand >= 0'))
    ).toBe(true);
    expect(isCheckConstraintError(new Error('UNIQUE constraint failed'))).toBe(false);

    expect(isBusyError(new Error('SQLITE_BUSY: database is locked'))).toBe(true);
    expect(isBusyError(new Error('D1_ERROR: database is busy'))).toBe(true);
    expect(isBusyError(new Error('database is locked'))).toBe(true);
    expect(isBusyError(new Error('no such table: foo'))).toBe(false);
  });

  it('detects Cloudflare D1 quota exceeded errors without matching generic errors', () => {
    expect(
      isD1QuotaExceededError(
        new Error(
          "D1_ERROR: Your account has exceeded D1's free tier daily row write limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue."
        )
      )
    ).toBe(true);
    expect(
      isD1QuotaExceededError(
        new Error("D1_ERROR: Your account has exceeded D1's free tier daily row read limit.")
      )
    ).toBe(true);
    expect(isD1QuotaExceededError(new Error('D1_ERROR: quota exceeded'))).toBe(true);
    expect(isD1QuotaExceededError(new Error('D1_ERROR: UNIQUE constraint failed'))).toBe(false);
    expect(isD1QuotaExceededError(new Error('network timeout'))).toBe(false);
  });
});
