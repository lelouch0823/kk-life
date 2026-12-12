import { Hono } from 'hono';
import { chunkArray } from '../../../../lib/db/batch.js';
import { zValidator } from '@hono/zod-validator';
import { CustomerRepository } from '../../../../repositories/CustomerRepository.js';
import { MSG } from '../../../../_shared/utils.js';
import { withCache } from '../../middleware/cache.js';
import { AppError, NotFoundError, BadRequestError, ForbiddenError } from '../../errors.js';
import {
  parsePagination,
  requireEntity,
  scheduleCacheInvalidation,
} from '../../_shared/route-helpers.js';
import { requirePermission } from '../../middleware/auth.js';
import {
  getRequestDataScope,
  resolveRequestStoreFilter,
} from './orders/authz-helpers.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { publishSingleDomainEventAndPoll } from '../../_shared/domain-outbox.js';
import { getManageCustomerCacheUrls } from '../_shared/cache-urls.js';
import { escapeCSV } from '../../../../api/utils/csv.js';
import { DateUtils } from '../../../../api/utils/date.js';
import {
  CreateCustomerSchema,
  UpdateCustomerSchema,
  BatchTagsSchema,
  BatchExportSchema,
  AddTagSchema,
  ImportConfirmSchema,
  CreateCommunicationSchema,
} from '../../schemas/customer.js';

const app = new Hono();
// D1 单条 SQL 绑定参数硬上限为 100：单列 IN 控制 <= 90，双列 VALUES (?, ?) 控制 <= 45（90 参数）
const SAFE_D1_IN_CHUNK_SIZE = 90;
const SAFE_D1_PAIR_CHUNK_SIZE = 45;
// 对齐 CustomerRepository.list 的 maxLimit = 100，避免首轮 results.length < PAGE_LIMIT 提前终止分页
const CUSTOMER_EXPORT_PAGE_LIMIT = 100;
const CUSTOMER_EXPORT_MAX_PAGES = 1000;

function getActorCreatorIdentifiers(c) {
  // 严禁纳入非唯一的显示名 user.name，防止同名店长/总部人员触发跨店客户越权
  const userId = String(c.get('user')?.id || '').trim();
  return userId ? [userId] : [];
}

async function assertCustomerInRequestScope(c, customerId) {
  const storeIds = resolveRequestStoreFilter(c);
  if (storeIds === null) return;
  if (!Array.isArray(storeIds) || storeIds.length === 0) {
    throw new ForbiddenError('无权访问客户数据');
  }
  const creators = getActorCreatorIdentifiers(c);
  const scoped = [...new Set(storeIds.filter(Boolean))].slice(0, 50);
  const placeholders = scoped.map(() => '?').join(', ');
  const creatorClause =
    creators.length > 0 ? `c.created_by IN (${creators.map(() => '?').join(', ')}) OR ` : '';
  const hit = await c.env.DB.prepare(
    `SELECT 1 FROM customers c
     WHERE c.id = ?
       AND (
         ${creatorClause}EXISTS (
           SELECT 1 FROM orders o
           WHERE o.customer_id = c.id
             AND o.archived_at IS NULL
             AND o.store_id IN (${placeholders})
         )
       )
     LIMIT 1`
  )
    .bind(customerId, ...creators, ...scoped)
    .first();
  if (!hit) {
    throw new ForbiddenError('无权访问其他门店的客户数据');
  }
}

