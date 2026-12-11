import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, relative } from 'node:path';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// 支持标准路由注册 app.post('/path', ...) 与链式路由 app.get(...).post('/path', ...)
// 强制要求路径字面量后紧跟第二个参数分隔逗号 ','，排除 map.delete('k') / bucket.delete('k') 等单参方法调用
const WRITE_ROUTE_REGEX =
  /(?:\b[A-Za-z_$][\w$]*|\))\s*\.\s*(post|put|patch|delete)\(\s*(['"`])((?:\/|\*)[^'"`]*)\2\s*,/g;

// 支持 .on(['PUT', 'PATCH'], '/:id', ...)、单字符串 .on('POST', '/:id', ...) 以及多路径数组 .on('POST', ['/a', '/b'], ...)（含链式调用）
const WRITE_ROUTE_ON_REGEX =
  /(?:\b[A-Za-z_$][\w$]*|\))\s*\.\s*on\(\s*(\[[^\]]+\]|['"`][^'"`]+['"`])\s*,\s*(\[[^\]]+\]|['"`][^'"`]+['"`])\s*,/g;

/**
 * 剥离 JS 单行/块注释但保留字符串字面量，防止注释中的示例代码产生伪路由
 */
function stripCommentsPreservingStrings(source = '') {
  return String(source).replace(
    /(['"`])(?:\\[\s\S]|(?!\1)[\s\S])*\1|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (token, quote) => (quote ? token : ' ')
  );
}

function extractStringLiterals(expr = '') {
  return [...String(expr).matchAll(/['"`]([^'"`]+)['"`]/g)].map((item) => item[1]);
}

function walk(dir, predicate, output = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      walk(fullPath, predicate, output);
      continue;
    }
    if (predicate(fullPath)) {
      output.push(fullPath);
    }
  }
  return output;
}

export function extractWriteRoutesFromSource(source, file = '') {
  const cleanSource = stripCommentsPreservingStrings(source);
  const discovered = [];

  for (const match of cleanSource.matchAll(WRITE_ROUTE_REGEX)) {
    discovered.push({
      index: match.index ?? 0,
      file,
      method: match[1].toUpperCase(),
      path: match[3],
    });
  }

  for (const match of cleanSource.matchAll(WRITE_ROUTE_ON_REGEX)) {
    const methods = extractStringLiterals(match[1])
      .map((m) => m.trim().toUpperCase())
      .filter((m) => WRITE_METHODS.has(m));
    const paths = extractStringLiterals(match[2])
      .map((p) => p.trim())
      .filter((p) => p.startsWith('/') || p.startsWith('*'));

    for (const method of methods) {
      for (const path of paths) {
        discovered.push({
          index: match.index ?? 0,
          file,
          method,
          path,
        });
      }
    }
  }

  discovered.sort((a, b) => a.index - b.index);

  const seen = new Set();
  const routes = [];
  for (const item of discovered) {
    const dedupeKey = `${item.file}::${item.method} ${item.path}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    routes.push({
      file: item.file,
      method: item.method,
      path: item.path,
    });
  }
  return routes;
}

export async function extractWriteRoutesFromFile(filePath) {
  const absPath = resolve(filePath);
  const relPath = relative(process.cwd(), absPath).replace(/\\/g, '/');
  const source = readFileSync(absPath, 'utf8');
  return extractWriteRoutesFromSource(source, relPath);
}

export async function extractWriteRoutesFromTree(rootDir = 'functions/lib/hono/routes') {
  const absRoot = resolve(rootDir);
  if (!statSync(absRoot).isDirectory()) return [];
  const files = walk(absRoot, (fullPath) => fullPath.endsWith('.js'));
  const routes = [];
  for (const file of files) {
    const rel = relative(process.cwd(), file).replace(/\\/g, '/');
    routes.push(...extractWriteRoutesFromSource(readFileSync(file, 'utf8'), rel));
  }
  return routes;
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const routes = await extractWriteRoutesFromTree(process.argv[2] || 'functions/lib/hono/routes');
  console.log(JSON.stringify(routes, null, 2));
}
