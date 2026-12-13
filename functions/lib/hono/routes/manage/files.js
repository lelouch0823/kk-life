import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { requirePermission } from '../../middleware/auth.js';
import { withCache } from '../../middleware/cache.js';
import { getFileUrl, generateId, MSG } from '../../../../_shared/utils.js';
import { buildContainsPattern, buildPrefixPattern, LIKE_ESCAPE_CLAUSE } from '../../../../api/utils/like.js';
import { FileRepository } from '../../../../repositories/FileRepository.js';
import { FolderRepository } from '../../../../repositories/FolderRepository.js';
import { VariantImageRepository } from '../../../../repositories/VariantImageRepository.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { NotFoundError, BadRequestError, ConflictError } from '../../errors.js';
import { requireEntity } from '../../_shared/route-helpers.js';
import { publishSingleDomainEventAndPoll } from '../../_shared/domain-outbox.js';
import {
  DeleteFilesSchema,
  MoveFilesSchema,
  FileQuerySchema,
  CreateFileSchema,
  CheckHashSchema,
  InstantUploadSchema,
  UpdateFileSchema,
} from '../../schemas/file.js';
import {
  getBlobByHash,
  incrementRefCount,
  decrementRefCount,
} from '../../../../api/utils/blob-utils.js';
import { generateUniqueName } from '../../../../api/utils/file-utils.js';

const app = new Hono();
export const auditRouteDeclarations = declareAuditRoutes([
  {
    // R2（审查 F-2）：秒传认领会真实建行（与 POST / 同级的变更路由），
    // 必须声明审计；POST /check-hash 为 non-mutating，由 audit-route-exclusions 统一豁免
    method: 'POST',
    path: '/instant-upload',
    domain: 'files',
    action: 'file.instant_upload',
    severity: 'normal',
    targetType: 'file',
  },
  {
    method: 'POST',
    path: '/',
    domain: 'files',
    action: 'file.create',
    severity: 'normal',
    targetType: 'file',
  },
  {
    method: 'PUT',
    path: '/:id',
    domain: 'files',
    action: 'file.update',
    severity: 'normal',
    targetType: 'file',
  },
  {
    method: 'DELETE',
    path: '/:id',
    domain: 'files',
    action: 'file.delete',
    severity: 'high',
    targetType: 'file',
  },
  {
    method: 'POST',
    path: '/batch/delete',
    domain: 'files',
    action: 'file.batch_delete',
    severity: 'high',
    targetType: 'file',
  },
  {
    method: 'POST',
    path: '/batch/move',
    domain: 'files',
    action: 'file.batch_move',
    severity: 'high',
    targetType: 'file',
  },
]);
app.use('*', requirePermission('files:read'));

/** sort 列名白名单 - 二次防御 SQL 注入 */
const ALLOWED_SORT_COLUMNS = {
  created_at: 'created_at',
  name: 'name',
  size: 'size',
  updated_at: 'updated_at',
};

function toFileListItem(file) {
  return {
    id: file.id,
    name: file.name,
    originalName: file.original_name,
    size: file.size,
    mimeType: file.mime_type,
    url: getFileUrl(file.storage_key),
    folderId: file.folder_id,
    createdAt: file.created_at,
  };
}

function toFileDetail(file) {
  return {
    id: file.id,
    name: file.name,
    originalName: file.original_name,
    size: file.size,
    mimeType: file.mime_type,
    url: getFileUrl(file.storage_key),
    folderId: file.folder_id,
    storageKey: file.storage_key,
    createdAt: file.created_at,
    updatedAt: file.updated_at,
  };
}

async function assertTargetFolderExists(db, targetFolderId) {
  if (targetFolderId === null || targetFolderId === undefined || targetFolderId === 'root') {
    return;
  }
  if (typeof targetFolderId !== 'string' || targetFolderId.trim() === '') {
    throw new BadRequestError(MSG.FOLDER.NOT_FOUND);
  }
  const folderRepo = new FolderRepository(db);
  await requireEntity(
    folderRepo.findActiveById(targetFolderId),
    () => new NotFoundError(MSG.FOLDER.NOT_FOUND)
  );
}

