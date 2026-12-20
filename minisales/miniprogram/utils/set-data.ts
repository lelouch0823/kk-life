/**
 * 微信小程序高性能 setData 增量补丁纯工具
 * - 分页加载更多仅传输新增下标 `items[i]`，避免长列表全量重序列化
 * - 收藏哈希表仅传输发生变化的键（若 key 含 `.` / `[` / `]` 则安全回退整体替换）
 */

export function buildAppendListPatch<T>(
  field: string,
  existingLength: number,
  incoming: T[],
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  const patch: Record<string, unknown> = { ...extra };
  if (existingLength <= 0) {
    patch[field] = [...incoming];
    return patch;
  }
  incoming.forEach((item, offset) => {
    patch[`${field}[${existingLength + offset}]`] = item;
  });
  return patch;
}

function isSafePropertyPathSegment(key: string): boolean {
  return Boolean(key) && !/[.[\]]/.test(key);
}

export function buildFavoriteMapDiffPatch(
  prevMap: Record<string, boolean>,
  nextIds: string[],
  initialized: boolean
): {
  nextMap: Record<string, boolean>;
  patch: Record<string, unknown> | null;
} {
  const nextMap: Record<string, boolean> = {};
  for (const rawId of nextIds) {
    const id = String(rawId || '').trim();
    if (id) nextMap[id] = true;
  }

  if (!initialized) {
    return { nextMap, patch: { favoriteMap: nextMap } };
  }

  const changedIds: Array<{ id: string; val: boolean }> = [];
  for (const id of Object.keys(nextMap)) {
    if (!prevMap[id]) {
      changedIds.push({ id, val: true });
    }
  }
  for (const id of Object.keys(prevMap)) {
    if (prevMap[id] && !nextMap[id]) {
      changedIds.push({ id, val: false });
    }
  }

  if (changedIds.length === 0) {
    return { nextMap, patch: null };
  }

  if (
    Object.keys(nextMap).length === 0 ||
    changedIds.length > 12 ||
    changedIds.some((c) => !isSafePropertyPathSegment(c.id))
  ) {
    return { nextMap, patch: { favoriteMap: nextMap } };
  }

  const patch: Record<string, unknown> = {};
  for (const item of changedIds) {
    patch[`favoriteMap.${item.id}`] = item.val;
  }
  return { nextMap, patch };
}
