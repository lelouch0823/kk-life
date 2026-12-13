import { Hono } from 'hono';
import { MSG } from '../../../../_shared/utils.js';
import { SpaceRepository } from '../../../../repositories/SpaceRepository.js';
import { projectSpaceTemplateData } from '../manage/spaces/transformers.js';
import { withCache } from '../../middleware/cache.js';

const app = new Hono();

const SALES_SPACE_SAFE_FIELDS = [
  'id',
  'parent_id',
  'name',
  'description',
  'template',
  'cover_file_id',
  'cover_storage_key',
  'share_token',
  'is_public',
  'expires_at',
  'view_count',
  'download_count',
  'sort_order',
  'share_mode',
  'file_count',
  'product_id',
  'variant_id',
  'display_image_id',
  'variant_primary_image_id',
  'p_bound_id',
  'p_sku',
  'p_status',
  'p_brand',
  'p_series',
  'p_dimension_map',
  'p_price',
  'p_specs',
  'p_images',
  'pv_bound_id',
  'pv_sku',
  'pv_status',
  'pv_price',
  'pv_options_values',
  'created_at',
  'updated_at',
  'files',
];

const SALES_SPACE_FILE_SAFE_FIELDS = [
  'id',
  'name',
  'original_name',
  'size',
  'mime_type',
  'url',
  'blurhash',
  'section',
  'created_at',
];

function isSpaceExpired(space = {}, now = Date.now()) {
  return Boolean(space?.expires_at) && Number(space.expires_at) < now;
}

/**
 * 销售端空间文件白名单投影（ORD-08）：严禁暴露 storage_key / content_hash / created_by / folder_id / is_deleted / metadata
 */
export function toSalesFileDto(file = {}) {
  if (!file || typeof file !== 'object') return null;
  const projected = {};
  for (const field of SALES_SPACE_FILE_SAFE_FIELDS) {
    if (file[field] !== undefined) {
      projected[field] = file[field];
    }
  }
  if (!projected.url && file.storage_key) {
    projected.url = `/file/${file.storage_key}`;
  }
  return projected;
}

/**
 * 销售端空间响应白名单投影：严禁透传 password 列，仅返 hasPassword，且文件列表经白名单投影
 */
function projectSalesSpaceDto(space = {}) {
  const projected = {};
  for (const field of SALES_SPACE_SAFE_FIELDS) {
    if (space[field] !== undefined) {
      projected[field] = space[field];
    }
  }
  if (Array.isArray(space.files)) {
    projected.files = space.files.map(toSalesFileDto).filter(Boolean);
  }
  projected.hasPassword = Boolean(space.has_password ?? space.hasPassword ?? space.password);
  projected.template_data = JSON.stringify(projectSpaceTemplateData(space));
  return projected;
}

/**
 * GET / - 共享空间列表
 */
app.get('/', withCache(20), async (c) => {
  const salesperson = c.get('salesperson');
  const { env } = c;
  const now = Date.now();

  const spaceRepo = new SpaceRepository(env.DB);
  const results = (await spaceRepo.findAllForSalesperson(salesperson.id)).filter(
    (space) => !space.parent_id && !isSpaceExpired(space, now)
  );

  const mappedResults = results.map((space) => projectSalesSpaceDto(space));

  return c.json({ success: true, data: mappedResults });
});

/**
 * GET /:id - 共享空间详情
 */
app.get('/:id', withCache(20), async (c) => {
  const salesperson = c.get('salesperson');
  const spaceId = c.req.param('id');
  const { env } = c;
  const now = Date.now();

  const spaceRepo = new SpaceRepository(env.DB);
  const [result, subspaces] = await Promise.all([
    spaceRepo.findByIdForSalesperson(spaceId, salesperson.id),
    spaceRepo.findSubspacesForSalesperson(spaceId, salesperson.id),
  ]);

  if (!result || isSpaceExpired(result, now))
    return c.json({ success: false, error: MSG.SPACE.NOT_FOUND }, 404);

  const data = projectSalesSpaceDto(result);
  data.subspaces = subspaces
    .filter((subspace) => !isSpaceExpired(subspace, now))
    .map((subspace) => projectSalesSpaceDto(subspace));

  return c.json({ success: true, data });
});

export default app;
