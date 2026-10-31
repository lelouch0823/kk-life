/**
 * LIKE 模式构建工具
 *
 * 用户搜索词进入 SQL LIKE 前必须转义通配符（% _ \），否则输入 "100%"
 * 会被当作通配符匹配所有含 "100" 的行，字面量语义失效。配套的 SQL 片段
 * 必须写成 `LIKE ? ESCAPE '\'`（见 LIKE_ESCAPE_CLAUSE）。
 *
 * @module api/utils/like
 */

/** LIKE 转义字符 */
export const LIKE_ESCAPE_CHAR = '\\';

/** LIKE 语句的 ESCAPE 子句片段，与 escapeLikeTerm 配套使用 */
export const LIKE_ESCAPE_CLAUSE = "ESCAPE '\\'";

/**
 * 转义 LIKE 通配符，使搜索词按字面量匹配
 * @param {string} term 用户输入
 * @returns {string} 转义后的词
 */
export function escapeLikeTerm(term) {
  return String(term ?? '').replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * 构建 `%term%` 包含匹配模式（自动转义通配符）
 * @param {string} term 用户输入
 * @returns {string} 绑定到 `LIKE ? ESCAPE '\'` 的模式串
 */
export function buildContainsPattern(term) {
  return `%${escapeLikeTerm(term)}%`;
}

/**
 * 构建前缀匹配模式 `term%`（自动转义通配符）
 * @param {string} term 用户输入
 * @returns {string} 绑定到 `LIKE ? ESCAPE '\'` 的模式串
 */
export function buildPrefixPattern(term) {
  return `${escapeLikeTerm(term)}%`;
}
