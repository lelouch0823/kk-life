/**
 * 读模型刷新器
 * 封装统计投影和变体快照的刷新逻辑
 * @module services/consumers/read-model-refresher
 */

import { safeJsonParse } from '../../api/utils/json.js';
import {
  STATS_PROJECTION_SCOPES,
  SystemStatsProjectionRefreshService,
} from '../SystemStatsProjectionRefreshService.js';
import { VariantSnapshotProjectionRefreshService } from '../VariantSnapshotProjectionRefreshService.js';
import {
  shouldRefreshDashboardProjection,
  shouldRefreshManageStatsProjection,
} from './_event-predicates.js';

function collectVariantIdsFromValue(value, targetSet) {
  if (!value) return;
  if (typeof value === 'string' || typeof value === 'number') {
    const normalized = String(value).trim();
    if (normalized) targetSet.add(normalized);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item && typeof item === 'object') {
        collectVariantIdsFromValue(item.variant_id ?? item.variantId, targetSet);
      } else {
        collectVariantIdsFromValue(item, targetSet);
      }
    }
    return;
  }
  if (typeof value === 'object') {
    collectVariantIdsFromValue(value.variant_id, targetSet);
    collectVariantIdsFromValue(value.variantId, targetSet);
    collectVariantIdsFromValue(value.variant_ids, targetSet);
    collectVariantIdsFromValue(value.variantIds, targetSet);
    collectVariantIdsFromValue(value.lines, targetSet);
  }
}

function extractPayloadVariantIds(payload = {}) {
  const ids = new Set();
  if (!payload || typeof payload !== 'object') return [];

  const fields = [
    payload.variant_id,
    payload.variantId,
    payload.variant_ids,
    payload.variantIds,
    payload.previous_variant_id,
    payload.previousVariantId,
    payload.previous_variant_ids,
    payload.previousVariantIds,
    payload.removed_variant_id,
    payload.removedVariantId,
    payload.removed_variant_ids,
    payload.removedVariantIds,
    payload.old_variant_id,
    payload.oldVariantId,
    payload.old_variant_ids,
    payload.oldVariantIds,
    payload.affected_variant_ids,
    payload.affectedVariantIds,
    payload.before,
    payload.after,
    payload.lines,
    payload.previous_lines,
    payload.previousLines,
  ];
  for (const field of fields) {
    collectVariantIdsFromValue(field, ids);
  }
  return [...ids].sort();
}

const ORDER_UPDATE_VARIANT_DIFF_KEYS = [
  'previousVariantIds',
  'previous_variant_ids',
  'previousVariantId',
  'previous_variant_id',
  'removedVariantIds',
  'removed_variant_ids',
  'removedVariantId',
  'removed_variant_id',
  'oldVariantIds',
  'old_variant_ids',
  'oldVariantId',
  'old_variant_id',
  'affectedVariantIds',
  'affected_variant_ids',
  'variantIds',
  'variant_ids',
  'before',
  'previousLines',
  'previous_lines',
];

function hasOrderUpdateVariantDiffMetadata(payload = {}) {
  if (!payload || typeof payload !== 'object') return false;
  return ORDER_UPDATE_VARIANT_DIFF_KEYS.some(
    (key) => Object.prototype.hasOwnProperty.call(payload, key) && payload[key] !== undefined
  );
}

/**
 * 获取变体快照刷新目标列表
 * @param {string} eventType
 * @param {Object} event
 * @param {Object} payload
 * @returns {string[]}
 */
