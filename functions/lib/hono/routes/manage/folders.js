import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { requirePermission } from '../../middleware/auth.js';
import { withCache } from '../../middleware/cache.js';

import {
  generateId,
  generateShareToken,
  timestampToIso,
  MSG,
  getShareUrl,
  getFileUrl,
} from '../../../../_shared/utils.js';

import { FolderRepository } from '../../../../repositories/FolderRepository.js';
import { FileRepository } from '../../../../repositories/FileRepository.js';
import { NotFoundError, BadRequestError, ForbiddenError, ConflictError } from '../../errors.js';
import { requireEntity } from '../../_shared/route-helpers.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { publishSingleDomainEventAndPoll } from '../../_shared/domain-outbox.js';
import { encodeSharePasswordForStorage } from '../../../../api/utils/id.js';
import { storeFile } from '../../../../api/utils/file-utils.js';
import {
  CreateFolderSchema,
  UpdateFolderSchema,
  ShareSettingsSchema,
} from '../../schemas/folder.js';

const app = new Hono();
export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'folders',
    action: 'folder.create',
    severity: 'high',
    targetType: 'folder',
  },
  {
    method: 'PUT',
    path: '/:id',
    domain: 'folders',
    action: 'folder.update',
    severity: 'high',
    targetType: 'folder',
  },
  {
    method: 'DELETE',
    path: '/:id',
    domain: 'folders',
    action: 'folder.delete',
    severity: 'critical',
    targetType: 'folder',
  },
  {
    method: 'PUT',
    path: '/:id/share',
    domain: 'folders',
    action: 'folder.share_update',
    severity: 'high',
    targetType: 'folder',
  },
  {
    method: 'POST',
    path: '/:id/upload',
    domain: 'folders',
    action: 'folder.upload',
    severity: 'normal',
    targetType: 'folder',
  },
]);
app.use('*', requirePermission('folders:read'));

/**
 * 文件夹响应白名单投影：严禁透传 password 列，仅返 hasPassword
 */
function toFolderListItem(folder) {
  return {
    id: folder.id,
    name: folder.name,
    description: folder.description,
    parent_id: folder.parent_id,
    parentId: folder.parent_id,
    share_token: folder.share_token,
    shareToken: folder.share_token,
    share_expires_at: folder.share_expires_at,
    shareExpiresAt: folder.share_expires_at,
    is_public: folder.is_public,
    isPublic: Boolean(folder.is_public),
    is_system: folder.is_system,
    isSystem: Boolean(folder.is_system),
    hasPassword: Boolean(folder.has_password ?? folder.password),
    created_at: folder.created_at,
    updated_at: folder.updated_at,
    createdAt: folder.created_at,
    updatedAt: folder.updated_at,
    subfolder_count: folder.subfolder_count,
    file_count: folder.file_count,
    subfolderCount: folder.subfolder_count,
    fileCount: folder.file_count,
  };
}

/**
 * GET /api/manage/folders - 获取文件夹列表
 */
app.get('/', withCache(30), async (c) => {
  const { env } = c;
  const url = new URL(c.req.url);
  const parentId = url.searchParams.get('parent_id') || null;
  const all = url.searchParams.get('all') === 'true';
  const folderRepo = new FolderRepository(env.DB);

  let results;
  if (all) {
    results = await folderRepo.findAllMinimal();
  } else if (parentId) {
    results = await folderRepo.findByParent(parentId);
  } else {
    results = await folderRepo.findTopLevel();
  }

  return c.json({
    success: true,
    data: results.map(toFolderListItem),
  });
});

/**
 * GET /api/manage/folders/:id - 获取文件夹详情
 */
