import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { CategoryRepository } from '../../../../repositories/CategoryRepository.js';
import { CategoryService } from '../../../../services/CategoryService.js';
import { requirePermission } from '../../middleware/auth.js';
import { NotFoundError } from '../../errors.js';
import { withCache } from '../../middleware/cache.js';
import { scheduleCategoryCacheInvalidation } from '../../../../services/_shared/cache-invalidation.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import {
  CreateCategorySchema,
  UpdateCategorySchema,
  SetCategoryProductsSchema,
  SetProductCategoriesSchema,
} from '../../schemas/category.js';

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'products',
    action: 'category.create',
    severity: 'normal',
    targetType: 'category',
  },
  {
    method: 'PATCH',
    path: '/:id',
    domain: 'products',
    action: 'category.update',
    severity: 'normal',
    targetType: 'category',
  },
  {
    method: 'DELETE',
    path: '/:id',
    domain: 'products',
    action: 'category.delete',
    severity: 'high',
    targetType: 'category',
  },
  {
    method: 'POST',
    path: '/:id/products',
    domain: 'products',
    action: 'category.products.set',
    severity: 'normal',
    targetType: 'category',
  },
  {
    method: 'POST',
    path: '/product/:productId',
    domain: 'products',
    action: 'product.categories.set',
    severity: 'normal',
    targetType: 'product',
  },
]);

async function scheduleCategoriesCacheInvalidation(c) {
  await scheduleCategoryCacheInvalidation(c);
}

const categoriesRoute = new Hono();
categoriesRoute.use('*', requirePermission('products:manage'));

// GET / - 获取所有分类（支持 ?mode=tree 返回带向上递归去重汇总计数的树结构）
categoriesRoute.get('/', withCache(30), async (c) => {
  const repo = new CategoryRepository(c.env.DB);
  const mode = c.req.query('mode');

  if (mode === 'tree') {
    const tree =
      typeof repo.getTreeWithCounts === 'function'
        ? await repo.getTreeWithCounts()
        : await repo.getTree();
    return c.json({ success: true, data: tree });
  }

  const results = await repo.findAll();
  const counts = await repo.getProductCounts();

  // 附加商品数量
  const data = results.map((item) => ({
    ...item,
    product_count: counts.get(item.id) || 0,
  }));

  return c.json({ success: true, data });
});

// POST / - 创建分类
categoriesRoute.post('/', zValidator('json', CreateCategorySchema), async (c) => {
  const { name, parent_id, sort_order } = c.req.valid('json');
  const service = new CategoryService(c.env.DB);

  const category = await service.createCategory({
    name,
    parentId: parent_id,
    sortOrder: sort_order,
  });
  await scheduleCategoriesCacheInvalidation(c);

  scheduleAuditEvent(c, {
    domain: 'products',
    action: 'category.create',
    result: 'success',
    severity: 'normal',
    targetType: 'category',
    targetId: category.id,
    target_label: category.name,
    summary: `Created category ${category.name} (${category.id})`,
    after: category,
  });

  return c.json({ success: true, data: category });
});

// GET /:id - 获取单个分类
categoriesRoute.get('/:id', async (c) => {
  const repo = new CategoryRepository(c.env.DB);
  const category = await repo.findById(c.req.param('id'));
  if (!category) {
    throw new NotFoundError('分类不存在');
  }
  return c.json({ success: true, data: category });
});

// PATCH /:id - 更新分类
categoriesRoute.patch('/:id', zValidator('json', UpdateCategorySchema), async (c) => {
  const { name, parent_id, sort_order } = c.req.valid('json');
  const id = c.req.param('id');
  const service = new CategoryService(c.env.DB);

  const { existing, updated } = await service.updateCategory(c, id, {
    name,
    parentId: parent_id,
    sortOrder: sort_order,
  });
  await scheduleCategoriesCacheInvalidation(c);

  scheduleAuditEvent(c, {
    domain: 'products',
    action: 'category.update',
    result: 'success',
    severity: 'normal',
    targetType: 'category',
    targetId: id,
    target_label: updated?.name || existing.name,
    summary: `Updated category ${updated?.name || id}`,
    before: existing,
    after: updated,
  });

  return c.json({ success: true, data: updated });
});

// DELETE /:id - 删除分类
categoriesRoute.delete('/:id', async (c) => {
  const id = c.req.param('id');
  const service = new CategoryService(c.env.DB);

  const { existing } = await service.deleteCategory(c, id);
  await scheduleCategoriesCacheInvalidation(c);

  scheduleAuditEvent(c, {
    domain: 'products',
    action: 'category.delete',
    result: 'success',
    severity: 'high',
    targetType: 'category',
    targetId: id,
    target_label: existing.name,
    summary: `Deleted category ${existing.name} (${id})`,
    before: existing,
  });

  return c.json({ success: true });
});

// GET /:id/products - 获取分类下的商品 ID 列表
categoriesRoute.get('/:id/products', async (c) => {
  const id = c.req.param('id');
  const repo = new CategoryRepository(c.env.DB);

  const existing = await repo.findById(id);
  if (!existing) {
    throw new NotFoundError('分类不存在');
  }

  const productIds = await repo.getProductIds(id);
  return c.json({ success: true, data: productIds });
});

// POST /:id/products - 设置分类下的商品（全量替换）
categoriesRoute.post('/:id/products', zValidator('json', SetCategoryProductsSchema), async (c) => {
  const id = c.req.param('id');
  const { product_ids } = c.req.valid('json');
  const service = new CategoryService(c.env.DB);

  const { existing } = await service.setCategoryProducts(c, id, product_ids);
  await scheduleCategoriesCacheInvalidation(c);

  scheduleAuditEvent(c, {
    domain: 'products',
    action: 'category.products.set',
    result: 'success',
    severity: 'normal',
    targetType: 'category',
    targetId: id,
    target_label: existing.name,
    summary: `Assigned ${product_ids.length} products to category ${existing.name}`,
    after: { productCount: product_ids.length },
  });

  return c.json({ success: true });
});

// GET /product/:productId - 获取商品所属的分类
categoriesRoute.get('/product/:productId', async (c) => {
  const productId = c.req.param('productId');
  const repo = new CategoryRepository(c.env.DB);
  const categoryIds = await repo.getCategoryIdsByProduct(productId);
  return c.json({ success: true, data: categoryIds });
});

// POST /product/:productId - 设置商品的分类（全量替换）
categoriesRoute.post(
  '/product/:productId',
  zValidator('json', SetProductCategoriesSchema),
  async (c) => {
    const productId = c.req.param('productId');
    const { category_ids } = c.req.valid('json');
    const service = new CategoryService(c.env.DB);

    await service.setProductCategories(c, productId, category_ids);
    await scheduleCategoriesCacheInvalidation(c);

    scheduleAuditEvent(c, {
      domain: 'products',
      action: 'product.categories.set',
      result: 'success',
      severity: 'normal',
      targetType: 'product',
      targetId: productId,
      target_label: productId,
      summary: `Assigned ${category_ids.length} categories to product ${productId}`,
      after: { categoryIds: category_ids },
    });

    return c.json({ success: true });
  }
);

export default categoriesRoute;