/**
 * GET /api/manage/files - 获取文件列表
 * 支持高级过滤: search, type, isPublic, sort, order
 */
app.get('/', zValidator('query', FileQuerySchema), withCache(30), async (c) => {
  const { env } = c;
  const { page, limit, sort, order, folderId, search, type, isPublic } = c.req.valid('query');

  // 二次验证 sort 列名（Zod 已校验，这里做防御性编程）
  const safeSort = ALLOWED_SORT_COLUMNS[sort] || 'created_at';
  const safeOrder = order === 'asc' ? 'ASC' : 'DESC';

  // 列表只取展示所需列（对齐 FileRepository.list 的窄列集），避免拖出 content_hash 等宽列
  let sql =
    'SELECT id, folder_id, name, original_name, mime_type, size, storage_key, status, created_at FROM files WHERE 1=1';
  const bindings = [];

  if (folderId) {
    sql += ' AND folder_id = ?';
    bindings.push(folderId);
  } else {
    sql += " AND (folder_id = 'root' OR folder_id IS NULL)";
  }

  // 过滤已删除文件
  sql += ' AND (is_deleted IS NULL OR is_deleted = 0)';

  if (search) {
    sql += ` AND (name LIKE ? ${LIKE_ESCAPE_CLAUSE} OR original_name LIKE ? ${LIKE_ESCAPE_CLAUSE})`;
    const pattern = buildContainsPattern(search);
    bindings.push(pattern, pattern);
  }

  if (type && type !== 'all') {
    sql += ` AND mime_type LIKE ? ${LIKE_ESCAPE_CLAUSE}`;
    bindings.push(buildPrefixPattern(type));
  }

  if (typeof isPublic === 'boolean') {
    sql += ' AND is_public = ?';
    bindings.push(isPublic ? 1 : 0);
  }

  // F4：count 语句单独构造——列表 SELECT 是窄列集，旧实现
  // sql.replace('SELECT *', …) 是 no-op，countSql 与列表 SQL 相同，
  // countResult.total 恒为 undefined（分页 total 恒 0）
  const whereClause = sql.slice(sql.indexOf('WHERE'));
  const countSql = `SELECT COUNT(*) as total FROM files ${whereClause}`;
  const countResult = await env.DB.prepare(countSql)
    .bind(...bindings)
    .first();
  const total = countResult?.total || 0;

  sql += ` ORDER BY ${safeSort} ${safeOrder} LIMIT ? OFFSET ?`;
  bindings.push(limit, (page - 1) * limit);

  const { results } = await env.DB.prepare(sql)
    .bind(...bindings)
    .all();

  return c.json({
    success: true,
    data: results.map(toFileListItem),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  });
});

/**
 * POST /api/manage/files/check-hash - 预检查 (original_hash) 用于秒传
 */
app.post('/check-hash', zValidator('json', CheckHashSchema), async (c) => {
  const { original_hash } = c.req.valid('json');

  const repo = new FileRepository(c.env.DB);
  const existingFile = await repo.findByOriginalHash(original_hash);

  if (existingFile) {
    return c.json({
      success: true,
      data: {
        exists: true,
        file: {
          id: existingFile.id,
          name: existingFile.name,
          mimeType: existingFile.mime_type,
          size: existingFile.size,
          instantUpload: true,
        },
      },
      message: MSG.FILE.INSTANT_UPLOAD,
    });
  }

  return c.json({ success: true, data: { exists: false } });
});

