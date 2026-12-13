/**
 * 订单时间轴仓库 (Order Timeline Repository)
 * ========================================
 *
 * 负责订单的时间轴记录（审核日志、操作历史、留言等）。
 * 将时间轴逻辑从主 OrderRepository 中分离。
 */

import { generateId, now } from '../api/utils/id.js';
import { getTimelineDisplay } from '../api/utils/timeline-dict.js';

function normalizeBindableTimelineText(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export class OrderTimelineRepository {
  constructor(db) {
    this.db = db;
  }

  /**
   * 获取订单时间轴（有界查询，默认 500 条，上限 2000 条）
   * @param {string} orderId - 订单 ID
   * @param {{ limit?: number }} [options]
   */
  async getTimeline(orderId, { limit = 500 } = {}) {
    const safeLimit = Math.min(Math.max(Math.trunc(Number(limit) || 500), 1), 2000);
    const { results } = await this.db
      .prepare(
        `
            SELECT id, action_type, actor_type, actor_name, field_name, old_value, new_value, reason, comment, created_at
            FROM order_timeline
            WHERE order_id = ?
            ORDER BY created_at DESC
            LIMIT ?
        `
      )
      .bind(orderId, safeLimit)
      .all();

    return results.map((t) => ({
      id: t.id,
      actionType: t.action_type,
      actorType: t.actor_type,
      actorName: t.actor_name,
      fieldName: t.field_name,
      oldValue: t.old_value,
      newValue: t.new_value,
      reason: t.reason,
      comment: t.comment,
      createdAt: t.created_at,
      // SOTA: 增加后端双语显示支持
      display: t.field_name ? getTimelineDisplay(t.field_name, t.old_value, t.new_value) : null,
    }));
  }

  /**
   * 添加时间轴记录
   * @param {string} orderId - 订单 ID
   * @param {Object} entry - 时间轴条目
   */
  async addTimelineEntry(orderId, entry) {
    await this.createInsertStatement(orderId, entry).run();
  }

  /**
   * 构建时间轴插入语句 (用于 Batch 操作)
   * @param {string} orderId
   * @param {Object} entry
   * @returns {D1PreparedStatement}
   */
  createInsertStatement(orderId, entry) {
    if (!entry) return null;

    return this.db
      .prepare(
        `
            INSERT INTO order_timeline (id, order_id, action_type, actor_type, actor_id, actor_name, field_name, old_value, new_value, reason, comment, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
      )
      .bind(
        generateId(),
        orderId,
        normalizeBindableTimelineText(entry.actionType),
        normalizeBindableTimelineText(entry.actorType),
        normalizeBindableTimelineText(entry.actorId),
        normalizeBindableTimelineText(entry.actorName),
        normalizeBindableTimelineText(entry.fieldName),
        normalizeBindableTimelineText(entry.oldValue),
        normalizeBindableTimelineText(entry.newValue),
        normalizeBindableTimelineText(entry.reason),
        normalizeBindableTimelineText(entry.comment),
        now()
      );
  }
}
