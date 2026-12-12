import { generateId, now } from './id.js';
import { chunkArray } from '../../lib/db/batch.js';
import { inClause } from './sql.js';

/**
 * 确保活跃文件夹存在，不存在则原子性创建（配合 0115 部分唯一索引 WHERE is_deleted = 0，
 * 绝不返回回收站内同名目录，防止新上传文件误入回收站被清空销毁）
 * @param {Object} env
 * @param {string} name 文件夹名称
 * @param {string|null} parentId 父文件夹 ID，'root' 或 null 表示根目录
 * @param {boolean} isSystem 是否为系统文件夹
 * @returns {Promise<string>} 文件夹 ID
 */
export async function ensureFolder(env, name, parentId = null, isSystem = false) {
  // 将 'root' 转换为 null，与部分唯一索引 idx_folders_parent_name ON (ifnull(parent_id, 'root'), name) WHERE is_deleted = 0 对齐
  const normalizedParentId = parentId === 'root' || parentId === null ? null : parentId;

  // 1. 尝试直接插入活跃目录 (利用部分唯一索引 + INSERT OR IGNORE)
  const id = generateId();
  const timestamp = now();

  await env.DB.prepare(
    `INSERT OR IGNORE INTO folders (id, parent_id, name, created_at, updated_at, is_system, is_deleted)
     VALUES (?, ?, ?, ?, ?, ?, 0)`
  )
    .bind(id, normalizedParentId, name, timestamp, timestamp, isSystem ? 1 : 0)
    .run();

  // 2. 查回活跃目录 ID（根目录同时兼容 parent_id IS NULL 与 parent_id = 'root'，且严格要求 is_deleted = 0）
  let query = 'SELECT id FROM folders WHERE name = ? AND is_deleted = 0';
  const params = [name];

  if (normalizedParentId === null) {
    query += " AND (parent_id IS NULL OR parent_id = 'root')";
  } else {
    query += ' AND parent_id = ?';
    params.push(normalizedParentId);
  }

  const folder = await env.DB.prepare(query)
    .bind(...params)
    .first();
  return folder?.id || id;
}

/**
 * 确保商品图片目录存在 _System/Products
 */
export async function ensureProductFolder(env) {
  const rootId = await ensureFolder(env, '_System', null, true);
  return await ensureFolder(env, 'Products', rootId, true);
}

/**
 * 确保商品变体文件夹结构存在
 * _System -> Products -> product-{productId} -> Variants -> variant-{variantId}
 * @param {Object} env
 * @param {string} productId
 * @param {string} variantId
 * @returns {Promise<string>} 变体专属文件夹ID
 */
export async function ensureVariantFolder(env, productId, variantId) {
  try {
    const productsRootId = await ensureProductFolder(env);
    const productFolderId = await ensureFolder(env, `product-${productId}`, productsRootId, true);
    const variantsRootId = await ensureFolder(env, 'Variants', productFolderId, true);
    return await ensureFolder(env, `variant-${variantId}`, variantsRootId, false);
  } catch (e) {
    console.error('Ensure variant folder error:', e);
    return 'root';
  }
}

/**
 * 移动活跃文件到指定文件夹（按 <= 90 参数分块遵守 D1 100 绑定上限，同步更新 updated_at 且过滤软删）
 * @param {Object} env
 * @param {string[]} fileIds 文件 ID 列表
 * @param {string} folderId 目标文件夹 ID
 */
export async function moveFilesToFolder(env, fileIds, folderId) {
  const uniqueIds = [...new Set((fileIds || []).filter(Boolean))];
  if (uniqueIds.length === 0) return;

  const timestamp = now();
  for (const idChunk of chunkArray(uniqueIds, 90)) {
    await env.DB.prepare(
      `UPDATE files
       SET folder_id = ?, updated_at = ?
       WHERE id IN ${inClause(idChunk)}
         AND (is_deleted IS NULL OR is_deleted = 0)`
    )
      .bind(folderId, timestamp, ...idChunk)
      .run();
  }
}

/**
 * 确保订单文件夹结构存在
 * _System -> Orders -> [OrderNo]
 * @param {Object} env
 * @param {string} orderNoOrId 订单编号或ID
 * @returns {Promise<string>} 订单专属文件夹ID
 */
export async function ensureOrderFolder(env, orderNoOrId) {
  try {
    const rootId = await ensureFolder(env, '_System', null, true);
    const subId = await ensureFolder(env, 'Orders', rootId, true);
    return await ensureFolder(env, orderNoOrId, subId, false); // 订单文件夹本身不是系统文件夹（用户可见/可编辑? 暂定false或根据需求）
  } catch (e) {
    console.error('Ensure order folder error:', e);
    return 'root'; // Fallback
  }
}

/**
 * 确保共享空间文件夹结构存在
 * _System -> Spaces -> [SpaceName]
 * @param {Object} env
 * @param {string} spaceName 空间名称
 * @returns {Promise<string>} 空间专属文件夹ID
 */
export async function ensureSpaceFolder(env, spaceName) {
  try {
    const rootId = await ensureFolder(env, '_System', null, true);
    const subId = await ensureFolder(env, 'Spaces', rootId, true);
    return await ensureFolder(env, spaceName, subId, false);
  } catch (e) {
    console.error('Ensure space folder error:', e);
    return 'root';
  }
}
