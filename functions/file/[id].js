/**
 * @fileoverview 文件访问处理 (带 Cache API 优化)
 * @module file/[id]
 *
 * 基于 D1 数据库的文件服务：
 * - 从 D1 查询文件信息
 * - 使用 Cache API 缓存 R2 响应 (减少 Class B 操作)
 * - 设置适当的缓存控制头
 */

import {
  extractAdminAuthToken,
  extractRequestToken,
  isAdminUserContext,
  UNIFIED_ACCESS_COOKIE,
  verifyAdminSessionState,
  verifyJWT,
  verifyScopedAccessToken,
} from '../api/utils/auth.js';
import { evaluateActionPermission } from '../lib/authz/index.js';
import {
  assertSafeExternalUrl,
  buildSafeExternalFetchOptions,
} from '../lib/hono/_shared/url-security.js';

const ATTACHMENT_ONLY_MIME_TYPES = new Set([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'text/xml',
  'application/xml',
  'application/javascript',
  'text/javascript',
]);
const SAFE_EXTERNAL_PROXY_HEADERS = [
  'content-type',
  'content-length',
  'etag',
  'last-modified',
  'accept-ranges',
  'content-range',
];
const PUBLIC_SHARE_FILE_TTL_SECONDS = 15 * 60;

function normalizeMimeType(rawMime) {
  return String(rawMime || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
}

function applyFileSecurityHeaders(headers, fileRecord) {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'SAMEORIGIN');

  const headerMime = normalizeMimeType(headers.get('Content-Type'));
  const recordMime = normalizeMimeType(fileRecord?.mime_type);
  const isDangerous =
    ATTACHMENT_ONLY_MIME_TYPES.has(headerMime) || ATTACHMENT_ONLY_MIME_TYPES.has(recordMime);

  if (isDangerous) {
    headers.set('Content-Disposition', 'attachment');
    headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
  }
}

/**
 * 按精确 id 优先、其次按 storage_key 查找活跃文件记录（强制 is_deleted = 0）。
 * - 先精确查 id = ? AND is_deleted = 0（主键 O(1)）；
 * - 未命中时按 storage_key = ? AND is_deleted = 0（命中 idx_files_storage_key_deleted），
 *   避免 CAS 共享同一 storage_key 的某一副本软删后误伤全站活跃副本。
 */
async function loadFileRecord(env, fileId) {
  if (!env.DB) return null;
  const byId = await env.DB.prepare(
    `SELECT id, folder_id, storage_key, mime_type, is_deleted, created_by
     FROM files
     WHERE id = ? AND is_deleted = 0
     LIMIT 1`
  )
    .bind(fileId)
    .first();
  if (byId) {
    return { record: byId, matchBy: 'id' };
  }

  const byStorageKey = await env.DB.prepare(
    `SELECT id, folder_id, storage_key, mime_type, is_deleted, created_by
     FROM files
     WHERE storage_key = ? AND is_deleted = 0
     ORDER BY created_at ASC, id ASC
     LIMIT 1`
  )
    .bind(fileId)
    .first();
  if (byStorageKey) {
    return { record: byStorageKey, matchBy: 'storage_key' };
  }

  return null;
}

