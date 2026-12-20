/**
 * 文件夹树递归 CTE 共享常量与路径解析工具
 *
 * 统一 `FolderRepository`、`FileRepository` 与 `FolderLifecycleService` 的递归树查询，
 * 全量强制 `depth < 64` 与路径去环保护（`instr(visited, ',' || f.id || ',') = 0`），
 * 杜绝环路脏数据导致 D1 无限递归。
 */

export const MAX_FOLDER_TREE_DEPTH = 64;

/**
 * 构建带深度上限（默认 64）与环路去重保护的文件夹后代递归 CTE。
 *
 * @param {Object} [options]
 * @param {string} [options.cteName='descendant_folders'] - CTE 名称
 * @param {string} [options.anchorWhere='id = ?'] - 锚点行过滤条件（绑定 1 个起始目录 ID）
 * @param {string} [options.childWhere=''] - 递归步附加条件（如 `'f.is_deleted = 0'`）
 * @param {boolean} [options.materialized=false] - 是否添加 `AS MATERIALIZED`
 * @param {number} [options.maxDepth=64] - 最大递归深度
 * @returns {string}
 */
export function buildFolderDescendantsCte({
  cteName = 'descendant_folders',
  anchorWhere = 'id = ?',
  childWhere = '',
  materialized = false,
  maxDepth = MAX_FOLDER_TREE_DEPTH,
} = {}) {
  const safeDepth = Math.max(1, Math.min(MAX_FOLDER_TREE_DEPTH, Math.trunc(Number(maxDepth) || MAX_FOLDER_TREE_DEPTH)));
  const extraChildFilter = childWhere ? `${childWhere} AND ` : '';
  const asKeyword = materialized ? 'AS MATERIALIZED' : 'AS';
  return `WITH RECURSIVE ${cteName}(id, depth, visited) ${asKeyword} (
    SELECT id, 1, ',' || id || ','
    FROM folders
    WHERE ${anchorWhere}

    UNION ALL

    SELECT f.id, df.depth + 1, df.visited || f.id || ','
    FROM folders f
    JOIN ${cteName} df ON f.parent_id = df.id
    WHERE ${extraChildFilter}df.depth < ${safeDepth}
      AND instr(df.visited, ',' || f.id || ',') = 0
)`;
}

/** 默认通用后代文件夹递归 CTE（锚点 `id = ?`，带 `depth < 64` 与环路防护） */
export const FOLDER_DESCENDANTS_CTE = buildFolderDescendantsCte();

/**
 * 递归获取文件夹路径的 CTE
 * 用法：将此常量放在 SQL 语句开头，后续 SELECT 可 JOIN folder_paths
 *
 * 注意：
 * - 锚点排除种子行 id = 'root'（外层 CASE 已单独处理 parent_id = 'root' / NULL），
 *   避免 root 子树同时从锚点与递归步各命中一次导致回收站结果翻倍重复；
 * - 增加 depth < 64 深度防护，防止异常环路 parent_id 引发无限递归。
 */
export const FOLDER_PATHS_CTE = `WITH RECURSIVE folder_paths(id, path, depth) AS (
    SELECT id, name, 1
    FROM folders
    WHERE id != 'root' AND (parent_id IS NULL OR parent_id = 'root')

    UNION ALL

    SELECT f.id, fp.path || '/' || f.name, fp.depth + 1
    FROM folders f
    JOIN folder_paths fp ON f.parent_id = fp.id
    WHERE f.id != 'root' AND fp.depth < ${MAX_FOLDER_TREE_DEPTH}
)`;

/**
 * 按给定目录 ID 集合自底向上回溯祖先链拼装原始路径，避免回收站查询递归扫描整棵文件夹树。
 *
 * @param {D1Database} db
 * @param {Array<string|null|undefined>} rawFolderIds
 * @returns {Promise<Map<string, string>>} folderId -> '/a/b/c'
 */
export async function resolveFolderPathsByIds(db, rawFolderIds = []) {
  const pathMap = new Map();
  const targetIds = [
    ...new Set(
      (rawFolderIds || [])
        .map((id) => String(id || '').trim())
        .filter((id) => id && id !== 'root')
    ),
  ];
  if (targetIds.length === 0 || !db || typeof db.prepare !== 'function') {
    return pathMap;
  }

  const nodeById = new Map();
  for (let i = 0; i < targetIds.length; i += 80) {
    const chunk = targetIds.slice(i, i + 80);
    const { results = [] } = await db
      .prepare(
        `WITH RECURSIVE ancestors(id, parent_id, name, depth) AS (
           SELECT id, parent_id, name, 0
           FROM folders
           WHERE id IN (SELECT value FROM json_each(?))
             AND id != 'root'
           UNION
           SELECT p.id, p.parent_id, p.name, a.depth + 1
           FROM folders p
           JOIN ancestors a ON p.id = a.parent_id
           WHERE a.parent_id IS NOT NULL
             AND a.parent_id != 'root'
             AND p.id != 'root'
             AND a.depth < 64
         )
         SELECT DISTINCT id, parent_id, name
         FROM ancestors`
      )
      .bind(JSON.stringify(chunk))
      .all();

    for (const row of results || []) {
      if (row?.id) {
        nodeById.set(row.id, {
          parentId: row.parent_id || null,
          name: row.name || '',
        });
      }
    }
  }

  for (const id of targetIds) {
    const segments = [];
    const visited = new Set();
    let cursor = id;
    let depth = 0;
    while (cursor && cursor !== 'root' && depth < 64 && !visited.has(cursor)) {
      visited.add(cursor);
      const node = nodeById.get(cursor);
      if (!node) break;
      segments.push(node.name);
      cursor = node.parentId;
      depth += 1;
    }
    pathMap.set(id, segments.length > 0 ? `/${segments.reverse().join('/')}` : '/');
  }

  return pathMap;
}
