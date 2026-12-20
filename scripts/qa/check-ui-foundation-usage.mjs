import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const normalizePath = (filePath) => filePath.replace(/\\/g, '/');

// 基础 UI 原语与设计系统壳层自身负责封装底层 HTML 控件，仅对原语/浮层封装规则默认豁免
const SHARED_EXEMPT_PREFIXES = ['src/components/ui/', 'src/design-system/'];

const HTML_VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/**
 * 存量原语收敛计数棘轮（只允许下降至 0，严禁在任何文件新增违规）：
 * - 原 13 处整文件白名单中已有 3 处（SpaceAnalytics / UploadProcessingIndicator / NotificationSettings）归零并彻底移除豁免；
 * - 其余 10 处按精确文件+规则上限锁定，新增哪怕 1 处即阻断。
 */
export const foundationRules = [
  {
    id: 'no-raw-svg-in-remediated-web-files',
    patterns: [/<svg\b/g],
    exemptSharedPrimitives: true,
    maxAllowedByFile: {},
  },
  {
    id: 'no-raw-buttons-in-remediated-web-files',
    patterns: [/<button\b/g],
    exemptSharedPrimitives: true,
    maxAllowedByFile: {
      'src/components/common/uploader/UploadButton.vue': 1,
      'src/views/FileManager/FileCards.vue': 1,
    },
  },
  {
    id: 'no-raw-form-controls-in-remediated-web-files',
    patterns: [/<input\b/g, /<textarea\b/g, /<select\b/g],
    exemptSharedPrimitives: true,
    // 仅允许既有隐藏 file input 上传触发器及少量待迁存量上限，严禁新增
    maxAllowedByFile: {
      'src/components/SpaceProductEditor.vue': 1,
      'src/components/common/AIChatWidget.vue': 1,
      'src/components/common/uploader/UploadButton.vue': 1,
      'src/components/common/uploader/UploadPreviewItem.vue': 1,
      'src/components/customer/CustomerImportModal.vue': 1,
      'src/components/product/import/ImportImageMatchStep.vue': 1,
      'src/components/product/import/ImportUploadStep.vue': 1,
      'src/views/FileManager/FileManagerToolbar.vue': 2,
    },
  },
];

// 经核准的非弹窗类全局固定 chrome/banner 精确计数棘轮（每文件仅允许 1 处，且严禁裸数字 z-50 / z-[100]）
export const FIXED_OVERLAY_RATCHET_BY_FILE = {
  'src/components/PwaInstallPrompt.vue': 1,
  'src/components/ReloadPrompt.vue': 1,
  'src/components/sales/SalesFlyToBagOverlay.vue': 1,
  'src/components/space/SpaceProductDetail.vue': 1,
  'src/views/sales/SalesProductDetailView.vue': 1,
};

export const stripCommentsPreserveLines = (source) => {
  let out = '';
  let i = 0;
  let quote = null;
  let escaped = false;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (quote) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      const stop = end === -1 ? source.length : end + 3;
      out += source.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
      continue;
    }

    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
      continue;
    }

    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i + 2);
      const stop = end === -1 ? source.length : end;
      out += ' '.repeat(stop - i);
      i = stop;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
};

const stripJsSingleLineComments = (expr) =>
  expr.replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length));

const getLineNumber = (source, index) => source.slice(0, index).split(/\r?\n/).length;

const listVueFilesRecursively = (rootDir, relativeDir = 'src') => {
  const absoluteDir = path.resolve(rootDir, relativeDir);
  if (!existsSync(absoluteDir)) {
    return [];
  }

  const results = [];
  const stack = [absoluteDir];

  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__tests__' || entry.name === '__mocks__') {
          continue;
        }
        stack.push(fullPath);
        continue;
      }

      if (entry.isFile() && entry.name.endsWith('.vue')) {
        results.push(normalizePath(path.relative(rootDir, fullPath)));
      }
    }
  }

  return results.sort();
};

const isSharedPrimitiveFile = (relativeFile) =>
  SHARED_EXEMPT_PREFIXES.some((prefix) => relativeFile.startsWith(prefix));