async function isSalespersonAuthorizedForFile(env, request, fileRecord, matchBy = 'id') {
  const unifiedJwt = extractRequestToken(request, { cookieName: UNIFIED_ACCESS_COOKIE });
  const salesJwt = extractRequestToken(request, { cookieName: 'sales_token' });
  const nowMs = Date.now();
  const fileMatchPredicate =
    matchBy === 'storage_key'
      ? 'f.storage_key = ? AND f.is_deleted = 0'
      : 'f.id = ? AND f.is_deleted = 0';
  const fileMatchValue = matchBy === 'storage_key' ? fileRecord.storage_key : fileRecord.id;

  // 1. 优先核验统一身份（kk_access）具备 portal:sales 的成员
  if (unifiedJwt) {
    try {
      const payload = await verifyJWT(unifiedJwt, env);
      if (isAdminUserContext(payload)) {
        const sessionState = await verifyAdminSessionState(payload, env);
        const effectiveUser = sessionState.active ? sessionState.user : null;
        if (effectiveUser && !effectiveUser.mustChangePassword && payload.mcp !== 1) {
          const canSales = await evaluateActionPermission({
            user: effectiveUser,
            permission: 'portal:sales',
          });
          if (canSales) {
            const match = await env.DB.prepare(
              `SELECT 1
               FROM files f
               WHERE ${fileMatchPredicate}
                 AND (
                   f.created_by = ?
                   OR EXISTS (
                     SELECT 1
                     FROM order_files of
                     JOIN orders o ON o.id = of.order_id
                     WHERE of.file_id = f.id
                       AND o.salesperson_id = ?
                       AND o.archived_at IS NULL
                   )
                   OR EXISTS (
                     SELECT 1
                     FROM spaces s
                     WHERE (s.expires_at IS NULL OR s.expires_at >= ?)
                       AND (
                         s.share_mode = 'all'
                         OR (s.share_mode = 'selected' AND EXISTS (
                           SELECT 1
                           FROM space_salesperson_shares sss
                           WHERE sss.space_id = s.id
                             AND sss.salesperson_id = ?
                         ))
                       )
                       AND (
                         s.cover_file_id = f.id
                         OR EXISTS (
                           SELECT 1
                           FROM space_files sf
                           WHERE sf.space_id = s.id
                             AND sf.file_id = f.id
                         )
                       )
                   )
                   OR EXISTS (
                     SELECT 1
                     FROM variant_images vi
                     JOIN product_variants pv ON pv.id = vi.variant_id AND pv.status = 'active'
                     WHERE vi.image_id IN (f.id, f.storage_key)
                   )
                   OR EXISTS (
                     SELECT 1
                     FROM product_variants pv
                     WHERE pv.status = 'active'
                       AND pv.image_id IN (f.id, f.storage_key)
                   )
                   OR EXISTS (
                     SELECT 1
                     FROM products p
                     JOIN product_projection pp ON pp.product_id = p.id
                     WHERE COALESCE(pp.active_variant_count, 0) > 0
                       AND p.images IS NOT NULL
                       AND (instr(p.images, f.storage_key) > 0 OR instr(p.images, f.id) > 0)
                       AND json_valid(p.images)
                       AND EXISTS (
                         SELECT 1
                         FROM json_each(p.images) je
                         WHERE je.value IN (f.id, f.storage_key, '/file/' || f.storage_key, '/file/' || f.id)
                       )
                   )
                 )
               LIMIT 1`
            )
              .bind(fileMatchValue, effectiveUser.id, effectiveUser.id, nowMs, effectiveUser.id)
              .first();
            if (match) return true;
          }
        }
      }
    } catch {
      // 回退检查历史 sales_token
    }
  }

  if (!salesJwt) return false;

  try {
    const payload = await verifyJWT(salesJwt, env);
    if (payload.type !== 'salesperson') return false;
    if (!payload.sid) return false;
    const tokenVersion = Number(payload.ver ?? 0);
    if (!Number.isInteger(tokenVersion) || tokenVersion < 1) return false;

    const match = await env.DB.prepare(
      `SELECT 1
       FROM files f
       JOIN salespersons sp
         ON sp.id = ?
        AND sp.is_active = 1
        AND COALESCE(sp.token_version, 1) = ?
       JOIN sales_sessions ss
         ON ss.id = ?
        AND ss.salesperson_id = sp.id
        AND ss.revoked_at IS NULL
        AND ss.rotated_at IS NULL
        AND ss.expires_at > ?
       WHERE ${fileMatchPredicate}
         AND (
           f.created_by = ?
           OR EXISTS (
             SELECT 1
             FROM order_files of
             JOIN orders o ON o.id = of.order_id
             WHERE of.file_id = f.id
               AND o.salesperson_id = ?
               AND o.archived_at IS NULL
           )
           OR EXISTS (
             SELECT 1
             FROM spaces s
             WHERE (s.expires_at IS NULL OR s.expires_at >= ?)
               AND (
                 s.share_mode = 'all'
                 OR (s.share_mode = 'selected' AND EXISTS (
                   SELECT 1
                   FROM space_salesperson_shares sss
                   WHERE sss.space_id = s.id
                     AND sss.salesperson_id = ?
                 ))
               )
               AND (
                 s.cover_file_id = f.id
                 OR EXISTS (
                   SELECT 1
                   FROM space_files sf
                   WHERE sf.space_id = s.id
                     AND sf.file_id = f.id
                 )
               )
           )
           OR EXISTS (
             SELECT 1
             FROM variant_images vi
             JOIN product_variants pv ON pv.id = vi.variant_id AND pv.status = 'active'
             WHERE vi.image_id IN (f.id, f.storage_key)
           )
           OR EXISTS (
             SELECT 1
             FROM product_variants pv
             WHERE pv.status = 'active'
               AND pv.image_id IN (f.id, f.storage_key)
           )
           OR EXISTS (
             SELECT 1
             FROM products p
             JOIN product_projection pp ON pp.product_id = p.id
             WHERE COALESCE(pp.active_variant_count, 0) > 0
               AND p.images IS NOT NULL
               AND (instr(p.images, f.storage_key) > 0 OR instr(p.images, f.id) > 0)
               AND json_valid(p.images)
               AND EXISTS (
                 SELECT 1
                 FROM json_each(p.images) je
                 WHERE je.value IN (f.id, f.storage_key, '/file/' || f.storage_key, '/file/' || f.id)
               )
           )
         )
       LIMIT 1`
    )
      .bind(
        payload.id,
        tokenVersion,
        payload.sid,
        nowMs,
        fileMatchValue,
        payload.id,
        payload.id,
        nowMs,
        payload.id
      )
      .first();

    return Boolean(match);
  } catch {
    return false;
  }
}

