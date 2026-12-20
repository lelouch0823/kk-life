/**
 * 命令幂等共享模块（路由层）
 *
 * 提供跨资源（订单创建、采购单、商品、订单行履约、收款/退款）一致的
 * "预留 → 单批原子提交（或执行+终结）→ 成功回调" 命令幂等模式。
 *
 * SOTA 架构保证（CORE-03）：
 * 1. 支持 `prepareAtomicBatch` 单批原子协议：将业务写 SQL + `buildFinalizeStatement(committed)`
 *    + `buildPreviousWriteAssertionStatement(db)` 合并为单次 `executeAtomicBatch` 原子提交，
 *    彻底消除“已入账但未 committed → stale 接管重跑双入账”窗口。
 * 2. `buildStoredFailureResponse` 严格区分 `AppError(<500)` 与未预期 5xx 异常，绝不把内部
 *    500 错误原文持久化或回放给客户端；`failedReplay` 一律抛出 `AppError` 经 `errorHandler` 返回。
 * 3. `getCommandScopeKey` 统一识别管理端 `user` 与销售端 `salesperson`。
 * 4. 支持可选 `beforeFinalize` 钩子以兼容并收敛多域幂等流程。
 */
import { CommandIdempotencyRepository } from '../../../../repositories/CommandIdempotencyRepository.js';
import { buildPreviousWriteAssertionStatement } from '../../../db/assertions.js';
import { executeAtomicBatch } from '../../../db/batch.js';
import { AppError, BadRequestError, ConflictError } from '../../errors.js';
import {
  parseStoredResponse,
  replayReservedCommand,
  resolveReservationOwnership,
  safeCleanupReservedCommand,
} from '../../../../services/order-procurement-shared.js';

export function normalizeRequestFingerprintValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeRequestFingerprintValue(item));
  }

  if (value && typeof value === 'object') {
    return Object.keys(value)
      .sort()
      .reduce((acc, key) => {
        const normalized = normalizeRequestFingerprintValue(value[key]);
        if (normalized !== undefined) {
          acc[key] = normalized;
        }
        return acc;
      }, {});
  }

  return value;
}

/**
 * 构建请求指纹（键排序 + 递归归一化，保证相同语义载荷得到相同指纹）
 */
export function buildRequestFingerprint(scope = {}) {
  return JSON.stringify(normalizeRequestFingerprintValue(scope));
}

/**
 * 按操作者隔离的命令作用域键（同时兼容管理端 user 与销售端 salesperson）
 */
export function getCommandScopeKey(c, commandType) {
  const userId = c?.get?.('user')?.id;
  const salespersonId = c?.get?.('salesperson')?.id;
  const actorId = userId
    ? String(userId).trim()
    : salespersonId
      ? `sp:${String(salespersonId).trim()}`
      : 'anonymous';
  return `${commandType}:${actorId || 'anonymous'}`;
}

export const DEFAULT_COMMAND_STALE_MS = 10 * 60 * 1000;

