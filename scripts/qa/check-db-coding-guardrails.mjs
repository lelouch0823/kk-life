#!/usr/bin/env node
/**
 * 数据库编码静态 QA 门禁（Wave 5 Task 5.2）
 *
 * 强制拦截数据库全面审查中暴露的 4 类高危静态反模式：
 * 1. `sensitive-select-star`：禁止在 `functions/` 生产代码对敏感表
 *    （`folders`/`spaces`/`webhooks`/`erp_connections`）使用裸 `SELECT *` 或 `SELECT alias.*`；
 * 2. `double-quoted-empty-string-sql`：禁止在 `functions/` 生产 SQL 中使用双引号空串 `""`；
 * 3. `migration-trigger-mixed-alter`：禁止 `migrations/` 中编号 `> 0113` 的迁移文件
 *    将 `CREATE TRIGGER` 与 `ALTER TABLE` 混写在同一文件；
 * 4. `unwrapped-max-nullable-numeric`：禁止在 `functions/` 生产 SQL 出现未包裹 `COALESCE`
 *    的 `MAX(cost_price` 或 `MAX(stock_quantity`（含带表前缀如 `MAX(pv.cost_price`）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SENSITIVE_TABLES = ['folders', 'spaces', 'webhooks', 'erp_connections'];
export const MIGRATION_TRIGGER_MIX_THRESHOLD = 113;

const SENSITIVE_TABLE_SET = new Set(SENSITIVE_TABLES);
const SQL_LIKELY_PATTERN = /\b(?:SELECT|INSERT|UPDATE|DELETE|WHERE|HAVING|SET|VALUES|JOIN)\b/i;

function normalizeRelPath(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/');
}

function isTestFilePath(relPath) {
  return (
    relPath.includes('/__tests__/') ||
    relPath.startsWith('__tests__/') ||
    /\.(?:test|spec)\.[a-z0-9]+$/i.test(relPath)
  );
}

function walkProductionJsFiles(dir, rootDir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__' || entry.name.startsWith('.')) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkProductionJsFiles(fullPath, rootDir, out);
    } else if (/\.(?:js|mjs|cjs)$/i.test(entry.name)) {
      const rel = normalizeRelPath(rootDir, fullPath);
      if (!isTestFilePath(rel)) {
        out.push(fullPath);
      }
    }
  }
  return out;
}

function computeLineNumber(source, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i += 1) {
    if (source[i] === '\n') line += 1;
  }
  return line;
}

/**
 * 词法提取 JS 源码中的所有字符串与模板字面量（跳过 JS 注释；模板插值 `${...}` 替换为占位符 `__EXPR__`）。
 * 返回数组元素：{ text, startOffset, line }
 */