async function filterCustomerIdsInRequestScope(c, ids = []) {
  const storeIds = resolveRequestStoreFilter(c);
  if (storeIds === null) return ids;
  if (!Array.isArray(storeIds) || storeIds.length === 0 || ids.length === 0) return [];
  const creators = getActorCreatorIdentifiers(c);
  const scoped = [...new Set(storeIds.filter(Boolean))].slice(0, 40);
  const storePlaceholders = scoped.map(() => '?').join(', ');
  const creatorClause =
    creators.length > 0 ? `c.created_by IN (${creators.map(() => '?').join(', ')}) OR ` : '';
  const allowedIds = new Set();
  const maxIdChunk = Math.max(1, 90 - scoped.length - creators.length);
  for (const idChunk of chunkArray(ids, maxIdChunk)) {
    const idPlaceholders = idChunk.map(() => '?').join(', ');
    const { results = [] } = await c.env.DB.prepare(
      `SELECT c.id FROM customers c
       WHERE c.id IN (${idPlaceholders})
         AND (
           ${creatorClause}EXISTS (
             SELECT 1 FROM orders o
             WHERE o.customer_id = c.id
               AND o.archived_at IS NULL
               AND o.store_id IN (${storePlaceholders})
           )
         )`
    )
      .bind(...idChunk, ...creators, ...scoped)
      .all();
    for (const row of results) {
      if (row?.id) allowedIds.add(row.id);
    }
  }
  return ids.filter((id) => allowedIds.has(id));
}
export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/',
    domain: 'customers',
    action: 'customer.create',
    severity: 'normal',
    targetType: 'customer',
  },
  {
    method: 'PUT',
    path: '/:id',
    domain: 'customers',
    action: 'customer.update',
    severity: 'normal',
    targetType: 'customer',
  },
  {
    method: 'DELETE',
    path: '/:id',
    domain: 'customers',
    action: 'customer.delete',
    severity: 'high',
    targetType: 'customer',
  },
  {
    method: 'POST',
    path: '/batch/tags',
    domain: 'customers',
    action: 'customer.batch_add_tag',
    severity: 'normal',
    targetType: 'customer',
  },
  {
    method: 'POST',
    path: '/batch/export',
    domain: 'customers',
    action: 'customer.batch_export',
    severity: 'normal',
    targetType: 'customer',
  },
  {
    method: 'POST',
    path: '/import/confirm',
    domain: 'customers',
    action: 'customer.import',
    severity: 'normal',
    targetType: 'customer',
  },
  {
    method: 'POST',
    path: '/:id/communications',
    domain: 'customers',
    action: 'customer.add_communication',
    severity: 'normal',
    targetType: 'customer',
  },
  {
    method: 'DELETE',
    path: '/:id/communications/:commId',
    domain: 'customers',
    action: 'customer.delete_communication',
    severity: 'normal',
    targetType: 'customer',
  },
  {
    method: 'POST',
    path: '/:id/tags',
    domain: 'customers',
    action: 'customer.add_tag',
    severity: 'normal',
    targetType: 'customer',
  },
  {
    method: 'DELETE',
    path: '/:id/tags/:tagName',
    domain: 'customers',
    action: 'customer.remove_tag',
    severity: 'normal',
    targetType: 'customer',
  },
]);
app.use('*', requirePermission('orders:manage'));

/**
 * GET / - 分页查询客户列表（含 RFM 分段）
 */
app.get('/', async (c) => {
  const { env } = c;
  const { page, limit } = parsePagination(c);
  const search = c.req.query('search') || '';
  const effectiveStoreIds = resolveRequestStoreFilter(c, c.req.query('storeId'));

  const repo = new CustomerRepository(env.DB);
  const creators = effectiveStoreIds !== null ? getActorCreatorIdentifiers(c) : [];
  const { results, total, pages } = await repo.list({
    page,
    limit,
    search,
    ...(effectiveStoreIds !== null
      ? { storeIds: effectiveStoreIds, createdByIdentifiers: creators }
      : {}),
  });

  // 批量获取 RFM 分段
  const ids = results.map((c) => c.id);
  const segmentMap = await repo.getBatchRfmSegments(ids);

  // 转换 snake_case 为 camelCase 以兼容前端
  const list = results.map((c) => {
    const rfm = segmentMap.get(c.id) || { segment: 'new', orderCount: 0 };
    return {
      id: c.id,
      name: c.name,
      phone: c.phone,
      company: c.company,
      email: c.email,
      address: c.address,
      tags: c.tags,
      remark: c.remark,
      createdBy: c.created_by,
      createdAt: c.created_at,
      updatedAt: c.updated_at,
      segment: rfm.segment,
      orderCount: rfm.orderCount,
    };
  });

  return c.json({
    success: true,
    data: list,
    pagination: {
      page,
      limit,
      total,
      totalPages: pages,
    },
  });
});

/**
 * POST /batch/tags - 批量添加标签
 */
