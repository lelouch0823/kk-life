import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildAuditCoverageReport,
  collectActiveRouteLegacyAuditUsage,
  ignoredAuditRoutes,
  collectAuditCoverageViolations,
  extractScheduledAuditActionsFromSource,
  extractScheduledAuditPropertyLiterals,
  loadDeclarations,
  verifyFileAuditCoverage,
} from '../check-audit-route-coverage.mjs';
import {
  extractPagesWriteRoutesFromSource,
  extractWriteRoutesFromSource,
} from '../extract-write-routes.mjs';
import {
  declareAuditRoutes,
  normalizeAuditRouteKey,
} from '../../../functions/lib/hono/_shared/audit-route-contract.js';

describe('audit coverage consistency helpers', () => {
  it('extracts action values from scheduleAuditEvent calls', () => {
    const source = `
      scheduleAuditEvent(c, {
        action: forceStatusTransition ? 'order.status.force_change' : 'order.status.change',
      });
      scheduleAuditEvent(c, {
        action: 'order.update',
      });
    `;

    const actions = extractScheduledAuditActionsFromSource(source);
    expect(actions.has('order.status.force_change')).toBe(true);
    expect(actions.has('order.status.change')).toBe(true);
    expect(actions.has('order.update')).toBe(true);
  });

  it('extracts domain, targetType, and severity values from scheduleAuditEvent calls', () => {
    const source = `
      scheduleAuditEvent(c, {
        domain: 'orders',
        targetType: 'order',
        severity: forceStatusTransition ? 'high' : 'normal',
      });
    `;

    expect(extractScheduledAuditPropertyLiterals(source, 'domain').has('orders')).toBe(true);
    expect(extractScheduledAuditPropertyLiterals(source, 'targetType').has('order')).toBe(true);
    expect(extractScheduledAuditPropertyLiterals(source, 'severity').has('high')).toBe(true);
    expect(extractScheduledAuditPropertyLiterals(source, 'severity').has('normal')).toBe(true);
  });

  it('has no current audit coverage violations', async () => {
    const violations = await collectAuditCoverageViolations();
    expect(violations).toEqual([]);
  }, 60000);

  it('has no legacy logAudit usage in active hono write routes', async () => {
    const legacyUsages = await collectActiveRouteLegacyAuditUsage();
    expect(legacyUsages).toEqual([]);
  });

  it('tracks excluded write routes with explicit file-scoped policy metadata and zero pending_audit debt', () => {
    expect(ignoredAuditRoutes.length).toBeGreaterThan(0);
    expect(
      ignoredAuditRoutes.filter((route) => route.classification === 'pending_audit')
    ).toEqual([]);
    expect(ignoredAuditRoutes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: 'functions/lib/hono/routes/manage/ai.js',
          key: 'functions/lib/hono/routes/manage/ai.js::POST /chat',
          reason: expect.stringContaining('non-mutating'),
          classification: 'non_mutating_post',
        }),
        expect.objectContaining({
          file: 'functions/lib/hono/routes/manage/ai.js',
          key: 'functions/lib/hono/routes/manage/ai.js::POST /stream',
          reason: expect.stringContaining('non-mutating'),
          classification: 'non_mutating_post',
        }),
      ])
    );
    expect(ignoredAuditRoutes.map((route) => route.key)).not.toContain(
      'functions/lib/hono/routes/manage/ai.js::POST /report'
    );
    expect(ignoredAuditRoutes.map((route) => route.key)).toContain(
      'functions/lib/hono/routes/manage/files.js::POST /check-hash'
    );
  });

  it('builds a machine-readable audit coverage report', { timeout: 60000 }, async () => {
    const report = await buildAuditCoverageReport();

    expect(report).toEqual(
      expect.objectContaining({
        routeFileCount: expect.any(Number),
        ignoredRoutes: expect.any(Array),
        legacyAuditRouteFiles: expect.any(Array),
        violations: expect.any(Array),
      })
    );
    expect(report.routeFileCount).toBeGreaterThan(0);
    expect(report.ignoredRoutes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: 'functions/lib/hono/routes/manage/ai.js::POST /chat',
          classification: 'non_mutating_post',
        }),
      ])
    );
  });

  it('requires every runtimeAssertionLevel="runtime" audit declaration to have a matching runtime alignment test', async () => {
    const report = await buildAuditCoverageReport();
    const runtimeAlignmentSource = readFileSync(
      resolve('functions/lib/hono/_shared/__tests__/audit-runtime-alignment.test.js'),
      'utf8'
    );
    const coveredKeys = new Set(
      [
        ...runtimeAlignmentSource.matchAll(
          /['"`](functions\/lib\/hono\/routes\/[^'"`]+::(?:POST|PUT|PATCH|DELETE)\s+[^'"`]+)['"`]/g
        ),
      ].map((match) => match[1])
    );

    const missingRuntimeTests = [];
    for (const file of report.routeFiles) {
      const declarations = await loadDeclarations(file);
      for (const declaration of declarations) {
        if (declaration.runtimeAssertionLevel !== 'runtime') continue;
        const scopedKey = normalizeAuditRouteKey({
          file,
          method: declaration.method,
          path: declaration.path,
        });
        if (!coveredKeys.has(scopedKey)) {
          missingRuntimeTests.push(`${scopedKey} (action=${declaration.action})`);
        }
      }
    }

    expect(
      missingRuntimeTests,
      `Missing runtime alignment test coverage for runtimeAssertionLevel="runtime" routes:\n${missingRuntimeTests.join('\n')}`
    ).toEqual([]);
  }, 60000);

  it('enforces per-route handler block binding (prevents sibling route audit piggybacking)', () => {
    const source = `
      app.post('/a', async (c) => {
        scheduleAuditEvent(c, {
          domain: 'demo',
          action: 'demo.write',
          targetType: 'item',
          severity: 'normal',
        });
        return c.json({ ok: true });
      });

      app.post('/b', async (c) => {
        // Missing scheduleAuditEvent — must NOT borrow /a's audit call!
        return c.json({ ok: true });
      });
    `;
    const file = 'functions/lib/hono/routes/manage/demo.js';
    const discoveredRoutes = extractWriteRoutesFromSource(source, file);
    const declarations = declareAuditRoutes([
      { method: 'POST', path: '/a', domain: 'demo', action: 'demo.write', targetType: 'item', severity: 'normal' },
      { method: 'POST', path: '/b', domain: 'demo', action: 'demo.write', targetType: 'item', severity: 'normal' },
    ]);

    const violations = verifyFileAuditCoverage({
      file,
      source,
      discoveredRoutes,
      declarations,
      ignoredRouteKeys: new Set(),
    });

    expect(violations).toEqual([
      expect.stringContaining('POST /b handler block has no scheduleAuditEvent call'),
    ]);
  });

  it('enforces per-call 4-tuple alignment inside a route handler (rejects cross-call field mixing)', () => {
    const source = `
      app.post('/mixed', async (c) => {
        scheduleAuditEvent(c, {
          domain: 'demo',
          action: 'demo.create',
          targetType: 'item',
          severity: 'normal',
        });
        scheduleAuditEvent(c, {
          domain: 'demo',
          action: 'demo.escalate',
          targetType: 'item',
          severity: 'high',
        });
        return c.json({ ok: true });
      });
    `;
    const file = 'functions/lib/hono/routes/manage/mixed.js';
    const discoveredRoutes = extractWriteRoutesFromSource(source, file);
    const declarations = declareAuditRoutes([
      { method: 'POST', path: '/mixed', domain: 'demo', action: 'demo.create', targetType: 'item', severity: 'high' },
    ]);

    const violations = verifyFileAuditCoverage({
      file,
      source,
      discoveredRoutes,
      declarations,
      ignoredRouteKeys: new Set(),
    });

    expect(violations).toEqual([
      expect.stringContaining('no single scheduleAuditEvent call in handler matches tuple'),
    ]);
  });

  it('discovers Pages file-based write routes (onRequestPost & cron POST) while skipping read-only GET/HEAD routes', () => {
    const postPages = extractPagesWriteRoutesFromSource(
      'export async function onRequestPost(context) { return new Response("ok"); }',
      'functions/api/gallery/[token].js'
    );
    expect(postPages).toEqual([
      {
        file: 'functions/api/gallery/[token].js',
        method: 'POST',
        path: '/api/gallery/:token',
        kind: 'pages',
      },
    ]);

    const cronPages = extractPagesWriteRoutesFromSource(
      "export async function onRequest(ctx) { return guardCronRoute(ctx, { allowedMethods: ['GET', 'POST'] }); }",
      'functions/api/cron/backup.js'
    );
    expect(cronPages).toEqual([
      {
        file: 'functions/api/cron/backup.js',
        method: 'POST',
        path: '/api/cron/backup',
        kind: 'pages',
      },
    ]);

    const readOnlyPages = extractPagesWriteRoutesFromSource(
      "export function onRequest(ctx) { if (method !== 'GET' && method !== 'HEAD') return new Response('', { status: 405 }); return new Response('Pong'); }",
      'functions/api/ping.js'
    );
    expect(readOnlyPages).toEqual([]);
  });
});
