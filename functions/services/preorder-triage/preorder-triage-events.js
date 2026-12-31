/**
 * 预订单视觉归并 — 建单同事务 Outbox 与占位行语句构建纯模块
 *
 * 作为叶子模块被 SalesOrderApplicationService / OrderCommandService 调用：
 * - 仅依赖 DomainOutboxRepository、DomainEventCatalog 与纯工具，绝不反向依赖业务服务或 cron 路由，
 *   杜绝触发 pnpm qa:check-dag-cycles 循环依赖红线；
 * - 所有语句直接返回给上层合并进同一个 db.batch()，严格保证与订单/订单行原子提交；
 * - 永不传入 c.get('user') 等原始认证对象到 Outbox payload。
 */

import { DomainOutboxRepository } from '../../repositories/DomainOutboxRepository.js';
import { DOMAIN_EVENT_CATALOG } from '../DomainEventCatalog.js';

const EXTERNAL_URL_RE = /^https?:\/\//i;

export function isExternalImageReference(value) {
  return EXTERNAL_URL_RE.test(String(value || '').trim());
}

export const PREORDER_VISUAL_TRIAGE_EVENT_TYPE = 'preorder_visual_triage_requested';
export const PREORDER_VISUAL_TRIAGE_CONSUMER = 'preorderVisualTriage';
export const MAX_TRIAGE_TARGETS_PER_ORDER = 5;

/**
 * 从已规范化的订单行中挑出需要视觉归并的无标（未绑定 variantId）且带站内实拍图的行。
 *
 * @param {{ normalizedLines?: Array<Object>, mainImageId?: string|null, fileIds?: string[] }} params
 * @returns {Array<{ orderLineId: string, imageFileId: string }>}
 */
export function collectUnboundVisualTargets({
  normalizedLines = [],
  mainImageId = null,
  fileIds = [],
} = {}) {
  const fallbackFileId =
    (Array.isArray(fileIds) ? fileIds.find((id) => id && !isExternalImageReference(id)) : null) ||
    null;
  const orderFallbackImageId =
    mainImageId && !isExternalImageReference(mainImageId) ? mainImageId : fallbackFileId;

  const seenLines = new Set();
  const targets = [];
  for (const line of Array.isArray(normalizedLines) ? normalizedLines : []) {
    if (!line || line.variantId || line.variant_id) continue;
    const orderLineId = line.id ? String(line.id) : null;
    if (!orderLineId || seenLines.has(orderLineId)) continue;
    const rawImageId = line.mainImageId || line.imageId || orderFallbackImageId || null;
    if (!rawImageId || isExternalImageReference(rawImageId)) continue;
    seenLines.add(orderLineId);
    targets.push({
      orderLineId,
      imageFileId: String(rawImageId),
    });
  }
  return targets;
}

/**
 * 构建视觉归并结果占位行 INSERT 语句（幂等 ON CONFLICT DO NOTHING）。
 */
export function buildPreorderTriagePlaceholderStatements(
  db,
  { orderId, targets = [], timestamp = Date.now(), uuidFn = () => crypto.randomUUID() } = {}
) {
  const statements = [];
  for (const target of targets) {
    statements.push(
      db
        .prepare(
          `INSERT INTO preorder_visual_triage_results (
             id, order_id, order_line_id, image_file_id,
             content_hash, confidence_tier, recommended_action, top_score,
             candidates_json, clues_json, status,
             trigger_event_id, run_seq, attempt_count,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, '', 'low', 'new_sourcing', 0, '[]', '{}', 'pending', NULL, 1, 0, ?, ?)
           ON CONFLICT(order_id, order_line_id) DO NOTHING`
        )
        .bind(uuidFn(), orderId, target.orderLineId, target.imageFileId, timestamp, timestamp)
    );
  }
  return statements;
}

/**
 * 构建视觉归并领域事件 + outbox_consumer_jobs 语句。
 */
