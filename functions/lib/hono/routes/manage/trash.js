import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { requirePermission } from '../../middleware/auth.js';
import { getFileUrl, MSG } from '../../../../_shared/utils.js';
import { FileRepository } from '../../../../repositories/FileRepository.js';
import { FolderRepository } from '../../../../repositories/FolderRepository.js';
import {
  DEFAULT_EMPTY_TRASH_BATCH_LIMIT,
  FolderLifecycleService,
} from '../../../../services/FolderLifecycleService.js';
import { decrementRefCount } from '../../../../api/utils/blob-utils.js';
import { StorageMirrorRepository } from '../../../../repositories/StorageMirrorRepository.js';
import { getStorageProvider } from '../../../../storage/index.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { publishDomainEventsAndPoll } from '../../_shared/domain-outbox.js';
import { withCache } from '../../middleware/cache.js';
import { scheduleCacheInvalidation } from '../../_shared/route-helpers.js';
import { getManageTrashCacheUrls } from '../_shared/cache-urls.js';
import { chunkArray } from '../../../../lib/db/batch.js';
import { inClause } from '../../../../api/utils/sql.js';
import { RestoreSchema, DeleteTrashSchema } from '../../schemas/trash.js';

/**
 * 在删除 files 行前做 storage_mirrors 只读快照（不执行写操作）。
 * 原因：storage_mirrors.file_id 定义了 ON DELETE CASCADE；一旦 DELETE FROM files
 * 成功认领，外键级联会立即删掉 storage_mirrors 行。预先只读快照后，仅对本请求
 * RETURNING 实删的文件行调用远端 provider.deleteFile，兼顾并发安全与远端清理完整性。
 */
async function snapshotStorageMirrorsByFileIds(env, fileIds) {
  const mirrorMap = new Map();
  const uniqueIds = [...new Set((fileIds || []).filter(Boolean))];
  if (!uniqueIds.length || typeof env?.DB?.prepare !== 'function') {
    return mirrorMap;
  }

  for (const idChunk of chunkArray(uniqueIds, 90)) {
    const { results = [] } = await env.DB.prepare(
      `SELECT file_id, provider, provider_file_id, status, error, synced_at
       FROM storage_mirrors
       WHERE file_id IN ${inClause(idChunk)}`
    )
      .bind(...idChunk)
      .all();

    for (const row of results) {
      if (!row?.file_id) continue;
      const list = mirrorMap.get(row.file_id) || [];
      list.push({
        provider: row.provider,
        id: row.provider_file_id,
        provider_file_id: row.provider_file_id,
        status: row.status,
        error: row.error,
        syncedAt: row.synced_at,
      });
      mirrorMap.set(row.file_id, list);
    }
  }

  return mirrorMap;
}

async function snapshotStorageMirrorsForTrashedFolder(env, folderId) {
  const mirrorMap = new Map();
  if (!folderId || typeof env?.DB?.prepare !== 'function') {
    return mirrorMap;
  }

  const { results = [] } = await env.DB.prepare(
    `WITH RECURSIVE descendant_folders(id, depth) AS (
       SELECT id, 1 FROM folders WHERE id = ? AND is_deleted = 1
       UNION
       SELECT f.id, df.depth + 1 FROM folders f
       JOIN descendant_folders df ON f.parent_id = df.id
       WHERE df.depth < 32
     )
     SELECT sm.file_id, sm.provider, sm.provider_file_id, sm.status, sm.error, sm.synced_at
     FROM storage_mirrors sm
     JOIN files f ON f.id = sm.file_id
     WHERE f.folder_id IN (SELECT id FROM descendant_folders)
       AND f.is_deleted = 1`
  )
    .bind(folderId)
    .all();

  for (const row of results) {
    if (!row?.file_id) continue;
    const list = mirrorMap.get(row.file_id) || [];
    list.push({
      provider: row.provider,
      id: row.provider_file_id,
      provider_file_id: row.provider_file_id,
      status: row.status,
      error: row.error,
      syncedAt: row.synced_at,
    });
    mirrorMap.set(row.file_id, list);
  }

  return mirrorMap;
}

