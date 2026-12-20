import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const SCAN_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue']);
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', '__tests__', '__mocks__']);
const DEFAULT_SRC_DIR = 'src';

/**
 * 收紧后的精确函数级豁免边界（彻底移除整文件无条件豁免）：
 * - `src/composables/useAuth.ts`：仅允许已核准的会话底层辅助函数（refreshSession / checkAuth / authFetch / logout / logoutAll）发起原生 fetch，且禁止 XHR/sendBeacon；
 * - `src/composables/useUploadQueue.ts`：仅允许带 401 单飞刷新与幂等键的 `uploadFile` 使用 XHR 监听上传进度，禁止裸 fetch/sendBeacon。
 */
export const APPROVED_FILE_FUNCTION_EXEMPTIONS = Object.freeze({
  'src/composables/useAuth.ts': {
    allowedKinds: new Set(['fetch']),
    allowedFunctions: new Set([
      'refreshSession',
      'checkAuth',
      'authFetch',
      'logout',
      'logoutAll',
    ]),
  },
  'src/composables/useUploadQueue.ts': {
    allowedKinds: new Set(['xhr']),
    allowedFunctions: new Set(['uploadFile']),
  },
});

const PROTECTED_LITERAL_PATTERNS = [/\/api\/manage\b/i, /\/api\/sales\b/i, /\/api\/v1\b/i];

const PUBLIC_API_KEYS = new Set(['PUBLIC_GALLERY', 'PUBLIC_SPACE', 'TURNSTILE_VERIFY']);

const HTTP_METHOD_VERBS = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
]);

const normalizePath = (filePath) => filePath.replace(/\\/g, '/');
const shouldScanFile = (filePath) => SCAN_EXTENSIONS.has(path.extname(filePath).toLowerCase());

async function collectFiles(rootDir) {
  let entries;
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];

  for (const entry of entries) {
    if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(fullPath)));
      continue;
    }
    if (entry.isFile() && shouldScanFile(fullPath)) {
      files.push(fullPath);
    }
  }

  return files;
}

function extractScriptSegments(source, filePath) {
  if (!filePath.endsWith('.vue')) {
    return [{ code: source, lineOffset: 0 }];
  }
  const segments = [];
  const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/g;
  for (const match of source.matchAll(scriptRe)) {
    const openTagEnd = match[0].indexOf('>');
    const contentStart = (match.index ?? 0) + openTagEnd + 1;
    const lineOffset = source.slice(0, contentStart).split(/\r?\n/).length - 1;
    segments.push({
      code: match[1] || '',
      lineOffset,
    });
  }
  return segments;
}

function unwrapExpression(expr) {
  let current = expr;
  while (current) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isAwaitExpression(current) ||
      (typeof ts.isSatisfiesExpression === 'function' && ts.isSatisfiesExpression(current))
    ) {
      current = current.expression;
      continue;
    }
    break;
  }
  return current;
}

function readPropertyChain(node) {
  const parts = [];
  let current = unwrapExpression(node);
  while (current && ts.isPropertyAccessExpression(current)) {
    parts.unshift(current.name.text);
    current = unwrapExpression(current.expression);
  }
  if (current && ts.isIdentifier(current)) {
    parts.unshift(current.text);
    return parts;
  }
  return null;
}

function matchesProtectedLiteral(text) {
  if (typeof text !== 'string' || !text) return false;
  return PROTECTED_LITERAL_PATTERNS.some((pattern) => pattern.test(text));
}

function matchesProtectedApiChain(parts) {
  if (!parts || parts.length < 2 || parts[0] !== 'API') {
    return false;
  }
  const key = parts[1];
  if (PUBLIC_API_KEYS.has(key)) {
    return false;
  }
  return /^[A-Z0-9_]+$/.test(key);
}