/**
 * POST /api/manage/files/instant-upload - R2（审查 F-2）：秒传服务端认领
 *
 * check-hash 仅做"是否存在"预检；旧前端命中后本地跳过上传，导致同源文件
 * 复用到其他目录时目标目录始终缺文件。现在前端命中后必须调用本端点：
 * 按 original_hash 定位同源文件 → 认领其 blob 引用（并发清理时认领失败，
 * 返回 exists:false 让前端回退完整上传）→ 在目标目录创建 files 行
 * （storage_key = 已存储内容的 content_hash，重命名语义与 storeFile 一致）。
 * 注意注册顺序：必须先于 GET /:id（Hono 按注册顺序匹配路径参数路由）。
 */
app.post(
  '/instant-upload',
  requirePermission('files:write'),
  zValidator('json', InstantUploadSchema),
  async (c) => {
    const { original_hash, folderId, name } = c.req.valid('json');
    const { env } = c;
    const user = c.get('user');
    const repo = new FileRepository(env.DB);
    const targetFolderId = folderId || 'root';

    // 0. 若指定了目标目录，须先校验目录存在且未被软删除（避免外键报错前泄漏 ref_count 或落入回收站目录）
    await assertTargetFolderExists(env.DB, targetFolderId);

    // 1. 定位同源文件（与 check-hash 同口径：全局按 original_hash，排除已删除行）
    const sourceFile = await repo.findByOriginalHash(original_hash);
    if (!sourceFile?.storage_key) {
      return c.json({ success: true, data: { exists: false } });
    }

    // 2. 复用其已存储内容：兼容 0123_ 不可变物理键（content_hash 为逻辑 CAS 键，blob.storage_key 为 R2 物理键）；
    //    若 blob 正处于 deleting 墓碑锁，严禁秒传复用旧物理键，退回完整上传
    const blobHash = sourceFile.content_hash || sourceFile.storage_key;
    const blob = await getBlobByHash(env, blobHash);
    if (!blob || blob.gc_state === 'deleting') {
      return c.json({ success: true, data: { exists: false } });
    }
    const effectiveStorageKey = blob.storage_key || sourceFile.storage_key;

    // 3. 目标目录已存在同名同内容文件：直接返回既有行（与 storeFile 场景 A 一致），
    //    不建行、不加引用
    const sameName = await repo.findByNameInFolder(targetFolderId, name);
    if (sameName && sameName.content_hash === blobHash) {
      return c.json({
        success: true,
        data: {
          exists: true,
          file: {
            id: sameName.id,
            name: sameName.name,
            url: getFileUrl(sameName.storage_key),
            mimeType: sameName.mime_type,
            size: sameName.size,
            instantUpload: true,
            isDuplicate: true,
          },
        },
      });
    }

    // 4. 认领 blob 引用（B4 + 0123 墓碑锁语义）：changes()=1 且 gc_state != 'deleting' 才拿到引用权；
    //    认领失败 = 行正在 GC 或已被清理，回退完整上传兜底
    const claimed = await incrementRefCount(env, blobHash);
    if (!claimed) {
      return c.json({ success: true, data: { exists: false } });
    }

    // 5. 在目标目录创建文件行（同名不同内容时自动重命名，与 storeFile 场景 B 一致）；
    //    若建行失败，必须补偿 decrementRefCount 防止 blobs.ref_count 永久泄漏
    let finalName;
    const fileId = generateId();
    const nowMs = Date.now();
    try {
      finalName = sameName ? await generateUniqueName(repo, targetFolderId, name) : name;
      await repo.create({
        id: fileId,
        folderId: targetFolderId,
        name: finalName,
        originalName: name,
        storageKey: effectiveStorageKey,
        size: Number(blob.size) || Number(sourceFile.size) || 0,
        mimeType: blob.mime_type || sourceFile.mime_type || 'application/octet-stream',
        contentHash: blobHash,
        originalHash: original_hash,
        createdBy: user?.id || null,
        createdAt: nowMs,
        updatedAt: nowMs,
      });
    } catch (createErr) {
      try {
        await decrementRefCount(env, blobHash);
      } catch (rollbackErr) {
        console.warn(
          '[Files] instant-upload failed to rollback blob ref_count:',
          blobHash,
          rollbackErr?.message || rollbackErr
        );
      }
      throw createErr;
    }

    await publishSingleDomainEventAndPoll(
      c,
      {
        event_type: 'file_uploaded',
        aggregate_type: 'file',
        aggregate_id: fileId,
        payload: {
          file: {
            id: fileId,
            folder_id: targetFolderId,
            filename: finalName,
            size: Number(blob.size) || Number(sourceFile.size) || 0,
            type: blob.mime_type || sourceFile.mime_type || 'application/octet-stream',
            uploadTime: new Date(nowMs).toISOString(),
            url: getFileUrl(effectiveStorageKey),
            uploader: user?.name || user?.username || user?.id || 'admin',
          },
          user,
        },
      },
      `file-instant-upload:${fileId}`
    );
    scheduleAuditEvent(c, {
      domain: 'files',
      action: 'file.instant_upload',
      result: 'success',
      severity: 'normal',
      targetType: 'file',
      targetId: fileId,
      target_label: finalName,
      summary: `Instant-uploaded ${finalName} into folder ${targetFolderId}`,
      metadata: { originalHash: original_hash, folderId: targetFolderId, sourceFileId: sourceFile.id },
    });

    return c.json({
      success: true,
      data: {
        exists: true,
        file: {
          id: fileId,
          name: finalName,
          url: getFileUrl(effectiveStorageKey),
          mimeType: blob.mime_type || sourceFile.mime_type || 'application/octet-stream',
          size: Number(blob.size) || Number(sourceFile.size) || 0,
          instantUpload: true,
        },
      },
    });
  }
);

