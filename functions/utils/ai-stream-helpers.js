/**
 * AI Stream Helpers（向后兼容薄门面）
 *
 * `ContentGate` 已下沉至 `functions/ai/content-gate.js` 作为单一真源，
 * 消除 `functions/ai/` 对 `functions/utils/` 的反向依赖。
 * `extractToolCallsFromText` 仅作纯文本离线解析兼容保留，流引擎不再将其升级为可执行工具调用。
 */
import { ContentGate, DEFAULT_DANGER_TAGS, DEFAULT_TOOL_NAMES } from '../ai/content-gate.js';

export { ContentGate, DEFAULT_DANGER_TAGS, DEFAULT_TOOL_NAMES };

/**
 * 从文本内容中提取工具调用（已废弃：禁止用于生产工具自动执行，仅保留纯解析兼容出口）
 *
 * @param {string} content
 * @returns {{ cleanText: string, toolCalls: Array<{name: string, arguments: string, id: string}> }}
 */
export function extractToolCallsFromText(content) {
  const source = String(content || '');
  const toolCalls = [];
  let cleanText = source;

  const toolsStartIndex = source.indexOf('<tools');
  if (toolsStartIndex !== -1) {
    const toolsSection = source.slice(toolsStartIndex);
    const jsonMatches = toolsSection.matchAll(
      /\{"name":\s*"([^"]+)",\s*"arguments":\s*(\{[^}]*\})\}/g
    );
    let index = 0;
    for (const match of jsonMatches) {
      toolCalls.push({
        id: `textcall_json_${index++}_${Date.now()}`,
        name: match[1],
        arguments: match[2],
      });
    }
    if (toolCalls.length > 0) {
      cleanText = source.slice(0, toolsStartIndex).trim();
      return { cleanText, toolCalls };
    }
  }

  if (source.includes('</arg_key>') || source.includes('</arg_value>')) {
    for (const toolName of DEFAULT_TOOL_NAMES) {
      if (source.includes(toolName)) {
        const args = {};
        const kvMatches = source.matchAll(
          /<arg_key>([^<]+)<\/arg_key>\s*<arg_value>([^<]+)<\/arg_value>/g
        );
        let hasArgs = false;
        for (const match of kvMatches) {
          args[match[1].trim()] = match[2].trim();
          hasArgs = true;
        }

        if (hasArgs || source.indexOf(toolName) !== -1) {
          toolCalls.push({
            id: `textcall_xml_0_${Date.now()}`,
            name: toolName,
            arguments: JSON.stringify(args),
          });
          const firstToolIndex = source.indexOf(toolName);
          cleanText = source.slice(0, firstToolIndex).trim();
          return { cleanText, toolCalls };
        }
      }
    }
  }

  return { cleanText, toolCalls };
}
