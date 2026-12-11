/**
 * D1 批量操作封装
 * 提供事务性批量插入、更新、删除操作
 */

import { D1_MAX_BATCH_SIZE } from '../../api/utils/constants.js';

function normalizeChunkSize(chunkSize) {
  const numeric = Number(chunkSize);
  if (!Number.isFinite(numeric) || numeric < 1) {
    throw new RangeError(`chunkSize must be a finite number >= 1, received: ${chunkSize}`);
  }
  return Math.floor(numeric);
}

export function chunkArray(items = [], chunkSize = D1_MAX_BATCH_SIZE) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const size = normalizeChunkSize(chunkSize);

  const chunks = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

/**
 * 分块执行批量语句
 * @param {D1Database} db - D1 数据库实例
 * @param {D1PreparedStatement[]} statements - 预编译语句数组
 * @param {number} [chunkSize=D1_MAX_BATCH_SIZE] - 单批语句数（自动钳制不超过 D1 上限 100）
 */
export async function executeBatchChunks(db, statements = [], chunkSize = D1_MAX_BATCH_SIZE) {
  if (!Array.isArray(statements) || statements.length === 0) return [];
  const effectiveChunkSize = Math.min(normalizeChunkSize(chunkSize), D1_MAX_BATCH_SIZE);
  const results = [];

  for (const chunk of chunkArray(statements, effectiveChunkSize)) {
    const chunkResults = await db.batch(chunk);
    if (Array.isArray(chunkResults)) {
      results.push(...chunkResults);
    }
  }

  return results;
}
