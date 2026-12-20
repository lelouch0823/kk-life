import { describe, expect, it, vi, beforeEach } from 'vitest';

const authMocks = vi.hoisted(() => ({
  verifyJWT: vi.fn(),
}));

vi.mock('../auth.js', async () => {
  const actual = await vi.importActual('../auth.js');
  return {
    ...actual,
    verifyJWT: authMocks.verifyJWT,
  };
});

import { authenticateSalesperson } from '../salesperson-auth.js';
import { MSG } from '../../../_shared/utils.js';

function createEnv(rowOverrides = {}) {
  const defaultRow = {
    id: 'sp-1',
    name: 'Alice',
    store: 'S1',
    phone: '13800000000',
    is_active: 1,
    token_version: 2,
    session_id: 'sess-1',
    session_family_id: 'fam-1',
    session_revoked_at: null,
    session_rotated_at: null,
    session_expires_at: Date.now() + 60_000,
    ...rowOverrides,
  };

  const db = {
    prepare: vi.fn().mockReturnThis(),
    bind: vi.fn().mockReturnThis(),
    first: vi.fn().mockResolvedValue(rowOverrides === null ? null : defaultRow),
  };
  return { DB: db, JWT_SECRET: 'test-secret' };
}

describe('authenticateSalesperson stateful session validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('accepts quoted sales_token cookie jwt with valid sid and ver', async () => {
    const env = createEnv();
    authMocks.verifyJWT.mockImplementation(async (token) => {
      if (token !== 'jwt.sales.cookie') {
        throw new Error(`unexpected token: ${token}`);
      }
      return { id: 'sp-1', type: 'salesperson', sid: 'sess-1', ver: 2 };
    });

    const req = new Request('https://example.com/api/sales/orders', {
      headers: {
        Cookie: 'sales_token="jwt.sales.cookie"',
      },
    });

    const salesperson = await authenticateSalesperson(req, env);
    expect(salesperson.id).toBe('sp-1');
    expect(salesperson.sessionId).toBe('sess-1');
    expect(salesperson.token_version).toBe(2);
    expect(authMocks.verifyJWT).toHaveBeenCalledWith('jwt.sales.cookie', env);
  });

  it('accepts quoted bearer jwt when cookie is absent', async () => {
    const env = createEnv();
    authMocks.verifyJWT.mockImplementation(async (token) => {
      if (token !== 'jwt.sales.bearer') {
        throw new Error(`unexpected token: ${token}`);
      }
      return { id: 'sp-1', type: 'salesperson', sid: 'sess-1', ver: 2 };
    });

    const req = new Request('https://example.com/api/sales/orders', {
      headers: {
        Authorization: 'Bearer "jwt.sales.bearer"',
      },
    });

    const salesperson = await authenticateSalesperson(req, env);
    expect(salesperson.id).toBe('sp-1');
    expect(salesperson.sessionId).toBe('sess-1');
    expect(authMocks.verifyJWT).toHaveBeenCalledWith('jwt.sales.bearer', env);
  });

  it('rejects legacy stateless JWT without sid or ver', async () => {
    const env = createEnv();
    authMocks.verifyJWT.mockResolvedValue({ id: 'sp-1', type: 'salesperson' });

    const req = new Request('https://example.com/api/sales/orders', {
      headers: { Cookie: 'sales_token=legacy-jwt' },
    });

    await expect(authenticateSalesperson(req, env)).rejects.toThrow(MSG.AUTH.EXPIRED);
  });

  it('rejects JWT when token_version has been bumped', async () => {
    const env = createEnv({ token_version: 3 });
    authMocks.verifyJWT.mockResolvedValue({ id: 'sp-1', type: 'salesperson', sid: 'sess-1', ver: 2 });

    const req = new Request('https://example.com/api/sales/orders', {
      headers: { Cookie: 'sales_token=stale-jwt' },
    });

    await expect(authenticateSalesperson(req, env)).rejects.toThrow(MSG.AUTH.EXPIRED);
  });

  it('rejects revoked or rotated session immediately', async () => {
    const env = createEnv({ session_revoked_at: Date.now() - 1000 });
    authMocks.verifyJWT.mockResolvedValue({ id: 'sp-1', type: 'salesperson', sid: 'sess-1', ver: 2 });

    const req = new Request('https://example.com/api/sales/orders', {
      headers: { Cookie: 'sales_token=revoked-jwt' },
    });

    await expect(authenticateSalesperson(req, env)).rejects.toThrow(MSG.AUTH.EXPIRED);
  });

  it('rejects disabled salesperson with DISABLED error', async () => {
    const env = createEnv({ is_active: 0 });
    authMocks.verifyJWT.mockResolvedValue({ id: 'sp-1', type: 'salesperson', sid: 'sess-1', ver: 2 });

    const req = new Request('https://example.com/api/sales/orders', {
      headers: { Cookie: 'sales_token=disabled-jwt' },
    });

    await expect(authenticateSalesperson(req, env)).rejects.toThrow(MSG.SALESPERSON.DISABLED);
  });

  it('never falls back to sales_token cookie when explicit empty-quoted Bearer or X-API-Key header is present', async () => {
    const env = createEnv();
    authMocks.verifyJWT.mockResolvedValue({ id: 'sp-1', type: 'salesperson', sid: 'sess-1', ver: 2 });

    const emptyBearerReq = new Request('https://example.com/api/sales/orders', {
      headers: {
        Authorization: 'Bearer ""',
        Cookie: 'sales_token=jwt.sales.cookie',
      },
    });
    await expect(authenticateSalesperson(emptyBearerReq, env)).rejects.toThrow(MSG.AUTH.JWT_INVALID);
    expect(authMocks.verifyJWT).not.toHaveBeenCalled();

    const apiKeyReq = new Request('https://example.com/api/sales/orders', {
      headers: {
        'X-API-Key': 'forged-key',
        Cookie: 'sales_token=jwt.sales.cookie',
      },
    });
    await expect(authenticateSalesperson(apiKeyReq, env)).rejects.toThrow();
    expect(authMocks.verifyJWT).not.toHaveBeenCalled();
  });

  it('rejects legacy salesperson JWT when linked unified user is disabled or forced to change password', async () => {
    authMocks.verifyJWT.mockResolvedValue({ id: 'sp-1', type: 'salesperson', sid: 'sess-1', ver: 2 });

    const createLinkedEnv = (linkedUserRow) => ({
      JWT_SECRET: 'test-secret',
      DB: {
        prepare: vi.fn((sql) => ({
          bind: vi.fn(() => ({
            first: vi.fn(async () => {
              if (sql.includes('FROM users')) return linkedUserRow;
              return {
                id: 'sp-1',
                user_id: 'usr-1',
                name: 'Alice',
                store: 'S1',
                phone: '13800000000',
                is_active: 1,
                token_version: 2,
                session_id: 'sess-1',
                session_family_id: 'fam-1',
                session_revoked_at: null,
                session_rotated_at: null,
                session_expires_at: Date.now() + 60_000,
              };
            }),
          })),
        })),
      },
    });

    const req = new Request('https://example.com/api/sales/orders', {
      headers: { Cookie: 'sales_token=valid-jwt' },
    });

    await expect(
      authenticateSalesperson(req, createLinkedEnv({ is_active: 0, must_change_password: 0 }))
    ).rejects.toThrow(MSG.SALESPERSON.DISABLED);

    await expect(
      authenticateSalesperson(req, createLinkedEnv({ is_active: 1, must_change_password: 1 }))
    ).rejects.toThrow(MSG.AUTH.FORBIDDEN);
  });
});
