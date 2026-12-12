import { BadRequestError, ConflictError } from '../lib/hono/errors.js';

const RESOURCE_LOCK_IDEMPOTENCY_KEY = '__resource_lock__';
// 锁的 stale 窗口：持有进程崩溃后遗留的孤儿锁在该窗口后可被后续命令接管。
// 正常完成的锁随业务写入同批次删除，不会存活到窗口期；收货命令本身在秒级完成，
// 10 分钟的窗口对正常并发是安全的。
const RESOURCE_LOCK_STALE_MS = 10 * 60 * 1000;
const RESOURCE_LOCK_DEFINITIONS = {
  purchase_order_item: {
    commandType: 'purchase_receipt_item_lock',
    conflictMessage: '采购单明细收货进度已变化，请刷新后重试',
  },
  receipt: {
    commandType: 'purchase_receipt_reversal_lock',
    conflictMessage: '收货记录冲销进度已变化，请刷新后重试',
  },
  // C-M2：从预订单创建采购单时锁定预订单，防止并发 createFromOrders
  // 对同一预订单双重建单（check-then-act 的绑定校验挡不住并发窗口）
  pre_order: {
    commandType: 'purchase_pre_order_lock',
    conflictMessage: '该预订单正在被其他采购操作处理，请刷新后重试',
  },
  // 审查发现 6：手动成本分摊的互斥锁——两个并发 allocate 各自反解上一次
  // 分摊（batch 外读），后提交者会把 MAC 成本双重扣减。同 PO 的并发
  // allocate 在锁上冲突，与收货/冲销的幂等协议互补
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
    .map((lockRecord) => commandIdempotencyRepo.buildDeleteStatement(lockRecord.command_id));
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
