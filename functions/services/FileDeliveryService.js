/**
 * 文件安全分发服务（CAT-07 单一真源）
 * ============================================
 *
 * 收敛 `functions/file/[id].js` 全部协议与安全边界：
 * 1. 方法白名单：仅允许 `GET` / `HEAD`（其余 `405` + `Allow: GET, HEAD`），`HEAD` 走 R2 `head()` 零正文读取；
 * 2. 消除存在性 Oracle：无有效凭据的匿名请求在查库前或鉴权失败时统一返回 `401`，不暴露私有文件/哈希是否存在；
 * 3. RFC 9110 Range 与条件请求规范：
 *    - `206 Partial Content` 严格输出 `Content-Range`、`Content-Length`、`Accept-Ranges: bytes`；
 *    - 越界 Range 返回 `416 Range Not Satisfiable` + `Content-Range: bytes <star>/<size>`；
 *    - 非法 `If-Modified-Since` / `If-Unmodified-Since` 日期头安全忽略，绝不抛 500；
 *    - 正确区分 `If-Match`/`If-Unmodified-Since` 失败返 `412` 与 `If-None-Match`/`If-Modified-Since` 返 `304`；
 * 4. 统一安全响应头（全量 `nosniff`、`Referrer-Policy`、最小权限 CSP、完整主动脚本 MIME 黑名单强制 `attachment`）；
 * 5. 外链代理经 `safeExternalFetch`（禁重定向、SSRF 防护、超时、流取消）并归一化非 2xx 为 `404`/`502`（禁透传上游 `401`/`403`）。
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
import { safeExternalFetch, cancelResponseBodySafely } from '../lib/net/safe-fetch.js';
import {
  isPublicGalleryFileAuthorized,
  isPublicSpaceFileAuthorized,
} from './SpaceAccessPolicy.js';
import {
  getSnapshotImageRefs,
  SalesCatalogSnapshotService,
} from './SalesCatalogSnapshotService.js';
import { buildActiveSellableProductClause } from './SalesCatalogPolicy.js';

export const ATTACHMENT_ONLY_MIME_TYPES = new Set([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'text/xml',
  'application/xml',
  'application/javascript',
  'text/javascript',
  'application/ecmascript',
  'text/ecmascript',
  'application/xslt+xml',
  'text/xsl',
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
const MAX_SPACE_ANCESTOR_DEPTH = 32;
const BASE_ERROR_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'private, no-store, max-age=0',
};

export function normalizeMimeType(rawMime) {
  return String(rawMime || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
}

export function parseHttpDate(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * 解析标准单段 HTTP Range 头（RFC 9110 §14.1.2）。
 * 返回 `{ valid: false }`（非法语法按规范忽略）或 `{ valid: true, start, end }` / `{ valid: true, suffix }`。
 */
export function parseSingleByteRange(rangeHeader) {
  if (!rangeHeader || typeof rangeHeader !== 'string') return null;
  const trimmed = rangeHeader.trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) return { valid: false };
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return { valid: false };

  if (!rawStart && rawEnd) {
    const suffix = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { valid: false };
    return { valid: true, suffix };
  }

  const start = Number.parseInt(rawStart, 10);
  if (!Number.isFinite(start) || start < 0) return { valid: false };
  if (!rawEnd) {
    return { valid: true, start, end: null };
  }
  const end = Number.parseInt(rawEnd, 10);
  if (!Number.isFinite(end) || end < start) return { valid: false, unsatisfiable: true };
  return { valid: true, start, end };
}

