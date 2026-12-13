#!/usr/bin/env node
/**
 * Hono 路由遮蔽静态/运行态门禁（OUT-01）
 *
 * 加载真实 `functions/lib/hono/app.js` 的路由表（`app.routes`），按 HTTP Method 与注册顺序
 * 扫描全部端点路由，若先注册的参数路由（`:id`）或通配符路由（`*`）完全遮蔽了后注册的
 * 静态路由（如 `GET /:id` 遮蔽 `GET /logs`）或等价动态路由，立即报错阻断合入。
 *
 * 用法：
 *   node scripts/qa/check-hono-route-shadowing.mjs
 *   node scripts/qa/check-hono-route-shadowing.mjs --json
 */

import { pathToFileURL } from 'node:url';

function splitNormalizedSegments(routePath) {
  return String(routePath || '')
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter(Boolean);
}

function parseSegment(rawSegment) {
  if (rawSegment === '*') {
    return { type: 'wildcard', raw: rawSegment, regex: null, optional: false };
  }
  if (rawSegment.startsWith(':')) {
    const match = rawSegment.match(/^:([^{?]+)(?:\{(.+)\})?(\?)?$/);
    let regex = null;
    if (match?.[2]) {
      try {
        regex = new RegExp(`^${match[2]}$`);
      } catch {
        regex = null;
      }
    }
    return {
      type: 'param',
      raw: rawSegment,
      name: match?.[1] || rawSegment.slice(1),
      regex,
      optional: Boolean(match?.[3]),
    };
  }
  return { type: 'static', raw: rawSegment, regex: null, optional: false };
}

/**
 * 判断先注册的 `earlierPath` 是否会遮蔽后注册的 `laterPath`。
 *
 * 规则：
 * - 同路径不算遮蔽（Hono 中同路径常挂载多个中间件 + 终态处理器）；
 * - `earlierPath` 的每个段均能覆盖 `laterPath` 对应段（含通配符 `*`、无正则约束或正则命中目标静态段的 `:param`）；
 * - 若 `earlierPath` 为 `static` 而 `laterPath` 为 `:param`，属于正确的“静态优先”顺序，不构成遮蔽。
 */
export function doesRouteShadow(earlierPath, laterPath) {
  if (!earlierPath || !laterPath || earlierPath === laterPath) {
    return false;
  }

  const earlierSegments = splitNormalizedSegments(earlierPath).map(parseSegment);
  const laterSegments = splitNormalizedSegments(laterPath).map(parseSegment);

  let i = 0;
  while (i < earlierSegments.length && i < laterSegments.length) {
    const a = earlierSegments[i];
    const b = laterSegments[i];

    if (a.type === 'wildcard') {
      return true;
    }

    if (a.type === 'static') {
      if (b.type !== 'static' || a.raw !== b.raw) {
        return false;
      }
    } else if (a.type === 'param') {
      if (b.type === 'static') {
        if (a.regex && !a.regex.test(b.raw)) {
          return false;
        }
      } else if (b.type === 'param') {
        if (a.regex && (!b.regex || a.regex.source !== b.regex.source)) {
          return false;
        }
      } else {
        return false;
      }
    }
    i += 1;
  }

  if (i === earlierSegments.length && i === laterSegments.length) {
    return true;
  }
  if (i < earlierSegments.length && earlierSegments[i].type === 'wildcard') {
    return true;
  }
  if (i === laterSegments.length && earlierSegments.slice(i).every((seg) => seg.optional)) {
    return true;
  }

  return false;
}

/**
 * 从 Hono 实例中提取按注册顺序去重后的端点路由列表（自动排除 `app.use()` 中间件）
 */
export function extractEndpointRoutes(honoApp) {
  const routes = Array.isArray(honoApp?.routes) ? honoApp.routes : [];
  const endpoints = [];
  const seen = new Set();

  for (const route of routes) {
    const method = String(route?.method || '').toUpperCase();
    const path = String(route?.path || '');
    if (!method || !path) continue;

    // `app.use(...)` 注册的中间件为 ALL + (c, next)；仅纳入显式 HTTP 方法路由或非通配终态 ALL 处理器
    if (method === 'ALL') {
      const isTerminalHandler = typeof route?.handler === 'function' && route.handler.length <= 1;
      const isWildcardPrefix = path === '*' || path === '/*' || path.endsWith('/*');
      if (!isTerminalHandler || isWildcardPrefix) {
        continue;
      }
    }

    const key = `${method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    endpoints.push({ method, path });
  }

  return endpoints;
}

/**
 * 扫描 Hono 实例全部端点路由，返回所有被前序路由遮蔽的违规项
 */
export function collectHonoRouteShadowingViolations(honoApp) {
  const endpoints = extractEndpointRoutes(honoApp);
  const violations = [];

  for (let laterIdx = 0; laterIdx < endpoints.length; laterIdx += 1) {
    const later = endpoints[laterIdx];
    for (let earlierIdx = 0; earlierIdx < laterIdx; earlierIdx += 1) {
      const earlier = endpoints[earlierIdx];
      const methodOverlaps =
        earlier.method === later.method || earlier.method === 'ALL';
      if (!methodOverlaps) continue;

      if (doesRouteShadow(earlier.path, later.path)) {
        violations.push({
          method: later.method,
          shadowedPath: later.path,
          shadowedByMethod: earlier.method,
          shadowedByPath: earlier.path,
          earlierIndex: earlierIdx,
          laterIndex: laterIdx,
        });
        break;
      }
    }
  }

  return {
    checkedEndpointCount: endpoints.length,
    violations,
  };
}

const isMain = import.meta.url === pathToFileURL(process.argv[1] || '').href;

if (isMain) {
  const { default: app } = await import('../../functions/lib/hono/app.js');
  const report = collectHonoRouteShadowingViolations(app);

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.violations.length > 0 ? 1 : 0);
  }

  if (report.violations.length > 0) {
    console.error(`Hono route shadowing violations detected (${report.violations.length}):`);
    for (const v of report.violations) {
      console.error(
        `- ${v.method} ${v.shadowedPath} is shadowed by earlier ${v.shadowedByMethod} ${v.shadowedByPath}`
      );
    }
    process.exit(1);
  }

  console.log(`Hono route shadowing check OK (${report.checkedEndpointCount} endpoints checked, 0 violations)`);
}
