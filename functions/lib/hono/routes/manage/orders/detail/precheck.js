/**
 * 管理端订单审核复核接口：GET /api/manage/orders/:id/precheck
 *
 * - 路由访问经 manage/orders/index.js 统一要求 orders:read（GET）；
 * - 行级门店作用域经 assertOrderInRequestScope 校验；
 * - 阶段一规则复核（跨店现货可见性裁剪 + MOQ/步长/箱规 + 交期红线）对全部有订单读权限角色可见；
 * - 阶段二视觉归并结果（含历史底价与供应商）仅向具备成本查看能力（canViewCost）或 products:manage 权限的角色下发。
 */

import { Hono } from 'hono';
import { MSG } from '../../../../../../_shared/utils.js';
import { NotFoundError } from '../../../../errors.js';
import { checkPermission } from '../../../../middleware/auth.js';
import { PreorderRuleCheckService } from '../../../../../../services/PreorderRuleCheckService.js';
import { PreorderVisualTriageService } from '../../../../../../services/PreorderVisualTriageService.js';
import { assertOrderInRequestScope, getRequestDataScope } from '../authz-helpers.js';

const app = new Hono();

export async function evaluateOrderPrecheckAccess(c) {
  const scope = getRequestDataScope(c);
  const user = c.get('user');
  const canViewCost = Boolean(scope?.canViewCost);
  const hasProductsManage = canViewCost ? true : await checkPermission(c, user, 'products:manage');
  const canViewTriage = canViewCost || hasProductsManage;
  const canManageTriage = canViewTriage
    ? Boolean(
        (await checkPermission(c, user, 'orders:manage')) ||
          (await checkPermission(c, user, 'products:manage'))
      )
    : false;
  return { scope, canViewTriage, canManageTriage };
}

app.get('/:id/precheck', async (c) => {
  const { env } = c;
  const id = c.req.param('id');

  const headerRow = await env.DB.prepare(
    `SELECT id, order_no, salesperson_id, store_id, status, archived_at, deadline_date, current_data
     FROM orders
     WHERE id = ? AND archived_at IS NULL
     LIMIT 1`
  )
    .bind(id)
    .first();

  if (!headerRow) {
    throw new NotFoundError(MSG.ORDER.NOT_FOUND);
  }
  assertOrderInRequestScope(c, { storeId: headerRow.store_id });

  const { results: lineRows = [] } = await env.DB.prepare(
    `SELECT id, product_id, variant_id, snapshot_name, snapshot_sku, snapshot_specs,
            snapshot_image, ordered_qty, cancelled_qty, display_status
     FROM order_lines
     WHERE order_id = ?
     ORDER BY created_at ASC, id ASC
     LIMIT 100`
  )
    .bind(id)
    .all();

  const { scope, canViewTriage, canManageTriage } = await evaluateOrderPrecheckAccess(c);
  const viewerStoreIds =
    scope?.mode === 'global'
      ? []
      : scope?.storeIds || scope?.salesStoreIds || [];

  const ruleCheckService = new PreorderRuleCheckService(env.DB);
  const ruleResult = await ruleCheckService.evaluatePersistedOrder({
    order: headerRow,
    lines: lineRows || [],
    scope,
    viewerStoreIds,
  });

  let visualTriage = null;
  let visualTriageSummary = null;
  if (canViewTriage) {
    const triageService = new PreorderVisualTriageService(env.DB);
    visualTriage = await triageService.listByOrderId(id);
    // 统计当前仍无标且带有效 R2 图片的订单行中，尚未拥有任何预审卡片的行数（透明提示单次预算裁剪）；
    // sourcing_confirmed 等已存在预审卡的行不算被预算裁剪（linked 行有 variant_id 上方已跳过）
    const activeTriageLineIds = new Set(
      (Array.isArray(visualTriage) ? visualTriage : [])
        .map((item) => item.orderLineId)
        .filter(Boolean)
    );
    let untrackedUnboundImageLines = 0;
    for (const line of lineRows || []) {
      if (line.variant_id) continue;
      if (line.display_status === 'cancelled' || Number(line.cancelled_qty || 0) > 0) continue;
      const img = String(line.snapshot_image || '').trim();
      if (!img || /^https?:\/\//i.test(img)) continue;
      if (!activeTriageLineIds.has(line.id)) untrackedUnboundImageLines += 1;
    }
    visualTriageSummary = {
      untrackedUnboundImageLines,
      capped: untrackedUnboundImageLines > 0,
    };
  }

  return c.json({
    success: true,
    data: {
      ...ruleResult,
      visualTriage,
      visualTriageSummary,
      visualTriageVisible: canViewTriage,
      permissions: {
        canViewTriage,
        canManageTriage,
      },
    },
  });
});

export default app;
