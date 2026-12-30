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
    (Array.isArray(fileIds) ? fileIds.find((id) => id && !isExternalImageReference(id)) : null) || null;
  const orderFallbackImageId =
    mainImageId && !isExternalImageReference(mainImageId) ? mainImageId : fallbackFileId;

  const seenLines = new Set();
  const targets = [];
  for (const line of Array.isArray(normalizedLines) ? normalizedLines : []) {
    if (!line || line.variantId) continue;
    const orderLineId = line.id ? String(line.id) : null;
    if (!orderLineId || seenLines.has(orderLineId)) continue;
    const rawImageId = line.mainImageId || orderFallbackImageId || null;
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
  const consumers =
    DOMAIN_EVENT_CATALOG[PREORDER_VISUAL_TRIAGE_EVENT_TYPE]?.consumers || [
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