/**
 * B-M6：彻底删除时同步清理 storage_mirrors 记录与镜像副本。
 * 当调用方已传入 prefetchedMirrors Map 时，缺失键直接视为无镜像（不再回查 DB），
 * 且仅对有镜像记录的文件执行分块批量 DELETE，消除 2N 次冗余 D1 往返。
 */
async function purgeStorageMirrors(env, fileIds, prefetchedMirrors = null) {
  const uniqueIds = [...new Set((fileIds || []).filter(Boolean))];
  if (!uniqueIds.length) return;

  const hasPrefetchMap = prefetchedMirrors instanceof Map;
  const mirrorRepo = hasPrefetchMap ? null : new StorageMirrorRepository(env.DB);
  const fileIdsWithMirrors = [];

  for (const fileId of uniqueIds) {
    const mirrors = hasPrefetchMap
      ? prefetchedMirrors.get(fileId) || []
      : await mirrorRepo.findByFileId(fileId);
    if (!Array.isArray(mirrors) || mirrors.length === 0) {
      continue;
    }

    fileIdsWithMirrors.push(fileId);
    for (const mirror of mirrors) {
      const providerFileId = mirror?.provider_file_id ?? mirror?.id;
      if (!providerFileId) continue;
      const provider = getStorageProvider(env, mirror.provider, { allowFallback: false });
      const expectedProvider = String(mirror.provider || '').toLowerCase();
      // 防止未配置的第三方镜像 provider 回退为 R2 后误删 R2 对象
      if (provider?.name && expectedProvider && provider.name.toLowerCase() !== expectedProvider) {
        console.warn(
          '[Trash] skip mirror delete due to provider fallback mismatch:',
          mirror.provider,
          '->',
          provider.name
        );
        continue;
      }
      if (provider && typeof provider.deleteFile === 'function') {
        await provider.deleteFile(providerFileId).catch((err) =>
          console.warn('[Trash] mirror delete failed:', mirror.provider, err?.message)
        );
      }
    }
  }

  if (fileIdsWithMirrors.length > 0 && typeof env?.DB?.prepare === 'function') {
    for (const idChunk of chunkArray(fileIdsWithMirrors, 90)) {
      await env.DB.prepare(`DELETE FROM storage_mirrors WHERE file_id IN ${inClause(idChunk)}`)
        .bind(...idChunk)
        .run();
    }
  }
}

/**
 * 仅对本请求原子 DELETE ... RETURNING 实际认领删除的文件行执行镜像、CAS blob 与 R2 对象清理。
 * 逐条 try/catch 收集错误，确保本批全部已认领行均完成 decrementRefCount / R2 清理后再汇总报错，
 * 避免第 1 条失败中断循环导致第 2..N 条永久泄漏 ref_count 与 R2 孤儿对象。
 */
async function cleanupClaimedFileObjects(env, claimedFiles, prefetchedMirrors = null) {
  if (!Array.isArray(claimedFiles) || claimedFiles.length === 0) return;

  await purgeStorageMirrors(
    env,
    claimedFiles.map((f) => f.id),
    prefetchedMirrors
  );

  const errors = [];
  for (const f of claimedFiles) {
    try {
      if (f.content_hash) {
        await decrementRefCount(env, f.content_hash);
      } else if (env.R2_BUCKET && f.storage_key) {
        await env.R2_BUCKET.delete(f.storage_key);
      }
    } catch (err) {
      const message = f.content_hash
        ? `CAS Blob 引用扣减失败（${f.content_hash}）：${err?.message || err}`
        : `R2 对象删除失败（${f.storage_key}）：${err?.message || err}`;
      console.error('[Trash] cleanupClaimedFileObjects item failed:', f.id, message);
      errors.push(new Error(message));
    }
  }

  if (errors.length > 0) {
    if (errors.length === 1) {
      throw errors[0];
    }
    throw new Error(
      `清理已删除文件对象部分失败（${errors.length}/${claimedFiles.length}）：${errors[0].message}`
    );
  }
}

