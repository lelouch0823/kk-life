import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function walkFiles(dir, result = []) {
  if (!existsSync(dir)) return result;
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue;
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkFiles(full, result);
    } else {
      result.push(full);
    }
  }
  return result;
}

const TOKEN_SOURCE_FILES = new Set([
  'minisales/miniprogram/styles/variables.scss',
  'minisales/miniprogram/app.scss',
  'minisales/miniprogram/components/ui/editorial-icon/index.scss',
]);

export function collectMinisalesContractViolations(rootDir = process.cwd()) {
  const miniprogramDir = path.resolve(rootDir, 'minisales/miniprogram');
  const files = walkFiles(miniprogramDir);
  const violations = [];

  const pushMatch = (ruleId, relativeFile, source, pattern) => {
    const regex = new RegExp(pattern.source, pattern.flags);
    let match = regex.exec(source);
    while (match) {
      const line = source.slice(0, match.index).split(/\r?\n/).length;
      violations.push({
        ruleId,
        file: relativeFile,
        line,
        match: match[0],
      });
      match = regex.exec(source);
    }
  };

  for (const absFile of files) {
    const relativeFile = path.relative(rootDir, absFile).split(path.sep).join('/');
    const source = readFileSync(absFile, 'utf8');

    if (relativeFile.endsWith('.scss') && !TOKEN_SOURCE_FILES.has(relativeFile)) {
      pushMatch('no-raw-hex-outside-token-ssot', relativeFile, source, /#[0-9a-fA-F]{3,8}\b/g);
    }

    if (relativeFile.endsWith('.wxml')) {
      pushMatch(
        'no-inline-color-style-in-wxml',
        relativeFile,
        source,
        /style="[^"]*(?:background|color\s*:)[^"]*"/gi
      );
      pushMatch('no-raw-color-attr-in-wxml', relativeFile, source, /\bcolor="#/g);
    }

    if (relativeFile.endsWith('.ts')) {
      pushMatch('no-controller-style-generators', relativeFile, source, /\b(?:statusStyle|metricStyle)\b/g);
      pushMatch(
        'no-deprecated-wechat-apis',
        relativeFile,
        source,
        /\bwx\.(?:getSystemInfoSync|getSystemInfo|chooseImage|chooseVideo)\b/g
      );
      pushMatch('no-unsupported-wx-patch', relativeFile, source, /method:\s*['"]PATCH['"]/g);
      pushMatch(
        'no-legacy-sales-token-routes',
        relativeFile,
        source,
        /\/api\/sales\/\$\{[^}]+\}\//g
      );
    }
  }

  return violations;
}

export const runMinisalesUiContractCheck = (rootDir = process.cwd()) => {
  const violations = collectMinisalesContractViolations(rootDir);

  if (violations.length > 0) {
    console.error('Minisales UI & WeChat contract check failed:');
    for (const violation of violations) {
      console.error(
        `- [${violation.ruleId}] ${violation.file}:${violation.line} contains ${violation.match}`
      );
    }
    return 1;
  }

  console.log('Minisales UI & WeChat contract check passed.');
  return 0;
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(runMinisalesUiContractCheck());
}