export function extractJsStringLiterals(source = '') {
  const literals = [];
  const text = String(source || '');
  const len = text.length;
  let i = 0;

  function skipTemplateExpression(start) {
    let idx = start;
    let depth = 1;
    while (idx < len && depth > 0) {
      const ch = text[idx];
      const next = idx + 1 < len ? text[idx + 1] : '';
      if (ch === '/' && next === '/') {
        idx += 2;
        while (idx < len && text[idx] !== '\n') idx += 1;
        continue;
      }
      if (ch === '/' && next === '*') {
        idx += 2;
        while (idx + 1 < len && !(text[idx] === '*' && text[idx + 1] === '/')) idx += 1;
        idx = idx + 1 < len ? idx + 2 : len;
        continue;
      }
      if (ch === "'" || ch === '"') {
        const quote = ch;
        idx += 1;
        while (idx < len) {
          if (text[idx] === '\\') {
            idx += 2;
            continue;
          }
          if (text[idx] === quote) {
            idx += 1;
            break;
          }
          idx += 1;
        }
        continue;
      }
      if (ch === '`') {
        idx += 1;
        while (idx < len) {
          if (text[idx] === '\\') {
            idx += 2;
            continue;
          }
          if (text[idx] === '$' && text[idx + 1] === '{') {
            idx = skipTemplateExpression(idx + 2);
            continue;
          }
          if (text[idx] === '`') {
            idx += 1;
            break;
          }
          idx += 1;
        }
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      idx += 1;
    }
    return idx;
  }

  while (i < len) {
    const ch = text[i];
    const next = i + 1 < len ? text[i + 1] : '';

    // 跳过 JS 单行注释
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && text[i] !== '\n') i += 1;
      continue;
    }

    // 跳过 JS 块注释
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < len && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i = i + 1 < len ? i + 2 : len;
      continue;
    }

    // 普通单/双引号字符串
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startOffset = i;
      i += 1;
      let buf = '';
      while (i < len) {
        if (text[i] === '\\' && i + 1 < len) {
          const esc = text[i + 1];
          if (esc === 'n') buf += '\n';
          else if (esc === 't') buf += '\t';
          else if (esc === 'r') buf += '\r';
          else buf += esc;
          i += 2;
          continue;
        }
        if (text[i] === quote) {
          i += 1;
          break;
        }
        buf += text[i];
        i += 1;
      }
      literals.push({ text: buf, startOffset, line: computeLineNumber(text, startOffset) });
      continue;
    }

    // 模板字面量：插值 `${...}` 替换为占位符，保留纯 SQL 文本骨架；同时递归提取插值内的字符串（如嵌套 SQL 片段）
    if (ch === '`') {
      const startOffset = i;
      i += 1;
      let buf = '';
      while (i < len) {
        if (text[i] === '\\' && i + 1 < len) {
          const esc = text[i + 1];
          if (esc === 'n') buf += '\n';
          else if (esc === 't') buf += '\t';
          else if (esc === 'r') buf += '\r';
          else buf += esc;
          i += 2;
          continue;
        }
        if (text[i] === '$' && text[i + 1] === '{') {
          const exprStart = i + 2;
          const exprEnd = skipTemplateExpression(exprStart);
          const exprSource = text.slice(exprStart, Math.max(exprStart, exprEnd - 1));
          const nestedLiterals = extractJsStringLiterals(exprSource);
          for (const nested of nestedLiterals) {
            literals.push({
              text: nested.text,
              startOffset: exprStart + nested.startOffset,
              line: computeLineNumber(text, exprStart + nested.startOffset),
            });
          }
          buf += ' __EXPR__ ';
          i = exprEnd;
          continue;
        }
        if (text[i] === '`') {
          i += 1;
          break;
        }
        buf += text[i];
        i += 1;
      }
      literals.push({ text: buf, startOffset, line: computeLineNumber(text, startOffset) });
      continue;
    }

    i += 1;
  }

  return literals;
}

/**
 * 剥离 SQL 单行注释 (`-- ...`) 与块注释 (`/* ... *\/`)，保留换行以维持行号近似。
 */
