/** FTS5 表存在性缓存（模块级，跨 Repository 共享；false 结果仅短 TTL 缓存，异常不缓存） */
const ftsCache = new Map();
const FTS_FALSE_CACHE_TTL_MS = 30_000;

/**
 * 清除 FTS5 缓存（测试用）
 */
export function clearFtsCache() {
  ftsCache.clear();
}

/**
 * 检查 FTS5 虚拟表是否存在（带模块级缓存）
 * @param {import('../../types/database.js').D1Database} db
 * @param {string} tableName FTS5 表名
 * @returns {Promise<boolean>}
 */
export async function checkFtsTable(db, tableName) {
  const now = Date.now();
  const cached = ftsCache.get(tableName);
  if (cached) {
    if (cached.exists || cached.expiresAt > now) {
      return cached.exists;
    }
    ftsCache.delete(tableName);
  }
  try {
    const row = await db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .bind(tableName)
      .first();
    const exists = !!row;
    ftsCache.set(tableName, {
      exists,
      expiresAt: exists ? Infinity : now + FTS_FALSE_CACHE_TTL_MS,
    });
    return exists;
  } catch {
    // 瞬态 D1 异常不缓存为 false，避免永久降级
    return false;
  }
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
