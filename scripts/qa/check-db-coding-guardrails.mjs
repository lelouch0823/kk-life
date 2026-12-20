#!/usr/bin/env node
/**
 * 数据库与 Workers 运行时编码静态 QA 门禁（SOTA 全面升级版）
 *
 * 强制拦截 9 类高危静态反模式：
 * 1. `sensitive-select-star`：禁止在 `functions/` 生产代码对敏感表
 *    （`folders`/`spaces`/`webhooks`/`erp_connections`/`users`/`salespersons`/
 *    `api_keys`/`ai_action_sessions`/`settings`/`systemsettings`）使用裸 `SELECT *`
 *    或 `SELECT alias.*`（全面覆盖 FROM / JOIN / 逗号隐式连接，杜绝 JOIN 逃逸）；
 * 2. `double-quoted-empty-string-sql`：禁止在 `functions/` 生产 SQL 中使用双引号空串 `""`；
 * 3. `migration-trigger-mixed-alter`：禁止 `migrations/` 中编号 `> 0113` 的迁移文件
 *    将 `CREATE TRIGGER` 与 `ALTER TABLE` 混写在同一文件；
 * 4. `unwrapped-max-nullable-numeric`：禁止在 `functions/` 生产 SQL 出现未包裹 `COALESCE`
 *    的 `MAX(cost_price` 或 `MAX(stock_quantity`（含带表前缀）；
 * 5. `soft-delete-index-breaker`：禁止 `COALESCE(.*is_deleted)` / `IFNULL(.*is_deleted)`
 *    与 `is_deleted IS NULL OR is_deleted = 0`（含反向顺序）回潮；
 * 6. `on-hand-silent-clamp`：禁止对 `on_hand` 做 `MAX(0, on_hand...)` / `SET on_hand = MAX(...)` 静默钳制；
 * 7. `cross-request-promise-cache`：禁止模块级 `Map`/`WeakMap`/`let`/对象缓存未决 `Promise`/`inflight`
 *    （防止 Cloudflare Workers 跨请求 Promise resolution 500 崩溃回归）；
 * 8. `outbox-raw-user-payload`：禁止向 `publishDomainEvent`/Outbox 事件载荷传入未投影的裸 `c.get('user')`；
 * 9. `legacy-scripts-migrations-forbidden`：禁止在废弃目录 `scripts/migrations/` 写入任何 `.sql` 文件。
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

export const SENSITIVE_TABLES = [
  'folders',
  'spaces',
  'webhooks',
  'erp_connections',
  'users',
  'salespersons',
  'api_keys',
  'ai_action_sessions',
  'settings',
  'systemsettings',
];
export const MIGRATION_TRIGGER_MIX_THRESHOLD = 113;

const SENSITIVE_TABLE_SET = new Set(SENSITIVE_TABLES.map((t) => t.toLowerCase()));
const SQL_LIKELY_PATTERN = /\b(?:SELECT|INSERT|UPDATE|DELETE|WHERE|HAVING|SET|VALUES|JOIN)\b/i;

const OUTBOX_PUBLISHER_CALLEES = new Set([
  'publishDomainEvent',
  'publishDomainEvents',
  'publishDomainEventsAndPoll',
  'buildDomainOutboxStatements',
  'enqueueDomainEvent',
  'createOutboxStatements',
  'prepareDomainOutboxStatements',
  'appendDomainOutboxStatements',
]);

const SQL_CLAUSE_KEYWORDS = new Set([
  'where',
  'join',
  'left',
  'right',
  'inner',
  'outer',
  'cross',
  'natural',
  'full',
  'on',
  'using',
  'order',
  'group',
  'limit',
  'offset',
  'union',
  'except',
  'intersect',
  'set',
  'having',
  'values',
  'select',
  'from',
  'as',
]);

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

    if (ch === '/' && next === '/') {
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
 * 从 FROM 子句文本中剥离顶层括号块（子查询与 ON 表达式括号），提取 FROM / JOIN / 逗号隐式连接的全部表名与别名。
 */