export function stripSqlComments(sql = '') {
  const text = String(sql || '');
  let out = '';
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i];
    const next = i + 1 < len ? text[i + 1] : '';

    if (ch === "'") {
      out += ch;
      i += 1;
      while (i < len) {
        out += text[i];
        if (text[i] === "'") {
          if (i + 1 < len && text[i + 1] === "'") {
            out += text[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '-' && next === '-') {
      i += 2;
      while (i < len && text[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < len && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') out += '\n';
        i += 1;
      }
      i = i + 1 < len ? i + 2 : len;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * 词法扫描 SQL 片段中是否存在非法的双引号空串 `""`（跳过 SQL 注释与 `'...'` 单引号字符串）。
 */
export function hasDoubleQuotedEmptyStringInSql(sql = '') {
  const text = String(sql || '');
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i];
    const next = i + 1 < len ? text[i + 1] : '';

    if (ch === '-' && next === '-') {
      i += 2;
      while (i < len && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < len && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i = i + 1 < len ? i + 2 : len;
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < len) {
        if (text[i] === "'") {
          if (i + 1 < len && text[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      if (next === '"') {
        return true;
      }
      i += 1;
      while (i < len) {
        if (text[i] === '"') {
          if (i + 1 < len && text[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    i += 1;
  }

  return false;
}

/**
 * 检测单条 SQL 片段是否存在对敏感表（folders/spaces/webhooks/erp_connections）的裸 `SELECT *` / `SELECT alias.*`。
 * 自动豁免 `COUNT(*)` 及指向非敏感表（如 `files`）的 `f.*`。
 */
export function findSensitiveSelectStarMatches(sql = '') {
  const cleaned = stripSqlComments(sql);
  if (!/\bSELECT\b/i.test(cleaned) || !cleaned.includes('*')) return [];

  const matches = [];
  // 逐个扫描 SELECT ... FROM 区间（按子查询/主查询匹配）
  const selectPattern = /\bSELECT\b([\s\S]*?)\bFROM\b([\s\S]*?)(?=;|\bUNION\b|\bEXCEPT\b|\bINTERSECT\b|$)/gi;
  for (const match of cleaned.matchAll(selectPattern)) {
    const rawProjection = match[1] || '';
    const fromSegment = match[2] || '';

    // 移除 COUNT(*) 等聚合内星号，避免误报
    const projectionWithoutCount = rawProjection.replace(/\bCOUNT\s*\(\s*\*\s*\)/gi, 'COUNT(1)');
    if (!projectionWithoutCount.includes('*')) continue;

    // 抽取 FROM 与 JOIN 中出现的表及别名
    const tableRefPattern =
      /(?:^|\bJOIN\s+)\s*"?([A-Za-z_][A-Za-z0-9_]*)"?(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?/gi;
    const primaryFromMatch = fromSegment.match(/^\s*"?([A-Za-z_][A-Za-z0-9_]*)"?/i);
    const primaryTable = primaryFromMatch ? primaryFromMatch[1].toLowerCase() : null;

    const sensitiveAliases = new Set();
    let hasSensitiveTableInFrom = false;
    const sqlKeywords = new Set([
      'where',
      'join',
      'left',
      'right',
      'inner',
      'outer',
      'cross',
      'on',
      'order',
      'group',
      'limit',
      'offset',
      'union',
      'set',
      'having',
    ]);

    for (const refMatch of fromSegment.matchAll(tableRefPattern)) {
      const tableName = String(refMatch[1] || '').toLowerCase();
      const rawAlias = refMatch[2] ? String(refMatch[2]).toLowerCase() : null;
      if (SENSITIVE_TABLE_SET.has(tableName)) {
        hasSensitiveTableInFrom = true;
        sensitiveAliases.add(tableName);
        if (rawAlias && !sqlKeywords.has(rawAlias)) {
          sensitiveAliases.add(rawAlias);
        }
      }
    }

    if (!hasSensitiveTableInFrom) continue;

    // 1) 检查 alias.* 是否指向敏感表
    const qualifiedStarMatches = [
      ...projectionWithoutCount.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*\*/g),
    ];
    for (const qm of qualifiedStarMatches) {
      const alias = qm[1].toLowerCase();
      if (sensitiveAliases.has(alias)) {
        matches.push(`SELECT ${qm[1]}.* referencing sensitive table`);
      }
    }

    // 2) 检查裸 *（非 alias.* 且非乘号表达式，即前后无标识符或紧跟 SELECT/DISTINCT/逗号）
    const withoutQualifiedStars = projectionWithoutCount.replace(
      /\b[A-Za-z_][A-Za-z0-9_]*\s*\.\s*\*/g,
      ''
    );
    const hasBareStar = /(?:^|[\s,])\*(?:[\s,]|$)/.test(withoutQualifiedStars);
    if (hasBareStar && primaryTable && SENSITIVE_TABLE_SET.has(primaryTable)) {
      matches.push(`SELECT * FROM ${primaryTable}`);
    }
  }

  return [...new Set(matches)];
}

/**
 * 检查单个生产 JS 文件的源码，返回所有数据库编码门禁违例。
 */
export function inspectProductionJsSource(filePath, source = '') {
  const violations = [];
  const literals = extractJsStringLiterals(source);

  for (const literal of literals) {
    const sql = literal.text;
    if (!sql || !SQL_LIKELY_PATTERN.test(sql)) continue;

    // Rule 1: 敏感表裸 SELECT *
    const selectStarHits = findSensitiveSelectStarMatches(sql);
    for (const hit of selectStarHits) {
      violations.push({
        rule: 'sensitive-select-star',
        file: filePath,
        line: literal.line,
        message: `Forbidden bare wildcard projection on sensitive table (${hit}); use explicit safe column list`,
      });
    }

    // Rule 2: 生产 SQL 双引号空串 ""
    if (hasDoubleQuotedEmptyStringInSql(sql)) {
      violations.push({
        rule: 'double-quoted-empty-string-sql',
        file: filePath,
        line: literal.line,
        message: 'Forbidden double-quoted empty string "" in SQL; use single quotes \'\'',
      });
    }

    // Rule 4: 未包裹 COALESCE 的 MAX(cost_price / MAX(stock_quantity
    const strippedSql = stripSqlComments(sql);
    const maxMatch = strippedSql.match(
      /\bMAX\s*\(\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)?(cost_price|stock_quantity)\b/i
    );
    if (maxMatch) {
      violations.push({
        rule: 'unwrapped-max-nullable-numeric',
        file: filePath,
        line: literal.line,
        message: `Forbidden unwrapped MAX(${maxMatch[1]}...) in SQL; wrap nullable numeric column with COALESCE(..., 0)`,
      });
    }
  }

  return violations;
}

/**
 * 检查单个迁移 SQL 文件（编号 > 0113）是否将 CREATE TRIGGER 与 ALTER TABLE 混写。
 */
export function inspectMigrationSource(fileName, source = '') {
  const match = String(fileName || '').match(/^(\d+)_/);
  if (!match) return [];
  const prefix = Number.parseInt(match[1], 10);
  if (!Number.isFinite(prefix) || prefix <= MIGRATION_TRIGGER_MIX_THRESHOLD) {
    return [];
  }

  const cleaned = stripSqlComments(source);
  const hasCreateTrigger = /\bCREATE\s+TRIGGER\b/i.test(cleaned);
  const hasAlterTable = /\bALTER\s+TABLE\b/i.test(cleaned);

  if (hasCreateTrigger && hasAlterTable) {
    return [
      {
        rule: 'migration-trigger-mixed-alter',
        file: `migrations/${fileName}`,
        line: 1,
        message: `Migration ${fileName} (> ${String(MIGRATION_TRIGGER_MIX_THRESHOLD).padStart(4, '0')}) mixes CREATE TRIGGER with ALTER TABLE in the same file`,
      },
    ];
  }

  return [];
}

/**
 * 扫描全仓 `functions/` 与 `migrations/`，返回结构化违例报告。
 */
export function collectDbGuardrailViolations(options = {}) {
  const rootDir = path.resolve(options.rootDir || process.cwd());
  const functionsDir = path.join(rootDir, 'functions');
  const migrationsDir = path.join(rootDir, 'migrations');
  const violations = [];

  const jsFiles = walkProductionJsFiles(functionsDir, rootDir).sort();
  for (const fullPath of jsFiles) {
    const relPath = normalizeRelPath(rootDir, fullPath);
    const source = fs.readFileSync(fullPath, 'utf8');
    violations.push(...inspectProductionJsSource(relPath, source));
  }

  const migrationFiles = fs.existsSync(migrationsDir)
    ? fs
        .readdirSync(migrationsDir)
        .filter((name) => name.endsWith('.sql'))
        .sort()
    : [];
  for (const fileName of migrationFiles) {
    const source = fs.readFileSync(path.join(migrationsDir, fileName), 'utf8');
    violations.push(...inspectMigrationSource(fileName, source));
  }

  return {
    checkedJsFiles: jsFiles.length,
    checkedMigrations: migrationFiles.length,
    violations,
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const report = collectDbGuardrailViolations();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.violations.length > 0 ? 1 : 0);
  }
  if (report.violations.length > 0) {
    console.error(`[db-guardrails] Found ${report.violations.length} violation(s):`);
    for (const v of report.violations) {
      console.error(`- [${v.rule}] ${v.file}:${v.line} — ${v.message}`);
    }
    process.exit(1);
  }
  console.log(
    `[db-guardrails] OK (${report.checkedJsFiles} production JS files, ${report.checkedMigrations} migrations checked, 0 violations)`
  );
}