function getVariantSnapshotRefreshTargets(eventType, event, payload) {
  const orderId = String(event?.aggregate_id || payload?.order_id || '');
  const payloadVariantIds = extractPayloadVariantIds(payload);

  // 新建与状态变更：订单行集合未删减变体，按订单增量刷新其关联变体快照即可
  if (
    [
      'order_created_by_admin',
      'order_created_by_sales',
      'order_status_changed_by_admin',
      'order_status_changed_by_sales',
    ].includes(eventType)
  ) {
    if (orderId) {
      return [`variant:order:${orderId}`];
    }
    return payloadVariantIds.length > 0 ? [`variant:ids:${payloadVariantIds.join(',')}`] : [];
  }

  // 订单编辑：可能替换或删除旧变体；若事件载荷携带旧/受影响变体清单（如 previousVariantIds /
  // removedVariantIds / before / after / variant_ids），同时增量刷新新旧变体与当前订单行；
  // 否则（载荷仅含 change_count 等老格式，无法获知被移除的旧变体）回退全量刷新，避免旧变体快照陈旧残留
  if (eventType === 'order_updated_by_admin' || eventType === 'order_updated_by_sales') {
    if (hasOrderUpdateVariantDiffMetadata(payload)) {
      const targets = [];
      if (payloadVariantIds.length > 0) {
        targets.push(`variant:ids:${payloadVariantIds.join(',')}`);
      }
      if (orderId) {
        targets.push(`variant:order:${orderId}`);
      }
      return targets;
    }
    return ['variant:all'];
  }

  // 删除：路由在级联删除前已把受影响 variant_ids 快照进事件 payload
  // （见 orders/detail/lifecycle.js），按变体增量刷新，避免全表重建（P-M4）；
  // 老格式事件（无 payload）回退全量刷新保证投影不残留已删订单的快照
  if (eventType === 'order_deleted_by_admin') {
    if (payloadVariantIds.length > 0) {
      return [`variant:ids:${payloadVariantIds.join(',')}`];
    }
    return ['variant:all'];
  }

  return [];
}

/**
 * 刷新读模型（统计投影、变体快照）
 * @param {Object} params
 * @param {D1Database} params.db
 * @param {Object} params.event
 * @param {Object} [params.state]
 */
export async function refreshReadModels({ db, event, state }) {
  if (!db) return;

  const targetState =
    state && typeof state === 'object'
      ? state
      : {
          refreshedReadModels: new Set(),
          readModelRefreshes: new Map(),
          services: {},
        };

  const eventType = String(event?.event_type || '');
  const refreshTargets = [];
  const payload = safeJsonParse(
    typeof event?.payload_json === 'string' ? event.payload_json || null : null,
    {}
  );

  if (shouldRefreshManageStatsProjection(eventType)) {
    refreshTargets.push(`system:${STATS_PROJECTION_SCOPES.MANAGE_STATS}`);
  }
  if (shouldRefreshDashboardProjection(eventType)) {
    refreshTargets.push(`system:${STATS_PROJECTION_SCOPES.DASHBOARD_OVERVIEW}`);
  }
  refreshTargets.push(...getVariantSnapshotRefreshTargets(eventType, event, payload));

  if (refreshTargets.length === 0) return;

  // 初始化 state 属性
  if (!targetState.refreshedReadModels) targetState.refreshedReadModels = new Set();
  if (!targetState.readModelRefreshes) targetState.readModelRefreshes = new Map();
  if (!targetState.services) targetState.services = {};

  for (const target of refreshTargets) {
    if (targetState.refreshedReadModels.has(target)) continue;
    if (targetState.readModelRefreshes.has(target)) {
      await targetState.readModelRefreshes.get(target);
      continue;
    }

    const refreshPromise = (async () => {
      if (target.startsWith('system:')) {
        targetState.services.systemStats ||= new SystemStatsProjectionRefreshService(db);
        await targetState.services.systemStats.refresh(target.replace('system:', ''));
      } else if (target === 'variant:all') {
        targetState.services.variantSnapshot ||= new VariantSnapshotProjectionRefreshService(db);
        await targetState.services.variantSnapshot.refreshAll();
      } else if (target.startsWith('variant:ids:')) {
        const variantIds = target.replace('variant:ids:', '').split(',').filter(Boolean);
        targetState.services.variantSnapshot ||= new VariantSnapshotProjectionRefreshService(db);
        await targetState.services.variantSnapshot.refreshByVariantIds(variantIds);
      } else if (target.startsWith('variant:order:')) {
        targetState.services.variantSnapshot ||= new VariantSnapshotProjectionRefreshService(db);
        await targetState.services.variantSnapshot.refreshByOrderId(
          target.replace('variant:order:', '')
        );
      }
      targetState.refreshedReadModels.add(target);
    })();

    targetState.readModelRefreshes.set(target, refreshPromise);
    try {
      await refreshPromise;
    } finally {
      targetState.readModelRefreshes.delete(target);
    }
  }
}