app.get('/:id', withCache(60), async (c) => {
  const { env } = c;
  const folderId = c.req.param('id');
  const folderRepo = new FolderRepository(env.DB);
  const fileRepo = new FileRepository(env.DB);

  const folder = await requireEntity(
    folderRepo.findById(folderId),
    () => new NotFoundError(MSG.FOLDER.NOT_FOUND)
  );

  // 并行获取子文件夹和文件
  const [subfolders, files, breadcrumbs] = await Promise.all([
    folderRepo.findByParent(folderId),
    fileRepo.findByFolder(folderId),
    folderRepo.getBreadcrumbs(folderId),
  ]);

  return c.json({
    success: true,
    data: {
      id: folder.id,
      name: folder.name,
      description: folder.description,
      parentId: folder.parent_id,
      shareToken: folder.share_token,
      isPublic: Boolean(folder.is_public),
      hasPassword: Boolean(folder.has_password ?? folder.password),
      createdAt: folder.created_at,
      updatedAt: folder.updated_at,
      shareUrl: getShareUrl(folder.share_token),
      breadcrumbs,
      subfolders: subfolders.map((f) => ({
        id: f.id,
        name: f.name,
        subfolderCount: f.subfolder_count,
        fileCount: f.file_count,
        isPublic: Boolean(f.is_public),
        createdAt: f.created_at,
      })),
      files: files.map((f) => ({
        id: f.id,
        name: f.name,
        originalName: f.original_name,
        size: f.size,
        mimeType: f.mime_type,
        url: getFileUrl(f.storage_key),
        createdAt: f.created_at,
      })),
    },
  });
});

/**
 * POST /api/manage/folders - 创建文件夹
 */