function tryEvaluateStaticString(expr, ctx, seenVars = new Set()) {
  const node = unwrapExpression(expr);
  if (!node) return null;

  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isIdentifier(node)) {
    if (node.text === 'API_PREFIX') return '/api/manage';
    if (seenVars.has(node.text)) return null;
    const exprs = ctx.getVarExprs(node.text);
    if (exprs.length === 1) {
      const nextSeen = new Set(seenVars);
      nextSeen.add(node.text);
      return tryEvaluateStaticString(exprs[0], ctx, nextSeen);
    }
    return null;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = tryEvaluateStaticString(node.left, ctx, seenVars);
    const right = tryEvaluateStaticString(node.right, ctx, seenVars);
    if (left !== null && right !== null) {
      return `${left}${right}`;
    }
    return null;
  }
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      const val = tryEvaluateStaticString(span.expression, ctx, seenVars);
      out += val !== null ? val : '${expr}';
      out += span.literal.text;
    }
    return out;
  }
  return null;
}

function isNewXhrExpression(expr) {
  const node = unwrapExpression(expr);
  if (!node || !ts.isNewExpression(node)) return false;
  const chain = readPropertyChain(node.expression);
  if (!chain) return false;
  const last = chain[chain.length - 1];
  if (last !== 'XMLHttpRequest') return false;
  return (
    chain.length === 1 ||
    (chain.length === 2 && (chain[0] === 'window' || chain[0] === 'globalThis' || chain[0] === 'self'))
  );
}

function addToMapArray(map, key, value) {
  if (!map.has(key)) {
    map.set(key, []);
  }
  map.get(key).push(value);
}

function collectFunctionReturnInfo(fnNode) {
  const returnExprs = [];
  const localVars = new Map();

  if (!fnNode.body) {
    return { returnExprs, localVars };
  }

  if (!ts.isBlock(fnNode.body)) {
    returnExprs.push(fnNode.body);
    return { returnExprs, localVars };
  }

  function visitBody(node) {
    // 不跨入嵌套函数体收集外层 return，但嵌套具名函数仍由顶层收集器记录
    if (
      node !== fnNode.body &&
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node))
    ) {
      return;
    }

    if (ts.isReturnStatement(node) && node.expression) {
      returnExprs.push(node.expression);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      addToMapArray(localVars, node.name.text, node.initializer);
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      addToMapArray(localVars, node.left.text, node.right);
    }

    ts.forEachChild(node, visitBody);
  }

  visitBody(fnNode.body);
  return { returnExprs, localVars };
}

