import { parseJsonObject } from '../api/utils/json.js';

const DIRTY_SCOPE_SUFFIX = ':dirty';

function toDirtyScope(scope) {
  return `${scope}${DIRTY_SCOPE_SUFFIX}`;
}

export class SystemStatsProjectionRepository {
  constructor(db, deps = {}) {
    this.db = db;
    this.now = deps.now || (() => Date.now());
  }

  async get(scope) {
    const row = await this.db
      .prepare(
        'SELECT scope, payload_json, updated_at FROM system_stats_projection WHERE scope = ?'
      )
      .bind(scope)
      .first();

    if (!row) return null;

    return {
      scope: row.scope,
      updatedAt: row.updated_at,
      payload: parseJsonObject(row.payload_json, {}),
    };
  }

  /**
   * 写入系统统计投影（带单调时间戳保护：旧快照绝不覆盖更新的已落库快照）。
   */
  async upsert(scope, payload, updatedAt = this.now()) {
    await this.db
      .prepare(
        `
        INSERT INTO system_stats_projection (scope, payload_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(scope) DO UPDATE SET
          payload_json = excluded.payload_json,
          updated_at = excluded.updated_at
        WHERE excluded.updated_at >= system_stats_projection.updated_at
      `
      )
      .bind(scope, JSON.stringify(payload || {}), updatedAt)
      .run();

    return this.get(scope);
  }

  /**
   * 标记某统计域在节流窗口内存在未刷出的尾事件（跨 Worker isolate 持久可见）。
   */
  async markDirty(scope, dirtyAt = this.now()) {
    const dirtyScope = toDirtyScope(scope);
    await this.db
      .prepare(
        `
        INSERT INTO system_stats_projection (scope, payload_json, updated_at)
        VALUES (?, '{}', ?)
        ON CONFLICT(scope) DO UPDATE SET
          updated_at = MAX(system_stats_projection.updated_at, excluded.updated_at)
      `
      )
      .bind(dirtyScope, dirtyAt)
      .run();
    return dirtyAt;
  }

  /**
   * 读取某统计域的脏标记时间戳（无脏标记返回 null）。
   */
  async getDirtyAt(scope) {
    const row = await this.db
      .prepare('SELECT updated_at FROM system_stats_projection WHERE scope = ?')
      .bind(toDirtyScope(scope))
      .first();
    return row?.updated_at != null ? Number(row.updated_at) : null;
  }

  /**
   * 仅当脏标记不晚于本次快照起始时间时清理脏标记，防止并发新写丢尾事件。
   */
  async clearDirty(scope, snapshotStartedAt) {
    await this.db
      .prepare(
        'DELETE FROM system_stats_projection WHERE scope = ? AND updated_at <= ?'
      )
      .bind(toDirtyScope(scope), snapshotStartedAt)
      .run();
  }
}