export function buildPreorderVisualTriageOutboxStatements(
  db,
  {
    orderId,
    orderNo = '',
    storeId = null,
    timestamp = Date.now(),
    commandId = null,
    correlationId = null,
    triggerSource = 'sales_create',
    extraPayload = {},
    uuidFn = () => crypto.randomUUID(),
  } = {}
) {
  const effectiveCommandId = commandId || uuidFn();
  const effectiveCorrelationId = correlationId || effectiveCommandId;
  const eventId = uuidFn();
  const consumers = DOMAIN_EVENT_CATALOG[PREORDER_VISUAL_TRIAGE_EVENT_TYPE]?.consumers || [
    PREORDER_VISUAL_TRIAGE_CONSUMER,
  ];

  const record = {
    id: eventId,
    command_id: effectiveCommandId,
    sequence_in_command: 1,
    event_type: PREORDER_VISUAL_TRIAGE_EVENT_TYPE,
    event_version: 1,
    aggregate_type: 'order',
    aggregate_id: orderId,
    correlation_id: effectiveCorrelationId,
    causation_id: effectiveCommandId,
    idempotency_key: `${effectiveCommandId}:${PREORDER_VISUAL_TRIAGE_EVENT_TYPE}:${orderId}:${eventId}`,
    payload_json: JSON.stringify({
      order_id: orderId,
      order_no: orderNo || '',
      store_id: storeId || null,
      trigger_source: triggerSource,
      requested_at: timestamp,
      ...(extraPayload && typeof extraPayload === 'object' ? extraPayload : {}),
    }),
    occurred_at: timestamp,
  };

  const outboxRepo = new DomainOutboxRepository(db, {
    now: () => timestamp,
    uuid: uuidFn,
  });
  return outboxRepo.buildInsertStatements([record], () => consumers);
}

/**
 * 在给定剩余语句预算内，构建视觉归并占位行 + Outbox 语句（绝不把上层原子批次撑破 100 条上限）。
 */
export function buildBoundedPreorderVisualTriageBundle(
  db,
  {
    orderId,
    orderNo = '',
    storeId = null,
    normalizedLines = [],
    mainImageId = null,
    fileIds = [],
    timestamp = Date.now(),
    commandId = null,
    correlationId = null,
    triggerSource = 'sales_create',
    maxStatementBudget = 60,
    uuidFn = () => crypto.randomUUID(),
  } = {}
) {
  const candidates = collectUnboundVisualTargets({ normalizedLines, mainImageId, fileIds });
  if (candidates.length === 0 || maxStatementBudget < 3) {
    return { statements: [], hasTargets: false, includedTargets: [] };
  }

  // Outbox 事件 1 条 + 消费者任务 1 条 = 2 条；其余预算用于占位行（每条 1 语句）
  const affordableTargets = Math.min(
    candidates.length,
    MAX_TRIAGE_TARGETS_PER_ORDER,
    Math.floor((maxStatementBudget - 2) / 1)
  );
  if (affordableTargets <= 0) {
    return { statements: [], hasTargets: false, includedTargets: [] };
  }

  const includedTargets = candidates.slice(0, affordableTargets);
  const placeholderStatements = buildPreorderTriagePlaceholderStatements(db, {
    orderId,
    targets: includedTargets,
    timestamp,
    uuidFn,
  });
  const outboxStatements = buildPreorderVisualTriageOutboxStatements(db, {
    orderId,
    orderNo,
    storeId,
    timestamp,
    commandId,
    correlationId,
    triggerSource,
    uuidFn,
  });

  return {
    statements: [...placeholderStatements, ...outboxStatements],
    hasTargets: true,
    includedTargets,
  };
}

/**
 * 订单更新后的视觉预审同步语句：
 * - 清理孤儿卡（订单行已不存在）、非 linked 陈旧卡（行已绑规格/已取消、或换图导致目标图不一致）；
 * - 保留未变化的卡（含 `linked` 结论与同图 `sourcing_confirmed`/`pending`/`ready`），避免丢失人工处理进度；
 * - 仅为真正新建或刚删除待重建的目标行插入 pending 占位并生成 Outbox 事件；
 * - 清理语句优先占用预算，并预留 extraStatementSlots 幂等终结槽位，绝不突破单批原子语句预算。
 */