function collectFileBindings(sourceFile) {
  const varExprs = new Map();
  const funcReturns = new Map();
  const xhrVars = new Set();

  function recordFunc(name, fnNode) {
    if (!name) return;
    const info = collectFunctionReturnInfo(fnNode);
    if (!funcReturns.has(name)) {
      funcReturns.set(name, []);
    }
    funcReturns.get(name).push(info);
  }

  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const name = node.name.text;
      const init = unwrapExpression(node.initializer);
      addToMapArray(varExprs, name, init);
      if (isNewXhrExpression(init)) {
        xhrVars.add(name);
      }
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        recordFunc(name, init);
      }
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const rhs = unwrapExpression(node.right);
      if (ts.isIdentifier(node.left)) {
        const name = node.left.text;
        addToMapArray(varExprs, name, rhs);
        if (isNewXhrExpression(rhs)) {
          xhrVars.add(name);
        }
        if (ts.isArrowFunction(rhs) || ts.isFunctionExpression(rhs)) {
          recordFunc(name, rhs);
        }
      } else if (ts.isPropertyAccessExpression(node.left) && isNewXhrExpression(rhs)) {
        xhrVars.add(node.left.name.text);
      }
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      recordFunc(node.name.text, node);
    } else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
      recordFunc(node.name.text, node);
    } else if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)) {
      const init = unwrapExpression(node.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        recordFunc(node.name.text, init);
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { varExprs, funcReturns, xhrVars };
}

function createEvalContext(varExprs, funcReturns, localVarOverlay = null) {
  return {
    getVarExprs(name) {
      const results = [];
      if (localVarOverlay && localVarOverlay.has(name)) {
        results.push(...localVarOverlay.get(name));
      }
      if (varExprs.has(name)) {
        results.push(...varExprs.get(name));
      }
      return results;
    },
    funcReturns,
    varExprs,
  };
}

function isProtectedExpression(expr, ctx, seenVars = new Set(), seenFuncs = new Set()) {
  const node = unwrapExpression(expr);
  if (!node) return false;

  const staticStr = tryEvaluateStaticString(node, ctx, seenVars);
  if (staticStr !== null && matchesProtectedLiteral(staticStr)) {
    return true;
  }

  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return matchesProtectedLiteral(node.text);
  }

  if (ts.isTemplateExpression(node)) {
    if (matchesProtectedLiteral(node.head.text)) return true;
    for (const span of node.templateSpans) {
      if (matchesProtectedLiteral(span.literal.text)) return true;
      if (isProtectedExpression(span.expression, ctx, new Set(seenVars), new Set(seenFuncs))) {
        return true;
      }
    }
    return false;
  }

  if (ts.isIdentifier(node)) {
    if (node.text === 'API_PREFIX') return true;
    if (seenVars.has(node.text)) return false;
    const nextSeen = new Set(seenVars);
    nextSeen.add(node.text);
    const assigned = ctx.getVarExprs(node.text);
    return assigned.some((candidate) =>
      isProtectedExpression(candidate, ctx, nextSeen, new Set(seenFuncs))
    );
  }

  if (ts.isPropertyAccessExpression(node)) {
    const chain = readPropertyChain(node);
    if (matchesProtectedApiChain(chain)) {
      return true;
    }
    return false;
  }

  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (
      op === ts.SyntaxKind.PlusToken ||
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.QuestionQuestionToken ||
      op === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      return (
        isProtectedExpression(node.left, ctx, new Set(seenVars), new Set(seenFuncs)) ||
        isProtectedExpression(node.right, ctx, new Set(seenVars), new Set(seenFuncs))
      );
    }
    return false;
  }

  if (ts.isConditionalExpression(node)) {
    return (
      isProtectedExpression(node.whenTrue, ctx, new Set(seenVars), new Set(seenFuncs)) ||
      isProtectedExpression(node.whenFalse, ctx, new Set(seenVars), new Set(seenFuncs))
    );
  }

  if (ts.isNewExpression(node)) {
    const chain = readPropertyChain(node.expression);
    const ctorName = chain?.[chain.length - 1];
    if ((ctorName === 'URL' || ctorName === 'Request') && node.arguments?.length) {
      return isProtectedExpression(node.arguments[0], ctx, new Set(seenVars), new Set(seenFuncs));
    }
    return false;
  }

  if (ts.isCallExpression(node)) {
    const callee = unwrapExpression(node.expression);
    const chain = readPropertyChain(callee);

    if (matchesProtectedApiChain(chain)) {
      return true;
    }

    // 字符串拼接/编码包装方法：str.concat(...), encodeURI(...), String(...)
    if (ts.isPropertyAccessExpression(callee)) {
      const methodName = callee.name.text;
      if (methodName === 'concat' || methodName === 'trim' || methodName === 'replace') {
        if (isProtectedExpression(callee.expression, ctx, new Set(seenVars), new Set(seenFuncs))) {
          return true;
        }
        if (
          node.arguments.some((arg) =>
            isProtectedExpression(arg, ctx, new Set(seenVars), new Set(seenFuncs))
          )
        ) {
          return true;
        }
      }
    }

    if (chain) {
      const fnName = chain[chain.length - 1];
      if (
        (fnName === 'String' || fnName === 'encodeURI' || fnName === 'encodeURIComponent') &&
        node.arguments.length > 0
      ) {
        return isProtectedExpression(node.arguments[0], ctx, new Set(seenVars), new Set(seenFuncs));
      }

      // 追踪函数调用返回值（防止 const getUrl = () => '/api/manage/x'; fetch(getUrl()) 绕过）
      if (ctx.funcReturns.has(fnName) && !seenFuncs.has(fnName)) {
        const nextSeenFuncs = new Set(seenFuncs);
        nextSeenFuncs.add(fnName);
        for (const fnInfo of ctx.funcReturns.get(fnName)) {
          const fnCtx = createEvalContext(ctx.varExprs, ctx.funcReturns, fnInfo.localVars);
          if (
            fnInfo.returnExprs.some((retExpr) =>
              isProtectedExpression(retExpr, fnCtx, new Set(), nextSeenFuncs)
            )
          ) {
            return true;
          }
        }
      }
    }

    // 立即执行函数 (function() { return '/api/manage/x'; })() 或 (() => '/api/manage/x')()
    if (ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) {
      const fnInfo = collectFunctionReturnInfo(callee);
      const fnCtx = createEvalContext(ctx.varExprs, ctx.funcReturns, fnInfo.localVars);
      if (
        fnInfo.returnExprs.some((retExpr) =>
          isProtectedExpression(retExpr, fnCtx, new Set(), new Set(seenFuncs))
        )
      ) {
        return true;
      }
    }

    return false;
  }

  return false;
}

