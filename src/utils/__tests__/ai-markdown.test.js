import { describe, expect, it } from 'vitest';
import { fixIncompleteMarkdown, renderMarkdown } from '../ai-markdown.js';

describe('ai markdown utils', () => {
  it('returns an empty string for empty markdown content', () => {
    expect(renderMarkdown('')).toBe('');
    expect(fixIncompleteMarkdown('')).toBe('');
  });

  it('removes internal ai tags and report markers before rendering', () => {
    const html = renderMarkdown(
      '[REPORT_AVAILABLE]<think>secret</think><tools>hidden</tools>保留内容'
    );

    expect(html).not.toContain('REPORT_AVAILABLE');
    expect(html).not.toContain('<think>');
    expect(html).not.toContain('<tools>');
    expect(html).toContain('保留内容');
  });

  it('normalizes inline emphasis markers with stray spaces', () => {
    const html = renderMarkdown(['** 粗体内容 **', '* 斜体内容 *'].join('\n\n'));

    expect(html).toContain('<strong>粗体内容</strong>');
    expect(html).toContain('<em>斜体内容</em>');
  });

  it('adds block separation for lists, headings, tables, code blocks, and quotes', () => {
    const html = renderMarkdown(
      [
        '说明1. 第一项',
        '结论-第二项',
        '正文# 标题',
        '表格说明',
        '| 列名 |',
        '| --- |',
        '| 值 |',
        '代码```js',
        'console.log(1)',
        '```',
        '引用> 一段引用',
      ].join('\n')
    );

    expect(html).toContain('<ol>');
    expect(html).toContain('<ul>');
    expect(html).toContain('<h1');
    expect(html).toContain('<table>');
    expect(html).toContain('<pre><code');
    expect(html).toContain('<blockquote>');
  });

  it('sanitizes unsafe html fragments after markdown rendering', () => {
    const html = renderMarkdown('<img src="x" onerror="alert(1)" /><script>alert(1)</script>');

    expect(html).toContain('<img');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('<script>');
  });

  it('closes unterminated code fences and leaves complete markdown untouched', () => {
    expect(fixIncompleteMarkdown('```js\nconst a = 1;')).toBe('```js\nconst a = 1;\n```');
    expect(fixIncompleteMarkdown('```js\nconst a = 1;\n```')).toBe('```js\nconst a = 1;\n```');
  });

  it('preserves hyphenated order IDs, SKUs, and URLs without splitting into bullet lists', () => {
    const html = renderMarkdown(
      '查看订单 order-abc，编号 ORD-2026-001，官网 https://kk-life.com/api-v1，SKU: black-xl'
    );

    expect(html).not.toContain('<ul>');
    expect(html).toContain('order-abc');
    expect(html).toContain('ORD-2026-001');
    expect(html).toContain('black-xl');
    expect(html).toContain('href="https://kk-life.com/api-v1"');
  });

  it('preserves fenced code blocks, inline code, CLI flags, negative numbers, and horizontal rules', () => {
    const markdown = [
      '运行 `pnpm run build-prod --dry-run` 检查，变动 -5%',
      '',
      '```bash',
      'curl -X POST https://kk-life.com/api-v1 --data order-abc',
      '结论-代码块内不拆列表',
      '```',
      '',
      '---',
      '',
      '-第一条紧凑中文',
      '-第二条紧凑中文',
    ].join('\n');

    const html = renderMarkdown(markdown);

    expect(html).toContain('<code>pnpm run build-prod --dry-run</code>');
    expect(html).toContain('-5%');
    expect(html).toContain('curl -X POST https://kk-life.com/api-v1 --data order-abc');
    expect(html).toContain('结论-代码块内不拆列表');
    expect(html).toContain('<hr>');
    expect(html).toContain('<li>第一条紧凑中文</li>');
    expect(html).toContain('<li>第二条紧凑中文</li>');
  });

  it('adds target="_blank" and rel="noopener noreferrer" to external links while keeping relative links intact', () => {
    const html = renderMarkdown('[外部文档](https://docs.example.com/guide) 与 [站内订单](/admin/orders)');

    expect(html).toContain('href="https://docs.example.com/guide"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('<a href="/admin/orders">站内订单</a>');
  });
});