/**
 * GET /api/manage/files/:id - 获取单个活跃文件详情
 */
app.get('/:id', withCache(60), async (c) => {
  const { env } = c;
  const fileId = c.req.param('id');

  const repo = new FileRepository(env.DB);
  const file = await requireEntity(
    repo.findActiveById(fileId),
    () => new NotFoundError(MSG.FILE.NOT_FOUND)
  );

  return c.json({
    success: true,
    data: toFileDetail(file),
  });
});

/**
 * POST /api/manage/files - 创建文件记录
 */
app.post('/', requirePermission('files:write'), zValidator('json', CreateFileSchema), async (c) => {
  const data = c.req.valid('json');
  const user = c.get('user');
  const { env } = c;

  await assertTargetFolderExists(env.DB, data.folderId);

  const repo = new FileRepository(env.DB);

  if (data.name) {
    const hasConflict = await repo.checkNameConflict(data.folderId || null, data.name.trim());
    if (hasConflict) throw new ConflictError(MSG.FILE.NAME_CONFLICT || '当前目录下已存在同名文件');
  }

  const id = generateId();
  const nowMs = Date.now();

  await repo.create({
    id,
    name: data.name.trim(),
    folderId: data.folderId,
    isPublic: data.isPublic,
    storageKey: id,
    createdBy: user.id,
    createdAt: nowMs,
    updatedAt: nowMs,
  });

  await publishSingleDomainEventAndPoll(
    c,
    {
      event_type: 'file_created',
      aggregate_type: 'file',
      aggregate_id: id,
      payload: {
        file_id: id,
        folder_ids: [data.folderId || null],
      },
    },
    `file-create:${id}`
  );
  scheduleAuditEvent(c, {
    domain: 'files',
    action: 'file.create',
    result: 'success',
    severity: 'normal',
    targetType: 'file',
    targetId: id,
    target_label: data.name.trim(),
    summary: `Created file record ${data.name.trim()}`,
  });

  return c.json({ success: true, data: { id, ...data, createdAt: nowMs } }, 201);
});

/**
 * PUT /api/manage/files/:id - 更新活跃文件（支持重命名、移动、设置公开状态）
 */