const extractTemplateBlock = (source) => {
  const match = source.match(/<template\b[^>]*>([\s\S]*)<\/template>/);
  if (!match || match.index === undefined) return null;
  const openTagEnd = source.indexOf('>', match.index);
  return {
    full: match[0],
    inner: match[1],
    startOffset: match.index,
    innerStartOffset: openTagEnd + 1,
  };
};

const extractScriptBlocks = (source) => {
  const blocks = [];
  const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/g;
  for (const match of source.matchAll(scriptRe)) {
    const openEnd = match[0].indexOf('>');
    blocks.push({
      content: match[1] || '',
      offset: (match.index ?? 0) + openEnd + 1,
    });
  }
  return blocks;
};

/**
 * 扫描带精确计数棘轮的基础原语规则（raw <svg>/<button>/<input>/<textarea>/<select>）。
 */
export const scanRatchetRule = (rootDir, vueFiles, rule) => {
  const violations = [];
  const maxAllowedByFile = rule.maxAllowedByFile || {};

  for (const relativeFile of vueFiles) {
    if (rule.exemptSharedPrimitives && isSharedPrimitiveFile(relativeFile)) {
      continue;
    }

    const raw = readFileSync(path.resolve(rootDir, relativeFile), 'utf8');
    const cleaned = stripCommentsPreserveLines(raw);
    const matches = [];

    for (const pattern of rule.patterns) {
      const regex = new RegExp(pattern.source, pattern.flags);
      let match = regex.exec(cleaned);
      while (match) {
        matches.push({
          line: getLineNumber(cleaned, match.index),
          match: match[0],
          index: match.index,
        });
        match = regex.exec(cleaned);
      }
    }

    matches.sort((a, b) => a.index - b.index);
    const maxAllowed = Object.prototype.hasOwnProperty.call(maxAllowedByFile, relativeFile)
      ? maxAllowedByFile[relativeFile]
      : 0;

    if (matches.length <= maxAllowed) {
      continue;
    }

    const offending = maxAllowed > 0 ? matches.slice(maxAllowed) : matches;
    for (const item of offending) {
      const suffix =
        maxAllowed > 0 ? ` (count ${matches.length} exceeds ratchet max ${maxAllowed})` : '';
      violations.push({
        ruleId: rule.id,
        file: relativeFile,
        line: item.line,
        match: `${item.match}${suffix}`,
      });
    }
  }

  return violations;
};

/**
 * 规则 ①：禁止未豁免的裸 fixed z-* 浮层（且在任何文件均禁止 fixed + 硬编码数字 z-50 / z-[100]）。
 */
