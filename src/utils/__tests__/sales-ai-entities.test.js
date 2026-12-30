import { describe, expect, it } from 'vitest';
import { extractSalesEntityTokens, stripSalesEntityTokens } from '../sales-ai-entities';

describe('sales-ai-entities 实体标记工具', () => {
  it('stripSalesEntityTokens 去除商品/订单标记并保留正文 Markdown', () => {
    const text =
      '为你找到这款大衣：\n\n[[product:9f2c-1|黑色羊绒大衣]]\n\n价格 ¥2999，对应订单 [[order:ord-9|ORD-001]] 已到货。';
    const cleaned = stripSalesEntityTokens(text);
    expect(cleaned).not.toContain('[[');
    expect(cleaned).not.toContain(']]');
    expect(cleaned).toContain('为你找到这款大衣');
    expect(cleaned).toContain('价格 ¥2999');
    expect(cleaned).toContain('已到货');
  });

  it('extractSalesEntityTokens 生成安全路由并去重', () => {
    const text =
      '[[product:prod-1|黑色大衣]] 和 [[order:ord-1|ORD-1]]，再引用一次 [[product:prod-1|别名]]';
    const tokens = extractSalesEntityTokens(text);
    expect(tokens).toEqual([
      { type: 'product', id: 'prod-1', label: '黑色大衣', to: '/sales/products/prod-1' },
      { type: 'order', id: 'ord-1', label: 'ORD-1', to: '/sales/orders/ord-1' },
    ]);
  });

  it('拒绝含路径穿越/特殊字符的恶意 ID，防开放跳转或路由注入', () => {
    const malicious = [
      '[[product:../admin/users|提权链接]]',
      '[[order:../../login?next=https://evil.com|钓鱼]]',
      '[[product:abc/onerror=alert(1)|XSS]]',
    ].join(' ');
    expect(extractSalesEntityTokens(malicious)).toEqual([]);
  });
});