function extractFromClauseTableRefs(fromSegment = '') {
  const refs = [];
  // 截取顶层深度 0 的 FROM 子句，遇到 WHERE/GROUP/ORDER/LIMIT/HAVING/UNION/EXCEPT/INTERSECT/;/) 停止
  let topLevel = '';
  let depth = 0;
  let inSingle = false;
  for (let i = 0; i < fromSegment.length; i += 1) {
    const ch = fromSegment[i];
    if (inSingle) {
      if (ch === "'") {
        if (fromSegment[i + 1] === "'") {
          i += 1;
          continue;
        }
        inSingle = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      topLevel += ' ';
      continue;
    }
    if (ch === ')') {
      if (depth === 0) break;
      depth -= 1;
      topLevel += ' ';
      continue;
    }
    if (depth === 0) {
      if (ch === ';') break;
      // 检测顶层子句终止关键字
      const rest = fromSegment.slice(i);
      if (
        (i === 0 || /\s/.test(fromSegment[i - 1])) &&
        /^(?:WHERE|GROUP\s+BY|ORDER\s+BY|LIMIT|OFFSET|HAVING|UNION|EXCEPT|INTERSECT)\b/i.test(rest)
      ) {
        break;
      }
      topLevel += ch;
    }
  }

  // 移除 ON ... / USING ... 条件片段，防止连接条件中的标识符干扰表名切分
  const strippedOn = topLevel
    .replace(
      /\bON\b[\s\S]*?(?=\b(?:LEFT|RIGHT|INNER|OUTER|CROSS|NATURAL|FULL)?\s*(?:OUTER\s+)?JOIN\b|,|$)/gi,
      ' '
    )
    .replace(/\bUSING\b\s*/gi, ' ');

  // 按 JOIN 与逗号分隔符切分为独立表项，彻底避免可选 alias 吞并下一个 JOIN 关键字
  const segments = strippedOn.split(
    /(?:\s*,\s*|\b(?:(?:LEFT|RIGHT|FULL)\s+(?:OUTER\s+)?|(?:INNER|CROSS|NATURAL)\s+)?JOIN\b)/gi
  );

  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const match = trimmed.match(
      /^"?([A-Za-z_][A-Za-z0-9_]*)"?(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?/i
    );
    if (!match) continue;
    const tableName = String(match[1] || '').toLowerCase();
    if (!tableName || SQL_CLAUSE_KEYWORDS.has(tableName)) continue;
    const rawAlias = match[2] ? String(match[2]).toLowerCase() : null;
    const alias = rawAlias && !SQL_CLAUSE_KEYWORDS.has(rawAlias) ? rawAlias : null;
    refs.push({ table: tableName, alias });
  }

  return refs;
}

/**
 * 检测单条 SQL 片段是否存在对任意敏感表的裸 `SELECT *` 或 `SELECT alias.*`。
 * 全面覆盖 FROM、JOIN 与逗号隐式连接（杜绝 `SELECT * FROM files JOIN webhooks` / `FROM files, users` 逃逸）。
 * 自动豁免 `COUNT(*)` 及指向非敏感表（如 `files`）的 `f.*`。
 */
export function findSensitiveSelectStarMatches(sql = '') {
  const cleaned = stripSqlComments(sql);
  if (!/\bSELECT\b/i.test(cleaned) || !cleaned.includes('*')) return [];

  const matches = [];
  const selectPattern =
    /\bSELECT\b([\s\S]*?)\bFROM\b([\s\S]*?)(?=;|\bUNION\b|\bEXCEPT\b|\bINTERSECT\b|$)/gi;
  for (const match of cleaned.matchAll(selectPattern)) {
    const rawProjection = match[1] || '';
    const fromSegment = match[2] || '';

    // 跳过包含嵌套 SELECT 的外层误跨匹配（保留内层自己独立匹配）
    if (/\bSELECT\b/i.test(rawProjection.replace(/\([^()]*\)/g, ''))) {
      // 依然检查最近一个 SELECT 的 projection：由正则迭代自然覆盖
    }

    const projectionWithoutCount = rawProjection.replace(/\bCOUNT\s*\(\s*\*\s*\)/gi, 'COUNT(1)');
    if (!projectionWithoutCount.includes('*')) continue;

    const tableRefs = extractFromClauseTableRefs(fromSegment);
    const sensitiveTablesFound = [];
    const sensitiveAliases = new Set();

    for (const ref of tableRefs) {
      if (SENSITIVE_TABLE_SET.has(ref.table)) {
        sensitiveTablesFound.push(ref.table);
        sensitiveAliases.add(ref.table);
        if (ref.alias) {
          sensitiveAliases.add(ref.alias);
        }
      }
    }

    if (sensitiveTablesFound.length === 0) continue;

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

    // 2) 检查裸 *（无论敏感表在主 FROM、JOIN 还是逗号隐式连接中，均禁止裸 SELECT *）
    const withoutQualifiedStars = projectionWithoutCount.replace(
      /\b[A-Za-z_][A-Za-z0-9_]*\s*\.\s*\*/g,
      ''
    );
    const hasBareStar = /(?:^|[\s,])\*(?:[\s,]|$)/.test(withoutQualifiedStars);
    if (hasBareStar) {
      const uniqueTables = [...new Set(sensitiveTablesFound)].sort().join(', ');
      matches.push(`SELECT * involving sensitive table (${uniqueTables})`);
    }
  }

  return [...new Set(matches)];
}

/**
 * 检测破坏软删除索引的 `is_deleted` 写法回潮：
 * - `COALESCE(is_deleted, 0)` / `COALESCE(f.is_deleted, 0)` / `IFNULL(...is_deleted, 0)`
 * - `is_deleted IS NULL OR is_deleted = 0` / `is_deleted = 0 OR is_deleted IS NULL`
 */
export function findSoftDeleteIndexBreakerMatches(sql = '') {
  const cleaned = stripSqlComments(sql);
  if (!/\bis_deleted\b/i.test(cleaned)) return [];

  const matches = [];
  if (/\b(?:COALESCE|IFNULL)\s*\(\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)?is_deleted\b/i.test(cleaned)) {
    matches.push('COALESCE/IFNULL(is_deleted, ...) breaks is_deleted index');
  }
  if (
    /\b(?:[A-Za-z_][A-Za-z0-9_]*\.)?is_deleted\s+IS\s+NULL\s+OR\s+(?:[A-Za-z_][A-Za-z0-9_]*\.)?is_deleted\s*=\s*0\b/i.test(
      cleaned
    ) ||
    /\b(?:[A-Za-z_][A-Za-z0-9_]*\.)?is_deleted\s*=\s*0\s+OR\s+(?:[A-Za-z_][A-Za-z0-9_]*\.)?is_deleted\s+IS\s+NULL\b/i.test(
      cleaned
    )
  ) {
    matches.push('is_deleted IS NULL OR is_deleted = 0 breaks is_deleted index');
  }
  return matches;
}

/**
 * 解析 SQL 中每个 `MAX(...)` 调用的顶层实参列表，避免嵌套括号（如 `COALESCE(on_hand, 0)`）干扰。
 */
function extractMaxCallArguments(sql = '') {
  const calls = [];
  const re = /\bMAX\s*\(/gi;
  let match;
  while ((match = re.exec(sql)) !== null) {
    let depth = 1;
    let i = match.index + match[0].length;
    let argStart = i;
    const args = [];
    let inSingle = false;

    while (i < sql.length && depth > 0) {
      const ch = sql[i];
      if (inSingle) {
        if (ch === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          inSingle = false;
        }
        i += 1;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        i += 1;
        continue;
      }
      if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          args.push(sql.slice(argStart, i).trim());
        }
      } else if (ch === ',' && depth === 1) {
        args.push(sql.slice(argStart, i).trim());
        argStart = i + 1;
      }
      i += 1;
    }
    calls.push(args);
  }
  return calls;
}