export const scanRawFixedOverlays = (rootDir, vueFiles, ratchetByFile = FIXED_OVERLAY_RATCHET_BY_FILE) => {
  const violations = [];
  const fixedClassRe = /(?:^|[\s"'`])(?:(?:sm|md|lg|xl|2xl):)?fixed(?=$|[\s"'`])/;
  const anyZClassRe = /(?:^|[\s"'`])(?:(?:sm|md|lg|xl|2xl):)?z-(?:\d+|\[[^\]]+\]|\(--[^)]+\))/;
  const hardcodedHighZRe =
    /(?:^|[\s"'`])(?:(?:sm|md|lg|xl|2xl):)?z-(?:[5-9]\d|\d{3,}|\[\s*\d+\s*\])(?=$|[\s"'`])/;

  for (const relativeFile of vueFiles) {
    if (isSharedPrimitiveFile(relativeFile)) {
      continue;
    }

    const raw = readFileSync(path.resolve(rootDir, relativeFile), 'utf8');
    const cleaned = stripCommentsPreserveLines(raw);
    const tpl = extractTemplateBlock(cleaned);
    if (!tpl) continue;

    const tagRe = /<([a-zA-Z][a-zA-Z0-9-]*)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
    const matches = [];

    for (const tagMatch of tpl.inner.matchAll(tagRe)) {
      const attrs = tagMatch[2] || '';
      const classSegments = [];
      const classAttrRe = /(?::|v-bind:)?class\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      for (const attrMatch of attrs.matchAll(classAttrRe)) {
        const value = stripJsSingleLineComments(attrMatch[1] ?? attrMatch[2] ?? '');
        classSegments.push(value);
      }
      if (classSegments.length === 0) continue;

      const combinedClasses = classSegments.join(' ');
      if (!fixedClassRe.test(combinedClasses) || !anyZClassRe.test(combinedClasses)) {
        continue;
      }

      const line = getLineNumber(cleaned, tpl.innerStartOffset + (tagMatch.index ?? 0));
      const hasHardcodedHighZ = hardcodedHighZRe.test(combinedClasses);
      matches.push({
        line,
        tag: tagMatch[1],
        hasHardcodedHighZ,
      });
    }

    const maxAllowed = Object.prototype.hasOwnProperty.call(ratchetByFile, relativeFile)
      ? ratchetByFile[relativeFile]
      : 0;

    // 硬编码高 z-index（z-50 / z-[100] 等）一律直接阻断，即便在豁免文件中也不允许
    const hardcodedViolations = matches.filter((m) => m.hasHardcodedHighZ);
    for (const item of hardcodedViolations) {
      violations.push({
        ruleId: 'no-raw-fixed-z-overlay',
        file: relativeFile,
        line: item.line,
        match: `<${item.tag}> uses raw fixed + hardcoded numeric z-index (use Modal/Lightbox or semantic --z-* token)`,
      });
    }

    const nonHardcoded = matches.filter((m) => !m.hasHardcodedHighZ);
    if (nonHardcoded.length > maxAllowed) {
      const offending = maxAllowed > 0 ? nonHardcoded.slice(maxAllowed) : nonHardcoded;
      for (const item of offending) {
        const suffix =
          maxAllowed > 0
            ? ` (count ${nonHardcoded.length} exceeds ratchet max ${maxAllowed})`
            : '';
        violations.push({
          ruleId: 'no-raw-fixed-z-overlay',
          file: relativeFile,
          line: item.line,
          match: `<${item.tag}> uses raw fixed + z-* overlay${suffix}`,
        });
      }
    }
  }

  return violations;
};

/**
 * 规则 ②：禁止生产 .vue 使用裸 min-h-screen / h-screen / max-h-screen / 裸 vh（统一要求 dvh / svh）。
 */
export const scanRawViewportHeightUnits = (rootDir, vueFiles) => {
  const violations = [];
  const screenUtilityRe = /\b(?:min-h-screen|h-screen|max-h-screen)\b/g;
  const rawVhRe = /(?<![dsl])vh\]|(?<![a-zA-Z0-9_-])\d+(?:\.\d+)?vh\b/g;

  for (const relativeFile of vueFiles) {
    const raw = readFileSync(path.resolve(rootDir, relativeFile), 'utf8');
    const cleaned = stripCommentsPreserveLines(raw);

    for (const regex of [screenUtilityRe, rawVhRe]) {
      const re = new RegExp(regex.source, regex.flags);
      let match = re.exec(cleaned);
      while (match) {
        violations.push({
          ruleId: 'no-raw-vh-or-screen-height',
          file: relativeFile,
          line: getLineNumber(cleaned, match.index),
          match: `${match[0]} (use dvh/svh instead of bare screen/vh)`,
        });
        match = re.exec(cleaned);
      }
    }
  }

  return violations;
};

/**
 * 规则 ③：禁止生产 .vue 调用原生阻塞弹窗 window.confirm / window.alert（统一使用 ConfirmDialog / Toast）。
 */
export const scanNativeDialogCalls = (rootDir, vueFiles) => {
  const violations = [];
  const nativeDialogRe =
    /(?:\b(?:window|globalThis)\.(?:confirm|alert)|(?<![.\w$])(?:confirm|alert))\s*\(/g;

  for (const relativeFile of vueFiles) {
    const raw = readFileSync(path.resolve(rootDir, relativeFile), 'utf8');
    const cleaned = stripCommentsPreserveLines(raw);

    const blocks = [];
    const tpl = extractTemplateBlock(cleaned);
    if (tpl) {
      blocks.push({ content: tpl.inner, offset: tpl.innerStartOffset });
    }
    blocks.push(...extractScriptBlocks(cleaned));

    for (const block of blocks) {
      const re = new RegExp(nativeDialogRe.source, nativeDialogRe.flags);
      let match = re.exec(block.content);
      while (match) {
        violations.push({
          ruleId: 'no-native-dialog-calls',
          file: relativeFile,
          line: getLineNumber(cleaned, block.offset + match.index),
          match: `${match[0].trim()} (use ConfirmDialog or useToast instead of native dialog)`,
        });
        match = re.exec(block.content);
      }
    }
  }

  return violations;
};

/**
 * 规则 ④a：禁止给 EmptyState 传入未声明的 type= prop（应使用 tone="danger|warning|info|neutral"）。
 */
export const scanEmptyStateUndeclaredTypeProp = (rootDir, vueFiles) => {
  const violations = [];

  for (const relativeFile of vueFiles) {
    const raw = readFileSync(path.resolve(rootDir, relativeFile), 'utf8');
    const cleaned = stripCommentsPreserveLines(raw);
    const tpl = extractTemplateBlock(cleaned);
    if (!tpl) continue;

    const tagRe = /<(?:EmptyState|empty-state)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
    for (const match of tpl.inner.matchAll(tagRe)) {
      const attrs = match[1] || '';
      if (/(?:^|\s)(?::|v-bind:)?type\s*=/.test(attrs)) {
        violations.push({
          ruleId: 'no-emptystate-undeclared-type-prop',
          file: relativeFile,
          line: getLineNumber(cleaned, tpl.innerStartOffset + (match.index ?? 0)),
          match: '<EmptyState> passed undeclared prop `type=` (use `tone=` instead)',
        });
      }
    }
  }

  return violations;
};

/**
 * 规则 ④b：校验所有 <Modal> 具备有效无障碍名称（title / labelled-by / aria-label / #header="{ titleId }" 绑定 :id），
 * 且严禁同时传 title 与未绑定 titleId 的 #header 插槽导致悬空 aria-labelledby。
 */
export const scanModalAccessibilityIntegrity = (rootDir, vueFiles) => {
  const violations = [];

  for (const relativeFile of vueFiles) {
    if (relativeFile === 'src/components/ui/Modal.vue') {
      continue;
    }

    const raw = readFileSync(path.resolve(rootDir, relativeFile), 'utf8');
    const cleaned = stripCommentsPreserveLines(raw);
    const tpl = extractTemplateBlock(cleaned);
    if (!tpl) continue;

    const tagTokenRe = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
    const tokens = [];
    for (const m of tpl.inner.matchAll(tagTokenRe)) {
      const rawAttrs = m[3] || '';
      const selfClose = /\/\s*$/.test(rawAttrs);
      tokens.push({
        isClose: m[1] === '/',
        tag: m[2],
        attrs: selfClose ? rawAttrs.replace(/\/\s*$/, '') : rawAttrs,
        isSelfClosing: selfClose || HTML_VOID_ELEMENTS.has(m[2].toLowerCase()),
        index: m.index ?? 0,
        end: (m.index ?? 0) + m[0].length,
      });
    }

    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.isClose || tok.tag !== 'Modal') continue;

      const attrs = tok.attrs;
      const line = getLineNumber(cleaned, tpl.innerStartOffset + tok.index);
      const hasTitle = /(?:^|\s)(?::|v-bind:)?title\s*=/.test(attrs);
      const hasLabelledBy = /(?:^|\s)(?::|v-bind:)?(?:labelled-by|labelledBy)\s*=/.test(attrs);
      const hasAriaLabel = /(?:^|\s)(?::|v-bind:)?(?:aria-label|ariaLabel)\s*=/.test(attrs);

      let hasDirectHeaderSlot = false;
      let headerBindsTitleId = false;

      if (!tok.isSelfClosing) {
        let depth = 0;
        let inDirectHeaderSlot = false;
        let headerSlotDepth = 0;
        let headerSlotParam = '';
        let headerSlotContentStart = -1;

        for (let j = i + 1; j < tokens.length; j += 1) {
          const cur = tokens[j];

          if (!inDirectHeaderSlot) {
            if (!cur.isClose) {
              if (
                depth === 0 &&
                cur.tag === 'template' &&
                /(?:^|\s)(?:#header|v-slot:header)(?![-\w])/.test(cur.attrs)
              ) {
                hasDirectHeaderSlot = true;
                const paramMatch = cur.attrs.match(
                  /(?:#header|v-slot:header)\s*=\s*(?:"([^"]*)"|'([^']*)')/
                );
                headerSlotParam = paramMatch ? paramMatch[1] ?? paramMatch[2] ?? '' : '';
                if (!cur.isSelfClosing) {
                  inDirectHeaderSlot = true;
                  headerSlotDepth = 1;
                  headerSlotContentStart = cur.end;
                }
                continue;
              }
              if (!cur.isSelfClosing) depth += 1;
            } else {
              if (depth === 0 && cur.tag === 'Modal') {
                break;
              }
              depth = Math.max(0, depth - 1);
            }
          } else {
            if (!cur.isClose) {
              if (!cur.isSelfClosing) headerSlotDepth += 1;
            } else {
              headerSlotDepth -= 1;
              if (headerSlotDepth === 0) {
                const slotBody = tpl.inner.slice(headerSlotContentStart, cur.index);
                const destructuresTitleId = /\b(?:titleId|title-id)\b/.test(headerSlotParam);
                const aliasMatch = headerSlotParam.match(
                  /\b(?:titleId|'title-id'|"title-id")\s*:\s*([a-zA-Z_$][\w$]*)/
                );
                const idVarName = aliasMatch ? aliasMatch[1] : 'titleId';
                const bindsIdAttr = new RegExp(
                  `(?:^|\\s)(?::|v-bind:)id\\s*=\\s*(?:"[^"]*\\b${idVarName}\\b[^"]*"|'[^']*\\b${idVarName}\\b[^']*')`
                ).test(slotBody);

                if (destructuresTitleId && bindsIdAttr) {
                  headerBindsTitleId = true;
                }
                inDirectHeaderSlot = false;
              }
            }
          }
        }
      }

      if (hasTitle && hasDirectHeaderSlot && !hasLabelledBy && !headerBindsTitleId) {
        violations.push({
          ruleId: 'modal-accessible-name-integrity',
          file: relativeFile,
          line,
          match:
            '<Modal> combines `title` with `#header` without binding `{ titleId }` to an element `:id="titleId"`',
        });
      } else if (!hasTitle && !hasLabelledBy && !hasAriaLabel && !headerBindsTitleId) {
        violations.push({
          ruleId: 'modal-accessible-name-integrity',
          file: relativeFile,
          line,
          match:
            '<Modal> lacks accessible name (provide `title`, `labelled-by`, `aria-label`, or `#header="{ titleId }"` with `:id="titleId"`)',
        });
      }
    }
  }

  return violations;
};

export const runUiFoundationUsageCheck = (rootDir = process.cwd()) => {
  const vueFiles = listVueFilesRecursively(rootDir, 'src');
  const violations = [
    ...foundationRules.flatMap((rule) => scanRatchetRule(rootDir, vueFiles, rule)),
    ...scanRawFixedOverlays(rootDir, vueFiles),
    ...scanRawViewportHeightUnits(rootDir, vueFiles),
    ...scanNativeDialogCalls(rootDir, vueFiles),
    ...scanEmptyStateUndeclaredTypeProp(rootDir, vueFiles),
    ...scanModalAccessibilityIntegrity(rootDir, vueFiles),
  ];

  if (violations.length > 0) {
    console.error('UI foundation usage check failed:');
    for (const violation of violations) {
      console.error(
        `- [${violation.ruleId}] ${violation.file}:${violation.line} contains ${violation.match}`
      );
    }
    return 1;
  }

  console.log('UI foundation usage check passed.');
  return 0;
};

const isMain = fileURLToPath(import.meta.url) === path.resolve(process.argv[1] || '');
if (isMain) {
  process.exit(runUiFoundationUsageCheck());
}
