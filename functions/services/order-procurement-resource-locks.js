import { BadRequestError, ConflictError } from '../lib/hono/errors.js';

const RESOURCE_LOCK_IDEMPOTENCY_KEY = '__resource_lock__';
// 锁的 stale 窗口：持有进程崩溃后遗留的孤儿锁在该窗口后可被后续命令接管。
// 正常完成的锁随业务写入同批次删除，不会存活到窗口期；收货命令本身在秒级完成，
// 10 分钟的窗口对正常并发是安全的。
const RESOURCE_LOCK_STALE_MS = 10 * 60 * 1000;

/**
 * 全局采购资源锁层级（所有多锁请求严格按此顺序加锁，消除跨操作死锁环）：
 * 1. purchase_order（整单互斥锁）
 * 2. purchase_order_item（按字典序）
 * 3. receipt（按字典序）
 * 4. pre_order（按字典序）
 * 5. purchase_order_allocate（兼容旧锁别名）
 */
export const PROCUREMENT_LOCK_HIERARCHY = Object.freeze([
  'purchase_order',
  'purchase_order_item',
  'receipt',
  'pre_order',
  'purchase_order_allocate',
]);

const RESOURCE_LOCK_DEFINITIONS = {
  purchase_order: {
    commandType: 'purchase_order_lock',
    conflictMessage: '该采购单正在被其他操作处理，请稍后重试',
  },
  purchase_order_item: {
    commandType: 'purchase_receipt_item_lock',
    conflictMessage: '采购单明细收货进度已变化，请刷新后重试',
  },
  receipt: {
    commandType: 'purchase_receipt_reversal_lock',
    conflictMessage: '收货记录冲销进度已变化，请刷新后重试',
  },
  // 从预订单创建采购单时锁定预订单，防止并发 createFromOrders 对同一预订单双重建单
  pre_order: {
    commandType: 'purchase_pre_order_lock',
    conflictMessage: '该预订单正在被其他采购操作处理，请刷新后重试',
  },
  // 兼容别名：新代码统一走 purchase_order 整单锁
  purchase_order_allocate: {
    commandType: 'purchase_order_allocate_lock',
    conflictMessage: '该采购单的成本分摊正在执行中，请稍后重试',
  },
};

function normalizeResourceIds(resourceIds = []) {
  return [
    ...new Set(
      (Array.isArray(resourceIds) ? resourceIds : [])
        .map((resourceId) => String(resourceId || '').trim())
        .filter(Boolean)
    ),
  ].sort();
}

function requireResourceLockDefinition(resourceType) {
  const definition = RESOURCE_LOCK_DEFINITIONS[resourceType];
  if (!definition) {
    throw new BadRequestError(`unsupported procurement resource lock type: ${resourceType}`);
  }
  return definition;
}

export function buildProcurementResourceLockReleaseStatements({
  commandIdempotencyRepo,
  lockRecords = [],
} = {}) {
  return lockRecords
    .filter((lockRecord) => lockRecord?.command_id)
    .map((lockRecord) => {
      if (typeof commandIdempotencyRepo.buildReleaseResourceLockStatement === 'function') {
        return commandIdempotencyRepo.buildReleaseResourceLockStatement(lockRecord.command_id);
      }
      return commandIdempotencyRepo.buildDeleteStatement(lockRecord.command_id);
    });
}

export async function releaseProcurementResourceLocks({
  commandIdempotencyRepo,
  lockRecords = [],
} = {}) {
  for (const statement of buildProcurementResourceLockReleaseStatements({
    commandIdempotencyRepo,
    lockRecords,
  })) {
    try {
      await statement.run();
    } catch (releaseError) {
      // 容错单条锁释放失败，确保继续释放剩余已持有的锁，绝不因前一条失败遗弃后续锁
      console.error('[ProcurementLock] Failed to release lock statement:', releaseError);
    }
  }
}

export async function acquireProcurementResourceLocks({
  commandIdempotencyRepo,
  resourceType,
  resourceIds = [],
  timestamp,
  commandId,
  uuid = () => crypto.randomUUID(),
} = {}) {
  const definition = requireResourceLockDefinition(resourceType);
  const normalizedIds = normalizeResourceIds(resourceIds);
  const acquiredLocks = [];

  try {
    for (const [index, resourceId] of normalizedIds.entries()) {
      const lockRecord = {
        id: uuid(),
        command_type: definition.commandType,
        scope_key: resourceId,
        idempotency_key: RESOURCE_LOCK_IDEMPOTENCY_KEY,
        command_id: `${commandId}:${resourceType}-lock:${index + 1}`,
        request_fingerprint: JSON.stringify({
          resource_type: resourceType,
          resource_id: resourceId,
          command_id: commandId,
        }),
        response_json: null,
        status: 'in_flight',
        created_at: timestamp,
        updated_at: timestamp,
      };
      let insertResult = await commandIdempotencyRepo.buildInsertStatement(lockRecord).run();

      if (Number(insertResult?.meta?.changes || 0) !== 1) {
        // 插入冲突：可能是并发命令持锁，也可能是进程崩溃遗留的孤儿锁。
        // 先尝试接管超过 stale 窗口的 in_flight 锁（自愈），接管成功则重试一次插入；
        // 仍失败则回滚本次已获取的锁并报告 409 冲突。
        const stealResult = await commandIdempotencyRepo
          .buildStealStaleLockStatement({
            commandType: definition.commandType,
            scopeKey: resourceId,
            idempotencyKey: RESOURCE_LOCK_IDEMPOTENCY_KEY,
            staleBefore: timestamp - RESOURCE_LOCK_STALE_MS,
          })
          .run();

        if (Number(stealResult?.meta?.changes || 0) === 1) {
          console.warn(
            `[ProcurementLock] Stole stale lock (${resourceType}=${resourceId}, older than ${RESOURCE_LOCK_STALE_MS}ms)`
          );
          insertResult = await commandIdempotencyRepo.buildInsertStatement(lockRecord).run();
        }
      }

      if (Number(insertResult?.meta?.changes || 0) !== 1) {
        throw new ConflictError(definition.conflictMessage);
      }

      acquiredLocks.push(lockRecord);
    }
  } catch (error) {
    if (acquiredLocks.length > 0) {
      await releaseProcurementResourceLocks({
        commandIdempotencyRepo,
        lockRecords: acquiredLocks,
      });
    }
    throw error;
  }

  return acquiredLocks;
}

