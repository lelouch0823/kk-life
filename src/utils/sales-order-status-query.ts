/**
 * 销售订单列表 URL status 查询参数归一化（供 SalesOrderPulseCard 跳转直达与 SalesListView 预选筛选共用）
 *
 * 映射口径（与状态机一致）：
 * - pending → pending（待审核）
 * - in_progress → in_progress（跟进中分组：confirmed + production + shipping，由后端 expandOrderStatusFilter 展开）
 * - arrived → arrived（已到货）
 * - completed → fulfilled（已完成芯片；后端 expandOrderStatusFilter 自动含 delivered 别名）
 */
const PASSTHROUGH_STATUSES = new Set([
  'pending',
  'confirmed',
  'production',
  'shipping',
  'arrived',
  'fulfilled',
  'rejected',
  'void',
]);

export function normalizeSalesOrderStatusQuery(raw: unknown): string {
  const value = Array.isArray(raw) ? raw[0] : raw;
  const normalized = String(value || '')
    .trim()
    .toLowerCase();
  if (!normalized || normalized === 'all') return '';
  if (normalized === 'in_progress') return 'in_progress';
  if (normalized === 'completed' || normalized === 'delivered') return 'fulfilled';
  return PASSTHROUGH_STATUSES.has(normalized) ? normalized : '';
}