/**
 * 检测对 `on_hand` 的静默钳制（禁止 `MAX(0, on_hand...)` / `MAX(on_hand..., 0)` 或 `SET on_hand = MAX(...)`）。
 * 显式放行计算 `available` 的合法表达式 `MAX(COALESCE(on_hand, 0) - COALESCE(reserved, 0), 0)`。
 */
export function findOnHandSilentClampMatches(sql = '') {
  const cleaned = stripSqlComments(sql);
  if (!/\bon_hand\b/i.test(cleaned) || !/\bMAX\s*\(/i.test(cleaned)) return [];

  const matches = [];
  if (/\bon_hand\s*=\s*(?:COALESCE\s*\(\s*)?MAX\s*\(/i.test(cleaned)) {
    matches.push('SET on_hand = MAX(...) silently clamps on_hand');
  }
  for (const args of extractMaxCallArguments(cleaned)) {
    if (args.length !== 2) continue;
    const isZero = (expr) => /^0(?:\.0+)?$/.test(expr.trim());
    const otherArg = isZero(args[0]) ? args[1] : isZero(args[1]) ? args[0] : null;
    if (!otherArg) continue;
    // 仅拦截以 on_hand 为主体被零下限钳制的表达式（如 MAX(0, on_hand)、MAX(0, COALESCE(on_hand, 0) - ?)），
    // 放行计算 available 的 `on_hand - reserved` 以及计算 shortage 的 `total_demand - on_hand`。
    const normalized = otherArg.replace(/^\(+/, '').trim();
    const startsWithOnHand =
      /^(?:(?:[A-Za-z_][A-Za-z0-9_]*\.)?on_hand\b|COALESCE\s*\(\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)?on_hand\b)/i.test(
        normalized
      );
    if (startsWithOnHand && !/\breserved\b/i.test(normalized)) {
      matches.push('MAX(0, on_hand) silently clamps physical stock on_hand');
    }
  }
  return [...new Set(matches)];
}

function getLineOfNode(sf, node) {
  const pos = node.getStart(sf);
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function isPromiseLikeExpression(node, sf) {
  if (!node) return false;
  if (ts.isParenthesizedExpression(node)) {
    return isPromiseLikeExpression(node.expression, sf);
  }
  if (ts.isNewExpression(node)) {
    return ts.isIdentifier(node.expression) && node.expression.text === 'Promise';
  }
  if (ts.isCallExpression(node)) {
    if (ts.isPropertyAccessExpression(node.expression)) {
      const prop = node.expression.name.text;
      if (prop === 'then' || prop === 'catch' || prop === 'finally') return true;
      if (
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'Promise'
      ) {
        return true;
      }
    }
    // 立即执行 async 函数 `(async () => ...)()`
    let callee = node.expression;
    while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
    if (
      (ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) &&
      callee.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
    ) {
      return true;
    }
  }
  if (ts.isIdentifier(node)) {
    return /(?:promise|inflight)/i.test(node.text);
  }
  if (ts.isObjectLiteralExpression(node)) {
    for (const prop of node.properties) {
      if (ts.isPropertyAssignment(prop)) {
        const key = prop.name.getText(sf).replace(/^['"]|['"]$/g, '');
        if (/^(?:inflight|inFlight|promise|pendingPromise|buildPromise|fetchPromise)$/i.test(key)) {
          if (
            prop.initializer.kind !== ts.SyntaxKind.NullKeyword &&
            !(ts.isIdentifier(prop.initializer) && prop.initializer.text === 'undefined')
          ) {
            return true;
          }
        }
        if (isPromiseLikeExpression(prop.initializer, sf)) {
          return true;
        }
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        if (/^(?:inflight|inFlight|promise|pendingPromise|buildPromise|fetchPromise)$/i.test(prop.name.text)) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * AST 拦截模块级 `Map`/`WeakMap`/`let`/对象缓存未决 `Promise` / `inflight`
 * （防止 Cloudflare Workers 跨请求 Promise resolution 500 崩溃回归）。
 */
export function findCrossRequestPromiseCacheViolations(filePath, source = '') {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const violations = [];
  const moduleLetVars = new Set();
  const moduleContainers = new Set();

  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isConst = Boolean(stmt.declarationList.flags & ts.NodeFlags.Const);
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name)) continue;
      const varName = decl.name.text;
      if (!isConst) {
        moduleLetVars.add(varName);
      }
      if (decl.initializer) {
        if (
          ts.isNewExpression(decl.initializer) &&
          ts.isIdentifier(decl.initializer.expression) &&
          (decl.initializer.expression.text === 'Map' ||
            decl.initializer.expression.text === 'WeakMap')
        ) {
          moduleContainers.add(varName);
        } else if (ts.isObjectLiteralExpression(decl.initializer)) {
          moduleContainers.add(varName);
        }
        if (isPromiseLikeExpression(decl.initializer, sf)) {
          violations.push({
            rule: 'cross-request-promise-cache',
            file: filePath,
            line: getLineOfNode(sf, decl),
            message: `Module-level binding "${varName}" stores a Promise/inflight handle (Workers cross-request I/O hazard)`,
          });
        }
      }
    }
  }

  if (moduleLetVars.size === 0 && moduleContainers.size === 0) {
    return violations;
  }

  function isNullish(node) {
    return (
      !node ||
      node.kind === ts.SyntaxKind.NullKeyword ||
      (ts.isIdentifier(node) && node.text === 'undefined')
    );
  }

  function visit(node) {
    // 1) 对模块级 let 变量赋值 Promise/inflight，或对 moduleContainer 属性写入 inflight/Promise
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const left = node.left;
      const right = node.right;

      if (ts.isIdentifier(left) && moduleLetVars.has(left.text) && !isNullish(right)) {
        if (
          /(?:inflight|promise)/i.test(left.text) ||
          isPromiseLikeExpression(right, sf)
        ) {
          violations.push({
            rule: 'cross-request-promise-cache',
            file: filePath,
            line: getLineOfNode(sf, node),
            message: `Module-level variable "${left.text}" assigned an inflight/Promise value across requests`,
          });
        }
      } else if (ts.isPropertyAccessExpression(left) && !isNullish(right)) {
        const propName = left.name.text;
        const rootIdent = getRootIdentifier(left.expression);
        if (
          (rootIdent && (moduleContainers.has(rootIdent) || moduleLetVars.has(rootIdent))) &&
          (/(?:inflight|promise)/i.test(propName) || isPromiseLikeExpression(right, sf))
        ) {
          violations.push({
            rule: 'cross-request-promise-cache',
            file: filePath,
            line: getLineOfNode(sf, node),
            message: `Module-level container "${rootIdent}.${propName}" stores an inflight/Promise value`,
          });
        } else if (
          /^(?:inflight|inFlight|pendingPromise|buildPromise|fetchPromise)$/i.test(propName) &&
          isPromiseLikeExpression(right, sf)
        ) {
          violations.push({
            rule: 'cross-request-promise-cache',
            file: filePath,
            line: getLineOfNode(sf, node),
            message: `Property "${propName}" assigned an inflight/Promise handle on cached entry`,
          });
        }
      } else if (ts.isElementAccessExpression(left) && !isNullish(right)) {
        const rootIdent = getRootIdentifier(left.expression);
        if (rootIdent && moduleContainers.has(rootIdent) && isPromiseLikeExpression(right, sf)) {
          violations.push({
            rule: 'cross-request-promise-cache',
            file: filePath,
            line: getLineOfNode(sf, node),
            message: `Module-level container "${rootIdent}[...]" stores a Promise/inflight value`,
          });
        }
      }
    }

    // 2) 对模块级 Map/WeakMap 调用 .set(key, promiseOrInflightEntry)
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'set' &&
      node.arguments.length >= 2
    ) {
      const targetIdent = getRootIdentifier(node.expression.expression);
      if (targetIdent && moduleContainers.has(targetIdent)) {
        const valueArg = node.arguments[1];
        if (!isNullish(valueArg) && isPromiseLikeExpression(valueArg, sf)) {
          violations.push({
            rule: 'cross-request-promise-cache',
            file: filePath,
            line: getLineOfNode(sf, node),
            message: `Module-level Map/WeakMap "${targetIdent}.set(...)" caches an inflight/Promise handle`,
          });
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return violations;
}

function getRootIdentifier(expr) {
  let cur = expr;
  while (cur) {
    if (ts.isIdentifier(cur)) return cur.text;
    if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    break;
  }
  return null;
}

function isRawContextUserGet(node) {
  if (!node || !ts.isCallExpression(node)) return false;
  if (!ts.isPropertyAccessExpression(node.expression)) return false;
  if (node.expression.name.text !== 'get') return false;
  if (node.arguments.length !== 1) return false;
  const arg = node.arguments[0];
  return (
    (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
    arg.text === 'user'
  );
}

/**
 * AST 拦截向 `publishDomainEvent` / Outbox 载荷传入未投影的裸 `c.get('user')`。
 */
export function findOutboxRawUserPayloadViolations(filePath, source = '') {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const violations = [];

  function inspectPayloadExpr(expr, rawUserVars) {
    if (!expr) return;
    if (ts.isObjectLiteralExpression(expr)) {
      for (const prop of expr.properties) {
        if (ts.isPropertyAssignment(prop)) {
          const val = prop.initializer;
          if (isRawContextUserGet(val)) {
            violations.push({
              rule: 'outbox-raw-user-payload',
              file: filePath,
              line: getLineOfNode(sf, val),
              message:
                "Forbidden raw c.get('user') inside Outbox event payload; project via toSafeEventActor(user) or { id, name }",
            });
          } else if (ts.isIdentifier(val) && rawUserVars.has(val.text)) {
            violations.push({
              rule: 'outbox-raw-user-payload',
              file: filePath,
              line: getLineOfNode(sf, val),
              message: `Forbidden unprojected raw user "${val.text}" (from c.get('user')) inside Outbox payload; use toSafeEventActor(${val.text})`,
            });
          } else {
            inspectPayloadExpr(val, rawUserVars);
          }
        } else if (ts.isShorthandPropertyAssignment(prop)) {
          if (rawUserVars.has(prop.name.text)) {
            violations.push({
              rule: 'outbox-raw-user-payload',
              file: filePath,
              line: getLineOfNode(sf, prop),
              message: `Forbidden unprojected raw user shorthand "${prop.name.text}" inside Outbox payload; use toSafeEventActor(${prop.name.text})`,
            });
          }
        } else if (ts.isSpreadAssignment(prop)) {
          if (
            isRawContextUserGet(prop.expression) ||
            (ts.isIdentifier(prop.expression) && rawUserVars.has(prop.expression.text))
          ) {
            violations.push({
              rule: 'outbox-raw-user-payload',
              file: filePath,
              line: getLineOfNode(sf, prop),
              message:
                'Forbidden spreading raw c.get(\'user\') into Outbox payload; project explicit safe fields',
            });
          }
        }
      }
      return;
    }
    if (ts.isArrayLiteralExpression(expr)) {
      for (const elem of expr.elements) {
        inspectPayloadExpr(elem, rawUserVars);
      }
    }
  }

  function walkScope(node, inheritedRawUserVars) {
    const rawUserVars = new Set(inheritedRawUserVars);

    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (isRawContextUserGet(node.initializer)) {
        rawUserVars.add(node.name.text);
      }
    }

    // 1) 直接检查 Outbox 发布函数调用参数
    if (ts.isCallExpression(node)) {
      let calleeName = '';
      if (ts.isIdentifier(node.expression)) {
        calleeName = node.expression.text;
      } else if (ts.isPropertyAccessExpression(node.expression)) {
        calleeName = node.expression.name.text;
      }
      if (OUTBOX_PUBLISHER_CALLEES.has(calleeName)) {
        for (const arg of node.arguments) {
          if (isRawContextUserGet(arg)) {
            violations.push({
              rule: 'outbox-raw-user-payload',
              file: filePath,
              line: getLineOfNode(sf, arg),
              message: `Forbidden raw c.get('user') passed directly to ${calleeName}; project via toSafeEventActor(user)`,
            });
          } else {
            inspectPayloadExpr(arg, rawUserVars);
          }
        }
      }
    }

    // 2) 检查独立构造的 Outbox 事件对象（同时包含 event_type 与 payload 属性，如 const outboxEvents = [{ event_type: ..., payload: { user } }]）
    if (ts.isObjectLiteralExpression(node)) {
      let hasEventType = false;
      let payloadProp = null;
      for (const prop of node.properties) {
        if (ts.isPropertyAssignment(prop)) {
          const key = prop.name.getText(sf).replace(/^['"]|['"]$/g, '');
          if (key === 'event_type' || key === 'eventType') hasEventType = true;
          if (key === 'payload') payloadProp = prop.initializer;
        }
      }
      if (hasEventType && payloadProp) {
        inspectPayloadExpr(payloadProp, rawUserVars);
      }
    }

    // 块级作用域/语句列表按顺序累积局部变量，确保 const user = c.get('user') 对同块后续语句可见
    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      const blockVars = new Set(rawUserVars);
      for (const stmt of node.statements) {
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && decl.initializer && isRawContextUserGet(decl.initializer)) {
              blockVars.add(decl.name.text);
            }
          }
        }
        walkScope(stmt, blockVars);
      }
      return;
    }

    ts.forEachChild(node, (child) => walkScope(child, rawUserVars));
  }

  walkScope(sf, new Set());
  // 去重（事件对象字面量可能同时被外层 call 与对象规则命中）
  const seen = new Set();
  return violations.filter((v) => {
    const key = `${v.rule}:${v.file}:${v.line}:${v.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 检查单个生产 JS 文件的源码，返回所有数据库与 Workers 运行时编码门禁违例。
 */
export function inspectProductionJsSource(filePath, source = '') {
  const violations = [];
  const literals = extractJsStringLiterals(source);

  for (const literal of literals) {
    const sql = literal.text;
    if (!sql || !SQL_LIKELY_PATTERN.test(sql)) continue;

    // Rule 1: 敏感表裸 SELECT * / alias.*（覆盖 FROM / JOIN / 逗号连接）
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

    // Rule 5: 破坏索引的 is_deleted 谓词回潮
    const softDeleteHits = findSoftDeleteIndexBreakerMatches(sql);
    for (const hit of softDeleteHits) {
      violations.push({
        rule: 'soft-delete-index-breaker',
        file: filePath,
        line: literal.line,
        message: `Forbidden soft-delete index breaker (${hit}); use indexed predicate "is_deleted = 0"`,
      });
    }

    // Rule 6: 静默钳制 on_hand
    const clampHits = findOnHandSilentClampMatches(sql);
    for (const hit of clampHits) {
      violations.push({
        rule: 'on-hand-silent-clamp',
        file: filePath,
        line: literal.line,
        message: `Forbidden silent stock clamp (${hit}); enforce atomic WHERE/assertion guard instead`,
      });
    }
  }

  // Rule 7: 模块级跨请求 Promise / inflight 缓存
  violations.push(...findCrossRequestPromiseCacheViolations(filePath, source));

  // Rule 8: Outbox 事件载荷直接传入裸 c.get('user')
  violations.push(...findOutboxRawUserPayloadViolations(filePath, source));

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
 * 扫描全仓 `functions/`、`migrations/` 与 `scripts/migrations/`，返回结构化违例报告。
 */
export function collectDbGuardrailViolations(options = {}) {
  const rootDir = path.resolve(options.rootDir || process.cwd());
  const functionsDir = path.join(rootDir, 'functions');
  const migrationsDir = path.join(rootDir, 'migrations');
  const legacyMigrationsDir = path.join(rootDir, 'scripts', 'migrations');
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

  // Rule 9: 严禁在废弃目录 scripts/migrations/ 新增任何 .sql 迁移文件
  if (fs.existsSync(legacyMigrationsDir)) {
    const legacySqlFiles = fs
      .readdirSync(legacyMigrationsDir)
      .filter((name) => name.endsWith('.sql'))
      .sort();
    for (const fileName of legacySqlFiles) {
      violations.push({
        rule: 'legacy-scripts-migrations-forbidden',
        file: `scripts/migrations/${fileName}`,
        line: 1,
        message: `Forbidden SQL migration file under deprecated directory scripts/migrations/${fileName}; place all migrations in migrations/`,
      });
    }
  }

  return {
    checkedJsFiles: jsFiles.length,
    checkedMigrations: migrationFiles.length,
    violations,
  };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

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
