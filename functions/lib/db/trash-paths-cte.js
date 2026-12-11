/**
 * 回收站路径 CTE 常量
 *
 * 统一 FolderRepository 和 FileRepository 中重复出现的
 * WITH RECURSIVE folder_paths 递归查询。
 */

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
    WHERE f.id != 'root' AND fp.depth < 64
)`;
