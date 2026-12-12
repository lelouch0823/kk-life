import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  verifyJWT: vi.fn(),
  resolveEdgePageAuth: vi.fn(),
}));

vi.mock('../api/utils/auth.js', async () => {
  const actual = await vi.importActual('../api/utils/auth.js');
  return {
    ...actual,
    verifyJWT: mocks.verifyJWT,
    resolveEdgePageAuth: mocks.resolveEdgePageAuth,
  };
});

vi.mock('@sentry/cloudflare', () => ({
  sentryPagesPlugin: vi.fn(() => async (ctx) => ctx.next()),
}));

import { onRequest } from '../_middleware.js';

describe('edge middleware unified auth & portal routing', () => {
  it('accepts authenticated admin user on /admin pages', async () => {
    const next = vi.fn(async () => new Response('ok', { status: 200 }));
    mocks.resolveEdgePageAuth.mockResolvedValue({
      authenticated: true,
      user: { id: 'u-1', role: 'admin', type: 'user', mustChangePassword: false },
    });

    const context = {
      request: new Request('https://example.com/admin', {
        headers: {
          Cookie: 'ADMIN_AUTH="jwt.edge.token"',
        },
      }),
      env: { JWT_SECRET: 'test-secret' },
      next,
    };

    const res = await onRequest[1](context);

    expect(res.status).toBe(200);
    expect(next).toHaveBeenCalledTimes(1);
    expect(mocks.resolveEdgePageAuth).toHaveBeenCalledWith(context.request, context.env);
  });

  it('redirects pure sales user from /admin to /sales without clearing cookies', async () => {
    const next = vi.fn(async () => new Response('ok', { status: 200 }));
    mocks.resolveEdgePageAuth.mockResolvedValue({
      authenticated: true,
      user: {
        id: 'u-sales',
        role: 'sales',
        type: 'user',
        assignments: [{ role: 'sales', scope_type: 'store', scope_id: 'store-1' }],
        mustChangePassword: false,
      },
    });

    const context = {
      request: new Request('https://example.com/admin/dashboard', {
        headers: { Cookie: 'kk_access=sales.jwt' },
      }),
      env: { JWT_SECRET: 'test-secret' },
      next,
    };

    const res = await onRequest[1](context);

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('https://example.com/sales');
    expect(res.headers.get('Set-Cookie')).toBeNull();
    expect(next).not.toHaveBeenCalled();
  });
});