async function resolveAdminFileAccess(request, env) {
  try {
    const token = extractAdminAuthToken(request);
    if (!token) return null;
    const user = await verifyJWT(token, env);
    if (!isAdminUserContext(user)) return null;
    const sessionState = await verifyAdminSessionState(user, env);
    if (!sessionState.active) return null;
    const effectiveUser = sessionState.user || user;
    if (effectiveUser.mustChangePassword || user.mcp === 1) {
      return { error: new Response('Password change required', { status: 403 }) };
    }
    const allowed = await evaluateActionPermission({
      user: effectiveUser,
      permission: 'files:read',
    });
    if (!allowed) {
      // 若为纯销售统一身份，交由 isSalespersonAuthorizedForFile 校验销售域文件权限
      const canSales = await evaluateActionPermission({
        user: effectiveUser,
        permission: 'portal:sales',
      });
      if (canSales) {
        return null;
      }
      return { error: new Response('Forbidden', { status: 403 }) };
    }
    return { type: 'admin' };
  } catch {
    return null;
  }
}

async function isPublicShareAuthorized(env, request, fileId, fileRecord, matchBy = 'id') {
  const accessToken = new URL(request.url).searchParams.get('access');
  if (!accessToken) return false;

  let payload;
  try {
    payload = await verifyScopedAccessToken(accessToken, env, 'public_file_access');
  } catch {
    return false;
  }

  if (payload.fileRef && String(payload.fileRef || '') !== String(fileId || '')) {
    return false;
  }

  const nowMs = Date.now();

  if (payload.shareType === 'gallery') {
    // R1（审查 F-3）：签名 URL 复检同样必须排除回收站中的文件夹，
    // 按 storage_key 访问时扫描全部活跃副本（任意一条归属该公开目录即放行）
    if (matchBy === 'storage_key') {
      const row = await env.DB.prepare(
        `SELECT 1
         FROM files f
         JOIN folders fo ON fo.id = f.folder_id
         WHERE f.storage_key = ?
           AND f.is_deleted = 0
           AND fo.share_token = ?
           AND fo.is_public = 1
           AND fo.is_deleted = 0
           AND (fo.share_expires_at IS NULL OR fo.share_expires_at >= ?)
         LIMIT 1`
      )
        .bind(fileRecord.storage_key, payload.shareToken, nowMs)
        .first();
      return Boolean(row);
    }

    const row = await env.DB.prepare(
      `SELECT 1
       FROM folders
       WHERE share_token = ?
         AND is_public = 1
         AND is_deleted = 0
         AND (share_expires_at IS NULL OR share_expires_at >= ?)
         AND id = ?
       LIMIT 1`
    )
      .bind(payload.shareToken, nowMs, fileRecord.folder_id)
      .first();
    return Boolean(row);
  }

  if (payload.shareType === 'space') {
    // 覆盖主空间文件、主空间 cover_file_id、以及公开未过期子空间的文件与 cover_file_id
    if (matchBy === 'storage_key') {
      const row = await env.DB.prepare(
        `SELECT 1
         FROM files f
         JOIN spaces s ON s.share_token = ?
         WHERE f.storage_key = ?
           AND f.is_deleted = 0
           AND s.is_public = 1
           AND (s.expires_at IS NULL OR s.expires_at >= ?)
           AND (
             s.cover_file_id = f.id
             OR EXISTS (
               SELECT 1
               FROM space_files sf
               WHERE sf.space_id = s.id
                 AND sf.file_id = f.id
             )
             OR EXISTS (
               SELECT 1
               FROM spaces sub
               WHERE sub.parent_id = s.id
                 AND sub.is_public = 1
                 AND (sub.expires_at IS NULL OR sub.expires_at >= ?)
                 AND (
                   sub.cover_file_id = f.id
                   OR EXISTS (
                     SELECT 1
                     FROM space_files ssf
                     WHERE ssf.space_id = sub.id
                       AND ssf.file_id = f.id
                   )
                 )
             )
           )
         LIMIT 1`
      )
        .bind(payload.shareToken, fileRecord.storage_key, nowMs, nowMs)
        .first();
      return Boolean(row);
    }

    const row = await env.DB.prepare(
      `SELECT 1
       FROM spaces s
       WHERE s.share_token = ?
         AND s.is_public = 1
         AND (s.expires_at IS NULL OR s.expires_at >= ?)
         AND (
           s.cover_file_id = ?
           OR EXISTS (
             SELECT 1
             FROM space_files sf
             WHERE sf.space_id = s.id
               AND sf.file_id = ?
           )
           OR EXISTS (
             SELECT 1
             FROM spaces sub
             WHERE sub.parent_id = s.id
               AND sub.is_public = 1
               AND (sub.expires_at IS NULL OR sub.expires_at >= ?)
               AND (
                 sub.cover_file_id = ?
                 OR EXISTS (
                   SELECT 1
                   FROM space_files ssf
                   WHERE ssf.space_id = sub.id
                     AND ssf.file_id = ?
                 )
               )
           )
         )
       LIMIT 1`
    )
      .bind(
        payload.shareToken,
        nowMs,
        fileRecord.id,
        fileRecord.id,
        nowMs,
        fileRecord.id,
        fileRecord.id
      )
      .first();
    return Boolean(row);
  }

  return false;
}

