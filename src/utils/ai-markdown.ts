/**
 * AI Markdown 渲染工具
 * 包含针对 AI 输出的安全预处理：仅在非代码块/非行内代码/非 URL 的正文中修正紧凑 Markdown，
 * 绝不撕裂词中连字符、订单号（order-abc）、SKU（black-xl）、URL 与代码块内容；
 * 所有外链经 DOMPurify 消毒后统一补齐 `target="_blank" rel="noopener noreferrer"` 防跳离 SPA 与 opener 泄露。
 */
import { marked } from 'marked';
import DOMPurify from 'dompurify';

// 配置 Marked
marked.setOptions({
  breaks: true, // 允许 GitHub 风格的换行
  gfm: true, // 启用 GitHub 风格 Markdown
});

const AI_INTERNAL_TAG =
  /<\/?(tools|call|arg_key|arg_value|function_name|parameters|tool_code|thought|think|reasoning)[^>]*>/gi;

const EXTERNAL_LINK_PATTERN = /^https?:\/\//i;

function hardenExternalLinks(sanitizedHtml: string): string {
  if (!sanitizedHtml || !sanitizedHtml.includes('<a')) return sanitizedHtml;

  if (typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(sanitizedHtml, 'text/html');
      const anchors = doc.body.querySelectorAll('a[href]');
      anchors.forEach((anchor) => {
        const href = (anchor.getAttribute('href') || '').trim();
        if (EXTERNAL_LINK_PATTERN.test(href)) {
          anchor.setAttribute('target', '_blank');
          anchor.setAttribute('rel', 'noopener noreferrer');
        }
      });
      return doc.body.innerHTML;
    } catch {
      // 回退正则处理
    }
  }

  return sanitizedHtml.replace(/<a\b([^>]*\bhref="https?:\/\/[^"]*"[^>]*)>/gi, (full, attrs) => {
    let nextAttrs = String(attrs);
    if (!/\btarget=/i.test(nextAttrs)) {
      nextAttrs += ' target="_blank"';
    }
    if (!/\brel=/i.test(nextAttrs)) {
      nextAttrs += ' rel="noopener noreferrer"';
    }
    return `<a${nextAttrs}>`;
  });
}

/**
 * 仅对普通正文段落（已剔除围栏代码块）做安全预处理：
 * 使用占位符保护行内代码、URL 与 Markdown 链接目标，避免连字符/井号被误伤。
 */
function preprocessProseSegment(segment: string): string {
  const placeholders: string[] = [];
  const stash = (raw: string): string => {
    const id = placeholders.length;
    placeholders.push(raw);
    return `@@MDKEEP${id}@@`;
  };

  // 1. 保护行内代码、HTML 标签、Markdown 链接目标、尖括号链接及裸 URL
  //    注意：裸 URL 排除中文标点/汉字并以 CommonMark <url> 包裹，防止 marked GFM autolink 吞掉后续中文标点
  let text = segment
    .replace(/`[^`\n]+`/g, (match) => stash(match))
    .replace(/<[^>\n]+>/g, (match) => stash(match))
    .replace(/\]\(([^)\s]+)\)/g, (match) => stash(match))
    .replace(/https?:\/\/[^\s<>"'`）)\]\u3000-\u303F\uFF00-\uFFEF\u4E00-\u9FFF]+/gi, (match) => {
      const trailingMatch = match.match(/[.,;:!?]+$/);
      const trailing = trailingMatch ? trailingMatch[0] : '';
      const cleanUrl = trailing ? match.slice(0, -trailing.length) : match;
      return `${stash(`<${cleanUrl}>`)}${trailing}`;
    });

  // 2. 修复加粗/斜体标记多余空白（仅限同行配对，不跨行干扰列表）
  text = text.replace(/\*\*\s*([^\n*][\s\S]*?)\s*\*\*/g, (_: string, p1: string) => `**${p1.trim()}**`);
  text = text.replace(
    /(^|[^*])\*\s*([^\s*\n][^*\n]*?)\s*\*(?!\*)/g,
    (_: string, prefix: string, p1: string) => `${prefix}*${p1.trim()}*`
  );

  // 3. 有序列表前换行（例如 "说明1. 第一项" -> "说明\n\n1. 第一项"，排除数字/小数点紧邻场景）
  text = text.replace(/([^\n\d.])(\d+\.\s)/g, '$1\n\n$2');

  // 4. 安全无序列表预处理
  text = text.replace(/^([ \t]*)-([\u4e00-\u9fa5])/gm, '$1- $2');
  text = text.replace(/([\u4e00-\u9fa5：。；！？）])-(?=[\u4e00-\u9fa5])/g, '$1\n\n- ');
  text = text.replace(/([：。；！？])\s+-\s+(?=\S)/g, '$1\n\n- ');

  // 5. 标题前换行（避免拆碎连续 ###）
  text = text.replace(/([^\n#])(#{1,6}\s)/g, '$1\n\n$2');

  // 6. 表格前空行
  const lines = text.split('\n');
  for (let i = 1; i < lines.length; i += 1) {
    const cur = lines[i].trim();
    const prev = lines[i - 1].trim();
    if (cur.startsWith('|') && prev !== '' && !prev.startsWith('|')) {
      lines[i] = `\n${lines[i]}`;
    }
  }
  text = lines.join('\n');

  // 7. 引用前换行
  text = text.replace(/([^\n>])(>\s)/g, '$1\n\n$2');

  // 8. 中文标点后有序列表补充处理
  text = text.replace(/([：。])(\d+\.\s)/g, '$1\n\n$2');

  // 还原受保护片段
  return text.replace(/@@MDKEEP(\d+)@@/g, (_match, idx) => placeholders[Number(idx)] ?? '');
}

/**
 * 渲染 Markdown 内容为安全的 HTML（所有外链自动附带 target="_blank" rel="noopener noreferrer"）
 */
export function renderMarkdown(content: string): string {
  if (!content) return '';

  let processed = content;

  // === 预处理 0：移除报告标记与内部 AI 标签（兜底） ===
  processed = processed.replace(/\[REPORT_AVAILABLE\]/g, '');
  processed = processed.replace(AI_INTERNAL_TAG, '');

  // === 预处理 1：先将紧贴正文后的围栏代码块开启标记换行 ===
  processed = processed.replace(/([^\n`])(```[a-zA-Z0-9_-]*)/g, '$1\n\n$2');

  // === 预处理 2：按围栏代码块切分，代码块原样保留，仅预处理普通正文 ===
  const segments = processed.split(/(```[\s\S]*?```)/g);
  const rebuilt = segments
    .map((segment) => {
      if (segment.startsWith('```') && segment.endsWith('```')) {
        return segment;
      }
      return preprocessProseSegment(segment);
    })
    .join('');

  const html = marked.parse(rebuilt) as string;
  const clean = DOMPurify.sanitize(html);
  return hardenExternalLinks(clean);
}

/**
 * 修复意外中断、仍未闭合的 Markdown 结构
 */
export function fixIncompleteMarkdown(content: string): string {
  if (!content) return '';
  let fixedContent = content;
  const codeBlockMatch = fixedContent.match(/```/g);
  if (codeBlockMatch && codeBlockMatch.length % 2 !== 0) {
    if (!fixedContent.endsWith('\n')) {
      fixedContent += '\n';
    }
    fixedContent += '```';
  }
  return fixedContent;
}
