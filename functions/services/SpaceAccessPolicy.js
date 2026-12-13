/**
 * 空间与公开画廊访问策略单一真源（CAT-02）
 * ============================================
 *
 * 统一供 `functions/api/space/[token].js`、`functions/api/gallery/[token].js` 与
 * `functions/file/[id].js` 共同消费，消除双端权限漂移：
 * 1. 加密子空间隔离：公开无密码父空间严禁泄露加密子空间的 `templateData`/价格/签名封面图，
 *    仅返回脱敏导航卡片 `{ id, name, template, shareUrl, requiresPassword: true }`；
 * 2. 文件分发严守子空间密码边界：持父空间签名 token 访问子空间文件时强制要求
 *    `(sub.password IS NULL OR sub.password = '')`；
 * 3. 补齐主空间绑定活跃商品/变体图片的合法只读授权（修复公开商品空间主图 401 断裂）；
 * 4. 口令版本指纹 `pwdEpoch`：修改/新增/清除分享密码后，旧未过期 `access` JWT 立即自然失效。
 */

import { sha256Hex } from '../api/utils/crypto.js';
import { parseJsonArray } from '../api/utils/json.js';

/**
 * 基于已存储密码哈希派生不可逆口令版本指纹（非密钥，仅用于变更即失效比对）。
 *
 * @param {string|null|undefined} storedPassword
 * @returns {Promise<string>}
 */
export async function deriveSharePasswordEpoch(storedPassword) {
  const normalized = String(storedPassword || '');
  if (!normalized) return 'none';
  const digest = await sha256Hex(`share-pwd-epoch:v1:${normalized}`);
  return digest.slice(0, 16);
}

/**
 * 校验 JWT 中的 `pwdEpoch` 与数据库当前口令状态是否一致。
 * 兼容不含 `pwdEpoch` 的存量旧签发令牌（仅当未带 `pwdEpoch` 且空间无密码时放行；
 * 若空间已设密码，则旧无指纹令牌或指纹不匹配均校验严格一致）。
 */
async function matchesPasswordEpoch(payloadPwdEpoch, currentStoredPassword) {
  if (payloadPwdEpoch === undefined || payloadPwdEpoch === null) {
    return !String(currentStoredPassword || '').trim();
  }
  const currentEpoch = await deriveSharePasswordEpoch(currentStoredPassword);
  return String(payloadPwdEpoch) === currentEpoch;
}

/**
 * 将子空间行投影为公开父空间响应中的安全卡片：
 * - 若子空间已设密码（`requires_password` / `password` 非空），严格脱敏，零泄露模板/价格/封面；
 * - 若子空间公开且无密码，按正常商品/模板投影并签发访问 URL。
 */
export async function projectPublicSubspaceSummary(
  subspace,
  { projectTemplateData, resolveAssetUrl, fileUrlBuilder }
) {
  const requiresPassword = Boolean(
    subspace?.requires_password ||
      (typeof subspace?.password === 'string' && subspace.password.length > 0)
  );

  if (requiresPassword) {
    return {
      id: subspace.id,
      name: subspace.name,
      description: null,
      template: subspace.template,
      templateData: {},
      fileCount: 0,
      shareUrl: subspace.share_token ? `/space/${subspace.share_token}` : null,
      coverImage: null,
      requiresPassword: true,
    };
  }

  const templateData = projectTemplateData(subspace);
  const templateImages = (
    await Promise.all(
      parseJsonArray(templateData.images, []).map((image) =>
        resolveAssetUrl(image, fileUrlBuilder)
      )
    )
  ).filter(Boolean);

  const coverImage =
    (subspace.cover_storage_key ? await fileUrlBuilder(subspace.cover_storage_key) : null) ||
    templateImages[0] ||
    null;

  return {
    id: subspace.id,
    name: subspace.name,
    description: subspace.description,
    template: subspace.template,
    templateData,
    fileCount: subspace.file_count || templateImages.length,
    shareUrl: subspace.share_token ? `/space/${subspace.share_token}` : null,
    coverImage,
    requiresPassword: false,
  };
}

/**
 * 判定公开画廊签名 token 是否有权读取目标活跃文件（同步校验口令版本指纹与目录未软删）。
 */