function getEnclosingFunctionName(node) {
  if (ts.isFunctionDeclaration(node) && node.name) {
    return node.name.text;
  }
  if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
    return node.name.text;
  }
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    if (node.name && ts.isIdentifier(node.name)) {
      return node.name.text;
    }
    const parent = node.parent;
    if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
      return parent.name.text;
    }
    if (parent && ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name)) {
      return parent.name.text;
    }
    if (
      parent &&
      ts.isBinaryExpression(parent) &&
      parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(parent.left)
    ) {
      return parent.left.text;
    }
  }
  return null;
}

function classifyTransportCall(callExpr, xhrVars) {
  const callee = unwrapExpression(callExpr.expression);
  const chain = readPropertyChain(callee);

  // 1. fetch(...) / window.fetch(...) / globalThis.fetch(...) / self.fetch(...)
  if (chain) {
    const isDirectFetch =
      (chain.length === 1 && chain[0] === 'fetch') ||
      (chain.length === 2 &&
        (chain[0] === 'window' || chain[0] === 'globalThis' || chain[0] === 'self') &&
        chain[1] === 'fetch');
    if (isDirectFetch && callExpr.arguments.length >= 1) {
      return { kind: 'fetch', urlArg: callExpr.arguments[0] };
    }

    // 2. navigator.sendBeacon(...) / window.navigator.sendBeacon(...) / globalThis.navigator.sendBeacon(...)
    const isSendBeacon =
      (chain.length === 2 && chain[0] === 'navigator' && chain[1] === 'sendBeacon') ||
      (chain.length === 3 &&
        (chain[0] === 'window' || chain[0] === 'globalThis' || chain[0] === 'self') &&
        chain[1] === 'navigator' &&
        chain[2] === 'sendBeacon');
    if (isSendBeacon && callExpr.arguments.length >= 1) {
      return { kind: 'sendBeacon', urlArg: callExpr.arguments[0] };
    }
  }

  // 3. XMLHttpRequest.open(method, url, ...)
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'open' && callExpr.arguments.length >= 2) {
    const receiver = unwrapExpression(callee.expression);
    const receiverChain = readPropertyChain(receiver);
    const receiverName = receiverChain?.[receiverChain.length - 1] || '';
    const firstArg = unwrapExpression(callExpr.arguments[0]);
    const isHttpMethodArg =
      ts.isStringLiteral(firstArg) && HTTP_METHOD_VERBS.has(firstArg.text.toUpperCase());

    if (
      isNewXhrExpression(receiver) ||
      (receiverName && xhrVars.has(receiverName)) ||
      /xhr/i.test(receiverName) ||
      isHttpMethodArg
    ) {
      return { kind: 'xhr', urlArg: callExpr.arguments[1] };
    }
  }

  return null;
}

function isApprovedScopedExemption(relativeFile, kind, functionStack) {
  const rule = APPROVED_FILE_FUNCTION_EXEMPTIONS[relativeFile];
  if (!rule) return false;
  if (!rule.allowedKinds.has(kind)) return false;
  return functionStack.some((fnName) => rule.allowedFunctions.has(fnName));
}

