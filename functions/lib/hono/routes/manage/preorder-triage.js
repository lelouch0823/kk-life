/**
 * 预订单视觉归并（阶段二）管理 API
 *
 * 挂载于 `/api/manage/preorder-triage`：
 * - 查询列表：`requireAnyPermission(['orders:read', 'orders:manage', 'products:manage'])` 粗粒度准入 +
 *   handler 内强制成本/采购可见性校验（canViewCost 或 products:manage）与行级门店作用域校验，
 *   保证 store_manager / viewer 等无成本查看权角色拿不到历史底价与供应商，同时允许 buyer 凭 products:manage 正常处理线索。
 * - 三个人工写动作：`requireAnyPermission(['orders:manage', 'products:manage'])` + `assertCanViewVisualTriage`，
 *   统一走 `runIdempotentCommand` + 单批原子 CAS + 审计声明（auditRouteDeclarations）与 `scheduleAuditEvent`。
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { NotFoundError, ForbiddenError, ConflictError } from '../../errors.js';
import { requireAnyPermission, checkPermission } from '../../middleware/auth.js';
import { scheduleAuditEvent } from '../../_shared/audit-helpers.js';
import { declareAuditRoutes } from '../../_shared/audit-route-contract.js';
import { runIdempotentCommand, buildRequestFingerprint } from '../_shared/command-idempotency.js';
import { scheduleOutboxProcessing } from '../_shared/outbox-helpers.js';
import { isPreviousWriteAssertionError } from '../../../../lib/db/errors.js';
import { PreorderVisualTriageService } from '../../../../services/PreorderVisualTriageService.js';
import { normalizeInventoryWriteError } from '../../../../services/_shared/inventory-write-statements.js';
import {
  PreorderTriageListQuerySchema,
  PreorderTriageConfirmSchema,
  PreorderTriageSourcingSchema,
  PreorderTriageRerunSchema,
} from '../../schemas/preorder-triage.js';
import { assertOrderInRequestScope, getRequestDataScope } from './orders/authz-helpers.js';

const app = new Hono();

export const auditRouteDeclarations = declareAuditRoutes([
  {
    method: 'POST',
    path: '/:resultId/confirm',
    domain: 'preorder-triage',
    action: 'order.preorder_triage.link',
    severity: 'high',
    targetType: 'order',
  },
  {
    method: 'POST',
    path: '/:resultId/confirm-sourcing',
    domain: 'preorder-triage',
    action: 'order.preorder_triage.sourcing',
    severity: 'high',
    targetType: 'order',
  },
  {
    method: 'POST',
    path: '/:resultId/rerun',
    domain: 'preorder-triage',
    action: 'order.preorder_triage.rerun',
    severity: 'high',
    targetType: 'order',
  },
]);

async function assertCanViewVisualTriage(c) {
  const scope = getRequestDataScope(c);
  if (scope?.canViewCost) return scope;
  const user = c.get('user');
  const allowed = await checkPermission(c, user, 'products:manage');
  if (!allowed) {
    throw new ForbiddenError('无权查看或操作含成本与供应商信息的预订单视觉预审记录');
  }
  return scope;
}

async function assertResultOrderInScope(c, resultId) {
  const row = await c.env.DB.prepare(
    `SELECT t.order_id, o.store_id
     FROM preorder_visual_triage_results t
     JOIN orders o ON o.id = t.order_id
     WHERE t.id = ?
     LIMIT 1`
  )
    .bind(resultId)
    .first();
  if (!row) throw new NotFoundError('视觉归并预审记录不存在');
  assertOrderInRequestScope(c, { storeId: row.store_id });
  return row;
}

function mapBatchError(error, fallbackMessage) {
  // 库存余额/行预留台账 CHECK 越限及 changes() 断言统一规范化为 409 ConflictError，其余错误保持原语义
  const normalized = normalizeInventoryWriteError(
    error,
    fallbackMessage || '库存预留冲突或预审状态已变化'
  );
  if (normalized !== error) throw normalized;
  if (isPreviousWriteAssertionError(error)) {
    throw new ConflictError(fallbackMessage || '预审记录已被并发修改，请刷新后重试');
  }
  throw error;
}

app.get(
  '/',
  requireAnyPermission(['orders:read', 'orders:manage', 'products:manage']),
  zValidator('query', PreorderTriageListQuerySchema),
  async (c) => {
    const scope = await assertCanViewVisualTriage(c);
    const query = c.req.valid('query');
    const orderId = query.orderId || null;

    let storeIds = null;
    if (orderId) {
      const orderRow = await c.env.DB.prepare(
        'SELECT store_id FROM orders WHERE id = ? AND archived_at IS NULL LIMIT 1'
      )
        .bind(orderId)
        .first();
      if (!orderRow) {
        return c.json({
          success: true,
          data: { items: [], total: 0, page: query.page, limit: query.limit },
        });
      }
      assertOrderInRequestScope(c, { storeId: orderRow.store_id });
    } else if (scope?.mode !== 'global') {
      storeIds = scope?.storeIds || scope?.salesStoreIds || [];
    }

    const service = new PreorderVisualTriageService(c.env.DB);
    const result = await service.listQueue({
      orderId,
      status: query.status || null,
      page: query.page,
      limit: query.limit,
      storeIds,
    });

    return c.json({
      success: true,
      data: {
        items: result.items,
        total: result.total,
        page: result.page,
        limit: result.limit,
      },
    });
  }
);

app.post(
  '/:resultId/confirm',
  requireAnyPermission(['orders:manage', 'products:manage']),
  zValidator('json', PreorderTriageConfirmSchema),
  async (c) => {
    await assertCanViewVisualTriage(c);
    const resultId = c.req.param('resultId');
    const body = c.req.valid('json');
    const user = c.get('user');
    const orderScope = await assertResultOrderInScope(c, resultId);
    const service = new PreorderVisualTriageService(c.env.DB);
    let prepared = null;

    return runIdempotentCommand(c, {
      commandType: 'preorder_triage_confirm_link',
      requestFingerprint: buildRequestFingerprint({ resultId, body }),
      mismatchMessage: '同一个幂等键不能提交不同的预审关联请求',
      inFlightMessage: '该预审关联请求正在处理中，请勿重复提交',
      requireIdempotencyKey: false,
      deleteReservationOnFailure: true,
      prepareAtomicBatch: async ({ reservation }) => {
        prepared = await service.prepareConfirmLink({
          resultId,
          productId: body.productId || null,
          variantId: body.variantId,
          note: body.note || '',
          actorId: user?.id || null,
          actorName: user?.name || user?.username || 'Admin',
          commandId: reservation.record?.command_id || null,
          correlationId: c.get('traceId') || reservation.record?.command_id || null,
        });
        return {
          statements: prepared.statements,
          responseBody: prepared.responseBody,
        };
      },
      mapDomainError: (error) => {
        mapBatchError(error, prepared?.conflictMessage || '订单行已被并发绑定或预审状态已变化');
      },
      onSuccess: async (responseBody, { isResume } = {}) => {
        const data = responseBody?.data || {};
        const orderId = data.orderId || orderScope.order_id;
        if (data.alreadyLinked) return;

        if (!isResume && Array.isArray(prepared?.affectedVariantIds) && prepared.affectedVariantIds.length > 0) {
          try {
            await service.demandService.refreshProjectionsByVariantIds(prepared.affectedVariantIds);
          } catch (projErr) {
            console.error(
              '[preorder-triage] refreshProjectionsByVariantIds after link failed:',
              projErr?.message || projErr
            );
          }
        }
        scheduleOutboxProcessing(c, `preorder-triage-link:${orderId}`);
        scheduleAuditEvent(c, {
          domain: 'preorder-triage',
          action: 'order.preorder_triage.link',
          result: 'success',
          severity: 'high',
          targetType: 'order',
          targetId: orderId,
          summary: `Confirmed preorder visual triage link to variant ${body.variantId}`,
          metadata: {
            resultId,
            orderId,
            productId: data.resolvedProductId || body.productId || null,
            variantId: body.variantId,
            note: body.note || '',
          },
        });
      },
    });
  }
);

app.post(
  '/:resultId/confirm-sourcing',
  requireAnyPermission(['orders:manage', 'products:manage']),
  zValidator('json', PreorderTriageSourcingSchema),
  async (c) => {
    await assertCanViewVisualTriage(c);
    const resultId = c.req.param('resultId');
    const body = c.req.valid('json');
    const user = c.get('user');
    const orderScope = await assertResultOrderInScope(c, resultId);
    const service = new PreorderVisualTriageService(c.env.DB);
    let prepared = null;

    return runIdempotentCommand(c, {
      commandType: 'preorder_triage_confirm_sourcing',
      requestFingerprint: buildRequestFingerprint({ resultId, body }),
      mismatchMessage: '同一个幂等键不能提交不同的寻源确认请求',
      inFlightMessage: '该寻源确认请求正在处理中，请勿重复提交',
      requireIdempotencyKey: false,
      deleteReservationOnFailure: true,
      prepareAtomicBatch: async ({ reservation }) => {
        prepared = await service.prepareConfirmSourcing({
          resultId,
          note: body.note || '',
          actorId: user?.id || null,
          actorName: user?.name || user?.username || 'Admin',
          commandId: reservation.record?.command_id || null,
          correlationId: c.get('traceId') || reservation.record?.command_id || null,
        });
        return {
          statements: prepared.statements,
          responseBody: prepared.responseBody,
        };
      },
      mapDomainError: (error) => {
        mapBatchError(error, prepared?.conflictMessage || '预审记录状态已变化');
      },
      onSuccess: async (responseBody) => {
        // 幂等短路（已是 sourcing_confirmed，prepare 未生成写入语句）时不重复发 Outbox 与重复写审计
        if (!prepared?.statements?.length) return;
        const data = responseBody?.data || {};
        const orderId = data.orderId || orderScope.order_id;
        scheduleOutboxProcessing(c, `preorder-triage-sourcing:${orderId}`);
        scheduleAuditEvent(c, {
          domain: 'preorder-triage',
          action: 'order.preorder_triage.sourcing',
          result: 'success',
          severity: 'high',
          targetType: 'order',
          targetId: orderId,
          summary: `Confirmed preorder visual triage sourcing for line result ${resultId}`,
          metadata: {
            resultId,
            orderId,
            note: body.note || '',
          },
        });
      },
    });
  }
);

app.post(
  '/:resultId/rerun',
  requireAnyPermission(['orders:manage', 'products:manage']),
  zValidator('json', PreorderTriageRerunSchema),
  async (c) => {
    await assertCanViewVisualTriage(c);
    const resultId = c.req.param('resultId');
    const body = c.req.valid('json');
    const user = c.get('user');
    const orderScope = await assertResultOrderInScope(c, resultId);
    const service = new PreorderVisualTriageService(c.env.DB);
    let prepared = null;

    return runIdempotentCommand(c, {
      commandType: 'preorder_triage_rerun',
      requestFingerprint: buildRequestFingerprint({ resultId, body }),
      mismatchMessage: '同一个幂等键不能提交不同的重跑请求',
      inFlightMessage: '该重跑请求正在处理中，请勿重复提交',
      requireIdempotencyKey: false,
      deleteReservationOnFailure: true,
      prepareAtomicBatch: async ({ reservation }) => {
        prepared = await service.prepareRerun({
          resultId,
          note: body.note || '',
          actorId: user?.id || null,
          actorName: user?.name || user?.username || 'Admin',
          commandId: reservation.record?.command_id || null,
          correlationId: c.get('traceId') || reservation.record?.command_id || null,
        });
        return {
          statements: prepared.statements,
          responseBody: prepared.responseBody,
        };
      },
      mapDomainError: (error) => {
        mapBatchError(error, prepared?.conflictMessage || '预审记录状态已变化');
      },
      onSuccess: async (responseBody) => {
        const data = responseBody?.data || {};
        const orderId = data.orderId || orderScope.order_id;
        scheduleOutboxProcessing(c, `preorder-triage-rerun:${resultId}`);
        scheduleAuditEvent(c, {
          domain: 'preorder-triage',
          action: 'order.preorder_triage.rerun',
          result: 'success',
          severity: 'high',
          targetType: 'order',
          targetId: orderId,
          summary: `Triggered manual rerun for preorder visual triage ${resultId}`,
          metadata: {
            resultId,
            orderId,
            note: body.note || '',
          },
        });
      },
    });
  }
);

export default app;