app.post(
  '/',
  requirePermission('folders:write'),
  zValidator('json', CreateFolderSchema),
  async (c) => {
    const { env } = c;
    const { name, description, parentId, isPublic, password } = c.req.valid('json');
    const folderRepo = new FolderRepository(env.DB);
    const trimmedName = name.trim();
    const trimmedDescription = String(description || '').trim();

    if (parentId) {
      const parent = await folderRepo.findById(parentId);
      if (!parent) throw new BadRequestError(MSG.FOLDER.PARENT_NOT_FOUND);
    }

    const hasConflict = await folderRepo.checkNameConflict(parentId, trimmedName);
    if (hasConflict)
      throw new ConflictError(MSG.FOLDER.NAME_CONFLICT || '当前目录下已存在同名文件夹');

    const folderId = generateId();
    const shareToken = isPublic ? generateShareToken() : null;
    const pepper = env.PASSWORD_PEPPER || env.JWT_SECRET;
    const nowMs = Date.now();

    await folderRepo.create({
      id: folderId,
      parentId: parentId || null,
      name: trimmedName,
      description: trimmedDescription,
      shareToken,
      isPublic,
      password: await encodeSharePasswordForStorage(password, pepper),
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    await publishSingleDomainEventAndPoll(
      c,
      {
        event_type: 'folder_created',
        aggregate_type: 'folder',
        aggregate_id: folderId,
        payload: {
          folder_id: folderId,
        },
      },
      `folder-create:${folderId}`
    );
    scheduleAuditEvent(c, {
      domain: 'folders',
      action: 'folder.create',
      result: 'success',
      severity: 'high',
      targetType: 'folder',
      targetId: folderId,
      target_label: trimmedName,
      summary: `Created folder ${trimmedName}`,
      metadata: { parentId: parentId || null, isPublic },
    });

    return c.json(
      {
        success: true,
        data: {
          id: folderId,
          name: trimmedName,
          description: trimmedDescription,
          parentId,
          shareToken,
          isPublic,
          shareUrl: getShareUrl(shareToken),
          createdAt: nowMs,
        },
      },
      201
    );
  }
);

/**
 * PUT /api/manage/folders/:id - 更新文件夹
 */
app.put(
  '/:id',
  requirePermission('folders:write'),
  zValidator('json', UpdateFolderSchema),
  async (c) => {
    const { env } = c;
    const folderId = c.req.param('id');
    const data = c.req.valid('json');
    const folderRepo = new FolderRepository(env.DB);

    const folder = await requireEntity(
      folderRepo.findById(folderId),
      () => new NotFoundError(MSG.FOLDER.NOT_FOUND)
    );

    const updates = {};

    // 判断是否需要进行重名校验
    let checkParentId = folder.parent_id;
    let checkName = folder.name;
    if (data.parentId !== undefined) checkParentId = data.parentId || null;
    if (data.name !== undefined) checkName = data.name.trim();

    if (data.name !== undefined || data.parentId !== undefined) {
      if (checkParentId !== folder.parent_id || checkName !== folder.name) {
        const hasConflict = await folderRepo.checkNameConflict(checkParentId, checkName, folderId);
        if (hasConflict)
          throw new ConflictError(MSG.FOLDER.NAME_CONFLICT || '在目标目录下已存在同名文件夹');
      }
    }

    if (data.name !== undefined) updates.name = data.name.trim();
    if (data.description !== undefined) updates.description = String(data.description || '').trim();
    if (data.isPublic !== undefined) updates.is_public = data.isPublic ? 1 : 0;
    if (data.password !== undefined) {
      const pepper = env.PASSWORD_PEPPER || env.JWT_SECRET;
      updates.password = await encodeSharePasswordForStorage(data.password, pepper);
    }
    if (data.parentId !== undefined) {
      if (data.parentId) {
        const isDescendant = await folderRepo.isDescendantOrSelf(folderId, data.parentId);
        if (isDescendant) {
          throw new BadRequestError(MSG.FOLDER.MOVE_TO_SELF);
        }
      }
      updates.parent_id = data.parentId;
    }
    if (data.shareExpiresAt !== undefined) updates.share_expires_at = data.shareExpiresAt;

    // C-R5（F-7）：撤销分享时清除令牌——share_token 保留会让"再次开启分享"
    // 重新激活旧 URL，曾持有链接者无需新信息即恢复访问
    if (data.shareToken === null) {
      updates.share_token = null;
    }

    // 自动生成分享令牌（同请求撤销+重开时以清空后的有效值判断）
    const effectiveShareToken =
      updates.share_token !== undefined ? updates.share_token : folder.share_token;
    if ((data.isPublic === true || data.shareExpiresAt !== undefined) && !effectiveShareToken) {
      updates.share_token = generateShareToken();
    }

    await folderRepo.update(folderId, updates);
    const updated = await requireEntity(
      folderRepo.findById(folderId),
      () => new NotFoundError(MSG.FOLDER.NOT_FOUND)
    );

    await publishSingleDomainEventAndPoll(
      c,
      {
        event_type: 'folder_updated',
        aggregate_type: 'folder',
        aggregate_id: folderId,
        payload: {
          folder_id: folderId,
        },
      },
      `folder-update:${folderId}`
    );
    scheduleAuditEvent(c, {
      domain: 'folders',
      action: 'folder.update',
      result: 'success',
      severity: 'high',
      targetType: 'folder',
      targetId: folderId,
      target_label: updated.name || folderId,
      summary: `Updated folder ${updated.name || folderId}`,
    });

    return c.json({
      success: true,
      data: {
        ...toFolderListItem(updated),
        shareUrl: getShareUrl(updated.share_token),
      },
    });
  }
);

/**
 * DELETE /api/manage/folders/:id - 移入回收站
 */
app.delete('/:id', requirePermission('folders:delete'), async (c) => {
  const { env } = c;
  const folderId = c.req.param('id');
  const folderRepo = new FolderRepository(env.DB);

  if (folderId === 'root') throw new BadRequestError(MSG.FOLDER.ROOT_CANNOT_DELETE);

  const folder = await requireEntity(
    folderRepo.findById(folderId),
    () => new NotFoundError(MSG.FOLDER.NOT_FOUND)
  );

  if (folder.is_system) throw new ForbiddenError(MSG.FOLDER.SYSTEM_FOLDER_DELETE);

  // 软删除
  await folderRepo.softDelete(folderId);

  await publishSingleDomainEventAndPoll(
    c,
    {
      event_type: 'folder_deleted',
      aggregate_type: 'folder',
      aggregate_id: folderId,
      payload: {
        folder_id: folderId,
      },
    },
    `folder-delete:${folderId}`
  );
  scheduleAuditEvent(c, {
    domain: 'folders',
    action: 'folder.delete',
    result: 'success',
    severity: 'critical',
    targetType: 'folder',
    targetId: folderId,
    target_label: folder.name,
    summary: `Deleted folder ${folder.name}`,
  });

  return c.json({ success: true, message: MSG.FOLDER.DELETE_SUCCESS });
});

/**
 * PUT /api/manage/folders/:id/share - 更新分享设置
 */
app.put(
  '/:id/share',
  requirePermission('folders:write'),
  zValidator('json', ShareSettingsSchema),
  async (c) => {
    const id = c.req.param('id');
    const { isPublic, password, expiresAt } = c.req.valid('json');
    const repo = new FolderRepository(c.env.DB);

    // 使用 Repository 封装的分享设置更新（传入 pepper 用于密码哈希）
    const pepper = c.env?.PASSWORD_PEPPER || c.env?.JWT_SECRET;
    const shareInfo = await repo.updateShareSettings(id, { isPublic, password, expiresAt }, pepper);

    await publishSingleDomainEventAndPoll(
      c,
      {
        event_type: 'folder_share_updated',
        aggregate_type: 'folder',
        aggregate_id: id,
        payload: {
          folder_id: id,
          parent_ids: [id],
        },
      },
      `folder-share:${id}`
    );
    scheduleAuditEvent(c, {
      domain: 'folders',
      action: 'folder.share_update',
      result: 'success',
      severity: 'high',
      targetType: 'folder',
      targetId: id,
      target_label: id,
      summary: `Updated folder share settings ${id}`,
    });

    return c.json({
      success: true,
      data: {
        shareToken: shareInfo?.share_token,
        isPublic: !!shareInfo?.is_public,
        hasPassword: Boolean(shareInfo?.has_password ?? shareInfo?.password),
        expiresAt: shareInfo?.share_expires_at,
      },
    });
  }
);

/**
 * POST /api/manage/folders/:id/upload - 上传文件到文件夹
 */
app.post('/:id/upload', requirePermission('files:write'), async (c) => {
  const folderId = c.req.param('id');
  const { env } = c;
  const user = c.get('user');
  const folderRepo = new FolderRepository(env.DB);

  // 1. 验证文件夹是否存在
  const folder = await requireEntity(
    folderRepo.findById(folderId),
    () => new NotFoundError(MSG.FOLDER.NOT_FOUND)
  );

  // 2. 获取上传文件（与 upload.js 一致：校验字段是文件对象而非字符串）
  const formData = await c.req.parseBody();
  const uploadFile = formData['file'];

  if (!uploadFile || typeof uploadFile === 'string') {
    throw new BadRequestError(MSG.COMMON.UPLOAD_NO_FILE);
  }

  // 3. 获取前端提供的哈希（如果有）
  const url = new URL(c.req.url);
  const contentHash = url.searchParams.get('contentHash');
  const originalHash = url.searchParams.get('originalHash');

  // 4. 使用统一的 storeFile 处理上传
  const result = await storeFile(env, uploadFile, {
    contentHash,
    originalHash,
    folderId,
    createdBy: user.id,
  });
  scheduleAuditEvent(c, {
    domain: 'folders',
    action: 'folder.upload',
    result: 'success',
    severity: 'normal',
    targetType: 'folder',
    targetId: folderId,
    target_label: folder.name,
    summary: `Uploaded file into folder ${folder.name}`,
    metadata: { fileId: result?.id || null },
  });

  await publishSingleDomainEventAndPoll(
    c,
    {
      event_type: 'file_uploaded',
      aggregate_type: 'file',
      aggregate_id: result.id,
      payload: {
        file: {
          id: result.id,
          folder_id: result.folderId ?? folderId ?? null,
          filename: result.name,
          size: result.size,
          type: result.type,
          uploadTime: timestampToIso(Date.now()),
          url: getFileUrl(result.storageKey),
          uploader: user.name || user.username || user.id,
        },
        user,
      },
    },
    `file-uploaded:${result.id}`
  );

  return c.json({
    success: true,
    message: result.instantUpload ? MSG.FILE.INSTANT_UPLOAD : MSG.FILE.UPLOAD_SUCCESS,
    data: {
      id: result.id,
      name: result.name,
      url: `/file/${result.storageKey}`,
      src: `/file/${result.storageKey}`, // 兼容旧前端
      instantUpload: result.instantUpload,
    },
  });
});

export default app;
