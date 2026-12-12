/**
 * 公开画廊 API (D1 版本)
 * GET /api/gallery/:token - 获取公开文件夹信息和文件列表
 */

import { getShareUrl, getFileUrl } from '../utils/url.js';
import { success, error } from '../utils/response.js';
import { MSG } from '../utils/messages.js';
import { generateScopedAccessToken } from '../utils/auth.js';
import {
  authorizePublicPasswordAttempt,
  recordPublicPasswordFailure,
  clearPublicPasswordFailures,
} from '../utils/share-guard.js';
import { verifySharePassword } from '../utils/id.js';

const PUBLIC_SHARE_FILE_TTL_SECONDS = 15 * 60;
const PUBLIC_SHARE_CACHE_CONTROL = `public, max-age=${PUBLIC_SHARE_FILE_TTL_SECONDS}, stale-while-revalidate=0`;

function buildShareLockoutKey(prefix, token) {
  return `${prefix}:${token}`;
}

async function createSharedFileUrlBuilder(env, shareType, shareToken) {
  if (!env?.JWT_SECRET) {
    return (fileRef) => getFileUrl(fileRef);
  }

  const access = await generateScopedAccessToken(
    {
      sub: `${shareType}:${shareToken}`,
      type: 'public_file_access',
      shareType,
      shareToken,
    },
    env,
    15 * 60
  );

  return (fileRef) => {
    const baseUrl = getFileUrl(fileRef);
    const separator = baseUrl.includes('?') ? '&' : '?';
    return `${baseUrl}${separator}access=${encodeURIComponent(access)}`;
  };
}

async function buildGalleryResponse(folder, files, subfolders, env) {
  const getFileType = (mimeType, name) => {
    if (mimeType?.startsWith('image/')) return 'image';
    if (mimeType === 'application/pdf') return 'pdf';
    const ext = name?.split('.').pop()?.toLowerCase();
    if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'ico'].includes(ext)) return 'image';
    if (ext === 'pdf') return 'pdf';
    return 'file';
  };

  const fileUrlBuilder = await createSharedFileUrlBuilder(env, 'gallery', folder.share_token);
  const coverFile = files.find((f) => getFileType(f.mime_type, f.name) === 'image');
  const coverImage = coverFile ? fileUrlBuilder(coverFile.id) : null;

  const signedFiles = await Promise.all(
    files.map(async (f) => {
      const fileRef = f.id;
      const fileType = getFileType(f.mime_type, f.name);
      const signedUrl = fileUrlBuilder(fileRef);
      return {
        id: f.id,
        name: f.original_name || f.name,
        size: f.size,
        type: fileType,
        url: signedUrl,
        thumbnailUrl: fileType === 'image' ? signedUrl : null,
        createdAt: f.created_at,
      };
    })
  );

  return {
    name: folder.name,
    description: folder.description,
    coverImage,
    fileCount: files.length,
    createdAt: folder.created_at,
    files: signedFiles,
    subfolders: subfolders.map((sf) => ({
      id: sf.id,
      name: sf.name,
      fileCount: sf.file_count,
      shareUrl: getShareUrl(sf.share_token),
    })),
  };
}

const MAX_GALLERY_FILES_LIMIT = 1000;
const MAX_GALLERY_SUBFOLDERS_LIMIT = 500;

async function loadGalleryMetadata(env, shareToken) {
  // R1（审查 F-3）：回收站中的文件夹分享必须立即失效——软删除只置 is_deleted，
  // 不清 share_token/is_public，缺少过滤会让客户在冷静期内继续拉取全部照片。
  const folder = await env.DB.prepare(
    `
      SELECT id, parent_id, name, description, share_token, is_public, password,
             share_expires_at, created_at, updated_at, is_deleted
      FROM folders
      WHERE share_token = ? AND is_deleted = 0
    `
  )
    .bind(shareToken)
    .first();

  if (!folder) {
    return { errorResponse: error(MSG.FOLDER.NOT_FOUND, 404) };
  }

  if (!folder.is_public) {
    return { errorResponse: error(MSG.SPACE.PRIVATE, 403) };
  }

  if (folder.share_expires_at && Number(folder.share_expires_at) < Date.now()) {
    return { errorResponse: error(MSG.SPACE.EXPIRED || 'Share expired', 410) };
  }

  return { folder };
}