function safeScheduleTrashCacheInvalidation(c) {
  try {
    scheduleCacheInvalidation(c, getManageTrashCacheUrls(c));
  } catch (err) {
    console.warn('[Trash] cache invalidation skipped:', err?.message || err);
  }
}

/**
 * B13 + P0 CAS 认领：按块原子删除 `is_deleted = 1` 的回收站文件行并凭 RETURNING 结果清对象。
 *
 * 仅本请求实删的文件行获得清理权：
 * - 双并发删除同一回收站文件时，仅胜出者返回该行并扣减一次 ref_count；
 * - 并发 restore 将 is_deleted 置回 0 后，DELETE ... AND is_deleted = 1 命中 0 行，绝不误删活跃文件；
 * - 对象清理在行删除之后，R2 失败保留保守方向并可安全重试。
 */
async function permanentlyDeleteTrashedFiles(env, fileRepo, fileIds) {
  const uniqueIds = [...new Set((fileIds || []).filter(Boolean))];
  const deletedFiles = [];
  for (const idChunk of chunkArray(uniqueIds, 20)) {
    const prefetchedMirrors = await snapshotStorageMirrorsByFileIds(env, idChunk);
    const claimedFiles = await fileRepo.deleteTrashedBatchReturning(idChunk);
    if (!claimedFiles.length) continue;
    deletedFiles.push(...claimedFiles);
    await cleanupClaimedFileObjects(env, claimedFiles, prefetchedMirrors);
  }
  return deletedFiles;
}

/**
 * C-F1 + P0 CAS 认领：文件夹彻底删除改为单 batch 递归 CTE 原子认领。
 *
 * 仅当根文件夹仍处于 is_deleted = 1 时，先 DELETE 子树 files RETURNING 实删行，再删除子树 folders；
 * 仅对本请求实删的文件行执行镜像清理、decrementRefCount 或独占 fallback key 的 R2 删除。
 */
async function permanentlyDeleteFolderRecursive(env, folderRepo, folderId) {
  if (!folderId) return { deletedFolder: false, deletedFiles: [] };
  const prefetchedMirrors = await snapshotStorageMirrorsForTrashedFolder(env, folderId);
  const { deletedFolder, deletedFiles } =
    await folderRepo.deleteTrashedRecursiveReturning(folderId);
  if (deletedFiles.length > 0) {
    await cleanupClaimedFileObjects(env, deletedFiles, prefetchedMirrors);
  }
  return { deletedFolder, deletedFiles };
}

const app = new Hono();
export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/restore',
    domain: 'trash',
    action: 'trash.restore',
    severity: 'high',
    targetType: 'trash',
  },
  {
    method: 'POST',
    path: '/delete',
    domain: 'trash',
    action: 'trash.delete',
    severity: 'critical',
    targetType: 'trash',
  },
  {
    method: 'DELETE',
    path: '/empty',
    domain: 'trash',
    action: 'trash.empty',
    severity: 'critical',
    targetType: 'trash',
  },
]);

/**
 * GET /api/manage/trash - 获取回收站列表
 */
app.get('/', requirePermission('files:read'), withCache(15), async (c) => {
  const { env } = c;

  const fileRepo = new FileRepository(env.DB);
  const folderRepo = new FolderRepository(env.DB);

  const [files, folders] = await Promise.all([fileRepo.findTrash(), folderRepo.findTrash()]);

  // 白名单 DTO 映射（严禁 ...f 展开透传 folders.password 等敏感列）
  const formattedFiles = files.map((f) => ({
    id: f.id,
    folder_id: f.folder_id,
    folderId: f.folder_id,
    name: f.name,
    original_name: f.original_name,
    originalName: f.original_name,
    size: f.size,
    mime_type: f.mime_type,
    mimeType: f.mime_type,
    storage_key: f.storage_key,
    is_public: f.is_public,
    status: f.status,
    original_path: f.original_path,
    created_at: f.created_at,
    updated_at: f.updated_at,
    deleted_at: f.deleted_at,
    type: 'file',
    url: getFileUrl(f.storage_key),
    deletedAt: f.deleted_at,
  }));

  const formattedFolders = folders.map((f) => ({
    id: f.id,
    parent_id: f.parent_id,
    parentId: f.parent_id,
    name: f.name,
    description: f.description,
    share_token: f.share_token,
    shareToken: f.share_token,
    share_expires_at: f.share_expires_at,
    is_public: f.is_public,
    isPublic: Boolean(f.is_public),
    hasPassword: Boolean(f.has_password),
    is_system: f.is_system,
    original_path: f.original_path,
    created_at: f.created_at,
    updated_at: f.updated_at,
    deleted_at: f.deleted_at,
    type: 'folder',
    deletedAt: f.deleted_at,
  }));

  // 合并并按删除时间倒序排列
  const items = [...formattedFolders, ...formattedFiles].sort((a, b) => b.deletedAt - a.deletedAt);

  return c.json({
    success: true,
    data: items,
  });
});