app.post('/batch/tags', zValidator('json', BatchTagsSchema), async (c) => {
  const { env } = c;
  const { ids, tag } = c.req.valid('json');
  const scopedIds = await filterCustomerIdsInRequestScope(c, ids);
  if (scopedIds.length !== ids.length) {
    throw new ForbiddenError('无权批量操作其他门店的客户');
  }

  const repo = new CustomerRepository(env.DB);
  const normalizedTag = tag.trim();
  const { count: successCount } = await repo.addTagBatch(scopedIds, normalizedTag);

  scheduleCacheInvalidation(c, getManageCustomerCacheUrls(c));
  scheduleAuditEvent(c, {
    domain: 'customers',
    action: 'customer.batch_add_tag',
    result: 'success',
    severity: 'normal',
    targetType: 'customer',
    summary: `Batch added tag "${normalizedTag}" to ${successCount} customers`,
    metadata: { count: successCount, tag: normalizedTag },
  });

  return c.json({
    success: true,
    message: `成功为 ${successCount} 个客户添加标签`,
    data: { count: successCount },
  });
});

/**
 * POST /batch/export - 批量导出选中客户
 */
app.post('/batch/export', zValidator('json', BatchExportSchema), async (c) => {
  const { env } = c;
  const { ids } = c.req.valid('json');
  const scopedIds = await filterCustomerIdsInRequestScope(c, ids);

  const repo = new CustomerRepository(env.DB);
  const customers = scopedIds.length > 0 ? await repo.findByIds(scopedIds) : [];

  // CSV 列定义
  const columns = [
    { key: 'name', label: '客户名称' },
    { key: 'phone', label: '电话' },
    { key: 'company', label: '公司' },
    { key: 'email', label: '邮箱' },
    { key: 'address', label: '地址' },
    { key: 'tags', label: '标签' },
    { key: 'remark', label: '备注' },
    { key: 'created_at', label: '创建时间' },
  ];

  const getChinaDateStr = (ts) => {
    if (!ts) return '';
    return DateUtils.getChinaDateStr(Number(ts));
  };

  const header = columns.map((col) => col.label).join(',');
  const rows = customers.map((customer) => {
    return [
      escapeCSV(customer.name),
      escapeCSV(customer.phone),
      escapeCSV(customer.company),
      escapeCSV(customer.email),
      escapeCSV(customer.address),
      escapeCSV(Array.isArray(customer.tags) ? customer.tags.join('; ') : ''),
      escapeCSV(customer.remark),
      escapeCSV(getChinaDateStr(customer.created_at)),
    ].join(',');
  });

  const csv = '﻿' + [header, ...rows].join('\n');
  const filename = `customers_${getChinaDateStr(Date.now())}.csv`;

  scheduleAuditEvent(c, {
    domain: 'customers',
    action: 'customer.batch_export',
    result: 'success',
    severity: 'normal',
    targetType: 'customer',
    summary: `Batch exported ${customers.length} customers`,
    metadata: { count: customers.length },
  });

  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  });
});

/**
 * GET /export - 导出客户数据（CSV / XLSX）
 */
