import { pathToFileURL } from 'node:url';
import { relative, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import {
  extractPagesWriteRoutesFromSource,
  extractPagesWriteRoutesFromTree,
  extractWriteRoutesFromFile,
  extractWriteRoutesFromTree,
  pagesFileToRoutePath,
} from './extract-write-routes.mjs';
import {
  normalizeAuditRouteFile,
  normalizeAuditRouteKey,
} from '../../functions/lib/hono/_shared/audit-route-contract.js';
import { ignoredAuditRoutes } from '../../functions/lib/hono/_shared/audit-route-exclusions.js';

const routeRoots = [
  'functions/lib/hono/routes/manage',
  'functions/lib/hono/routes/sales',
  'functions/lib/hono/routes/v1',
];

const pagesRouteRoots = ['functions/api'];

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const PAGES_METHOD_EXPORTS = new Map([
  ['onRequestPost', 'POST'],
  ['onRequestPut', 'PUT'],
  ['onRequestPatch', 'PATCH'],
  ['onRequestDelete', 'DELETE'],
]);

const ignoredRoutes = new Set(ignoredAuditRoutes.map((route) => normalizeAuditRouteKey(route)));

function toWorkspaceRelativeFile(file) {
  return normalizeAuditRouteFile(relative(process.cwd(), resolve(file)));
}

export async function loadDeclarations(file) {
  const moduleUrl = pathToFileURL(resolve(file)).href;
  const mod = await import(moduleUrl);
  return Array.isArray(mod.auditRouteDeclarations) ? mod.auditRouteDeclarations : [];
}

function collectStringLiteralsFromAstNode(node, constStringMap = new Map()) {
  const out = new Set();
  function walk(n) {
    if (!n) return;
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      out.add(n.text);
      return;
    }
    if (ts.isIdentifier(n) && constStringMap.has(n.text)) {
      for (const s of constStringMap.get(n.text)) {
        out.add(s);
      }
      return;
    }
    ts.forEachChild(n, walk);
  }
  walk(node);
  return out;
}

