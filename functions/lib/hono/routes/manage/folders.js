import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { requirePermission } from '../../middleware/auth.js';
import { withCache } from '../../middleware/cache.js';

import {
  timestampToIso,
  MSG,
  getShareUrl,
  getFileUrl,
} from '../../../../_shared/utils.js';

import { FolderRepository } from '../../../../repositories/FolderRepository.js';
import { FileRepository } from '../../../../repositories/FileRepository.js';
import { FolderLifecycleService } from '../../../../services/FolderLifecycleService.js';
import { FolderShareService } from '../../../../services/FolderShareService.js';
import { NotFoundError, BadRequestError } from '../../errors.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { publishSingleDomainEventAndPoll } from '../../_shared/domain-outbox.js';
import { toSafeEventActor } from '../../../../services/_shared/event-payload-sanitizer.js';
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
 * GET /api/manage/folders/:id - 获取活跃文件夹详情（仅限 is_deleted = 0）
 */
app.get('/:id', withCache(60), async (c) => {
  const { env } = c;
  const folderId = c.req.param('id');
  const folderRepo = new FolderRepository(env.DB);
  const fileRepo = new FileRepository(env.DB);
  const lifecycleService = new FolderLifecycleService(env.DB, { folderRepo, fileRepo });

  const folder = await lifecycleService.assertActiveFolder(folderId);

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
    const payload = c.req.valid('json');
    const lifecycleService = new FolderLifecycleService(env.DB);
    const pepper = env.PASSWORD_PEPPER || env.JWT_SECRET;

    const created = await lifecycleService.createFolder(payload, { pepper });

    await publishSingleDomainEventAndPoll(
      c,
      {
        event_type: 'folder_created',
        aggregate_type: 'folder',
        aggregate_id: created.id,
        payload: {
          folder_id: created.id,
        },
      },
      `folder-create:${created.id}`
    );
    scheduleAuditEvent(c, {
      domain: 'folders',
      action: 'folder.create',
      result: 'success',
      severity: 'high',
      targetType: 'folder',
      targetId: created.id,
      target_label: created.name,
      summary: `Created folder ${created.name}`,
      metadata: { parentId: created.parentId || null, isPublic: created.isPublic },
    });

    return c.json(
      {
        success: true,
        data: {
          id: created.id,
          name: created.name,
          description: created.description,
          parentId: created.parentId,
          shareToken: created.shareToken,
          isPublic: created.isPublic,
          shareUrl: getShareUrl(created.shareToken),
          createdAt: created.createdAt,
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
    const lifecycleService = new FolderLifecycleService(env.DB);
    const pepper = env.PASSWORD_PEPPER || env.JWT_SECRET;

    const updated = await lifecycleService.updateFolder(folderId, data, { pepper });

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
  const lifecycleService = new FolderLifecycleService(env.DB);

  const folder = await lifecycleService.softDeleteFolder(folderId);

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
 * PUT /api/manage/folders/:id/share - 更新分享设置（统一委托 FolderShareService）
 */
app.put(
  '/:id/share',
  requirePermission('folders:write'),
  zValidator('json', ShareSettingsSchema),
  async (c) => {
    const id = c.req.param('id');
    const payload = c.req.valid('json');
    const shareService = new FolderShareService(c.env.DB);
    const pepper = c.env?.PASSWORD_PEPPER || c.env?.JWT_SECRET;

    const shareInfo = await shareService.updateFolderShare(id, payload, { pepper });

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
      target_label: shareInfo.folderName || id,
      summary: `Updated folder share settings ${id}`,
    });

    return c.json({
      success: true,
      data: {
        shareToken: shareInfo.shareToken,
        isPublic: shareInfo.isPublic,
        hasPassword: shareInfo.hasPassword,
        expiresAt: shareInfo.expiresAt,
        shareUrl: getShareUrl(shareInfo.shareToken),
      },
    });
  }
);

/**
 * POST /api/manage/folders/:id/upload - 上传文件到活跃文件夹
 */
app.post('/:id/upload', requirePermission('files:write'), async (c) => {
  const folderId = c.req.param('id');
  const { env } = c;
  const user = c.get('user');
  const lifecycleService = new FolderLifecycleService(env.DB);

  // 1. 验证文件夹存在且处于活跃状态（严禁向回收站目录写入活跃文件）
  const folder = await lifecycleService.assertActiveFolder(folderId, {
    notFoundError: () => new NotFoundError(MSG.FOLDER.NOT_FOUND),
  });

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
        user: toSafeEventActor(user),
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
