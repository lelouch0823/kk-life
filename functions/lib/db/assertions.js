/**
 * D1 事务批内原子断言原语（全仓单一真源）
 * ============================================
 *
 * 利用 SQLite `json_extract(..., '$')` 在非 JSON 字面量时抛出 `malformed JSON` 的确定性异常，
 * 驱动整个 `env.DB.batch([...])` 原子回滚；上游通过 `isPreviousWriteAssertionError` 映射为 409 Conflict。
 *
 * 全仓所有 Repository 与 Service 统一自本模块导入，禁止各自复制粘贴内联 SQL。
 *
 * @module lib/db/assertions
 */

/**
 * 断言同一 batch 中紧邻的前序写语句精确命中 expectedChanges 行（默认 1）。
 * 未命中时触发 `malformed JSON` 异常回滚整批事务。
 *
 * @param {D1Database} db
 * @param {number} [expectedChanges=1]
 * @returns {D1PreparedStatement}
 */
export function buildPreviousWriteAssertionStatement(db, expectedChanges = 1) {
  if (!Number.isInteger(expectedChanges) || expectedChanges < 0) {
    throw new RangeError(
      `expectedChanges must be a non-negative integer, received: ${expectedChanges}`
    );
  }
  if (expectedChanges === 1) {
    return db.prepare(
      "SELECT json_extract(CASE WHEN changes() = 1 THEN '{}' ELSE 'not-json' END, '$') AS guard_ok"
    );
  }
  return db
    .prepare(
      "SELECT json_extract(CASE WHEN changes() = ? THEN '{}' ELSE 'not-json' END, '$') AS guard_ok"
    )
    .bind(expectedChanges);
}

/**
 * `buildPreviousWriteAssertionStatement` 等价别名（兼容既有命名习惯）。
 *
 * @param {D1Database} db
 * @param {number} [expectedChanges=1]
 * @returns {D1PreparedStatement}
 */
export function buildChangesAssertionStatement(db, expectedChanges = 1) {
  return buildPreviousWriteAssertionStatement(db, expectedChanges);
}

/**
 * 构建通用布尔 SQL 不变量断言语句：当 `sqlCondition` 求值为假时抛出 `malformed JSON` 回滚整个 batch。
 *
 * 注意：`sqlCondition` 必须为静态硬编码 SQL 谓词，所有动态值必须通过 `bindings` 参数化绑定。
 *
 * @param {D1Database} db
 * @param {string} sqlCondition
 * @param {unknown[]} [bindings=[]]
 * @returns {D1PreparedStatement}
 */
export function buildBooleanAssertionStatement(db, sqlCondition, bindings = []) {
  const condition = String(sqlCondition || '').trim();
  if (!condition) {
    throw new TypeError('sqlCondition must be a non-empty SQL boolean expression');
  }
  const statement = db.prepare(
    `SELECT json_extract(CASE WHEN (${condition}) THEN '{}' ELSE 'not-json' END, '$') AS guard_ok`
  );
  if (Array.isArray(bindings) && bindings.length > 0) {
    return statement.bind(...bindings);
  }
  return statement;
}

/**
 * 断言同一 batch 写操作执行后，全库仍至少存在 1 位启用中的全局超级管理员（Last Active Admin 不变量）。
 * 用于防御两位超管并发互相降权/停用/删除（TOCTOU）导致全站管理权归零；断言失败时抛出 `malformed JSON` 回滚整批事务。
 *
 * @param {D1Database} db
 * @returns {D1PreparedStatement}
 */
export function buildActiveGlobalAdminInvariantStatement(db) {
  return buildBooleanAssertionStatement(
    db,
    `EXISTS (
      SELECT 1
      FROM users u
      JOIN user_role_assignments ura ON ura.user_id = u.id
      WHERE ura.role = 'admin'
        AND ura.scope_type = 'global'
        AND COALESCE(u.is_active, 1) = 1
    )`
  );
}

/**
 * 断言同一 batch 写操作执行后，全库仍精确存在 1 位启用中的全局主理人（Owner 不变量：is_owner = 1 且持有全局 admin 启用态）。
 * 断言失败时抛出 `malformed JSON` 回滚整批事务，确保主理人绝不归零、绝不被并发破坏。
 *
 * @param {D1Database} db
 * @returns {D1PreparedStatement}
 */
export function buildActiveGlobalOwnerInvariantStatement(db) {
  return buildBooleanAssertionStatement(
    db,
    `(
      SELECT COUNT(DISTINCT u.id)
      FROM users u
      JOIN user_role_assignments ura ON ura.user_id = u.id
      WHERE u.is_owner = 1
        AND COALESCE(u.is_active, 1) = 1
        AND ura.role = 'admin'
        AND ura.scope_type = 'global'
    ) = 1`
  );
}

/**
 * 断言同一 batch 提交时刻，指定操作者（actorId）仍为当前启用中的全局主理人（Owner）。
 * 防止主理人发起创建/管理超管或强制下线请求与并发 transferOwnership 发生 TOCTOU 竞态。
 *
 * @param {D1Database} db
 * @param {string} actorId
 * @returns {D1PreparedStatement}
 */
export function buildActorIsActiveGlobalOwnerAssertionStatement(db, actorId) {
  return buildBooleanAssertionStatement(
    db,
    `EXISTS (
      SELECT 1
      FROM users u
      JOIN user_role_assignments ura ON ura.user_id = u.id
      WHERE u.id = ?
        AND u.is_owner = 1
        AND COALESCE(u.is_active, 1) = 1
        AND ura.role = 'admin'
        AND ura.scope_type = 'global'
    )`,
    [actorId]
  );
}

/**
 * 断言同一 batch 提交时刻，目标用户仍存在且非系统主理人（is_owner = 0）。
 * 用于 forceLogoutMember 等不直接改写 users 行的写批次，防御与并发 transferOwnership 竞态。
 *
 * @param {D1Database} db
 * @param {string} targetId
 * @returns {D1PreparedStatement}
 */
export function buildTargetIsNotOwnerAssertionStatement(db, targetId) {
  return buildBooleanAssertionStatement(
    db,
    `EXISTS (
      SELECT 1
      FROM users u
      WHERE u.id = ?
        AND COALESCE(u.is_owner, 0) = 0
    )`,
    [targetId]
  );
}