app.put(
  '/:id',
  requirePermission('files:write'),
  zValidator('json', UpdateFileSchema),
  async (c) => {
    const { env } = c;
    const fileId = c.req.param('id');
    const data = c.req.valid('json');

    const repo = new FileRepository(env.DB);
    const file = await requireEntity(
      repo.findActiveById(fileId),
      () => new NotFoundError(MSG.FILE.NOT_FOUND)
    );

    const updates = {};

    if (data.folderId !== undefined) {
      await assertTargetFolderExists(env.DB, data.folderId);
    }

    // 重名冲突检查
    let checkFolderId = file.folder_id;
    let checkName = file.name;
    if (data.folderId !== undefined) checkFolderId = data.folderId || null;
    if (data.name !== undefined) checkName = data.name.trim();

    if (data.name !== undefined || data.folderId !== undefined) {
      if (checkFolderId !== file.folder_id || checkName !== file.name) {
        const hasConflict = await repo.checkNameConflict(checkFolderId, checkName, fileId);
        if (hasConflict)
          throw new ConflictError(MSG.FILE.NAME_CONFLICT || '当前目录下已存在同名文件');
      }
    }

    if (data.name !== undefined) updates.name = data.name.trim();
    if (data.folderId !== undefined) updates.folder_id = data.folderId;
    if (data.isPublic !== undefined) updates.is_public = data.isPublic ? 1 : 0;

    if (Object.keys(updates).length === 0) {
      throw new BadRequestError(MSG.COMMON.NO_UPDATE_FIELDS);
    }

    const updated = await repo.update(fileId, updates);
    if (updated === false) {
      throw new NotFoundError(MSG.FILE.NOT_FOUND);
    }
    await publishSingleDomainEventAndPoll(
      c,
      {
        event_type: 'file_updated',
        aggregate_type: 'file',
        aggregate_id: fileId,
        payload: {
          file_id: fileId,
          folder_ids: [...new Set([file.folder_id, checkFolderId].filter((v) => v !== undefined))],
        },
      },
      `file-update:${fileId}`
    );
    scheduleAuditEvent(c, {
      domain: 'files',
      action: 'file.update',
      result: 'success',
      severity: 'normal',
      targetType: 'file',
      targetId: fileId,
      target_label: updates.name || file.name,
      summary: `Updated file ${updates.name || file.name}`,
      metadata: { previousName: file.name, nextName: updates.name || file.name },
    });

    return c.json({ success: true, message: MSG.FILE.UPDATE_SUCCESS });
  }
);

/**
 * DELETE /api/manage/files/:id - 移入回收站
 */
app.delete('/:id', requirePermission('files:delete'), async (c) => {
  const { env } = c;
  const fileId = c.req.param('id');

  const repo = new FileRepository(env.DB);
  const file = await requireEntity(
    repo.findActiveById(fileId),
    () => new NotFoundError(MSG.FILE.NOT_FOUND)
  );

  // 软删除（仅对活跃文件生效，防止重复软删刷新 deleted_at）
  const deleted = await repo.softDelete(fileId);
  if (deleted === false) {
    throw new NotFoundError(MSG.FILE.NOT_FOUND);
  }
  // CAT-09: 若该文件曾作为某变体主图，自动顺延下一张活跃变体图为主图
  await new VariantImageRepository(env.DB).promoteNextPrimaryForDeletedFiles([
    file.id,
    file.storage_key,
  ]);
  await publishSingleDomainEventAndPoll(
    c,
    {
      event_type: 'file_deleted',
      aggregate_type: 'file',
      aggregate_id: fileId,
      payload: {
        file_id: fileId,
        folder_ids: [file.folder_id],
      },
    },
    `file-delete:${fileId}`
  );
  scheduleAuditEvent(c, {
    domain: 'files',
    action: 'file.delete',
    result: 'success',
    severity: 'high',
    targetType: 'file',
    targetId: fileId,
    target_label: file.name,
    summary: `Deleted file ${file.name}`,
    metadata: { name: file.name },
  });

  return c.json({ success: true, message: MSG.FILE.DELETE_SUCCESS });
});