function buildErrorResponse(message, status, extraHeaders = {}) {
  return new Response(message, {
    status,
    headers: {
      ...BASE_ERROR_SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

export function applyFileSecurityHeaders(headers, fileRecord) {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Frame-Options', 'SAMEORIGIN');

  const headerMime = normalizeMimeType(headers.get('Content-Type'));
  const recordMime = normalizeMimeType(fileRecord?.mime_type);
  const isDangerous =
    ATTACHMENT_ONLY_MIME_TYPES.has(headerMime) || ATTACHMENT_ONLY_MIME_TYPES.has(recordMime);

  if (isDangerous) {
    headers.set('Content-Disposition', 'attachment');
    headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
  } else if (!headers.has('Content-Security-Policy')) {
    headers.set(
      'Content-Security-Policy',
      "default-src 'none'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'none'; script-src 'none'; frame-ancestors 'self'"
    );
  }
}

function applyFileCachePolicy(headers, access) {
  headers.set('Vary', 'Authorization, Cookie');
  if (access?.type === 'public_share') {
    headers.set('Cache-Control', `private, max-age=${PUBLIC_SHARE_FILE_TTL_SECONDS}`);
    return;
  }
  headers.set('Cache-Control', 'private, no-store, max-age=0');
}

function hasAnyRequestCredential(request) {
  try {
    if (new URL(request.url).searchParams.get('access')) return true;
  } catch {
    // ignore invalid url
  }
  if (extractAdminAuthToken(request)) return true;
  if (extractRequestToken(request, { cookieName: UNIFIED_ACCESS_COOKIE })) return true;
  if (extractRequestToken(request, { cookieName: 'sales_token' })) return true;
  return false;
}

async function loadFileRecord(env, fileId) {
  if (!env?.DB) return null;
  const isSha256Key = /^[0-9a-f]{64}$/i.test(String(fileId || ''));
  const queryById = async () =>
    env.DB.prepare(
      `SELECT id, folder_id, storage_key, mime_type, is_deleted, created_by
       FROM files
       WHERE id = ? AND is_deleted = 0
       LIMIT 1`
    )
      .bind(fileId)
      .first();
  const queryByStorageKey = async () =>
    env.DB.prepare(
      `SELECT id, folder_id, storage_key, mime_type, is_deleted, created_by
       FROM files
       WHERE storage_key = ? AND is_deleted = 0
       ORDER BY created_at ASC, id ASC
       LIMIT 1`
    )
      .bind(fileId)
      .first();

  // CAS 存储键（64 位 SHA-256 hex）优先走 idx_files_storage_key_active_order，减少无效双查
  if (isSha256Key) {
    const byStorageKey = await queryByStorageKey();
    if (byStorageKey) {
      return { record: byStorageKey, matchBy: 'storage_key' };
    }
    const byId = await queryById();
    if (byId) {
      return { record: byId, matchBy: 'id' };
    }
    return null;
  }

  const byId = await queryById();
  if (byId) {
    return { record: byId, matchBy: 'id' };
  }

  const byStorageKey = await queryByStorageKey();
  if (byStorageKey) {
    return { record: byStorageKey, matchBy: 'storage_key' };
  }

  return null;
}

async function resolveAdminPrincipal(request, env) {
  try {
    const token = extractAdminAuthToken(request);
    if (!token) return null;
    const user = await verifyJWT(token, env);
    if (!isAdminUserContext(user)) return null;
    const sessionState = await verifyAdminSessionState(user, env);
    if (!sessionState.active) return null;
    const effectiveUser = sessionState.user || user;
    if (effectiveUser.mustChangePassword || user.mcp === 1) {
      return { error: buildErrorResponse('Password change required', 403) };
    }
    const allowed = await evaluateActionPermission({
      user: effectiveUser,
      permission: 'files:read',
    });
    if (!allowed) {
      const canSales = await evaluateActionPermission({
        user: effectiveUser,
        permission: 'portal:sales',
      });
      if (canSales) {
        return { type: 'sales_candidate', user: effectiveUser };
      }
      return { error: buildErrorResponse('Forbidden', 403) };
    }
    return { type: 'admin', user: effectiveUser };
  } catch {
    return null;
  }
}

async function resolvePublicAccessPayload(request, env, fileId) {
  let accessToken = null;
  try {
    accessToken = new URL(request.url).searchParams.get('access');
  } catch {
    return null;
  }
  if (!accessToken) return null;

  let payload;
  try {
    payload = await verifyScopedAccessToken(accessToken, env, 'public_file_access');
  } catch {
    return null;
  }
  if (payload.fileRef && String(payload.fileRef || '') !== String(fileId || '')) {
    return null;
  }
  return payload;
}

async function resolveSalesFileAccessPayload(request, env) {
  let accessToken = null;
  try {
    accessToken = new URL(request.url).searchParams.get('access');
  } catch {
    return null;
  }
  if (!accessToken) return null;

  try {
    const payload = await verifyScopedAccessToken(accessToken, env, 'sales_file_access');
    if (!payload?.sub || !payload?.principalType) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

async function resolveSalesJwtPayload(request, env) {
  const salesJwt = extractRequestToken(request, { cookieName: 'sales_token' });
  if (!salesJwt) return null;

  try {
    const payload = await verifyJWT(salesJwt, env);
    if (payload?.type !== 'salesperson' || !payload?.sid || !payload?.id) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

/**
 * 构建 Tier 3 空间鉴权 SQL（文件反查驱动 `candidate_spaces` CTE，命中 `idx_spaces_cover` 与
 * `idx_space_files_file`，彻底消除 `SCAN spaces` 全表扫描）。
 */
export function buildTier3SpaceAuthSql(matchBy = 'id') {
  const candidateCte =
    matchBy === 'storage_key'
      ? `WITH matched_files(id) AS (
           SELECT id
           FROM files
           WHERE storage_key = ? AND is_deleted = 0
         ),
         candidate_spaces(id) AS (
           SELECT s.id
           FROM spaces s
           JOIN matched_files mf ON s.cover_file_id = mf.id
           UNION ALL
           SELECT sf.space_id
           FROM space_files sf
           JOIN matched_files mf ON sf.file_id = mf.id
         )`
      : `WITH candidate_spaces(id) AS (
           SELECT id
           FROM spaces
           WHERE cover_file_id = ?
           UNION ALL
           SELECT space_id
           FROM space_files
           WHERE file_id = ?
         )`;

  return `${candidateCte}
     SELECT 1
     FROM candidate_spaces cs
     JOIN spaces s ON s.id = cs.id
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
         s.parent_id IS NULL
         OR EXISTS (SELECT 1 FROM spaces p0 WHERE p0.id = s.parent_id)
       )
       AND NOT EXISTS (
         WITH RECURSIVE ancestor_spaces(id, parent_id, depth, expires_at, share_mode) AS (
           SELECT p.id, p.parent_id, 1, p.expires_at, p.share_mode
           FROM spaces p
           WHERE p.id = s.parent_id
           UNION ALL
           SELECT p.id, p.parent_id, a.depth + 1, p.expires_at, p.share_mode
           FROM spaces p
           JOIN ancestor_spaces a ON p.id = a.parent_id
           WHERE a.parent_id IS NOT NULL AND a.depth < ${MAX_SPACE_ANCESTOR_DEPTH}
         )
         SELECT 1
         FROM ancestor_spaces a
         WHERE (a.expires_at IS NOT NULL AND a.expires_at < ?)
            OR NOT (
              a.share_mode = 'all'
              OR (a.share_mode = 'selected' AND EXISTS (
                SELECT 1
                FROM space_salesperson_shares sss_anc
                WHERE sss_anc.space_id = a.id
                  AND sss_anc.salesperson_id = ?
              ))
            )
       )
     LIMIT 1`;
}

async function checkSalesScopeForPrincipal({
  env,
  executionCtx = null,
  fileRecord,
  matchBy,
  salespersonId,
  nowMs,
  sharedFileCache,
}) {
  if (!salespersonId || !fileRecord) return false;
  if (sharedFileCache.checkedSalespersonIds.has(salespersonId)) {
    return false;
  }
  sharedFileCache.checkedSalespersonIds.add(salespersonId);

  // Tier 0 (0 DB): 按 id 命中且本人上传
  if (matchBy === 'id' && fileRecord.created_by && fileRecord.created_by === salespersonId) {
    return true;
  }

  // Tier 1 (0 DB，严格只读缓存，禁止触发冷建):
  // 销售端目录 KV/内存快照热命中时 0 次 D1 读；未命中直接降级至 Tier 2 单点索引查（仅数行读取），
  // 严禁让页面并发的几十张 `/file/:id` 图片请求触发重型目录快照冷建风暴打爆 D1 免费额度。
  if (sharedFileCache.snapshotHit === undefined) {
    let hit = false;
    if (env?.KV) {
      try {
        const snapshot = await new SalesCatalogSnapshotService().getSnapshot(
          { env, executionCtx },
          { allowBuild: false }
        );
        const refs = getSnapshotImageRefs(snapshot);
        if (refs) {
          hit =
            (fileRecord.id && refs.has(fileRecord.id)) ||
            (fileRecord.storage_key && refs.has(fileRecord.storage_key));
        }
      } catch {
        hit = false;
      }
    }
    sharedFileCache.snapshotHit = hit;
  }
  if (sharedFileCache.snapshotHit) {
    return true;
  }

  const fileMatchPredicate =
    matchBy === 'storage_key'
      ? 'f.storage_key = ? AND f.is_deleted = 0'
      : 'f.id = ? AND f.is_deleted = 0';
  const fileMatchValue = matchBy === 'storage_key' ? fileRecord.storage_key : fileRecord.id;
  const sellable = await buildActiveSellableProductClause(env.DB, 'p', 'pp');

  // Tier 2 (纯索引点查 + SalesCatalogPolicy 可售真源):
  // variant_images / product_variants 均强制校验活跃可售商品（active_variant_count > 0 且非专柜非卖品）
  const indexedMatch = await env.DB.prepare(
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
           FROM variant_images vi
           JOIN product_variants pv ON pv.id = vi.variant_id AND pv.status = 'active'
           JOIN products p ON p.id = pv.product_id
           JOIN product_projection pp ON pp.product_id = p.id
           WHERE vi.image_id IN (f.id, f.storage_key)
             AND ${sellable.clause}
         )
         OR EXISTS (
           SELECT 1
           FROM product_variants pv
           JOIN products p ON p.id = pv.product_id
           JOIN product_projection pp ON pp.product_id = p.id
           WHERE pv.status = 'active'
             AND pv.image_id IN (f.id, f.storage_key)
             AND ${sellable.clause}
         )
       )
     LIMIT 1`
  )
    .bind(
      fileMatchValue,
      salespersonId,
      salespersonId,
      ...sellable.params,
      ...sellable.params
    )
    .first();
  if (indexedMatch) return true;

  // Tier 3 (文件反查驱动空间授权): 命中 idx_spaces_cover / idx_space_files_file，彻底消灭 SCAN spaces
  const spaceSql = buildTier3SpaceAuthSql(matchBy);
  const spaceBindings =
    matchBy === 'storage_key'
      ? [fileRecord.storage_key, nowMs, salespersonId, nowMs, salespersonId]
      : [fileRecord.id, fileRecord.id, nowMs, salespersonId, nowMs, salespersonId];
  const spaceMatch = await env.DB.prepare(spaceSql)
    .bind(...spaceBindings)
    .first();
  if (spaceMatch) return true;

  // Tier 4 (最终兜底 + SalesCatalogPolicy 可售真源): products.images JSON 检查，结果在单次请求内跨凭据复用
  if (sharedFileCache.productImagesHit === undefined) {
    const productImgMatch = await env.DB.prepare(
      `SELECT 1
       FROM files f
       WHERE ${fileMatchPredicate}
         AND EXISTS (
           SELECT 1
           FROM products p
           JOIN product_projection pp ON pp.product_id = p.id
           WHERE ${sellable.clause}
             AND p.images IS NOT NULL
             AND (instr(p.images, f.storage_key) > 0 OR instr(p.images, f.id) > 0)
             AND json_valid(p.images)
             AND EXISTS (
               SELECT 1
               FROM json_each(p.images) je
               WHERE je.value IN (f.id, f.storage_key, '/file/' || f.storage_key, '/file/' || f.id)
             )
         )
       LIMIT 1`
    )
      .bind(fileMatchValue, ...sellable.params)
      .first();
    sharedFileCache.productImagesHit = Boolean(productImgMatch);
  }
  return sharedFileCache.productImagesHit;
}

async function verifyActiveSalespersonSession(env, { salespersonId, tokenVersion, sessionId, nowMs }) {
  if (!salespersonId || !sessionId || !Number.isInteger(tokenVersion) || tokenVersion < 1) {
    return false;
  }
  const activeSession = await env.DB.prepare(
    `SELECT 1
     FROM salespersons sp
     JOIN sales_sessions ss
       ON ss.id = ?
      AND ss.salesperson_id = sp.id
      AND ss.revoked_at IS NULL
      AND ss.rotated_at IS NULL
      AND ss.expires_at > ?
     WHERE sp.id = ?
       AND sp.is_active = 1
       AND COALESCE(sp.token_version, 1) = ?
     LIMIT 1`
  )
    .bind(sessionId, nowMs, salespersonId, tokenVersion)
    .first();
  return Boolean(activeSession);
}

async function isSalespersonAuthorizedForFile(
  env,
  request,
  fileRecord,
  matchBy = 'id',
  cachedSalesUser = null,
  salesFilePayload = null,
  salesJwtPayload = null,
  executionCtx = null
) {
  if (!env?.DB || !fileRecord) return false;
  const nowMs = Date.now();
  const sharedFileCache = {
    checkedSalespersonIds: new Set(),
    snapshotHit: undefined,
    productImagesHit: undefined,
  };

  if (salesFilePayload?.principalType === 'user' && salesFilePayload.sub) {
    try {
      const sessionState = await verifyAdminSessionState(
        {
          id: salesFilePayload.sub,
          type: 'user',
          sid: salesFilePayload.sid || undefined,
          tv: Number(salesFilePayload.tv || 1),
        },
        env
      );
      const effectiveUser = sessionState.active ? sessionState.user : null;
      if (effectiveUser && !effectiveUser.mustChangePassword) {
        const canSales = await evaluateActionPermission({
          user: effectiveUser,
          permission: 'portal:sales',
        });
        if (canSales) {
          let scopedSalespersonId = effectiveUser.id;
          if (salesFilePayload.spId && salesFilePayload.spId !== effectiveUser.id) {
            const linkedAnchor = await env.DB.prepare(
              'SELECT id FROM salespersons WHERE id = ? AND user_id = ? LIMIT 1'
            )
              .bind(salesFilePayload.spId, effectiveUser.id)
              .first();
            if (linkedAnchor?.id) {
              scopedSalespersonId = linkedAnchor.id;
            }
          }
          const allowed = await checkSalesScopeForPrincipal({
            env,
            executionCtx,
            fileRecord,
            matchBy,
            salespersonId: scopedSalespersonId,
            nowMs,
            sharedFileCache,
          });
          if (allowed) return true;
        }
      }
    } catch {
      // fall through to other credential paths
    }
  } else if (
    salesFilePayload?.principalType === 'salesperson' &&
    salesFilePayload.sub &&
    salesFilePayload.sid
  ) {
    try {
      const tokenVersion = Number(salesFilePayload.ver ?? 0);
      const sessionOk = await verifyActiveSalespersonSession(env, {
        salespersonId: salesFilePayload.sub,
        tokenVersion,
        sessionId: salesFilePayload.sid,
        nowMs,
      });
      if (sessionOk) {
        const allowed = await checkSalesScopeForPrincipal({
          env,
          executionCtx,
          fileRecord,
          matchBy,
          salespersonId: salesFilePayload.sub,
          nowMs,
          sharedFileCache,
        });
        if (allowed) return true;
      }
    } catch {
      // fall through to other credential paths
    }
  }

  if (cachedSalesUser?.id) {
    const allowed = await checkSalesScopeForPrincipal({
      env,
      executionCtx,
      fileRecord,
      matchBy,
      salespersonId: cachedSalesUser.id,
      nowMs,
      sharedFileCache,
    });
    if (allowed) return true;
  } else {
    const unifiedJwt = extractRequestToken(request, { cookieName: UNIFIED_ACCESS_COOKIE });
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
              const allowed = await checkSalesScopeForPrincipal({
                env,
                executionCtx,
                fileRecord,
                matchBy,
                salespersonId: effectiveUser.id,
                nowMs,
                sharedFileCache,
              });
              if (allowed) return true;
            }
          }
        }
      } catch {
        // fallback to pre-verified sales_token
      }
    }
  }

  if (!salesJwtPayload) return false;

  try {
    const tokenVersion = Number(salesJwtPayload.ver ?? 0);
    const sessionOk = await verifyActiveSalespersonSession(env, {
      salespersonId: salesJwtPayload.id,
      tokenVersion,
      sessionId: salesJwtPayload.sid,
      nowMs,
    });
    if (!sessionOk) return false;

    return await checkSalesScopeForPrincipal({
      env,
      executionCtx,
      fileRecord,
      matchBy,
      salespersonId: salesJwtPayload.id,
      nowMs,
      sharedFileCache,
    });
  } catch {
    return false;
  }
}

async function resolveAuthorizedDelivery(request, env, fileId, executionCtx = null) {
  // 1. 匿名零凭据请求直接返 401，消除私有文件/SHA-256 存在性 Oracle（CAT-07）
  if (!hasAnyRequestCredential(request)) {
    return { error: buildErrorResponse('Unauthorized', 401) };
  }

  // 2. 查库前统一完成全部凭据验签（含 sales_token JWT 验签前置，杜绝伪造 Cookie 触发 D1 读放大）
  const [publicPayload, salesFilePayload, adminPrincipal, salesJwtPayload] = await Promise.all([
    resolvePublicAccessPayload(request, env, fileId),
    resolveSalesFileAccessPayload(request, env),
    resolveAdminPrincipal(request, env),
    resolveSalesJwtPayload(request, env),
  ]);

  if (adminPrincipal?.error) {
    return { error: adminPrincipal.error };
  }

  if (!publicPayload && !salesFilePayload && !adminPrincipal && !salesJwtPayload) {
    return { error: buildErrorResponse('Unauthorized', 401) };
  }

  // 3. 查询活跃文件记录
  let loadedFile = null;
  try {
    loadedFile = await loadFileRecord(env, fileId);
  } catch (err) {
    console.error('[FileDelivery] D1 query error:', err?.message || err);
    return { error: buildErrorResponse('Database error', 500) };
  }

  const fileRecord = loadedFile?.record || null;
  const matchBy = loadedFile?.matchBy || 'id';

  // 仅通过 files:read 校验的已认证管理员在文件不存在/已软删时返回 404；
  // 任何非管理员（含公开画廊/空间 token 与销售员）统一返回 401，彻底消除存在性/CAS 哈希枚举 Oracle（CAT-07）
  if (!fileRecord || Number(fileRecord.is_deleted) === 1) {
    if (adminPrincipal?.type === 'admin') {
      return { error: buildErrorResponse('File not found', 404) };
    }
    return { error: buildErrorResponse('Unauthorized', 401) };
  }

  // 4. 按凭据核验对象级权限
  if (publicPayload) {
    const nowMs = Date.now();
    const ok =
      publicPayload.shareType === 'gallery'
        ? await isPublicGalleryFileAuthorized(env, {
            shareToken: publicPayload.shareToken,
            fileRecord,
            matchBy,
            pwdEpoch: publicPayload.pwdEpoch ?? null,
            nowMs,
          })
        : publicPayload.shareType === 'space'
          ? await isPublicSpaceFileAuthorized(env, {
              shareToken: publicPayload.shareToken,
              fileRecord,
              matchBy,
              pwdEpoch: publicPayload.pwdEpoch ?? null,
              nowMs,
            })
          : false;
    if (ok) {
      return { access: { type: 'public_share' }, fileRecord };
    }
  }

  if (adminPrincipal?.type === 'admin') {
    return { access: { type: 'admin' }, fileRecord };
  }

  const salesOk = await isSalespersonAuthorizedForFile(
    env,
    request,
    fileRecord,
    matchBy,
    adminPrincipal?.type === 'sales_candidate' ? adminPrincipal.user : null,
    salesFilePayload,
    salesJwtPayload,
    executionCtx
  );
  if (salesOk) {
    return { access: { type: 'sales' }, fileRecord };
  }

  return { error: buildErrorResponse('Unauthorized', 401) };
}

async function proxyExternalFile(request, fileRecord, access, isHead) {
  const storageKey = fileRecord.storage_key;
  const fetchHeaders = new Headers();
  const userAgent = request.headers.get('User-Agent');
  fetchHeaders.set('User-Agent', userAgent || 'B1OCK-Index/2.0 (Cloudflare Worker)');
  fetchHeaders.set(
    'Accept',
    request.headers.get('Accept') || 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
  );

  let upstream;
  try {
    upstream = await safeExternalFetch(storageKey, {
      method: isHead ? 'HEAD' : 'GET',
      headers: fetchHeaders,
      timeoutMs: 10000,
      rejectRedirect: true,
    });
  } catch (err) {
    if (err?.code === 'UPSTREAM_REDIRECT_BLOCKED') {
      return buildErrorResponse('External redirect not allowed', 502);
    }
    if (err?.statusCode === 400 || err?.name === 'BadRequestError') {
      return buildErrorResponse('Invalid external file URL', 400);
    }
    console.error('[FileDelivery] external fetch error:', err?.message || err);
    return buildErrorResponse('Upstream file fetch failed', 502);
  }

  if (!upstream.ok) {
    await cancelResponseBodySafely(upstream);
    // 归一化上游状态码：404/410 -> 404，其余（含 401/403/5xx）统一 502，严禁透传上游 401 干扰本域登录态
    const normalizedStatus = upstream.status === 404 || upstream.status === 410 ? 404 : 502;
    return buildErrorResponse('Upstream file unavailable', normalizedStatus);
  }

  const headers = new Headers();
  for (const headerName of SAFE_EXTERNAL_PROXY_HEADERS) {
    const value = upstream.headers.get(headerName);
    if (value) headers.set(headerName, value);
  }
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', fileRecord?.mime_type || 'application/octet-stream');
  }

  applyFileSecurityHeaders(headers, fileRecord);
  applyFileCachePolicy(headers, access);
  headers.set('X-Cache', 'MISS-EXTERNAL');

  if (isHead) {
    await cancelResponseBodySafely(upstream);
    return new Response(null, { status: 200, headers });
  }

  return new Response(upstream.body, { status: upstream.status, headers });
}

function buildR2ResponseHeaders(object, fileRecord, access) {
  const headers = new Headers();
  if (typeof object.writeHttpMetadata === 'function') {
    object.writeHttpMetadata(headers);
  }
  if (object.httpEtag) {
    headers.set('ETag', object.httpEtag);
  }
  if (fileRecord?.mime_type && !headers.has('Content-Type')) {
    headers.set('Content-Type', fileRecord.mime_type);
  }
  headers.set('Accept-Ranges', 'bytes');
  applyFileSecurityHeaders(headers, fileRecord);
  applyFileCachePolicy(headers, access);
  headers.set('X-Cache', 'MISS');
  return headers;
}

function computeContentRangeHeader(objectRange, totalSize) {
  if (!objectRange || !Number.isFinite(totalSize) || totalSize <= 0) return null;

  let start = 0;
  let length = 0;

  if (typeof objectRange.suffix === 'number' && Number.isFinite(objectRange.suffix)) {
    length = Math.min(objectRange.suffix, totalSize);
    start = Math.max(0, totalSize - length);
  } else {
    start = Number(objectRange.offset ?? 0);
    length =
      objectRange.length !== undefined && objectRange.length !== null
        ? Number(objectRange.length)
        : Math.max(0, totalSize - start);
  }

  if (!Number.isFinite(start) || !Number.isFinite(length) || start < 0 || length <= 0) {
    return null;
  }
  const end = Math.min(totalSize - 1, start + length - 1);
  if (start > end || start >= totalSize) return null;

  return {
    contentRange: `bytes ${start}-${end}/${totalSize}`,
    contentLength: end - start + 1,
  };
}

/**
 * 统一处理 `/file/:id` 请求。
 */
export async function handleFileDeliveryRequest(context) {
  const { request, env, params } = context;
  const executionCtx =
    context?.executionCtx || (typeof context?.waitUntil === 'function' ? context : null);
  const method = String(request?.method || 'GET').toUpperCase();

  if (method !== 'GET' && method !== 'HEAD') {
    return buildErrorResponse('Method Not Allowed', 405, { Allow: 'GET, HEAD' });
  }

  const isHead = method === 'HEAD';
  const fileId = params?.id;
  if (!fileId) {
    return buildErrorResponse('Unauthorized', 401);
  }

  const authResult = await resolveAuthorizedDelivery(request, env, fileId, executionCtx);
  if (authResult.error) return authResult.error;

  const { access, fileRecord } = authResult;
  const storageKey = fileRecord.storage_key;

  if (/^https?:\/\//i.test(storageKey)) {
    return proxyExternalFile(request, fileRecord, access, isHead);
  }

  if (!env.R2_BUCKET) {
    return buildErrorResponse('R2 not configured', 500);
  }

  try {
    // HEAD 请求优先走 R2.head 零正文读取
    if (isHead && typeof env.R2_BUCKET.head === 'function') {
      const headObj = await env.R2_BUCKET.head(storageKey);
      if (headObj === null) {
        return buildErrorResponse('File not found', 404);
      }
      const headers = buildR2ResponseHeaders(headObj, fileRecord, access);
      if (Number.isFinite(Number(headObj.size))) {
        headers.set('Content-Length', String(headObj.size));
      }
      return new Response(null, { status: 200, headers });
    }

    const options = {};
    const rawRangeHeader = request.headers.get('Range');
    let parsedRange = null;
    if (rawRangeHeader && !isHead) {
      parsedRange = parseSingleByteRange(rawRangeHeader);
      if (parsedRange?.unsatisfiable) {
        // 先检查对象总大小以返回标准 416
        const headMeta =
          typeof env.R2_BUCKET.head === 'function' ? await env.R2_BUCKET.head(storageKey) : null;
        if (headMeta === null && typeof env.R2_BUCKET.head === 'function') {
          return buildErrorResponse('File not found', 404);
        }
        const totalSize = Number.isFinite(Number(headMeta?.size)) ? headMeta.size : '*';
        return buildErrorResponse('Range Not Satisfiable', 416, {
          'Content-Range': `bytes */${totalSize}`,
        });
      }
      if (parsedRange?.valid) {
        if (parsedRange.suffix !== undefined) {
          options.range = { suffix: parsedRange.suffix };
        } else if (parsedRange.end !== null) {
          options.range = {
            offset: parsedRange.start,
            length: parsedRange.end - parsedRange.start + 1,
          };
        } else {
          options.range = { offset: parsedRange.start };
        }
      }
    }

    // 条件请求头安全解析（非法日期忽略，不抛 Invalid Date 500）
    const onlyIf = {};
    const etagMatches = request.headers.get('If-Match');
    const etagDoesNotMatch = request.headers.get('If-None-Match');
    const uploadedBefore = parseHttpDate(request.headers.get('If-Unmodified-Since'));
    const uploadedAfter = parseHttpDate(request.headers.get('If-Modified-Since'));

    if (etagMatches) onlyIf.etagMatches = etagMatches;
    if (etagDoesNotMatch) onlyIf.etagDoesNotMatch = etagDoesNotMatch;
    if (uploadedBefore) onlyIf.uploadedBefore = uploadedBefore;
    if (uploadedAfter) onlyIf.uploadedAfter = uploadedAfter;

    if (Object.keys(onlyIf).length > 0) {
      options.onlyIf = onlyIf;
    }

    const object = await env.R2_BUCKET.get(storageKey, options);
    if (object === null) {
      return buildErrorResponse('File not found', 404);
    }

    const headers = buildR2ResponseHeaders(object, fileRecord, access);

    // 条件请求未满足（无 body）：区分 If-Match/If-Unmodified-Since -> 412 与 If-None-Match/If-Modified-Since -> 304
    if (!('body' in object) || object.body === undefined) {
      const isPreconditionFailure =
        Boolean(etagMatches || uploadedBefore) && !etagDoesNotMatch && !uploadedAfter;
      return new Response(null, { status: isPreconditionFailure ? 412 : 304, headers });
    }

    if (isHead) {
      await Promise.resolve(object.body?.cancel?.()).catch(() => {});
      if (Number.isFinite(Number(object.size))) {
        headers.set('Content-Length', String(object.size));
      }
      return new Response(null, { status: 200, headers });
    }

    // Range 响应（RFC 9110）：0 字节空文件或起点越界一律返 416 + Content-Range: bytes */<total>
    if (parsedRange?.valid && Number.isFinite(Number(object.size))) {
      const totalSize = Number(object.size);
      if (totalSize === 0 || (parsedRange.start !== undefined && parsedRange.start >= totalSize)) {
        await Promise.resolve(object.body?.cancel?.()).catch(() => {});
        return buildErrorResponse('Range Not Satisfiable', 416, {
          'Content-Range': `bytes */${totalSize}`,
        });
      }
    }

    if (object.range) {
      const totalSize = Number(object.size);
      const rangeMeta = computeContentRangeHeader(object.range, totalSize);
      if (rangeMeta) {
        headers.set('Content-Range', rangeMeta.contentRange);
        headers.set('Content-Length', String(rangeMeta.contentLength));
      } else if (parsedRange?.valid && Number.isFinite(totalSize) && totalSize > 0) {
        const start =
          parsedRange.suffix !== undefined
            ? Math.max(0, totalSize - parsedRange.suffix)
            : parsedRange.start;
        const end =
          parsedRange.suffix !== undefined
            ? totalSize - 1
            : Math.min(totalSize - 1, parsedRange.end ?? totalSize - 1);
        headers.set('Content-Range', `bytes ${start}-${end}/${totalSize}`);
        headers.set('Content-Length', String(Math.max(0, end - start + 1)));
      }
      return new Response(object.body, { status: 206, headers });
    }

    if (Number.isFinite(Number(object.size))) {
      headers.set('Content-Length', String(object.size));
    }

    return new Response(object.body, { status: 200, headers });
  } catch (err) {
    console.error('[FileDelivery] R2 error:', err?.message || err);
    return buildErrorResponse('Storage error', 500);
  }
}