function resolveCommandStaleMs(env) {
  const raw = Number(env?.COMMAND_IDEMPOTENCY_STALE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_COMMAND_STALE_MS;
}

const IDEMPOTENCY_ERROR_MARKER = '__idempotencyError__';

function isClientSafeError(error) {
  return (
    error instanceof AppError &&
    Number.isInteger(error.statusCode) &&
    error.statusCode >= 400 &&
    error.statusCode < 500
  );
}

const RETRYABLE_CLIENT_STATUS_CODES = new Set([408, 409, 425, 429]);

/**
 * 确定性 4xx 客户端错误（P1-8：排除 408 超时 / 409 并发冲突 / 425 Too Early / 429 限流
 * 以及显式标记 `error.retryable === true` 的可重试错误）：
 * 仅确定性失败允许固化为 failedReplay；可重试冲突与 5xx 一律释放 in_flight 预留以便安全同键重试。
 */
function isDeterministicClientError(error) {
  return (
    isClientSafeError(error) &&
    !RETRYABLE_CLIENT_STATUS_CODES.has(error.statusCode) &&
    error?.retryable !== true
  );
}

/**
 * 脱敏构造可持久化的失败响应摘要：
 * 仅保留 `AppError` 且 `400 <= statusCode < 500` 的安全客户端文案；
 * 任何非 `AppError` 或 5xx 异常一律脱敏为 `'Internal Server Error'` / `500` / `'INTERNAL_ERROR'`。
 */
export function buildStoredFailureResponse(error) {
  if (isClientSafeError(error)) {
    return {
      [IDEMPOTENCY_ERROR_MARKER]: true,
      message: String(error.message || '请求处理失败').slice(0, 500),
      statusCode: error.statusCode,
      code: String(error.code || 'APP_ERROR'),
    };
  }
  return {
    [IDEMPOTENCY_ERROR_MARKER]: true,
    message: 'Internal Server Error',
    statusCode: 500,
    code: 'INTERNAL_ERROR',
  };
}

function isStoredFailureResponse(response) {
  return Boolean(response) && response[IDEMPOTENCY_ERROR_MARKER] === true;
}

/**
 * 将已存储的失败摘要还原为安全的 `AppError` 实例（防止历史遗留 5xx 脏消息泄露）。
 */
function toSafeReplayAppError(failedReplay) {
  const rawStatus = Number(failedReplay?.statusCode);
  const isClientStatus = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 500;
  if (isClientStatus) {
    return new AppError(
      String(failedReplay?.message || '命令执行失败').slice(0, 500),
      rawStatus,
      String(failedReplay?.code || 'COMMAND_FAILED')
    );
  }
  return new AppError('Internal Server Error', 500, 'INTERNAL_ERROR');
}

function isMissingKeyAllowed(env) {
  return String(env?.ALLOW_MISSING_IDEMPOTENCY_KEY ?? 'true').toLowerCase() !== 'false';
}

export async function reserveCommandForRoute(
  c,
  {
    commandType,
    scopeKey,
    requestFingerprint,
    mismatchMessage,
    inFlightMessage,
    requireIdempotencyKey = false,
  }
) {
  const commandIdempotencyRepo = new CommandIdempotencyRepository(c.env.DB, {
    staleMs: resolveCommandStaleMs(c.env),
  });
  const rawIdempotencyKey = String(c.req.header('Idempotency-Key') || '').trim();
  if (!rawIdempotencyKey && requireIdempotencyKey && !isMissingKeyAllowed(c.env)) {
    throw new BadRequestError(
      `${commandType} 为资金/库存类命令，必须携带 Idempotency-Key 请求头以保证重试幂等`
    );
  }
  const idempotencyKey = rawIdempotencyKey || crypto.randomUUID();
  const reservation = await commandIdempotencyRepo.reserveCommand(
    commandType,
    scopeKey || getCommandScopeKey(c, commandType),
    idempotencyKey,
    requestFingerprint
  );

  if (reservation?.existing) {
    if (reservation.record?.request_fingerprint !== requestFingerprint) {
      throw new BadRequestError(mismatchMessage || '同一个幂等键不能提交不同请求');
    }

    const storedResponse = parseStoredResponse(reservation.record?.response_json);
    if (reservation.record?.status === 'failed' && storedResponse) {
      if (isStoredFailureResponse(storedResponse)) {
        return {
          replay: null,
          resume: null,
          failedReplay: storedResponse,
          reservation,
          commandIdempotencyRepo,
        };
      }
      if (typeof commandIdempotencyRepo.claimFailedCommandForResume === 'function') {
        const claimed = await commandIdempotencyRepo.claimFailedCommandForResume(
          reservation.record?.command_id
        );
        if (!claimed) {
          const latest =
            typeof commandIdempotencyRepo.findByCommandId === 'function'
              ? await commandIdempotencyRepo.findByCommandId(reservation.record?.command_id)
              : null;
          if (latest?.status === 'committed') {
            return {
              replay: replayReservedCommand(
                { existing: true, record: latest },
                requestFingerprint,
                { mismatchMessage, inFlightMessage }
              ),
              resume: null,
              failedReplay: null,
              reservation: { ...reservation, record: latest },
              commandIdempotencyRepo,
            };
          }
          throw new ConflictError(inFlightMessage || '当前幂等键对应的命令仍在处理中');
        }
      }
      return {
        replay: null,
        resume: storedResponse,
        failedReplay: null,
        reservation,
        commandIdempotencyRepo,
      };
    }

    return {
      replay: replayReservedCommand(reservation, requestFingerprint, {
        mismatchMessage,
        inFlightMessage,
      }),
      resume: null,
      failedReplay: null,
      reservation,
      commandIdempotencyRepo,
    };
  }

  return {
    replay: null,
    resume: null,
    failedReplay: null,
    reservation,
    commandIdempotencyRepo,
  };
}

/**
 * 通用幂等命令执行器：
 * - 单批原子模式（推荐，资金/库存命令必选）：传入 `prepareAtomicBatch({ reservation, finalizeStatement })`，
 *   返回 `{ statements, responseBody, includesFinalize? }`；执行器自动将 `statements` + `finalizeStatement`
 *   + `buildPreviousWriteAssertionStatement(db)` 合并经 `executeAtomicBatch` 原子提交。
 * - 常规执行模式：传入 `execute({ reservation })` 与可选 `beforeFinalize(responseBody, meta)`。
 */
export async function runIdempotentCommand(
  c,
  {
    commandType,
    scopeKey = null,
    requestFingerprint,
    mismatchMessage,
    inFlightMessage,
    successStatus = 200,
    execute = null,
    prepareAtomicBatch = null,
    beforeFinalize = null,
    onSuccess = null,
    mapDomainError = null,
    requireIdempotencyKey = false,
    deleteReservationOnFailure = false,
    persistServerErrors = false,
  }
) {
  const { replay, resume, failedReplay, reservation, commandIdempotencyRepo } =
    await reserveCommandForRoute(c, {
      commandType,
      scopeKey,
      requestFingerprint,
      mismatchMessage,
      inFlightMessage,
      requireIdempotencyKey,
    });

  if (replay) {
    return c.json(replay, successStatus);
  }

  // 同键重试命中 execute 失败终态：一律抛 AppError 经全局 errorHandler 统一返回（补 traceId + 失败审计）
  if (failedReplay) {
    throw toSafeReplayAppError(failedReplay);
  }

  const ownsReservation = resolveReservationOwnership(reservation);
  const commandId = reservation.record?.command_id;
  let responseBody = null;
  let committed = false;
  let atomicBatchExecuted = false;

  try {
    if (resume) {
      if (typeof beforeFinalize === 'function') {
        await beforeFinalize(resume, { reservation, isResume: true });
      }
      const finalizeResult = await commandIdempotencyRepo
        .buildFinalizeStatement(commandId, resume)
        .run();
      if (
        finalizeResult?.meta &&
        finalizeResult.meta.changes !== undefined &&
        Number(finalizeResult.meta.changes) !== 1
      ) {
        throw new ConflictError(inFlightMessage || '幂等命令状态已变更，请重试');
      }
      committed = true;
      if (typeof onSuccess === 'function') {
        await onSuccess(resume, { isResume: true });
      }
      return c.json(resume, successStatus);
    }

    if (typeof prepareAtomicBatch === 'function') {
      const buildFinalize = (body, status = 'committed', options = {}) =>
        commandIdempotencyRepo.buildFinalizeStatement(commandId, body, status, options);

      const prepared = await prepareAtomicBatch({
        reservation,
        finalizeStatement: buildFinalize,
      });

      const statements = Array.isArray(prepared?.statements) ? [...prepared.statements] : [];
      responseBody = prepared?.responseBody;

      if (typeof beforeFinalize === 'function') {
        await beforeFinalize(responseBody, { reservation, isResume: false });
      }

      if (!prepared?.includesFinalize) {
        statements.push(buildFinalize(responseBody, 'committed'));
        statements.push(buildPreviousWriteAssertionStatement(c.env.DB));
      }

      atomicBatchExecuted = true;
      await executeAtomicBatch(c.env.DB, statements);
      committed = true;

      if (typeof onSuccess === 'function') {
        await onSuccess(responseBody, { isResume: false });
      }

      return c.json(responseBody, successStatus);
    }

    responseBody = await execute({ reservation });

    if (typeof beforeFinalize === 'function') {
      await beforeFinalize(responseBody, { reservation, isResume: false });
    }

    const finalizeResult = await commandIdempotencyRepo
      .buildFinalizeStatement(commandId, responseBody)
      .run();
    if (
      finalizeResult?.meta &&
      finalizeResult.meta.changes !== undefined &&
      Number(finalizeResult.meta.changes) !== 1
    ) {
      throw new ConflictError(inFlightMessage || '幂等命令状态已变更，请重试');
    }
    committed = true;

    if (typeof onSuccess === 'function') {
      await onSuccess(responseBody, { isResume: false });
    }

    return c.json(responseBody, successStatus);
  } catch (error) {
    if (committed) {
      console.error(`${commandType} onSuccess failed after commit:`, error);
      return c.json(responseBody ?? resume, successStatus);
    }

    if (resume) {
      try {
        await commandIdempotencyRepo
          .buildFinalizeStatement(commandId, resume, 'failed')
          .run();
      } catch (finalizeError) {
        console.error(`${commandType} resume rollback to failed failed:`, finalizeError);
      }
      if (typeof mapDomainError === 'function') {
        return mapDomainError(error);
      }
      throw error;
    }

    // 常规 execute 已成功产生 responseBody，但在 beforeFinalize / finalize 阶段失败：
    // 存入 responseBody 标 failed 以便重试走 resume；但原子批处理失败时整个批处理已回滚，绝不可存 responseBody 当作部分成功！
    if (responseBody && !atomicBatchExecuted && typeof prepareAtomicBatch !== 'function') {
      try {
        await commandIdempotencyRepo
          .buildFinalizeStatement(commandId, responseBody, 'failed')
          .run();
      } catch (finalizeError) {
        console.error(`${commandType} idempotency finalize failed:`, finalizeError);
      }
      throw error;
    }

    if (!resume) {
      const shouldPersistFailure =
        !deleteReservationOnFailure &&
        (isDeterministicClientError(error) || persistServerErrors);
      if (shouldPersistFailure) {
        try {
          await commandIdempotencyRepo
            .buildFinalizeStatement(commandId, buildStoredFailureResponse(error), 'failed')
            .run();
        } catch (finalizeError) {
          console.error(`${commandType} idempotency finalize failed:`, finalizeError);
        }
      } else {
        await safeCleanupReservedCommand(
          {
            commandIdempotencyRepo,
            db: c.env.DB,
            ownsReservation,
            commandId,
          },
          commandType
        );
      }
    }

    if (typeof mapDomainError === 'function') {
      return mapDomainError(error);
    }
    throw error;
  }
}