function collectAuditCallTuplesInAstNode(rootNode, sf, helperMap, constStringMap, visited = new Set()) {
  const calls = [];
  function visit(n) {
    if (!n) return;
    if (ts.isCallExpression(n)) {
      const expr = n.expression;
      const isScheduleCall =
        (ts.isIdentifier(expr) && expr.text === 'scheduleAuditEvent') ||
        (ts.isPropertyAccessExpression(expr) && expr.name.text === 'scheduleAuditEvent');

      if (isScheduleCall) {
        const tuple = {
          action: new Set(),
          domain: new Set(),
          targetType: new Set(),
          severity: new Set(),
        };
        const payloadArg = n.arguments[1];
        if (payloadArg && ts.isObjectLiteralExpression(payloadArg)) {
          for (const prop of payloadArg.properties) {
            if (ts.isPropertyAssignment(prop)) {
              const name = prop.name.getText(sf).replace(/^['"]|['"]$/g, '');
              if (tuple[name]) {
                for (const lit of collectStringLiteralsFromAstNode(prop.initializer, constStringMap)) {
                  tuple[name].add(lit);
                }
              }
            } else if (ts.isShorthandPropertyAssignment(prop)) {
              const name = prop.name.text;
              if (tuple[name] && constStringMap.has(name)) {
                for (const lit of constStringMap.get(name)) {
                  tuple[name].add(lit);
                }
              }
            }
          }
        }
        calls.push(tuple);
      } else if (
        ts.isIdentifier(expr) &&
        helperMap.has(expr.text) &&
        !visited.has(expr.text)
      ) {
        visited.add(expr.text);
        calls.push(
          ...collectAuditCallTuplesInAstNode(
            helperMap.get(expr.text),
            sf,
            helperMap,
            constStringMap,
            visited
          )
        );
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(rootNode);
  return calls;
}

/**
 * AST 精确解析全文件中所有 `scheduleAuditEvent(c, { ... })` 调用的指定属性字面量（消除旧版 2000 字符截断窗口）。
 */
export function extractScheduledAuditPropertyLiterals(source = '', propertyName = 'action') {
  const sf = ts.createSourceFile('route.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const calls = collectAuditCallTuplesInAstNode(sf, sf, new Map(), new Map());
  const values = new Set();
  for (const call of calls) {
    if (call[propertyName]) {
      for (const v of call[propertyName]) {
        values.add(v);
      }
    }
  }
  return values;
}

export function extractScheduledAuditActionsFromSource(source = '') {
  return extractScheduledAuditPropertyLiterals(source, 'action');
}

/**
 * SOTA AST 路由 handler 块级精准审计绑定分析器：
 * 为单个路由文件中每条写路由（`METHOD /path`）精准绑定其自身 handler（含被调用的本文件 helper）
 * 内部的全部 `scheduleAuditEvent(c, { action, domain, targetType, severity })` 调用四元组，
 * 彻底根除“同文件其他路由的审计调用替未审计路由背书”的并集漏检漏洞。
 */
export function extractRouteHandlerAuditBindings(source = '', file = '') {
  const sf = ts.createSourceFile(file || 'route.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const helperMap = new Map();
  const constStringMap = new Map();

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      helperMap.set(stmt.name.text, stmt);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        if (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) {
          helperMap.set(decl.name.text, decl.initializer);
        } else if (
          ts.isStringLiteral(decl.initializer) ||
          ts.isNoSubstitutionTemplateLiteral(decl.initializer)
        ) {
          constStringMap.set(decl.name.text, new Set([decl.initializer.text]));
        }
      }
    }
  }

  const handlersByRouteKey = new Map();
  const addHandlerNodes = (method, routePath, nodes) => {
    const key = normalizeAuditRouteKey({ method, path: routePath });
    const list = handlersByRouteKey.get(key) || [];
    list.push(...nodes);
    handlersByRouteKey.set(key, list);
  };

  // 1) Hono 写路由（.post/.put/.patch/.delete 及 .on）
  function visitHonoRoutes(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const methodLower = node.expression.name.text.toLowerCase();
      if (['post', 'put', 'patch', 'delete'].includes(methodLower) && node.arguments.length >= 2) {
        const pathArg = node.arguments[0];
        if (ts.isStringLiteral(pathArg) || ts.isNoSubstitutionTemplateLiteral(pathArg)) {
          const routePath = pathArg.text;
          if (routePath.startsWith('/') || routePath.startsWith('*')) {
            addHandlerNodes(methodLower.toUpperCase(), routePath, node.arguments.slice(1));
          }
        }
      } else if (methodLower === 'on' && node.arguments.length >= 3) {
        const methods = [...collectStringLiteralsFromAstNode(node.arguments[0], constStringMap)]
          .map((m) => m.trim().toUpperCase())
          .filter((m) => WRITE_METHODS.has(m));
        const paths = [...collectStringLiteralsFromAstNode(node.arguments[1], constStringMap)]
          .map((p) => p.trim())
          .filter((p) => p.startsWith('/') || p.startsWith('*'));
        for (const method of methods) {
          for (const routePath of paths) {
            addHandlerNodes(method, routePath, node.arguments.slice(2));
          }
        }
      }
    }
    ts.forEachChild(node, visitHonoRoutes);
  }
  visitHonoRoutes(sf);

  // 2) Pages 文件式写路由（onRequestPost / Put / Patch / Delete 及处理写方法的 onRequest）
  const pagesPath = pagesFileToRoutePath(file);
  for (const stmt of sf.statements) {
    const isExported = Boolean(stmt.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword));
    if (!isExported) continue;
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      if (PAGES_METHOD_EXPORTS.has(name)) {
        addHandlerNodes(PAGES_METHOD_EXPORTS.get(name), pagesPath, [stmt]);
      } else if (name === 'onRequest') {
        for (const route of extractPagesWriteRoutesFromSource(source, file)) {
          addHandlerNodes(route.method, route.path, [stmt]);
        }
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const name = decl.name.text;
        if (PAGES_METHOD_EXPORTS.has(name)) {
          addHandlerNodes(PAGES_METHOD_EXPORTS.get(name), pagesPath, [decl.initializer]);
        } else if (name === 'onRequest') {
          for (const route of extractPagesWriteRoutesFromSource(source, file)) {
            addHandlerNodes(route.method, route.path, [decl.initializer]);
          }
        }
      }
    }
  }

  const bindingsByRouteKey = new Map();
  for (const [routeKey, handlerNodes] of handlersByRouteKey.entries()) {
    const calls = [];
    for (const handlerNode of handlerNodes) {
      const targetNode =
        ts.isIdentifier(handlerNode) && helperMap.has(handlerNode.text)
          ? helperMap.get(handlerNode.text)
          : handlerNode;
      calls.push(...collectAuditCallTuplesInAstNode(targetNode, sf, helperMap, constStringMap, new Set()));
    }
    bindingsByRouteKey.set(routeKey, calls);
  }

  return bindingsByRouteKey;
}

/**
 * 校验单个路由文件源码与其 `auditRouteDeclarations` 的路由级精准审计覆盖。
 */
export function verifyFileAuditCoverage({
  file,
  source,
  discoveredRoutes,
  declarations = [],
  ignoredRouteKeys = ignoredRoutes,
}) {
  const violations = [];
  const discoveredKeys = new Set(
    discoveredRoutes.map((route) =>
      normalizeAuditRouteKey({ file, method: route.method, path: route.path })
    )
  );
  const declaredKeys = new Set(
    declarations.map((route) =>
      normalizeAuditRouteKey({ file, method: route.method, path: route.path })
    )
  );

  for (const route of discoveredRoutes) {
    const scopedKey = normalizeAuditRouteKey({ file, method: route.method, path: route.path });
    const shortKey = normalizeAuditRouteKey({ method: route.method, path: route.path });
    if (ignoredRouteKeys.has(scopedKey)) {
      continue;
    }
    if (!declaredKeys.has(scopedKey)) {
      violations.push(`${file} missing declaration for ${shortKey}`);
    }
  }

  const routeAuditBindings = extractRouteHandlerAuditBindings(source, file);
  const staticDeclarations = declarations.filter(
    (declaration) => declaration.runtimeAssertionLevel !== 'runtime'
  );

  for (const declaration of declarations) {
    const scopedKey = normalizeAuditRouteKey({
      file,
      method: declaration.method,
      path: declaration.path,
    });
    const shortKey = normalizeAuditRouteKey({
      method: declaration.method,
      path: declaration.path,
    });
    if (ignoredRouteKeys.has(scopedKey)) {
      continue;
    }
    if (!discoveredKeys.has(scopedKey)) {
      violations.push(`${file} has stale declaration for ${shortKey}`);
      continue;
    }
    if (declaration.runtimeAssertionLevel === 'runtime') {
      continue;
    }

    const handlerCalls = routeAuditBindings.get(shortKey) || [];
    if (handlerCalls.length === 0) {
      violations.push(
        `${file} route ${shortKey} handler block has no scheduleAuditEvent call (action=${declaration.action})`
      );
      continue;
    }

    const hasExactTupleMatch = handlerCalls.some(
      (call) =>
        call.action.has(declaration.action) &&
        call.domain.has(declaration.domain) &&
        call.targetType.has(declaration.targetType) &&
        call.severity.has(declaration.severity)
    );

    if (!hasExactTupleMatch) {
      const missingFields = [];
      if (!handlerCalls.some((c) => c.action.has(declaration.action))) {
        missingFields.push(`action=${declaration.action}`);
      }
      if (!handlerCalls.some((c) => c.domain.has(declaration.domain))) {
        missingFields.push(`domain=${declaration.domain}`);
      }
      if (!handlerCalls.some((c) => c.targetType.has(declaration.targetType))) {
        missingFields.push(`targetType=${declaration.targetType}`);
      }
      if (!handlerCalls.some((c) => c.severity.has(declaration.severity))) {
        missingFields.push(`severity=${declaration.severity}`);
      }
      const detail =
        missingFields.length > 0
          ? `missing ${missingFields.join(', ')}`
          : `no single scheduleAuditEvent call in handler matches tuple (${declaration.action}, ${declaration.domain}, ${declaration.targetType}, ${declaration.severity})`;
      violations.push(`${file} route ${shortKey} audit binding mismatch: ${detail}`);
    }
  }

  if (
    staticDeclarations.length > 0 &&
    !source.includes('scheduleAuditEvent(') &&
    !source.includes('logAudit(')
  ) {
    violations.push(`${file} declares audit routes but has no visible audit call site`);
  }

  return violations;
}

async function discoverAllWriteRoutes() {
  const honoRoutes = (
    await Promise.all(routeRoots.map((root) => extractWriteRoutesFromTree(root)))
  ).flat();
  const pagesRoutes = (
    await Promise.all(pagesRouteRoots.map((root) => extractPagesWriteRoutesFromTree(root)))
  ).flat();
  return { honoRoutes, pagesRoutes, allRoutes: [...honoRoutes, ...pagesRoutes] };
}

export async function collectAuditCoverageViolations() {
  const violations = [];
  const { honoRoutes, pagesRoutes, allRoutes } = await discoverAllWriteRoutes();
  const honoFileSet = new Set(honoRoutes.map((r) => toWorkspaceRelativeFile(r.file)));
  const pagesFileSet = new Set(pagesRoutes.map((r) => toWorkspaceRelativeFile(r.file)));
  const files = [...new Set(allRoutes.map((route) => toWorkspaceRelativeFile(route.file)).filter(Boolean))].sort();

  for (const file of files) {
    const source = readFileSync(resolve(file), 'utf8');
    const discoveredRoutes = [];
    if (honoFileSet.has(file)) {
      discoveredRoutes.push(...(await extractWriteRoutesFromFile(file)));
    }
    if (pagesFileSet.has(file)) {
      discoveredRoutes.push(...extractPagesWriteRoutesFromSource(source, file));
    }
    const declarations = await loadDeclarations(file);
    violations.push(
      ...verifyFileAuditCoverage({
        file,
        source,
        discoveredRoutes,
        declarations,
      })
    );
  }

  return violations;
}

export async function collectActiveRouteLegacyAuditUsage() {
  const { allRoutes } = await discoverAllWriteRoutes();
  const files = [...new Set(allRoutes.map((route) => toWorkspaceRelativeFile(route.file)).filter(Boolean))].sort();
  const usages = [];

  for (const file of files) {
    const source = readFileSync(resolve(file), 'utf8');
    if (source.includes('logAudit(')) {
      usages.push(file);
    }
  }

  return usages;
}

export async function buildAuditCoverageReport() {
  const { honoRoutes, pagesRoutes, allRoutes } = await discoverAllWriteRoutes();
  const routeFiles = [
    ...new Set(allRoutes.map((route) => toWorkspaceRelativeFile(route.file)).filter(Boolean)),
  ].sort();
  const honoRouteFiles = [
    ...new Set(honoRoutes.map((route) => toWorkspaceRelativeFile(route.file)).filter(Boolean)),
  ].sort();
  const pagesRouteFiles = [
    ...new Set(pagesRoutes.map((route) => toWorkspaceRelativeFile(route.file)).filter(Boolean)),
  ].sort();
  const violations = await collectAuditCoverageViolations();
  const legacyAuditRouteFiles = await collectActiveRouteLegacyAuditUsage();

  return {
    routeFileCount: routeFiles.length,
    honoRouteFileCount: honoRouteFiles.length,
    pagesRouteFileCount: pagesRouteFiles.length,
    routeFiles,
    pagesRouteFiles,
    ignoredRoutes: ignoredAuditRoutes,
    legacyAuditRouteFiles,
    violations,
  };
}

const isMain = import.meta.url === pathToFileURL(process.argv[1] || '').href;

if (isMain) {
  const report = await buildAuditCoverageReport();
  const violations = report.violations;
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(violations.length > 0 || report.legacyAuditRouteFiles.length > 0 ? 1 : 0);
  }
  if (violations.length > 0) {
    console.error('Audit coverage violations:');
    for (const violation of violations) {
      console.error(`- ${violation}`);
    }
    process.exit(1);
  }
  if (report.legacyAuditRouteFiles.length > 0) {
    console.error('Legacy route audit usage detected:');
    for (const file of report.legacyAuditRouteFiles) {
      console.error(`- ${file}`);
    }
    process.exit(1);
  }
  console.log(
    `Audit coverage OK (${report.routeFileCount} files checked: ${report.honoRouteFileCount} Hono + ${report.pagesRouteFileCount} Pages)`
  );
}

export { ignoredAuditRoutes };
