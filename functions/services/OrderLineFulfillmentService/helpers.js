import { BadRequestError, ConflictError } from '../../lib/hono/errors.js';
import {
  buildBooleanAssertionStatement,
  buildPreviousWriteAssertionStatement,
} from '../../lib/db/assertions.js';
import { executeAtomicBatch } from '../../lib/db/batch.js';
import { isPreviousWriteAssertionError as isDbPreviousWriteAssertionError } from '../../lib/db/errors.js';
import { toNonNegativeInt } from '../../api/utils/number.js';
import { buildOrderLineProjectionStatement } from '../order-line-shared.js';
import { normalizeInventoryWriteError } from '../_shared/inventory-write-statements.js';

export { buildBooleanAssertionStatement, buildPreviousWriteAssertionStatement };

export function getRemainingLineQuantity(line) {
  return Math.max(
    toNonNegativeInt(line.ordered_qty) -
      toNonNegativeInt(line.cancelled_qty) -
      toNonNegativeInt(line.shipped_qty),
    0
  );
}

export function getReadyLineQuantity(line) {
  return Math.max(
    toNonNegativeInt(line.received_qty) -
      toNonNegativeInt(line.shipped_qty) -
      toNonNegativeInt(line.reserved_qty),
    0
  );
}

export function getAllocationRemaining(allocation = {}) {
  return Math.max(
    toNonNegativeInt(allocation.allocated_qty) - toNonNegativeInt(allocation.released_qty),
    0
  );
}

export const RETURN_REASON_CODES = Object.freeze([
  'customer_refused',
  'wrong_item',
  'damage',
  'quality_issue',
  'logistics_failure',
  'other',
]);

export function parseReturnReason(value) {
  const normalized = String(value || '')
    .trim()
    .toLowerCase();
  if (!RETURN_REASON_CODES.includes(normalized)) {
    throw new BadRequestError('returns require a valid return reason code');
  }
  return normalized;
}

export function normalizeLedgerNote(value) {
  return String(value || '').trim();
}

export function buildGuardedLineProjectionStatement(
  db,
  line,
  nextLineState,
  timestamp,
  { allowTerminalOrder = false, guardUnship = false, excludeTerminalStatuses = false } = {}
) {
  return buildOrderLineProjectionStatement(
    db,
    {
      ...nextLineState,
      id: line.line_id,
      order_id: line.order_id,
    },
    {
      ...line,
      id: line.line_id,
      order_id: line.order_id,
    },
    timestamp,
    {
      guardProjectionState: true,
      guardActiveOrder: !allowTerminalOrder && !guardUnship,
      excludeTerminalStatuses,
      guardUnarchivedOrder: allowTerminalOrder,
      guardUnshippedOrder: guardUnship,
    }
  );
}

export function isPreviousWriteAssertionError(error) {
  return isDbPreviousWriteAssertionError(error);
}

export function mapFulfillmentBatchError(error, conflictMessage) {
  if (isPreviousWriteAssertionError(error)) {
    return new ConflictError(conflictMessage);
  }
  // 库存余额越限（0099 CHECK 约束）→ 409，防止把约束错误当 500 暴露
  return normalizeInventoryWriteError(error, '库存不足或预留越限，操作已回滚');
}

export async function runGuardedBatch(db, statements, conflictMessage) {
  try {
    return await executeAtomicBatch(db, statements);
  } catch (error) {
    throw mapFulfillmentBatchError(error, conflictMessage);
  }
}