function collectScopeDirectBindings(containerNode) {
  const bindings = new Map();
  const statements = ts.isSourceFile(containerNode)
    ? containerNode.statements
    : ts.isBlock(containerNode)
      ? containerNode.statements
      : [];

  function scanNodeForCurrentScope(node) {
    // 不跨入子函数或子块（子块由自己的作用域帧处理，但允许同函数内 if/try 块对当前作用域变量重新赋值）
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node)
    ) {
      return;
    }

    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      addToMapArray(bindings, node.name.text, unwrapExpression(node.initializer));
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      addToMapArray(bindings, node.left.text, unwrapExpression(node.right));
    }

    if (ts.isBlock(node) && node !== containerNode) {
      // 仅收集子块里对外部变量的赋值（不把子块局部 const/let 混入外层作用域）
      function scanBlockReassignments(inner) {
        if (
          ts.isFunctionDeclaration(inner) ||
          ts.isFunctionExpression(inner) ||
          ts.isArrowFunction(inner) ||
          ts.isMethodDeclaration(inner)
        ) {
          return;
        }
        if (
          ts.isBinaryExpression(inner) &&
          inner.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isIdentifier(inner.left)
        ) {
          addToMapArray(bindings, inner.left.text, unwrapExpression(inner.right));
        }
        ts.forEachChild(inner, scanBlockReassignments);
      }
      scanBlockReassignments(node);
      return;
    }

    ts.forEachChild(node, scanNodeForCurrentScope);
  }

  for (const stmt of statements) {
    scanNodeForCurrentScope(stmt);
  }
  return bindings;
}

function createScopedEvalContext(scopeStack, funcReturns, fallbackVarExprs) {
  return {
    getVarExprs(name) {
      for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
        const frame = scopeStack[i];
        if (frame.has(name)) {
          return frame.get(name);
        }
      }
      return [];
    },
    funcReturns,
    varExprs: fallbackVarExprs,
  };
}

function detectViolations({ source, file, rootDir }) {
  const relativeFile = normalizePath(path.relative(rootDir, file));
  const segments = extractScriptSegments(source, file);
  const violations = [];

  for (const { code, lineOffset } of segments) {
    if (!code.trim()) continue;
    const sourceFile = ts.createSourceFile(
      file,
      code,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    );
    const { varExprs, funcReturns, xhrVars } = collectFileBindings(sourceFile);

    const functionStack = [];
    const scopeStack = [collectScopeDirectBindings(sourceFile)];

    function visit(node) {
      const enteredFn = getEnclosingFunctionName(node);
      if (enteredFn) {
        functionStack.push(enteredFn);
      }

      const pushedScope = ts.isBlock(node);
      if (pushedScope) {
        scopeStack.push(collectScopeDirectBindings(node));
      }

      if (ts.isCallExpression(node)) {
        const transport = classifyTransportCall(node, xhrVars);
        if (transport) {
          const ctx = createScopedEvalContext(scopeStack, funcReturns, varExprs);
          const isProtected = isProtectedExpression(transport.urlArg, ctx);
          if (isProtected && !isApprovedScopedExemption(relativeFile, transport.kind, functionStack)) {
            const { line: localLine } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
            const preview = node
              .getText(sourceFile)
              .split(/\r?\n/)
              .slice(0, 4)
              .map((s) => s.trim())
              .join(' ')
              .trim();
            violations.push({
              file: relativeFile,
              line: lineOffset + localLine + 1,
              kind: transport.kind,
              snippet: preview,
            });
          }
        }
      }

      ts.forEachChild(node, visit);

      if (pushedScope) {
        scopeStack.pop();
      }
      if (enteredFn) {
        functionStack.pop();
      }
    }

    visit(sourceFile);
  }

  return violations;
}

export async function scanForDirectProtectedFetch({
  rootDir = process.cwd(),
  srcDir = DEFAULT_SRC_DIR,
  allowlist = [],
} = {}) {
  const sourceRoot = path.resolve(rootDir, srcDir);
  const allow = new Set(allowlist.map((item) => normalizePath(item)));

  const files = await collectFiles(sourceRoot);
  const violations = [];

  for (const file of files) {
    const relativeFile = normalizePath(path.relative(rootDir, file));
    if (allow.has(relativeFile)) continue;

    const source = await fs.readFile(file, 'utf8');
    violations.push(...detectViolations({ source, file, rootDir }));
  }

  return violations.sort((a, b) => {
    if (a.file === b.file) return a.line - b.line;
    return a.file.localeCompare(b.file);
  });
}

async function main() {
  const violations = await scanForDirectProtectedFetch();

  if (violations.length === 0) {
    console.log('[check-direct-protected-fetch] PASS: no direct protected fetch usage found.');
    return;
  }

  console.error('[check-direct-protected-fetch] FAIL: direct protected fetch detected.');
  for (const item of violations) {
    console.error(`- [${item.kind}] ${item.file}:${item.line}`);
    console.error(`  ${item.snippet}`);
  }
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