async function loadGalleryContents(env, folderId) {
  const nowMs = Date.now();
  const [{ results: files }, { results: subfolders }] = await Promise.all([
    env.DB.prepare(
      `
      SELECT
        id,
        folder_id,
        name,
        original_name,
        mime_type,
        storage_key,
        size,
        created_at
      FROM files
      WHERE folder_id = ?
        AND (is_deleted IS NULL OR is_deleted = 0)
      ORDER BY created_at DESC
      LIMIT ?
    `
    )
      .bind(folderId, MAX_GALLERY_FILES_LIMIT)
      .all(),
    env.DB.prepare(
      `
      SELECT id, name, share_token, is_public,
             (SELECT COUNT(*) FROM files WHERE folder_id = folders.id AND (is_deleted IS NULL OR is_deleted = 0)) as file_count
      FROM folders 
      WHERE parent_id = ?
        AND is_public = 1
        AND is_deleted = 0
        AND share_token IS NOT NULL
        AND (share_expires_at IS NULL OR share_expires_at >= ?)
      ORDER BY name ASC
      LIMIT ?
    `
    )
      .bind(folderId, nowMs, MAX_GALLERY_SUBFOLDERS_LIMIT)
      .all(),
  ]);

  return { files: files || [], subfolders: subfolders || [] };
}

export async function onRequestGet(context) {
  const { env, params } = context;
  const shareToken = params.token;

  try {
    // 先查轻量元数据并在加密画廊处早退，避免未鉴权 GET 拉取全量文件与子目录
    const loaded = await loadGalleryMetadata(env, shareToken);
    if (loaded.errorResponse) return loaded.errorResponse;
    const { folder } = loaded;

    if (folder.password) {
      return success({ requiresPassword: true }, MSG.SPACE.PASSWORD_REQUIRED, 401, {
        'Cache-Control': PUBLIC_SHARE_CACHE_CONTROL,
      });
    }

    const { files, subfolders } = await loadGalleryContents(env, folder.id);
    return success(await buildGalleryResponse(folder, files, subfolders, env), 'Success', 200, {
      'Cache-Control': PUBLIC_SHARE_CACHE_CONTROL,
    });
  } catch (err) {
    console.error(`${MSG.COMMON.LOAD_FAILED}:`, err);
    return error(MSG.COMMON.LOAD_FAILED, 500);
  }
}

export async function onRequestPost(context) {
  const { env, params, request } = context;
  const shareToken = params.token;

  try {
    let body;
    try {
      body = await request.json();
    } catch {
      return error(MSG.COMMON.INVALID_PARAMS, 400);
    }
    const password = String(body?.password || '');
    if (!password) {
      return error(MSG.USER.PASSWORD_REQUIRED, 400);
    }

    const throttleIdentifier = buildShareLockoutKey('gallery', shareToken);
    const hasThrottleKv = Boolean(env?.RATE_LIMIT_KV || env?.KV);
    if (hasThrottleKv) {
      // 密码限流前置到所有 DB 查询之前，阻断受锁定攻击者反复放大消耗 D1 配额
      const preThrottleError = await authorizePublicPasswordAttempt(
        env,
        request,
        throttleIdentifier
      );
      if (preThrottleError) return preThrottleError;
    }

    const loaded = await loadGalleryMetadata(env, shareToken);
    if (loaded.errorResponse) return loaded.errorResponse;
    const { folder } = loaded;

    if (!folder.password) {
      return error(MSG.SPACE.NO_PASSWORD_REQUIRED, 400);
    }

    if (!hasThrottleKv) {
      const throttleError = await authorizePublicPasswordAttempt(env, request, throttleIdentifier);
      if (throttleError) return throttleError;
    }

    const pepper = env?.PASSWORD_PEPPER || env?.JWT_SECRET;
    if (!(await verifySharePassword(password, folder.password, pepper))) {
      const failure = await recordPublicPasswordFailure(env, request, throttleIdentifier);
      if (failure) return failure;
      return error(MSG.SPACE.PASSWORD_ERROR, 401);
    }

    await clearPublicPasswordFailures(env, request, throttleIdentifier);
    // 密码验证通过后再拉取文件列表与子目录
    const { files, subfolders } = await loadGalleryContents(env, folder.id);
    return success(
      await buildGalleryResponse(folder, files, subfolders, env),
      MSG.AUTH.VERIFY_SUCCESS,
      200,
      { 'Cache-Control': 'no-store, max-age=0' }
    );
  } catch (err) {
    console.error('Gallery password verification failed:', err);
    return error(MSG.AUTH.VERIFY_FAILED, 500);
  }
}