export async function buildOrderUpdateVisualTriageStatements(
  db,
  {
    orderId,
    orderNo = '',
    storeId = null,
    normalizedLines = [],
    headerImageId = null,
    nowMs = Date.now(),
    maxStatementBudget = 95,
    extraStatementSlots = 0,
    commandId = null,
    correlationId = null,
    uuidFn = undefined,
  } = {}
) {
  const { results: existingRows = [] } = await db
    .prepare('SELECT id, order_line_id, status, image_file_id FROM preorder_visual_triage_results WHERE order_id = ?')
    .bind(orderId)
    .all();

  const linesList = Array.isArray(normalizedLines) ? normalizedLines : [];
  const newLineById = new Map();
  for (const line of linesList) {
    if (line?.id) newLineById.set(String(line.id), line);
  }
  const newLineIdSet = new Set(newLineById.keys());
  const cancelledLineIdSet = new Set(
    linesList
      .filter(
        (line) =>
          line &&
          (line.displayStatus === 'cancelled' ||
            line.display_status === 'cancelled' ||
            Number(line.cancelledQuantity ?? line.cancelled_qty ?? 0) > 0)
      )
      .map((line) => String(line.id))
  );

  const safeHeaderImageId =
    headerImageId && !isExternalImageReference(headerImageId) ? headerImageId : null;
  const allTargets = collectUnboundVisualTargets({
    normalizedLines: linesList,
    mainImageId: safeHeaderImageId,
    fileIds: safeHeaderImageId ? [safeHeaderImageId] : [],
  }).filter((target) => !cancelledLineIdSet.has(target.orderLineId));
  const targetImageByLineId = new Map(
    allTargets.map((target) => [target.orderLineId, target.imageFileId])
  );

  const rowsToDelete = [];
  let orphanedCount = 0;
  const retainedLineIds = new Set();
  for (const row of existingRows || []) {
    const lineId = String(row.order_line_id);
    if (!newLineIdSet.has(lineId)) {
      rowsToDelete.push(row);
      orphanedCount += 1;
      continue;
    }

    const line = newLineById.get(lineId);
    const lineBoundOrCancelled = Boolean(
      line?.variantId || line?.variant_id || cancelledLineIdSet.has(lineId)
    );
    const targetImage = targetImageByLineId.get(lineId) || null;
    const imageChanged =
      Boolean(targetImage) &&
      String(row.image_file_id || '') !== String(targetImage);

    // 已 linked 结论在订单行仍存在时保留；其余非 linked 卡按绑定/取消/换图规则清理
    const isStale = lineBoundOrCancelled || (targetImage && imageChanged);
    if (row.status !== 'linked' && isStale) {
      rowsToDelete.push(row);
    } else {
      retainedLineIds.add(lineId);
    }
  }

  const cleanupStatements = [];
  if (rowsToDelete.length > 0) {
    cleanupStatements.push(
      db
        .prepare(
          `DELETE FROM preorder_visual_triage_results
           WHERE order_id = ? AND id IN (SELECT value FROM json_each(?))`
        )
        .bind(orderId, JSON.stringify(rowsToDelete.map((row) => row.id)))
    );
  }

  const safeMaxBudget = Math.max(0, Math.trunc(Number(maxStatementBudget) || 0));
  const safeExtraSlots = Math.max(0, Math.trunc(Number(extraStatementSlots) || 0));
  const remainingForNew = Math.max(
    0,
    safeMaxBudget - cleanupStatements.length - safeExtraSlots
  );

  const targetsToCreate = allTargets.filter(
    (target) => !retainedLineIds.has(target.orderLineId)
  );
  // 每个目标 1 条占位 INSERT + Outbox 事件 1 条 + 消费者任务 1 条（仅在有占位行时写入 Outbox）
  const affordableTargets =
    targetsToCreate.length > 0 && remainingForNew >= 3
      ? Math.min(
          targetsToCreate.length,
          MAX_TRIAGE_TARGETS_PER_ORDER,
          remainingForNew - 2
        )
      : 0;
  const includedTargets = targetsToCreate.slice(0, affordableTargets);
  const placeholderStatements = buildPreorderTriagePlaceholderStatements(db, {
    orderId,
    targets: includedTargets,
    timestamp: nowMs,
    ...(typeof uuidFn === 'function' ? { uuidFn } : {}),
  });
  const outboxStatements =
    includedTargets.length > 0
      ? buildPreorderVisualTriageOutboxStatements(db, {
          orderId,
          orderNo,
          storeId,
          timestamp: nowMs,
          commandId,
          correlationId,
          triggerSource: 'admin_update',
          ...(typeof uuidFn === 'function' ? { uuidFn } : {}),
        })
      : [];

  return {
    statements: [...cleanupStatements, ...placeholderStatements],
    outboxStatements,
    orphanedRemovedCount: orphanedCount,
  };
}
