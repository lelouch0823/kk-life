import { clearSchemaProbeCache, hasTable } from '../../lib/db/schema-probe.js';

/**
 * 清除 FTS5 / Schema 探测缓存（测试用）
 * @param {import('../../types/database.js').D1Database} [db]
 */
export function clearFtsCache(db) {
  clearSchemaProbeCache(db);
}

/**
 * 检查 FTS5 虚拟表是否存在（按 D1 实例 WeakMap 隔离缓存，瞬态错绝不缓存 false）
 * @param {import('../../types/database.js').D1Database} db
 * @param {string} tableName FTS5 表名
 * @returns {Promise<boolean>}
 */
export async function checkFtsTable(db, tableName) {
  return hasTable(db, tableName);
}

/**
 * 清洗 FTS5 查询字符串，防止 MATCH 语法注入
 *
 * 1. 移除全部 FTS5 语法/标点符号（" * ^ ( ) - + : { } . @ / ' % [ ] \ ; , ! ? $ # & = < > | ~ `），
 *    确保输出即使直接传入 MATCH 也不会产生语法错误；
 * 2. 仅过滤全大写布尔/邻近运算符 OR / AND / NOT / NEAR（SQLite FTS5 仅全大写识别为运算符），
 *    保留小写正常业务词（如法语 "or"=金色、英语 "and"/"not"/"near"）。
 * @param {string} input
 * @returns {string}
 */
export function sanitizeFts5Query(input) {
  const sanitized = String(input || '')
    .replace(/["*^()\-+:{}.@/'%[\]\\;,!?$#&=<>|~`]/g, ' ')
    .replace(/\b(OR|AND|NOT|NEAR)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return sanitized;
}
