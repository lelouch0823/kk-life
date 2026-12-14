import { Hono } from 'hono';
import listRoutes from './list.js';
import createRoutes from './create.js';
import lineRoutes from './lines.js';
import detailRoutes from './detail/index.js';
import paymentRoutes from './payments.js';
import { requirePermission } from '../../../middleware/auth.js';

const app = new Hono();
const ORDER_READ_METHODS = new Set(['GET', 'HEAD']);
const requireOrdersRead = requirePermission('orders:read');
const requireOrdersManage = requirePermission('orders:manage');

// 读写分离：GET 查询类（列表/统计/详情/物流/收款记录）仅需 orders:read；批量导出（/export）与全部写操作仍需 orders:manage
app.use('*', async (c, next) => {
  const method = String(c.req.method || 'GET').toUpperCase();
  const path = c.req.path || '';
  const isExport = path === '/api/manage/orders/export' || path.endsWith('/export');
  const guard = ORDER_READ_METHODS.has(method) && !isExport ? requireOrdersRead : requireOrdersManage;
  return guard(c, next);
});

// Mount sub-routes
// Order matters: specific routes first, parameterized routes last

// List, Stats, Export
app.route('/', listRoutes);

// Create, Batch
app.route('/', createRoutes);

// Line commands (/:id/lines/...)
app.route('/', lineRoutes);

// Payment records (/:id/payments/...)
app.route('/', paymentRoutes);

// Detailed operations (/:id...)
app.route('/', detailRoutes);

export default app;
