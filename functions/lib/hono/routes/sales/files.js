import { Hono } from 'hono';
import { MSG, generateId, getFileUrl, timestampToIso } from '../../../../_shared/utils.js';
import { BadRequestError, ConflictError } from '../../errors.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { publishSingleDomainEventAndPoll } from '../../_shared/domain-outbox.js';
import {
  buildBooleanAssertionStatement,
  buildPreviousWriteAssertionStatement,
} from '../../../../lib/db/assertions.js';
import { executeAtomicBatch } from '../../../../lib/db/batch.js';
import { isPreviousWriteAssertionError } from '../../../../lib/db/errors.js';
import { OrderTimelineRepository } from '../../../../repositories/OrderTimelineRepository.js';
import { buildSalesAuditActor } from './_shared/audit-actor.js';

const MAX_ORDER_FILES = 50;
const SALES_UPLOAD_ALLOWED_STATUSES_SQL = "('pending', 'rejected', 'void')";

const app = new Hono();
export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/upload',
    domain: 'sales-files',
    action: 'sales.file.upload',
    severity: 'normal',
    targetType: 'file',
    runtimeAssertionLevel: 'runtime',
  },
]);

/**
 * POST /upload - 上传文件
 */
app.post('/upload', async (c) => {
  const salesperson = c.get('salesperson');
  const { env } = c;
  let formData;
  try {
    formData = await c.req.formData();
  } catch {
    throw new BadRequestError(MSG.COMMON?.UPLOAD_NO_FILE || '请使用 multipart/form-data 上传文件');
  }
  const file = formData.get('file');
  if (!file || !(file instanceof File)) {
    throw new BadRequestError(MSG.COMMON?.UPLOAD_NO_FILE || 'No file uploaded');
  }
  const rawOrderId = c.req.query('orderId');
  const orderId = typeof rawOrderId === 'string' ? rawOrderId.trim() : '';
  const contentHash = c.req.query('contentHash');
  const originalHash = c.req.query('originalHash'); // 原始文件 hash (用于跨设备秒传)

  let folderId = 'root';
  if (orderId) {
    // ORD-08：校验订单归属、未归档且处于销售端允许编辑状态（保留 `SELECT order_no FROM orders` 子串兼容审计对齐测试）
    const order = await env.DB.prepare(
      `SELECT order_no FROM orders
       WHERE id = ? AND salesperson_id = ? AND archived_at IS NULL
         AND status IN ${SALES_UPLOAD_ALLOWED_STATUSES_SQL}`
    )
      .bind(orderId, salesperson.id)
      .first();
    if (order?.order_no) {
      // 在写入 R2 / files 表前前置校验附件数量上限，防止超限请求产生孤儿文件对象
      const preCountRow = await env.DB.prepare(
        'SELECT COUNT(*) AS file_count FROM order_files WHERE order_id = ?'
      )
        .bind(orderId)
        .first();
      if (Number(preCountRow?.file_count || 0) >= MAX_ORDER_FILES) {
        throw new BadRequestError(`单个订单最多上传 ${MAX_ORDER_FILES} 个附件`);
      }
      const { ensureOrderFolder } = await import('../../../../api/utils/folder-utils.js');
      folderId = await ensureOrderFolder(env, order.order_no);
    } else {
      const existingOrder = await env.DB.prepare(
        'SELECT status, archived_at FROM orders WHERE id = ? AND salesperson_id = ? LIMIT 1'
      )
        .bind(orderId, salesperson.id)
        .first();
      if (existingOrder && !existingOrder.archived_at) {
        throw new BadRequestError('当前订单状态不允许上传附件');
      }
      return c.json({ success: false, error: MSG.AUTH.FORBIDDEN }, 403);
    }
  }

  const { storeFile } = await import('../../../../api/utils/file-utils.js');
  let result;
  try {
    result = await storeFile(env, file, {
      contentHash,
      originalHash, // 传递给存储逻辑
      folderId,
      createdBy: salesperson.id,
    });
  } catch (error) {
    const message = String(error?.message || error || '');
    const clientMessages = new Set(
      [
        'Invalid contentHash',
        'Invalid originalHash',
        'contentHash does not match file content',
        MSG.FILE?.SELECT_FILE,
        MSG.FILE?.DANGEROUS_TYPE,
        MSG.FILE?.INVALID_TYPE,
        MSG.FILE?.SIZE_LIMIT,
      ].filter(Boolean)
    );
    if (clientMessages.has(message)) {
      throw new BadRequestError(message);
    }
    throw error;
  }

  if (orderId && result?.id) {
    const timestamp = Date.now();
    const orderFileStats = await env.DB.prepare(
      'SELECT MAX(sort_order) AS max_order, COUNT(*) AS file_count FROM order_files WHERE order_id = ?'
    )
      .bind(orderId)
      .first();
    if (Number(orderFileStats?.file_count || 0) >= MAX_ORDER_FILES) {
      throw new BadRequestError(`单个订单最多上传 ${MAX_ORDER_FILES} 个附件`);
    }
    const nextOrder = (orderFileStats?.max_order ?? -1) + 1;
    const timelineRepo = new OrderTimelineRepository(env.DB);
    const timelineStmt = timelineRepo.createInsertStatement(orderId, {
      actionType: 'field_updated',
      fieldName: 'files',
      actorType: 'salesperson',
      actorId: salesperson.id,
      actorName: salesperson.name || '',
      newValue: result.name || file?.name || result.id,
      reason: '销售端上传订单附件',
    });

    try {
      await executeAtomicBatch(env.DB, [
        env.DB.prepare(
          `UPDATE orders
           SET updated_at = ?
           WHERE id = ? AND salesperson_id = ? AND archived_at IS NULL
             AND status IN ${SALES_UPLOAD_ALLOWED_STATUSES_SQL}`
        ).bind(timestamp, orderId, salesperson.id),
        buildPreviousWriteAssertionStatement(env.DB),
        buildBooleanAssertionStatement(
          env.DB,
          '(SELECT COUNT(*) FROM order_files WHERE order_id = ?) < ?',
          [orderId, MAX_ORDER_FILES]
        ),
        env.DB.prepare(
          `INSERT OR IGNORE INTO order_files (id, order_id, file_id, section, sort_order, added_at)
           VALUES (?, ?, ?, 'product', ?, ?)`
        ).bind(generateId(), orderId, result.id, nextOrder, timestamp),
        ...(timelineStmt ? [timelineStmt] : []),
      ]);
    } catch (error) {
      if (isPreviousWriteAssertionError(error)) {
        const latestCount = await env.DB.prepare(
          'SELECT COUNT(*) AS file_count FROM order_files WHERE order_id = ?'
        )
          .bind(orderId)
          .first();
        if (Number(latestCount?.file_count || 0) >= MAX_ORDER_FILES) {
          throw new BadRequestError(`单个订单最多上传 ${MAX_ORDER_FILES} 个附件`);
        }
        throw new ConflictError('订单状态已变更或已归档，无法关联附件');
      }
      throw error;
    }
  }
  scheduleAuditEvent(c, {
    domain: 'sales-files',
    action: 'sales.file.upload',
    result: 'success',
    severity: 'normal',
    targetType: 'file',
    targetId: result?.id || null,
    target_label: file?.name || result?.name || null,
    summary: `${salesperson.name} uploaded ${file?.name || 'a file'}`,
    metadata: { orderId: orderId || null, instantUpload: Boolean(result?.instantUpload) },
    ...buildSalesAuditActor(c, salesperson),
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
          folder_id: result.folderId ?? null,
          filename: result.name || file?.name || '',
          size: result.size ?? file?.size ?? 0,
          type: result.type || file?.type || 'application/octet-stream',
          uploadTime: timestampToIso(Date.now()),
          url: getFileUrl(result.storageKey || result.storage_key || ''),
          uploader: salesperson.name || salesperson.id,
        },
        // ORD-08：严格脱敏，仅发布最小安全身份字段，杜绝 phone / sessionId / token_version 写入 outbox
        user: {
          id: salesperson.id,
          name: salesperson.name || '',
        },
      },
    },
    `file-uploaded:${result.id}`
  );

  return c.json({
    success: true,
    data: result,
    message: result.instantUpload ? MSG.FILE.INSTANT_UPLOAD : MSG.FILE.UPLOAD_SUCCESS,
  });
});

export default app;
