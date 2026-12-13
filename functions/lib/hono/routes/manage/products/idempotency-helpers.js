import { scheduleProductCacheInvalidation } from '../../../../../services/_shared/cache-invalidation.js';
import { getIdempotencyKey as _getIdempotencyKey } from '../../_shared/outbox-helpers.js';
import {
  buildRequestFingerprint as _buildRequestFingerprint,
  getCommandScopeKey as _getCommandScopeKey,
  reserveCommandForRoute as _reserveCommandForRoute,
  runIdempotentCommand as _runIdempotentCommand,
} from '../../_shared/command-idempotency.js';

/** 重新导出规范版本，保持既有跨模块导入契约不变（orders/purchase-orders 仍引用 isDuplicateOutboxIdempotencyError） */
export const getIdempotencyKey = _getIdempotencyKey;
export const buildRequestFingerprint = _buildRequestFingerprint;
export const getCommandScopeKey = _getCommandScopeKey;

export function isDuplicateOutboxIdempotencyError(error) {
  const message = String(error?.message || error || '').toLowerCase();
  return (
    message.includes('unique constraint failed') &&
    (message.includes('domain_outbox.idempotency_key') ||
      message.includes('idx_domain_outbox_idempotency_key'))
  );
}

export async function publishProductCacheEvent(
  c,
  eventType,
  productIds,
  { commandId, correlationId } = {}
) {
  try {
    await scheduleProductCacheInvalidation(
      c,
      {
        eventType,
        productIds,
      },
      {
        commandId,
        correlationId,
      }
    );
  } catch (error) {
    if (!isDuplicateOutboxIdempotencyError(error)) {
      throw error;
    }
  }
}

export async function reserveProductCommand(
  c,
  { commandType, requestFingerprint, mismatchMessage, inFlightMessage }
) {
  return _reserveCommandForRoute(c, {
    commandType,
    requestFingerprint,
    mismatchMessage,
    inFlightMessage,
  });
}

/**
 * CAT-06: 收敛至共享 `routes/_shared/command-idempotency.js`（via `beforeFinalize`），
 * 消除商品域与共享幂等执行器的状态机分叉并继承安全的 failedReplay 脱敏协议。
 */
export async function runIdempotentCommand(
  c,
  {
    commandType,
    requestFingerprint,
    mismatchMessage,
    inFlightMessage,
    successStatus = 200,
    execute,
    publish = null,
    onSuccess = null,
    mapDomainError = null,
  }
) {
  return _runIdempotentCommand(c, {
    commandType,
    requestFingerprint,
    mismatchMessage,
    inFlightMessage,
    successStatus,
    execute,
    beforeFinalize:
      typeof publish === 'function'
        ? async (responseBody, { reservation, isResume }) => {
            await publish({ responseBody, reservation, isResume });
          }
        : null,
    onSuccess,
    mapDomainError,
    deleteReservationOnFailure: true,
  });
}
