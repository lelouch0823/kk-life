/**
 * 统一门店作用域 SQL 片段构造原语（`json_each(?)` 单参数绑定）
 * ============================================================
 *
 * 彻底消除遗留 `.slice(0, 50)` 静默截断与动态 `IN (?, ?, ...)` 突破 D1 100 绑定参数上限风险：
 * - `storeIds === null || storeIds === undefined`：全局作用域（不附加门店过滤）；
 * - `Array.isArray(storeIds)` 且归一化为空数组：Fail-Closed（返回 `empty: true` / `1 = 0`）；
 * - `Array.isArray(storeIds)` 且非空：生成 `${columnExpr} IN (SELECT value FROM json_each(?))`，仅占 1 个绑定参数，
 *   天然支持任意数量门店（>50 / >100 门店零截断）。
 *
 * @module lib/db/store-scope-sql
 */

const SAFE_COLUMN_EXPR = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?$/;

/**
 * 归一化去重门店 ID 列表。
 * @param {string[]|null|undefined} storeIds
 * @returns {string[]|null}
 */
export function normalizeStoreScopeIds(storeIds) {
  if (!Array.isArray(storeIds)) {
    return null;
  }
  return [
    ...new Set(
      storeIds
        .map((id) => String(id ?? '').trim())
        .filter(Boolean)
    ),
  ];
}

/**
 * 构建 `column IN (SELECT value FROM json_each(?))` 门店作用域过滤片段。
 *
 * @param {string} columnExpr - 安全列名或 `alias.column`（如 `'o.store_id'`）
 * @param {string[]|null|undefined} storeIds - `null`/`undefined` 表示全局不限；数组表示严格限定门店集合
 * @returns {{ active: boolean, empty: boolean, clause: string, params: string[] }}
 */
export function buildStoreScopeInSql(columnExpr, storeIds) {
  const normalizedCol = String(columnExpr || '').trim();
  if (!SAFE_COLUMN_EXPR.test(normalizedCol)) {
    throw new Error(`Invalid SQL column expression for store scope: ${columnExpr}`);
  }

  const normalized = normalizeStoreScopeIds(storeIds);
  if (normalized === null) {
    return { active: false, empty: false, clause: '', params: [] };
  }
  if (normalized.length === 0) {
    return { active: true, empty: true, clause: '1 = 0', params: [] };
  }

  return {
    active: true,
    empty: false,
    clause: `${normalizedCol} IN (SELECT value FROM json_each(?))`,
    params: [JSON.stringify(normalized)],
  };
}