export async function isPublicGalleryFileAuthorized(
  env,
  { shareToken, fileRecord, matchBy = 'id', pwdEpoch = null, nowMs = Date.now() }
) {
  if (!shareToken || !fileRecord || !env?.DB) return false;

  const row =
    matchBy === 'storage_key'
      ? await env.DB.prepare(
          `SELECT fo.password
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
          .bind(fileRecord.storage_key, shareToken, nowMs)
          .first()
      : await env.DB.prepare(
          `SELECT password
           FROM folders
           WHERE share_token = ?
             AND is_public = 1
             AND is_deleted = 0
             AND (share_expires_at IS NULL OR share_expires_at >= ?)
             AND id = ?
           LIMIT 1`
        )
          .bind(shareToken, nowMs, fileRecord.folder_id)
          .first();

  if (!row) return false;
  return matchesPasswordEpoch(pwdEpoch, row.password);
}

/**
 * 构建主空间或公开无密码子空间的绑定商品活跃图片授权谓词。
 */
function buildBoundProductImagePredicate(spaceAlias, fileAlias) {
  return `(
    (${spaceAlias}.variant_id IS NOT NULL AND EXISTS (
      SELECT 1
      FROM variant_images vi
      JOIN product_variants pv ON pv.id = vi.variant_id AND pv.status = 'active'
      WHERE vi.variant_id = ${spaceAlias}.variant_id
        AND vi.image_id IN (${fileAlias}.id, ${fileAlias}.storage_key)
    ))
    OR (${spaceAlias}.variant_id IS NOT NULL AND EXISTS (
      SELECT 1
      FROM product_variants pv
      WHERE pv.id = ${spaceAlias}.variant_id
        AND pv.status = 'active'
        AND pv.image_id IN (${fileAlias}.id, ${fileAlias}.storage_key)
    ))
    OR (${spaceAlias}.product_id IS NOT NULL AND EXISTS (
      SELECT 1
      FROM products p
      JOIN product_projection pp ON pp.product_id = p.id
      WHERE p.id = ${spaceAlias}.product_id
        AND COALESCE(pp.active_variant_count, 0) > 0
        AND p.images IS NOT NULL
        AND (instr(p.images, ${fileAlias}.storage_key) > 0 OR instr(p.images, ${fileAlias}.id) > 0)
        AND json_valid(p.images)
        AND EXISTS (
          SELECT 1
          FROM json_each(p.images) je
          WHERE je.value IN (
            ${fileAlias}.id,
            ${fileAlias}.storage_key,
            '/file/' || ${fileAlias}.storage_key,
            '/file/' || ${fileAlias}.id
          )
        )
    ))
  )`;
}

/**
 * 判定公开空间签名 token 是否有权读取目标活跃文件：
 * - 校验主空间存在、公开、未过期且 `pwdEpoch` 匹配；
 * - 放行主空间封面、主空间文件、主空间绑定商品活跃图；
 * - 放行**无密码**公开未过期子空间（`sub.password IS NULL OR sub.password = ''`）的封面、文件与绑定商品活跃图；
 * - 严格拒绝借父空间 token 越权访问任何加密子空间资产！
 */
export async function isPublicSpaceFileAuthorized(
  env,
  { shareToken, fileRecord, matchBy = 'id', pwdEpoch = null, nowMs = Date.now() }
) {
  if (!shareToken || !fileRecord || !env?.DB) return false;

  const fileMatchPredicate =
    matchBy === 'storage_key' ? 'f.storage_key = ? AND f.is_deleted = 0' : 'f.id = ? AND f.is_deleted = 0';
  const fileMatchValue = matchBy === 'storage_key' ? fileRecord.storage_key : fileRecord.id;

  const row = await env.DB.prepare(
    `SELECT s.password
     FROM files f
     JOIN spaces s ON s.share_token = ?
     WHERE ${fileMatchPredicate}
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
         OR ${buildBoundProductImagePredicate('s', 'f')}
         OR EXISTS (
           SELECT 1
           FROM spaces sub
           WHERE sub.parent_id = s.id
             AND sub.is_public = 1
             AND (sub.password IS NULL OR sub.password = '')
             AND (sub.expires_at IS NULL OR sub.expires_at >= ?)
             AND (
               sub.cover_file_id = f.id
               OR EXISTS (
                 SELECT 1
                 FROM space_files ssf
                 WHERE ssf.space_id = sub.id
                   AND ssf.file_id = f.id
               )
               OR ${buildBoundProductImagePredicate('sub', 'f')}
             )
         )
       )
     LIMIT 1`
  )
    .bind(shareToken, fileMatchValue, nowMs, nowMs)
    .first();

  if (!row) return false;
  return matchesPasswordEpoch(pwdEpoch, row.password);
}