async function resolveFileAccess(context, fileId, fileRecord, matchBy = 'id') {
  const { request, env } = context;
  if (!fileRecord) {
    return { error: new Response('File not found', { status: 404 }) };
  }
  if (Number(fileRecord.is_deleted) === 1) {
    return { error: new Response('File not found', { status: 404 }) };
  }

  if (await isPublicShareAuthorized(env, request, fileId, fileRecord, matchBy)) {
    return { type: 'public_share' };
  }

  const adminAccess = await resolveAdminFileAccess(request, env);
  if (adminAccess) {
    return adminAccess;
  }

  if (await isSalespersonAuthorizedForFile(env, request, fileRecord, matchBy)) {
    return { type: 'sales' };
  }

  return { error: new Response('Unauthorized', { status: 401 }) };
}

function applyFileCachePolicy(headers, access) {
  headers.set('Vary', 'Authorization, Cookie');
  if (access?.type === 'public_share') {
    headers.set('Cache-Control', `private, max-age=${PUBLIC_SHARE_FILE_TTL_SECONDS}`);
    return;
  }
  headers.set('Cache-Control', 'private, no-store, max-age=0');
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const fileId = params.id;

  // 1. 先查数据库并完成鉴权，避免缓存命中绕过权限检查
  let loadedFile = null;
  try {
    loadedFile = await loadFileRecord(env, fileId);
  } catch (err) {
    console.error('D1 query error:', err);
    return new Response('Database error', { status: 500 });
  }

  const fileRecord = loadedFile?.record || null;
  const matchBy = loadedFile?.matchBy || 'id';

  const access = await resolveFileAccess(context, fileId, fileRecord, matchBy);
  if (access.error) return access.error;

  // 2. 确定要查找的 key
  const storageKey = fileRecord.storage_key;

  // 3.1 外链图片：经 SSRF 防护与响应头白名单代理（用于 seed/外部图床场景）
  if (/^https?:\/\//i.test(storageKey)) {
    try {
      assertSafeExternalUrl(storageKey);
    } catch {
      return new Response('Invalid external file URL', { status: 400 });
    }

    try {
      // 构建请求头，防止被外部服务器（如 Cloudflare/Pexels）拦截导致断网 (internal error)
      const fetchHeaders = new Headers();
      const userAgent = request.headers.get('User-Agent');
      fetchHeaders.set('User-Agent', userAgent || 'B1OCK-Index/2.0 (Cloudflare Worker)');
      fetchHeaders.set(
        'Accept',
        request.headers.get('Accept') || 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
      );

      const upstream = await fetch(
        storageKey,
        buildSafeExternalFetchOptions({
          method: 'GET',
          headers: fetchHeaders,
          timeoutMs: 10000,
        })
      );

      if (upstream.status >= 300 && upstream.status < 400) {
        upstream.body?.cancel?.().catch(() => {});
        return new Response('External redirect not allowed', { status: 502 });
      }

      if (!upstream.ok) {
        upstream.body?.cancel?.().catch(() => {});
        console.warn(`获取外部图片失败: 状态码 ${upstream.status}, URL: ${storageKey}`);
        return new Response('获取外部文件失败', { status: upstream.status });
      }

      // 仅白名单转发安全响应头，禁止透传 Set-Cookie 等危险头且不剥离安全策略头
      const headers = new Headers();
      for (const headerName of SAFE_EXTERNAL_PROXY_HEADERS) {
        const value = upstream.headers.get(headerName);
        if (value) {
          headers.set(headerName, value);
        }
      }
      if (!headers.has('Content-Type')) {
        headers.set('Content-Type', fileRecord?.mime_type || 'application/octet-stream');
      }

      applyFileSecurityHeaders(headers, fileRecord);
      if (!headers.has('Content-Security-Policy')) {
        headers.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'self'");
      }
      applyFileCachePolicy(headers, access);
      headers.set('X-Cache', 'MISS-EXTERNAL');

      return new Response(upstream.body, { status: upstream.status, headers });
    } catch (err) {
      console.error(
        '获取外部文件抛出异常:',
        err.message || err,
        '| URL:',
        storageKey,
        '| Cause:',
        err.cause
      );
      return new Response('存储服务器获取失败 (内部错误)', { status: 500 });
    }
  }

  // 3. 从 R2 获取文件
  if (!env.R2_BUCKET) {
    return new Response('R2 not configured', { status: 500 });
  }

  try {
    // SOTA: 构建 R2 选项 (兼容 Range 和条件请求)
    const options = {};

    // 1. 处理 Range (仅支持 standard HTTP Range header)
    const rangeHeader = request.headers.get('Range');
    if (rangeHeader) {
      options.range = request.headers; // R2 supports passing the Headers object for range
    }

    // 2. 处理条件请求 (R2Conditional)
    const onlyIf = {};
    const etagMatches = request.headers.get('If-Match');
    const etagDoesNotMatch = request.headers.get('If-None-Match');
    const uploadedBefore = request.headers.get('If-Unmodified-Since');
    const uploadedAfter = request.headers.get('If-Modified-Since');

    if (etagMatches) onlyIf.etagMatches = etagMatches;
    if (etagDoesNotMatch) onlyIf.etagDoesNotMatch = etagDoesNotMatch;
    if (uploadedBefore) onlyIf.uploadedBefore = new Date(uploadedBefore);
    if (uploadedAfter) onlyIf.uploadedAfter = new Date(uploadedAfter);

    if (Object.keys(onlyIf).length > 0) {
      options.onlyIf = onlyIf;
    }

    const object = await env.R2_BUCKET.get(storageKey, options);

    if (object === null) {
      return new Response('File not found', { status: 404 });
    }

    return buildAndCacheResponse(object, fileRecord, access);
  } catch (err) {
    console.error('R2 error:', err);
    return new Response('Storage error', { status: 500 });
  }
}

/**
 * 构建响应
 */
async function buildAndCacheResponse(object, fileRecord, access) {
  const headers = new Headers();

  // 使用 R2 的 writeHttpMetadata 写入响应头
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);

  // 设置 Content-Type（优先使用数据库记录的 MIME 类型）
  if (fileRecord?.mime_type && !headers.has('Content-Type')) {
    headers.set('Content-Type', fileRecord.mime_type);
  }

  applyFileSecurityHeaders(headers, fileRecord);

  applyFileCachePolicy(headers, access);

  // 添加 Cache 未命中标记
  headers.set('X-Cache', 'MISS');

  // 条件请求：如果没有 body，返回 304
  if (!('body' in object)) {
    return new Response(null, { status: 304, headers });
  }

  // Range 请求返回 206
  const status = object.range ? 206 : 200;

  return new Response(object.body, { status, headers });
}
