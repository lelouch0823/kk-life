/**
 * 应收账款路由 (Receivables Routes)
 * ====================================
 *
 * 提供应收账款汇总和账龄分析
 *
 * @module routes/manage/receivables
 */

import { Hono } from 'hono';
import { requirePermission } from '../../middleware/auth.js';
import { PaymentRepository } from '../../../../repositories/PaymentRepository.js';
import { resolveRequestStoreFilter } from './orders/authz-helpers.js';

const app = new Hono();

/**
 * GET /manage/receivables - 应收账款汇总和账龄分析（按门店作用域隔离）
 */
app.get('/', requirePermission('orders:manage'), async (c) => {
  const { env } = c;
  const storeIds = resolveRequestStoreFilter(c, c.req.query('storeId') || null);
  const paymentRepo = new PaymentRepository(env.DB);
  const scopeOptions = storeIds !== null ? { storeIds } : {};

  const summary = await paymentRepo.getReceivablesSummary(scopeOptions);
  const topDebtors = await paymentRepo.getTopDebtors(10, scopeOptions);

  return c.json({
    success: true,
    data: {
      ...summary,
      topDebtors,
    },
  });
});

export default app;