/**
 * POST /api/manage/trash/restore - 还原项目（严格先目录后文件，自动重挂孤儿项维护 Active-Under-Active 不变量）
 */
app.post(
  '/restore',
  requirePermission('files:write'),
  zValidator('json', RestoreSchema),
  async (c) => {
    const { env } = c;
    const { fileIds, folderIds } = c.req.valid('json');

    const lifecycleService = new FolderLifecycleService(env.DB);
    const {
      restoredFiles,
      restoredFolders,
      reparentedFileIds,
      reparentedFolderIds,
      reparentedIds,
    } = await lifecycleService.restoreTrashItems({ fileIds, folderIds });

    const outboxEvents = [
      ...restoredFiles.map((file) => ({
        event_type: 'v1_file_updated',
        aggregate_type: 'file',
        aggregate_id: file.id,
        payload: {
          file_id: file.id,
          folder_ids: [
            ...new Set(
              [file.folder_id, file.original_folder_id].filter((value) => value !== undefined)
            ),
          ],
        },
      })),
      ...restoredFolders.map((folder) => ({
        event_type: 'v1_folder_updated',
        aggregate_type: 'folder',
        aggregate_id: folder.id,
        payload: {
          folder_id: folder.id,
          parent_ids: [
            ...new Set(
              [folder.parent_id, folder.original_parent_id, folder.id].filter(
                (value) => value !== undefined
              )
            ),
          ],
        },
      })),
    ];
    await publishDomainEventsAndPoll(
      c,
      outboxEvents,
      `manage-trash-restore:${restoredFiles.length}:${restoredFolders.length}`
    );
    safeScheduleTrashCacheInvalidation(c);
    scheduleAuditEvent(c, {
      domain: 'trash',
      action: 'trash.restore',
      result: 'success',
      severity: 'high',
      targetType: 'trash',
      summary: `Restored ${restoredFiles.length + restoredFolders.length} trash items`,
      metadata: {
        fileCount: restoredFiles.length,
        folderCount: restoredFolders.length,
        reparentedIds,
      },
    });

    return c.json({
      success: true,
      message: MSG.COMMON.RESTORE_SUCCESS || 'Restore successful',
      data: {
        restoredFiles: restoredFiles.length,
        restoredFolders: restoredFolders.length,
        reparentedIds,
        reparentedFileIds,
        reparentedFolderIds,
      },
    });
  }
);

/**
 * POST /api/manage/trash/delete - 彻底删除项目 (Permanent Delete)
 */