/**
 * POST /api/manage/files/batch/delete - 批量移入回收站
 */
app.post(
  '/batch/delete',
  requirePermission('files:delete'),
  zValidator('json', DeleteFilesSchema),
  async (c) => {
    const { env } = c;
    const { ids } = c.req.valid('json');

    const repo = new FileRepository(env.DB);
    const targetFiles = await repo.findActiveByIds(ids);
    const activeIds = targetFiles.map((item) => item.id);
    if (activeIds.length > 0) {
      await repo.softDeleteBatch(activeIds);
      // CAT-09: 批量软删同步触发变体主图顺延，防止变体陷入无活跃主图状态
      await new VariantImageRepository(env.DB).promoteNextPrimaryForDeletedFiles(
        targetFiles.flatMap((item) => [item.id, item.storage_key])
      );
      await publishSingleDomainEventAndPoll(
        c,
        {
          event_type: 'file_batch_deleted',
          aggregate_type: 'file',
          aggregate_id: activeIds[0] || 'batch',
          payload: {
            file_ids: activeIds,
            folder_ids: targetFiles.map((item) => item.folder_id),
          },
        },
        `file-batch-delete:${activeIds.length}`
      );
    }
    scheduleAuditEvent(c, {
      domain: 'files',
      action: 'file.batch_delete',
      result: 'success',
      severity: 'high',
      targetType: 'file',
      summary: `Batch deleted ${activeIds.length} files`,
      metadata: { ids: activeIds, count: activeIds.length },
    });
    return c.json({
      success: true,
      message: MSG.FILE.BATCH_DELETE_SUCCESS.replace('{count}', activeIds.length),
    });
  }
);

/**
 * POST /api/manage/files/batch/move - 批量移动文件
 */
app.post(
  '/batch/move',
  requirePermission('files:write'),
  zValidator('json', MoveFilesSchema),
  async (c) => {
    const { env } = c;
    const { ids, targetFolderId } = c.req.valid('json');

    await assertTargetFolderExists(env.DB, targetFolderId);

    const repo = new FileRepository(env.DB);

    // 仅获取活跃文件，防止误改回收站文件的 folder_id
    const targetFiles = await repo.findActiveByIds(ids);
    const activeIds = targetFiles.map((f) => f.id);
    const validNames = targetFiles.map((f) => f.name);

    if (validNames.length > 0) {
      // 排除正在移动的自身 ids，避免同目录移动误报 409 重名冲突
      const conflicts = await repo.findConflictingNames(
        targetFolderId || 'root',
        validNames,
        activeIds
      );
      if (conflicts.length > 0) {
        throw new ConflictError(
          `目标目录下已存在同名文件: ${conflicts.slice(0, 3).join(', ')}${conflicts.length > 3 ? ' 等' : ''}`
        );
      }
    }

    const sourceFolderIds = targetFiles.map((file) => file.folder_id);
    if (activeIds.length > 0) {
      await repo.moveBatch(activeIds, targetFolderId || 'root');
      await publishSingleDomainEventAndPoll(
        c,
        {
          event_type: 'file_batch_moved',
          aggregate_type: 'file',
          aggregate_id: activeIds[0] || 'batch',
          payload: {
            file_ids: activeIds,
            folder_ids: [...sourceFolderIds, targetFolderId || 'root'],
          },
        },
        `file-batch-move:${activeIds.length}`
      );
    }
    scheduleAuditEvent(c, {
      domain: 'files',
      action: 'file.batch_move',
      result: 'success',
      severity: 'high',
      targetType: 'file',
      summary: `Moved ${activeIds.length} files`,
      metadata: { ids: activeIds, targetFolderId: targetFolderId || 'root' },
    });

    return c.json({
      success: true,
      message: MSG.FILE.MOVE_SUCCESS.replace('{count}', activeIds.length),
    });
  }
);

export default app;
