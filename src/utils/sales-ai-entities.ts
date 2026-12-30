/**
 * 销售端 AI 回复中的实体跳转标记解析与净化工具
 * 模型约定输出 [[product:<商品ID>|<名称>]] 或 [[order:<订单ID>|<单号>]]：
 * - 渲染 Markdown 前剥离标记，避免原始方括号污染气泡排版；
 * - 另解析为白名单 ID 校验后的跳转胶囊，路由严格限定在 /sales/products/:id 与 /sales/orders/:id。
 */

export interface SalesEntityToken {
  type: 'product' | 'order';
  id: string;
  label: string;
  to: string;
}

const ENTITY_TOKEN_PATTERN = /\[\[(product|order):([^\]|]+)\|([^\]]*)\]\]/g;
const SAFE_ENTITY_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

export function stripSalesEntityTokens(text: unknown): string {
  const source = typeof text === 'string' ? text : '';
  if (!source.includes('[[')) return source;
  return source
    .replace(ENTITY_TOKEN_PATTERN, '')
    .replace(/[ \t]{2,}\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractSalesEntityTokens(text: unknown): SalesEntityToken[] {
  const source = typeof text === 'string' ? text : '';
  if (!source || !source.includes('[[')) return [];
  const out: SalesEntityToken[] = [];
  const seen = new Set<string>();

  ENTITY_TOKEN_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ENTITY_TOKEN_PATTERN.exec(source)) !== null) {
    const type = match[1] === 'order' ? 'order' : 'product';
    const id = String(match[2] || '').trim();
    const label =
      String(match[3] || '')
        .trim()
        .slice(0, 60) || id;
    if (!SAFE_ENTITY_ID_PATTERN.test(id)) continue;
    const dedupeKey = `${type}:${id}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({
      type,
      id,
      label,
      to:
        type === 'order'
          ? `/sales/orders/${encodeURIComponent(id)}`
          : `/sales/products/${encodeURIComponent(id)}`,
    });
    if (out.length >= 8) break;
  }
  return out;
}