app.post(
  '/delete',
  requirePermission('files:delete'),
  zValidator('json', DeleteTrashSchema),
  async (c) => {
    const { env } = c;
    const { fileIds, folderIds } = c.req.valid('json');

    const fileRepo = new FileRepository(env.DB);
    const folderRepo = new FolderRepository(env.DB);

    let deletedFileCount = 0;
    let deletedFolderCount = 0;

    // 1. 永久删除文件：按 id + is_deleted = 1 原子 DELETE ... RETURNING 认领，
    //    杜绝先查后删窗口内的并发双扣与误删刚还原活跃文件
    if (fileIds.length > 0) {
      const deletedFiles = await permanentlyDeleteTrashedFiles(env, fileRepo, fileIds);
      deletedFileCount += deletedFiles.length;
    }

    // 2. 永久删除文件夹（仅回收站内的文件夹，递归 CTE 原子认领）
    if (folderIds.length > 0) {
      for (const folderId of [...new Set(folderIds.filter(Boolean))]) {
        const { deletedFolder, deletedFiles } = await permanentlyDeleteFolderRecursive(
          env,
          folderRepo,
          folderId
        );
        if (deletedFolder) deletedFolderCount += 1;
        deletedFileCount += deletedFiles.length;
      }
    }
    // 彻底删除清空了回收站条目，失效 trash scope 缓存
    safeScheduleTrashCacheInvalidation(c);
    scheduleAuditEvent(c, {
      domain: 'trash',
      action: 'trash.delete',
      result: 'success',
      severity: 'critical',
      targetType: 'trash',
      summary: `Permanently deleted ${deletedFileCount + deletedFolderCount} trash items`,
      metadata: { fileCount: deletedFileCount, folderCount: deletedFolderCount },
    });

    return c.json({ success: true, message: MSG.COMMON.DELETE_SUCCESS });
  }
);

/**
 * DELETE /api/manage/trash/empty - 分批清空回收站（单次上限 50 项并返回 hasMore，防止 Workers 子请求超限或静默截断）
 */
app.delete('/empty', requirePermission('files:delete'), async (c) => {
  const { env } = c;

  const fileRepo = new FileRepository(env.DB);
  const folderRepo = new FolderRepository(env.DB);
  const batchLimit = DEFAULT_EMPTY_TRASH_BATCH_LIMIT;

  // 1. 分批探测（多拉 1 条用于精确推导 hasMore）
  const [files, folders] = await Promise.all([
    fileRepo.findTrash({ limit: batchLimit + 1 }),
    folderRepo.findTrash({ limit: batchLimit + 1 }),
  ]);

  const selectedFiles = (files || []).slice(0, batchLimit);
  const remainingSlots = Math.max(0, batchLimit - selectedFiles.length);
  const selectedFolders = (folders || []).slice(0, remainingSlots);
  const hasMore =
    (files || []).length > selectedFiles.length || (folders || []).length > selectedFolders.length;

  // 2. 删除文件 (R2 + DB)：通过 deleteTrashedBatchReturning 原子认领（仅实删 is_deleted = 1 行），
  //    并发清空或并发还原时绝不双扣 ref_count 或误删活跃文件
  let deletedFileCount = 0;
  if (selectedFiles.length > 0) {
    const deletedFiles = await permanentlyDeleteTrashedFiles(
      env,
      fileRepo,
      selectedFiles.map((f) => f.id)
    );
    deletedFileCount += deletedFiles.length;
  }

  // 3. 递归原子认领并删除文件夹及其内容（含活跃后代阻断断言；已被父目录级联删除或并发还原自动跳过）
  let deletedFolderCount = 0;
  if (selectedFolders.length > 0) {
    for (const folder of selectedFolders) {
      const { deletedFolder, deletedFiles } = await permanentlyDeleteFolderRecursive(
        env,
        folderRepo,
        folder.id
      );
      if (deletedFolder) deletedFolderCount += 1;
      deletedFileCount += deletedFiles.length;
    }
  }
  // 清空回收站后失效 trash scope 缓存
  safeScheduleTrashCacheInvalidation(c);
  scheduleAuditEvent(c, {
    domain: 'trash',
    action: 'trash.empty',
    result: 'success',
    severity: 'critical',
    targetType: 'trash',
    summary: 'Emptied trash',
    metadata: { fileCount: deletedFileCount, folderCount: deletedFolderCount, hasMore },
  });

  return c.json({
    success: true,
    message: MSG.COMMON.DELETE_SUCCESS,
    data: {
      deletedFiles: deletedFileCount,
      deletedFolders: deletedFolderCount,
      hasMore,
    },
  });
});

export default app;