app.get('/export', async (c) => {
  const { env } = c;
  const format = String(c.req.query('format') || 'csv')
    .trim()
    .toLowerCase();
  const search = c.req.query('search') || '';

  const effectiveStoreIds = resolveRequestStoreFilter(c, c.req.query('storeId') || null);
  const creators = effectiveStoreIds !== null ? getActorCreatorIdentifiers(c) : [];
  try {
    const repo = new CustomerRepository(env.DB);
    let page = 1;
    let allCustomers = [];

    // 分页加载全部客户（按门店作用域过滤，与 CustomerRepository.list maxLimit=100 对齐）
    while (true) {
      const { results, pages } = await repo.list({
        page,
        limit: CUSTOMER_EXPORT_PAGE_LIMIT,
        search,
        ...(effectiveStoreIds !== null
          ? { storeIds: effectiveStoreIds, createdByIdentifiers: creators }
          : {}),
      });
      allCustomers.push(...results);
      if (
        results.length < CUSTOMER_EXPORT_PAGE_LIMIT ||
        (Number.isFinite(pages) && pages > 0 && page >= pages)
      ) {
        break;
      }
      page += 1;
      if (page > CUSTOMER_EXPORT_MAX_PAGES) break; // 安全上限 100000 条
    }

    // 批量获取 RFM 分段
    const ids = allCustomers.map((c) => c.id);
    const segmentMap = await repo.getBatchRfmSegments(ids);

    // 组装导出行
    const columns = [
      { key: 'name', label: '客户名称' },
      { key: 'phone', label: '电话' },
      { key: 'company', label: '公司' },
      { key: 'email', label: '邮箱' },
      { key: 'address', label: '地址' },
      { key: 'tags', label: '标签' },
      { key: 'segment', label: '客户分段' },
      { key: 'order_count', label: '订单数' },
      { key: 'last_order_date', label: '最近下单' },
      { key: 'remark', label: '备注' },
    ];

    const segmentLabels = {
      vip: 'VIP',
      active: '活跃',
      'at-risk': '流失风险',
      lost: '已流失',
      new: '新客户',
    };
    const formatDate = (ts) => {
      if (!ts) return '';
      return DateUtils.getChinaDateStr(Number(ts));
    };

    const rows = allCustomers.map((cust) => {
      const rfm = segmentMap.get(cust.id) || { segment: 'new', orderCount: 0, lastOrderAt: null };
      return {
        name: cust.name || '',
        phone: cust.phone || '',
        company: cust.company || '',
        email: cust.email || '',
        address: cust.address || '',
        tags: Array.isArray(cust.tags) ? cust.tags.join('; ') : '',
        segment: segmentLabels[rfm.segment] || rfm.segment,
        order_count: rfm.orderCount || 0,
        last_order_date: formatDate(rfm.lastOrderAt),
        remark: cust.remark || '',
      };
    });

    const date = new Date().toISOString().slice(0, 10);
    const filename = `customers_${date}`;

    if (format === 'xlsx') {
      const { default: writeXlsxFile } = await import('write-excel-file/universal-single-thread');
      const headerRow = columns.map((col) => ({
        value: col.label,
        type: String,
        fontWeight: 'bold',
        backgroundColor: '#E2E8F0',
        textColor: '#0F172A',
      }));
      const dataRows = rows.map((row) =>
        columns.map((col) => {
          const val = row[col.key];
          if (typeof val === 'number' && Number.isFinite(val)) {
            return { value: val, type: Number };
          }
          return { value: val === null || val === undefined ? '' : String(val), type: String };
        })
      );
      const buffer = await writeXlsxFile([headerRow, ...dataRows], {
        sheet: '客户数据',
        columns: columns.map((col) => ({ width: Math.max(col.label.length * 2, 12) })),
        stickyRowsCount: 1,
      }).toArrayBuffer();

      return new Response(buffer, {
        headers: {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="${filename}.xlsx"`,
          'Cache-Control': 'no-cache',
        },
      });
    }

    // CSV 格式（默认）
    const header = columns.map((col) => col.label).join(',');
    const csvRows = rows.map((row) => columns.map((col) => escapeCSV(row[col.key])).join(','));
    const csv = '﻿' + [header, ...csvRows].join('\n');

    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}.csv"`,
        'Cache-Control': 'no-cache',
      },
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    console.error('Customer export failed:', error);
    return c.json({ success: false, error: error?.message || '导出失败' }, 500);
  }
});

/**
 * POST /import/confirm - 确认导入客户（批量插入）
 */
app.post('/import/confirm', zValidator('json', ImportConfirmSchema), async (c) => {
  const { env } = c;
  const user = c.get('user');
  const { rows } = c.req.valid('json');

  const now = Date.now();
  let imported = 0;
  let skipped = 0;
  const statementGroups = [];

  // 重复检测一次批量完成：对本批出现的 phone / (name, company) 候选键做分块 IN 查询，
  // 避免旧行为（每行最多 2 次串行 SELECT）在千行导入时产生上千次数据库往返
  const phones = [...new Set(rows.map((row) => String(row.phone || '').trim()).filter(Boolean))];
  const nameCompanyPairs = [
    ...new Set(
      rows
        .map((row) => ({
          name: String(row.name || '').trim(),
          company: String(row.company || '').trim(),
        }))
        .filter((pair) => pair.name && pair.company)
        .map((pair) => `${pair.name}\u0000${pair.company}`)
    ),
  ].map((combined) => {
    const [name, company] = combined.split('\u0000');
    return { name, company };
  });

  const duplicatePhoneSet = new Set();
  for (const phoneChunk of chunkArray(phones, SAFE_D1_IN_CHUNK_SIZE)) {
    if (phoneChunk.length === 0) continue;
    const placeholders = phoneChunk.map(() => '?').join(',');
    const { results } = await env.DB.prepare(
      `SELECT phone FROM customers WHERE phone IN (${placeholders}) AND phone != ''`
    )
      .bind(...phoneChunk)
      .all();
    for (const row of results || []) duplicatePhoneSet.add(String(row.phone || '').trim());
  }

  const duplicatePairSet = new Set();
  for (const pairChunk of chunkArray(nameCompanyPairs, SAFE_D1_PAIR_CHUNK_SIZE)) {
    if (pairChunk.length === 0) continue;
    // SQLite 3.15+ 行值语法：(name, company) IN (VALUES (?, ?), (?, ?))
    // 每对绑定 2 个参数，单块上限 45 对（90 参数）严守 D1 100 参数上限
    const { results } = await env.DB.prepare(
      `SELECT name, company FROM customers
       WHERE company != ''
         AND (name, company) IN (VALUES ${pairChunk.map(() => '(?, ?)').join(',')})`
    )
      .bind(...pairChunk.flatMap((pair) => [pair.name, pair.company]))
      .all();
    for (const row of results || []) {
      const existingName = String(row.name || '').trim();
      const existingCompany = String(row.company || '').trim();
      if (existingName && existingCompany) {
        duplicatePairSet.add(`${existingName}\u0000${existingCompany}`);
      }
    }
  }

  for (const row of rows) {
    // 重复判定覆盖库内既有记录与同批已接纳行：先按 phone，再按 name+company
    const phoneKey = String(row.phone || '').trim();
    const nameKey = String(row.name || '').trim();
    const companyKey = String(row.company || '').trim();
    const pairKey = nameKey && companyKey ? `${nameKey}\u0000${companyKey}` : '';

    if (phoneKey && duplicatePhoneSet.has(phoneKey)) {
      skipped += 1;
      continue;
    }
    if (pairKey && duplicatePairSet.has(pairKey)) {
      skipped += 1;
      continue;
    }

    // 批内去重：登记本批已接纳行的唯一键，避免同批重复行冲突或重复插入
    if (phoneKey) {
      duplicatePhoneSet.add(phoneKey);
    }
    if (pairKey) {
      duplicatePairSet.add(pairKey);
    }

    const id = crypto.randomUUID();
    const normalizedTags = [
      ...new Set(
        (Array.isArray(row.tags) ? row.tags : [])
          .map((item) => String(item ?? '').trim())
          .filter(Boolean)
      ),
    ];
    const tags = JSON.stringify(normalizedTags);
    const group = [
      env.DB.prepare(
        `INSERT INTO customers (id, name, phone, company, email, address, tags, remark, created_by, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        id,
        row.name,
        row.phone || '',
        row.company || '',
        row.email || '',
        row.address || '',
        tags,
        row.remark || '',
        user?.id || user?.name || 'admin',
        now,
        now
      ),
      ...normalizedTags.map((tagName) =>
        env.DB.prepare(
          'INSERT OR IGNORE INTO customer_tags (customer_id, tag_name, created_at) VALUES (?, ?, ?)'
        ).bind(id, tagName, now)
      ),
    ];
    statementGroups.push(group);
    imported += 1;
  }

  if (statementGroups.length > 0) {
    // 分批执行，确保单客户（主表 + customer_tags）不跨块拆裂且每批不超过 D1 100 语句上限
    const BATCH_SIZE = 50;
    let currentBatch = [];
    for (const group of statementGroups) {
      if (currentBatch.length > 0 && currentBatch.length + group.length > BATCH_SIZE) {
        await env.DB.batch(currentBatch);
        currentBatch = [];
      }
      if (group.length > 100) {
        for (const chunk of chunkArray(group, 100)) {
          await env.DB.batch(chunk);
        }
      } else {
        currentBatch.push(...group);
      }
    }
    if (currentBatch.length > 0) {
      await env.DB.batch(currentBatch);
    }
  }

  scheduleCacheInvalidation(c, getManageCustomerCacheUrls(c));
  scheduleAuditEvent(c, {
    domain: 'customers',
    action: 'customer.import',
    result: 'success',
    severity: 'normal',
    targetType: 'customer',
    summary: `Imported ${imported} customers, skipped ${skipped} duplicates`,
    metadata: { imported, skipped, total: rows.length },
  });

  return c.json({
    success: true,
    message: `成功导入 ${imported} 个客户` + (skipped > 0 ? `，跳过 ${skipped} 个重复客户` : ''),
    data: { imported, skipped, total: rows.length },
  });
});

/**
 * GET /tags - 获取所有标签（去重 + 使用统计）
 * 注意：必须在 /:id 之前注册，避免 Hono 将 "tags" 匹配为 ID
 */
app.get('/tags', async (c) => {
  const { env } = c;
  const effectiveStoreIds = resolveRequestStoreFilter(c, c.req.query('storeId') || null);
  const creators = effectiveStoreIds !== null ? getActorCreatorIdentifiers(c) : [];
  const repo = new CustomerRepository(env.DB);
  const tags = await repo.getAllTags(
    effectiveStoreIds !== null
      ? { storeIds: effectiveStoreIds, createdByIdentifiers: creators }
      : {}
  );

  return c.json({ success: true, data: tags });
});

/**
 * GET /suggest - 客户名称/手机搜索建议（轻量级）
 */
app.get('/suggest', async (c) => {
  const { env } = c;
  const q = c.req.query('q') || '';
  const limit = Math.min(Number(c.req.query('limit')) || 10, 20);
  const effectiveStoreIds = resolveRequestStoreFilter(c, c.req.query('storeId') || null);
  const creators = effectiveStoreIds !== null ? getActorCreatorIdentifiers(c) : [];

  if (!q.trim()) {
    return c.json({ success: true, data: [] });
  }

  const repo = new CustomerRepository(env.DB);
  const data = await repo.suggest(
    q,
    limit,
    effectiveStoreIds !== null
      ? { storeIds: effectiveStoreIds, createdByIdentifiers: creators }
      : {}
  );

  return c.json({ success: true, data });
});

/**
 * POST / - 创建新客户
 */
app.post('/', zValidator('json', CreateCustomerSchema), async (c) => {
  const { env } = c;
  const user = c.get('user');
  const body = c.req.valid('json');

  const scope = getRequestDataScope(c);
  const createdByValue =
    scope.mode === 'stores' ? user?.id || user?.name || 'admin' : user?.name || user?.id || 'admin';
  const repo = new CustomerRepository(env.DB);
  const customer = await repo.create({
    ...body,
    createdBy: createdByValue,
  });

  await publishSingleDomainEventAndPoll(
    c,
    {
      event_type: 'customer_created',
      aggregate_type: 'customer',
      aggregate_id: customer.id,
      payload: {
        customer_id: customer.id,
      },
    },
    `customer-create:${customer.id}`
  );
  // 异步失效缓存
  scheduleCacheInvalidation(c, getManageCustomerCacheUrls(c));
  scheduleAuditEvent(c, {
    domain: 'customers',
    action: 'customer.create',
    result: 'success',
    severity: 'normal',
    targetType: 'customer',
    targetId: customer.id,
    target_label: customer.name,
    summary: `${user.name} created customer ${customer.name}`,
    metadata: body,
  });

  return c.json({
    success: true,
    message: MSG.COMMON.CREATE_SUCCESS,
    data: { id: customer.id, name: customer.name },
  });
});

/**
 * GET /:id - 获取客户详情
 */
app.get('/:id', withCache(30), async (c) => {
  const { env } = c;
  const id = c.req.param('id');

  const repo = new CustomerRepository(env.DB);
  const customer = await requireEntity(
    repo.findById(id),
    () => new NotFoundError(MSG.COMMON.NOT_FOUND)
  );
  await assertCustomerInRequestScope(c, id);

  // 转换为 camelCase 以兼容前端
  return c.json({
    success: true,
    data: {
      id: customer.id,
      name: customer.name,
      phone: customer.phone,
      company: customer.company,
      email: customer.email,
      address: customer.address,
      tags: customer.tags,
      remark: customer.remark,
      createdBy: customer.created_by,
      createdAt: customer.created_at,
      updatedAt: customer.updated_at,
    },
  });
});

/**
 * PUT /:id - 更新客户信息
 */
app.put('/:id', zValidator('json', UpdateCustomerSchema), async (c) => {
  const { env } = c;
  const id = c.req.param('id');
  const body = c.req.valid('json');

  const repo = new CustomerRepository(env.DB);
  await assertCustomerInRequestScope(c, id);
  const success = await repo.update(id, body);

  if (!success) {
    throw new NotFoundError(MSG.COMMON.NOT_FOUND);
  }

  await publishSingleDomainEventAndPoll(
    c,
    {
      event_type: 'customer_updated',
      aggregate_type: 'customer',
      aggregate_id: id,
      payload: {
        customer_id: id,
      },
    },
    `customer-update:${id}`
  );
  // 异步失效缓存
  scheduleCacheInvalidation(c, getManageCustomerCacheUrls(c));
  scheduleAuditEvent(c, {
    domain: 'customers',
    action: 'customer.update',
    result: 'success',
    severity: 'normal',
    targetType: 'customer',
    targetId: id,
    target_label: id,
    summary: `Customer ${id} updated`,
    metadata: body,
  });

  return c.json({
    success: true,
    message: MSG.COMMON.UPDATE_SUCCESS,
    data: { id },
  });
});

/**
 * DELETE /:id - 删除客户
 */
app.delete('/:id', async (c) => {
  const { env } = c;
  const id = c.req.param('id');
  const repo = new CustomerRepository(env.DB);
  await assertCustomerInRequestScope(c, id);

  // 检查是否有关联订单
  const hasOrders = await repo.hasOrders(id);
  if (hasOrders) {
    throw new BadRequestError(MSG.CUSTOMER.HAS_ORDERS);
  }

  const deleted = await repo.delete(id);
  if (!deleted) {
    throw new NotFoundError(MSG.CUSTOMER.NOT_FOUND);
  }

  await publishSingleDomainEventAndPoll(
    c,
    {
      event_type: 'customer_deleted',
      aggregate_type: 'customer',
      aggregate_id: id,
      payload: {
        customer_id: id,
      },
    },
    `customer-delete:${id}`
  );
  // 异步失效缓存
  scheduleCacheInvalidation(c, getManageCustomerCacheUrls(c));
  scheduleAuditEvent(c, {
    domain: 'customers',
    action: 'customer.delete',
    result: 'success',
    severity: 'high',
    targetType: 'customer',
    targetId: id,
    target_label: id,
    summary: `Customer ${id} deleted`,
  });

  return c.json({ success: true, message: MSG.CUSTOMER.DELETE_SUCCESS });
});

/**
 * GET /:id/orders - 获取客户关联的订单
 */
app.get('/:id/orders', async (c) => {
  const { env } = c;
  const id = c.req.param('id');
  const { limit } = parsePagination(c, { limit: 50 });

  const { OrderRepository } = await import('../../../../repositories/OrderRepository.js');
  const repo = new OrderRepository(env.DB);
  const effectiveStoreIds = resolveRequestStoreFilter(c);
  await assertCustomerInRequestScope(c, id);

  const { items } = await repo.listForAdmin({
    customerId: id,
    limit: limit,
    page: 1,
    ...(effectiveStoreIds !== null ? { storeIds: effectiveStoreIds } : {}),
  });

  return c.json({ success: true, data: items });
});

/**
 * GET /:id/stats - 获取客户订单统计 + RFM 分段
 */
app.get('/:id/stats', async (c) => {
  const { env } = c;
  const id = c.req.param('id');

  const repo = new CustomerRepository(env.DB);
  await assertCustomerInRequestScope(c, id);
  const customer = await repo.findById(id);
  if (!customer) throw new NotFoundError(MSG.COMMON.NOT_FOUND);

  const [rfm, favoriteProducts] = await Promise.all([
    repo.getRfmSegment(id),
    repo.getFavoriteProducts(id),
  ]);

  return c.json({
    success: true,
    data: {
      ...rfm,
      favoriteProducts,
    },
  });
});

// ========================================
// 沟通记录 (Communications)
// ========================================

/**
 * GET /:id/communications - 获取客户沟通记录
 */
app.get('/:id/communications', async (c) => {
  const { env } = c;
  const id = c.req.param('id');
  const { page, limit } = parsePagination(c, { limit: 20 });

  const repo = new CustomerRepository(env.DB);
  await assertCustomerInRequestScope(c, id);
  const customer = await repo.findById(id);
  if (!customer) throw new NotFoundError(MSG.COMMON.NOT_FOUND);

  const { results, total } = await repo.getCommunications(id, { page, limit });

  return c.json({
    success: true,
    data: results,
    pagination: { total },
  });
});

/**
 * POST /:id/communications - 添加沟通记录
 */
app.post('/:id/communications', zValidator('json', CreateCommunicationSchema), async (c) => {
  const { env } = c;
  const user = c.get('user');
  const id = c.req.param('id');
  const body = c.req.valid('json');

  const repo = new CustomerRepository(env.DB);
  await assertCustomerInRequestScope(c, id);
  const customer = await repo.findById(id);
  if (!customer) throw new NotFoundError(MSG.COMMON.NOT_FOUND);

  const comm = await repo.addCommunication(id, body.type, body.content, user.name);

  scheduleAuditEvent(c, {
    domain: 'customers',
    action: 'customer.add_communication',
    result: 'success',
    severity: 'normal',
    targetType: 'customer',
    targetId: id,
    summary: `Added ${body.type} communication to customer ${id}`,
    metadata: { type: body.type, content: body.content },
  });

  return c.json({
    success: true,
    message: '沟通记录添加成功',
    data: comm,
  });
});

/**
 * DELETE /:id/communications/:commId - 删除沟通记录
 */
app.delete('/:id/communications/:commId', async (c) => {
  const { env } = c;
  const customerId = c.req.param('id');
  const commId = c.req.param('commId');

  await assertCustomerInRequestScope(c, customerId);
  const repo = new CustomerRepository(env.DB);
  // 带客户范围约束的删除：防止跨客户按 id 误删/越权删除
  const deleted = await repo.deleteCommunicationScoped(customerId, commId);

  if (!deleted) throw new NotFoundError('沟通记录不存在');

  scheduleAuditEvent(c, {
    domain: 'customers',
    action: 'customer.delete_communication',
    result: 'success',
    severity: 'normal',
    targetType: 'customer',
    targetId: c.req.param('id'),
    summary: `Deleted communication ${commId}`,
  });

  return c.json({ success: true, message: '沟通记录已删除' });
});

/**
 * GET /:id/tags - 获取客户标签列表
 */
app.get('/:id/tags', async (c) => {
  const { env } = c;
  const id = c.req.param('id');

  await assertCustomerInRequestScope(c, id);
  const repo = new CustomerRepository(env.DB);
  const tags = await repo.getTags(id);

  return c.json({ success: true, data: tags });
});

/**
 * POST /:id/tags - 添加客户标签
 */
app.post('/:id/tags', zValidator('json', AddTagSchema), async (c) => {
  const { env } = c;
  const id = c.req.param('id');
  const { tag } = c.req.valid('json');

  const repo = new CustomerRepository(env.DB);
  await assertCustomerInRequestScope(c, id);
  const customer = await repo.findById(id);
  if (!customer) throw new NotFoundError(MSG.COMMON.NOT_FOUND);

  const result = await repo.addTag(id, tag.trim());

  scheduleCacheInvalidation(c, getManageCustomerCacheUrls(c));
  scheduleAuditEvent(c, {
    domain: 'customers',
    action: 'customer.add_tag',
    result: 'success',
    severity: 'normal',
    targetType: 'customer',
    targetId: id,
    summary: `Added tag "${tag.trim()}" to customer ${id}`,
  });

  return c.json({
    success: true,
    message: '标签添加成功',
    data: result,
  });
});

/**
 * DELETE /:id/tags/:tagName - 删除客户标签
 */
app.delete('/:id/tags/:tagName', async (c) => {
  const { env } = c;
  const id = c.req.param('id');
  const tagName = decodeURIComponent(c.req.param('tagName'));

  await assertCustomerInRequestScope(c, id);
  const repo = new CustomerRepository(env.DB);
  const deleted = await repo.removeTag(id, tagName);

  if (!deleted) throw new NotFoundError('标签不存在');

  scheduleCacheInvalidation(c, getManageCustomerCacheUrls(c));
  scheduleAuditEvent(c, {
    domain: 'customers',
    action: 'customer.remove_tag',
    result: 'success',
    severity: 'normal',
    targetType: 'customer',
    targetId: id,
    summary: `Removed tag "${tagName}" from customer ${id}`,
  });

  return c.json({ success: true, message: '标签已删除' });
});

export default app;
