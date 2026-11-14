/**
 * 批量请求分批工具
 * ==================
 *
 * 后端批量接口普遍以 `z.array(z.string()).max(100)` 限制单请求条数
 * （trash fileIds/folderIds、files batch delete/move/tag 等）。前端在
 * "全选"或大批量多选时会一次性发全量 ID——超过上限即 400，且错误被
 * 吞成"网络错误"。统一在此分批串行提交。
 */

/** 将数组切成 size 大小的分块（最后一块可能不足 size） */
export function chunkArray<T>(items: readonly T[], size: number): T[][] {
  if (size <= 0) throw new RangeError('chunk size must be positive');
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/**
 * 按上限分批串行执行 handler；任一批失败即中止并返回 false。
 * handler 返回 true 视为该批成功。空集合直接返回 true（无操作即成功）。
 */
export async function runBatched<T>(
  items: readonly T[],
  maxBatchSize: number,
  handler: (batch: T[], batchIndex: number, totalBatches: number) => Promise<boolean>
): Promise<boolean> {
  const batches = chunkArray(items, maxBatchSize);
  for (let index = 0; index < batches.length; index += 1) {
    const ok = await handler(batches[index], index, batches.length);
    if (!ok) return false;
  }
  return true;
}
