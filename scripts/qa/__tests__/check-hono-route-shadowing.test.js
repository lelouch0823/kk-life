import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import {
  collectHonoRouteShadowingViolations,
  doesRouteShadow,
} from '../check-hono-route-shadowing.mjs';
import mountedApp from '../../../functions/lib/hono/app.js';

describe('check-hono-route-shadowing QA gate (OUT-01)', () => {
  it('detects dynamic /:id route shadowing later static /logs route', () => {
    const buggy = new Hono();
    buggy.get('/api/manage/webhooks/:id', (c) => c.text('detail'));
    buggy.get('/api/manage/webhooks/logs', (c) => c.text('logs'));

    const report = collectHonoRouteShadowingViolations(buggy);
    expect(report.violations).toEqual([
      expect.objectContaining({
        method: 'GET',
        shadowedPath: '/api/manage/webhooks/logs',
        shadowedByPath: '/api/manage/webhooks/:id',
      }),
    ]);
  });

  it('passes when static routes are registered strictly before dynamic /:id routes', () => {
    const clean = new Hono();
    clean.use('/api/*', async (_c, next) => next());
    clean.get('/api/manage/webhooks/logs', (c) => c.text('logs'));
    clean.get('/api/manage/webhooks/:id', (c) => c.text('detail'));

    const report = collectHonoRouteShadowingViolations(clean);
    expect(report.violations).toEqual([]);
  });

  it('evaluates wildcard, regex-constrained param, and duplicate param shadowing rules accurately', () => {
    expect(doesRouteShadow('/api/items/*', '/api/items/export')).toBe(true);
    expect(doesRouteShadow('/api/items/:id', '/api/items/:slug')).toBe(true);
    expect(doesRouteShadow('/api/items/:id{[0-9]+}', '/api/items/logs')).toBe(false);
    expect(doesRouteShadow('/api/items/:id{[0-9]+}', '/api/items/12345')).toBe(true);
    expect(doesRouteShadow('/api/items/logs', '/api/items/:id')).toBe(false);
  });

  it('reports zero route shadowing violations across the entire mounted production Hono app', () => {
    const report = collectHonoRouteShadowingViolations(mountedApp);
    expect(report.checkedEndpointCount).toBeGreaterThan(200);
    expect(report.violations).toEqual([]);
  });
});
