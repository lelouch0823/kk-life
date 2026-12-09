import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const normalizePath = (filePath) => filePath.replace(/\\/g, '/');

// 基础 UI 原语与设计系统壳层自身负责封装底层 HTML 控件，默认豁免
const SHARED_EXEMPT_PREFIXES = ['src/components/ui/', 'src/design-system/'];

const rules = [
  {
    id: 'no-raw-svg-in-remediated-web-files',
    patterns: [/<svg\b/g],
    // 仅豁免存量特例（矢量图/进度指示器）；任何新文件均自动纳管
    exemptFiles: new Set([
      'src/components/SpaceAnalytics.vue',
      'src/components/common/uploader/UploadProcessingIndicator.vue',
    ]),
  },
  {
    id: 'no-raw-buttons-in-remediated-web-files',
    patterns: [/<button\b/g],
    exemptFiles: new Set([
      'src/components/common/uploader/UploadButton.vue',
      'src/views/FileManager/FileCards.vue',
    ]),
  },
  {
    id: 'no-raw-form-controls-in-remediated-web-files',
    patterns: [/<input\b/g, /<textarea\b/g, /<select\b/g],
    // 豁免隐藏 file input 上传触发器及少量待迁存量文件
    exemptFiles: new Set([
      'src/components/SpaceProductEditor.vue',
      'src/components/common/AIChatWidget.vue',
      'src/components/common/uploader/UploadButton.vue',
      'src/components/common/uploader/UploadPreviewItem.vue',
      'src/components/customer/CustomerImportModal.vue',
      'src/components/product/import/ImportImageMatchStep.vue',
      'src/components/product/import/ImportUploadStep.vue',
      'src/components/settings/tabs/NotificationSettings.vue',
      'src/views/FileManager/FileManagerToolbar.vue',
    ]),
  },
];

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

const isExemptFile = (relativeFile, rule) => {
  if (SHARED_EXEMPT_PREFIXES.some((prefix) => relativeFile.startsWith(prefix))) {
    return true;
  }
  return rule.exemptFiles.has(relativeFile);
};

const scanRule = (rootDir, vueFiles, rule) => {
  const violations = [];
  for (const relativeFile of vueFiles) {
    if (isExemptFile(relativeFile, rule)) {
      continue;
    }

    const absoluteFile = path.resolve(rootDir, relativeFile);
    const source = readFileSync(absoluteFile, 'utf8');
    for (const pattern of rule.patterns) {
      const regex = new RegExp(pattern.source, pattern.flags);
      let match = regex.exec(source);
      while (match) {
        const line = source.slice(0, match.index).split(/\r?\n/).length;
        violations.push({
          ruleId: rule.id,
          file: relativeFile,
          line,
          match: match[0],
        });
        match = regex.exec(source);
      }
    }
  }
  return violations;
};

export const runUiFoundationUsageCheck = (rootDir = process.cwd()) => {
  const vueFiles = listVueFilesRecursively(rootDir, 'src');
  const violations = rules.flatMap((rule) => scanRule(rootDir, vueFiles, rule));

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
