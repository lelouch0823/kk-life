import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { requirePermission } from '../../middleware/auth.js';
import { getFileUrl, MSG } from '../../../../_shared/utils.js';
import { FileRepository } from '../../../../repositories/FileRepository.js';
import { FolderRepository } from '../../../../repositories/FolderRepository.js';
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
    `WITH RECURSIVE descendant_folders AS (
       SELECT id FROM folders WHERE id = ? AND is_deleted = 1
       UNION
       SELECT f.id FROM folders f
       JOIN descendant_folders df ON f.parent_id = df.id
     )
     SELECT sm.file_id, sm.provider, sm.provider_file_id, sm.status, sm.error, sm.synced_at
     FROM storage_mirrors sm
     JOIN files f ON f.id = sm.file_id
     WHERE f.folder_id IN (SELECT id FROM descendant_folders)`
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
 * StorageMirrorRepository.findByFileId 将 provider_file_id 映射为 mirror.id，
 * 且 BaseStorageProvider 统一提供 deleteFile(fileId) 方法。
 */
async function purgeStorageMirrors(env, fileIds, prefetchedMirrors = null) {
  const uniqueIds = [...new Set((fileIds || []).filter(Boolean))];
  if (!uniqueIds.length) return;
  const mirrorRepo = new StorageMirrorRepository(env.DB);
  for (const fileId of uniqueIds) {
    const prefetched = prefetchedMirrors instanceof Map ? prefetchedMirrors.get(fileId) : undefined;
    const mirrors =
      Array.isArray(prefetched) && prefetched.length > 0
        ? prefetched
        : await mirrorRepo.findByFileId(fileId);
    for (const mirror of mirrors || []) {
      const providerFileId = mirror?.provider_file_id ?? mirror?.id;
      if (!providerFileId) continue;
      const provider = getStorageProvider(env, mirror.provider);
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
    await env.DB.prepare('DELETE FROM storage_mirrors WHERE file_id = ?').bind(fileId).run();
  }
}

/**
 * 仅对本请求原子 DELETE ... RETURNING 实际认领删除的文件行执行镜像、CAS blob 与 R2 对象清理。
 */
async function cleanupClaimedFileObjects(env, claimedFiles, prefetchedMirrors = null) {
  if (!Array.isArray(claimedFiles) || claimedFiles.length === 0) return;

  await purgeStorageMirrors(
    env,
    claimedFiles.map((f) => f.id),
    prefetchedMirrors
  );

  for (const f of claimedFiles) {
    if (f.content_hash) {
      await decrementRefCount(env, f.content_hash);
    } else if (env.R2_BUCKET && f.storage_key) {
      try {
        await env.R2_BUCKET.delete(f.storage_key);
      } catch (err) {
        throw new Error(`R2 对象删除失败（${f.storage_key}）：${err?.message || err}`);
      }
    }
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

  // 格式化响应
  const formattedFiles = files.map((f) => ({
    ...f,
    type: 'file',
    url: getFileUrl(f.storage_key),
    originalName: f.original_name,
    deletedAt: f.deleted_at,
  }));

  const formattedFolders = folders.map((f) => ({
    ...f,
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
 * POST /api/manage/trash/restore - 还原项目
 */
app.post(
  '/restore',
  requirePermission('files:write'),
  zValidator('json', RestoreSchema),
  async (c) => {
    const { env } = c;
    const { fileIds, folderIds } = c.req.valid('json');

    const fileRepo = new FileRepository(env.DB);
    const folderRepo = new FolderRepository(env.DB);
    const [filesFetched, foldersFetched] = await Promise.all([
      fileIds.length > 0 ? fileRepo.findByIds(fileIds) : [],
      folderIds.length > 0 ? Promise.all(folderIds.map((id) => folderRepo.findById(id))) : [],
    ]);

    // B5：只还原确实在回收站内的条目。活跃条目混入时静默跳过——
    // restoreBatch 对未删除行虽是无害 no-op，但 outbox 事件与审计计数
    // 必须与实际还原的条目一致，且防止把"还原"当作探测/扰动活跃数据的入口
    const filesToRestore = (filesFetched || []).filter(
      (file) => file?.deleted_at !== null && file?.deleted_at !== undefined
    );
    const foldersToRestore = (foldersFetched || []).filter(
      (folder) => folder && folder.deleted_at !== null && folder.deleted_at !== undefined
    );

    if (filesToRestore.length > 0) {
      await fileRepo.restoreBatch(filesToRestore.map((file) => file.id));
    }

    if (foldersToRestore.length > 0) {
      await Promise.all(foldersToRestore.map((folder) => folderRepo.restore(folder.id)));
    }

    const outboxEvents = [
      ...filesToRestore.map((file) => ({
        event_type: 'v1_file_updated',
        aggregate_type: 'file',
        aggregate_id: file.id,
        payload: {
          file_id: file.id,
          folder_ids: [file.folder_id],
        },
      })),
      ...foldersToRestore.map((folder) => ({
        event_type: 'v1_folder_updated',
        aggregate_type: 'folder',
        aggregate_id: folder.id,
        payload: {
          folder_id: folder.id,
          parent_ids: [folder.parent_id, folder.id].filter((value) => value !== undefined),
        },
      })),
    ];
    await publishDomainEventsAndPoll(
      c,
      outboxEvents,
      `manage-trash-restore:${filesToRestore.length}:${foldersToRestore.length}`
    );
    // 还原/彻底删除都会改变回收站列表内容，失效 trash scope 缓存
    //（restore 对文件/文件夹主列表的失效由 outbox 的 cache consumer 负责）
    safeScheduleTrashCacheInvalidation(c);
    scheduleAuditEvent(c, {
      domain: 'trash',
      action: 'trash.restore',
      result: 'success',
      severity: 'high',
      targetType: 'trash',
      summary: `Restored ${filesToRestore.length + foldersToRestore.length} trash items`,
      metadata: { fileCount: filesToRestore.length, folderCount: foldersToRestore.length },
    });

    return c.json({ success: true, message: MSG.COMMON.RESTORE_SUCCESS || 'Restore successful' });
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
 * DELETE /api/manage/trash/empty - 清空回收站
 */
app.delete('/empty', requirePermission('files:delete'), async (c) => {
  const { env } = c;

  const fileRepo = new FileRepository(env.DB);
  const folderRepo = new FolderRepository(env.DB);

  // 1. 获取所有回收站项目
  const [files, folders] = await Promise.all([fileRepo.findTrash(), folderRepo.findTrash()]);

  // 2. 删除文件 (R2 + DB)：通过 deleteTrashedBatchReturning 原子认领（仅实删 is_deleted = 1 行），
  //    并发清空或并发还原时绝不双扣 ref_count 或误删活跃文件
  let deletedFileCount = 0;
  if (files.length > 0) {
    const deletedFiles = await permanentlyDeleteTrashedFiles(
      env,
      fileRepo,
      files.map((f) => f.id)
    );
    deletedFileCount += deletedFiles.length;
  }

  // 3. 递归原子认领并删除文件夹及其内容（若已被父文件夹级联删掉或并发还原，自动命中 0 行跳过）
  let deletedFolderCount = 0;
  if (folders.length > 0) {
    for (const folder of folders) {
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
    metadata: { fileCount: deletedFileCount, folderCount: deletedFolderCount },
  });

  return c.json({ success: true, message: MSG.COMMON.DELETE_SUCCESS });
});

export default app;