/**
 * 按全局锁层级（purchase_order -> purchase_order_item -> receipt -> pre_order）有序获取多组资源锁。
 * 任一层级冲突时自动释放已获取的全部低层级/同层级锁。
 */
export async function acquireProcurementLockHierarchy({
  commandIdempotencyRepo,
  locks = [],
  timestamp = Date.now(),
  commandId = crypto.randomUUID(),
  uuid = () => crypto.randomUUID(),
} = {}) {
  const grouped = new Map();
  for (const entry of Array.isArray(locks) ? locks : []) {
    if (!entry?.resourceType) continue;
    requireResourceLockDefinition(entry.resourceType);
    const ids = normalizeResourceIds(entry.resourceIds || []);
    if (ids.length === 0) continue;
    const existing = grouped.get(entry.resourceType) || [];
    grouped.set(entry.resourceType, [...existing, ...ids]);
  }

  const acquiredLocks = [];
  try {
    for (const resourceType of PROCUREMENT_LOCK_HIERARCHY) {
      const resourceIds = grouped.get(resourceType);
      if (!resourceIds || resourceIds.length === 0) continue;
      const tierLocks = await acquireProcurementResourceLocks({
        commandIdempotencyRepo,
        resourceType,
        resourceIds,
        timestamp,
        commandId,
        uuid,
      });
      acquiredLocks.push(...tierLocks);
    }
  } catch (error) {
    if (acquiredLocks.length > 0) {
      await releaseProcurementResourceLocks({
        commandIdempotencyRepo,
        lockRecords: acquiredLocks,
      });
    }
    throw error;
  }

  return acquiredLocks;
}

/**
 * 在采购资源锁保护下执行临界区。
 * 若回调已将 `lockReleaseStatements` 拼入原子 batch 并成功提交，可调用 `markReleasedInBatch()`
 * 跳过 finally 中的冗余释放；否则无论成功或异常均在 finally 中兜底释放全部锁。
 */
export async function withProcurementLocks({
  commandIdempotencyRepo,
  locks = [],
  timestamp = Date.now(),
  commandId = crypto.randomUUID(),
  uuid = () => crypto.randomUUID(),
  fn,
} = {}) {
  const lockRecords = await acquireProcurementLockHierarchy({
    commandIdempotencyRepo,
    locks,
    timestamp,
    commandId,
    uuid,
  });

  let releasedInBatch = false;
  const markReleasedInBatch = () => {
    releasedInBatch = true;
  };

  try {
    return await fn({
      lockRecords,
      lockReleaseStatements: buildProcurementResourceLockReleaseStatements({
        commandIdempotencyRepo,
        lockRecords,
      }),
      markReleasedInBatch,
    });
  } finally {
    if (!releasedInBatch && lockRecords.length > 0) {
      await releaseProcurementResourceLocks({
        commandIdempotencyRepo,
        lockRecords,
      });
    }
  }
}

/**
 * 在整单 `purchase_order` 锁（及可选 `pre_order` 锁）保护下执行临界区。
 */
export async function withPurchaseOrderLock({
  commandIdempotencyRepo,
  poId,
  itemIds = [],
  receiptIds = [],
  preOrderIds = [],
  timestamp = Date.now(),
  commandId = crypto.randomUUID(),
  uuid = () => crypto.randomUUID(),
  fn,
} = {}) {
  const locks = [];
  if (poId) locks.push({ resourceType: 'purchase_order', resourceIds: [poId] });
  if (itemIds?.length) locks.push({ resourceType: 'purchase_order_item', resourceIds: itemIds });
  if (receiptIds?.length) locks.push({ resourceType: 'receipt', resourceIds: receiptIds });
  if (preOrderIds?.length) locks.push({ resourceType: 'pre_order', resourceIds: preOrderIds });

  return withProcurementLocks({
    commandIdempotencyRepo,
    locks,
    timestamp,
    commandId,
    uuid,
    fn,
  });
}
