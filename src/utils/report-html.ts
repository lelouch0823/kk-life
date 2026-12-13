/**
 * AI 报告 HTML 消毒工具
 * 报告是服务端/AI 生成的完整 HTML 文档，经 blob: URL 打开时会继承应用 origin，
 * 未经消毒的注入脚本可以应用身份执行（读 localStorage、发已认证请求），必须先过滤。
 */
import DOMPurify from 'dompurify';

// 纵深防御：注入 CSP meta，即使有漏网内容也无法执行脚本、发起外联请求或提交外链表单
// 注意：按 CSP 规范 form-action 不回退 default-src，必须显式声明 form-action 'none'
const CSP_META_TAG =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data: https:; form-action \'none\'">';

// 报告仅用于展示：脚本/内嵌对象/外部引用/表单/meta(防 http-equiv=refresh 重定向)/svg/math 等高危标签一律剥除
const FORBID_TAGS = [
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'base',
  'link',
  'form',
  'meta',
  'svg',
  'math',
];

/**
 * 消毒完整 HTML 报告文档并注入 CSP meta
 * 保留 html/head/body/style 结构，剥除 script、form、meta refresh、svg、math、on* 事件属性、javascript: URL 等
 */
export function sanitizeReportHtml(html: string): string {
  if (!html || typeof html !== 'string') return '';

  const clean = DOMPurify.sanitize(html, {
    WHOLE_DOCUMENT: true,
    FORBID_TAGS,
  });

  // CSP meta 与 charset 仅由本模块在消毒结果之后安全注入，绝不信任上游任何 <meta>
  if (/<head[^>]*>/i.test(clean)) {
    return clean.replace(/<head[^>]*>/i, (match: string) => `${match}${CSP_META_TAG}`);
  }
  // 兜底：无 head 结构的片段则前置注入
  return `${CSP_META_TAG}${clean}`;
}
