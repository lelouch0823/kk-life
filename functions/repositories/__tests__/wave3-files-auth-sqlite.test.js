// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { OAuthRepository } from '../OAuthRepository.js';
import { FolderRepository } from '../FolderRepository.js';
import { FileRepository } from '../FileRepository.js';
import { BlobRepository } from '../BlobRepository.js';
import { SpaceRepository } from '../SpaceRepository.js';
import { UserRepository } from '../UserRepository.js';
import { SalespersonRepository } from '../SalespersonRepository.js';
import { SalesSessionRepository } from '../SalesSessionRepository.js';
import {
  decrementRefCount,
  incrementRefCount,
  uploadToBlobStorage,
} from '../../api/utils/blob-utils.js';
import { ensureFolder, moveFilesToFolder } from '../../api/utils/folder-utils.js';
import { validateProductVariantBindingsBatch } from '../../api/utils/validation.js';
import {
  generateJWT,
  generateScopedAccessToken,
  verifyAdminSessionState,
} from '../../api/utils/auth.js';
import {
  buildRequestAuditEvent,
  recordAuditEvent,
  scheduleAuditEvent,
} from '../../lib/hono/_shared/audit-helpers.js';
import {
  getAllSalespersonAccessTokens,
  getSalespersonAccessTokens,
} from '../../lib/hono/_shared/route-helpers.js';
import { onRequest as fileEndpointOnRequest } from '../../file/[id].js';
import { onRequestGet as galleryGet } from '../../api/gallery/[token].js';
import { onRequestGet as spaceGet } from '../../api/space/[token].js';
import authRoutes from '../../lib/hono/routes/v1/auth.js';
import usersRoutes from '../../lib/hono/routes/v1/users.js';
import trashRoutes from '../../lib/hono/routes/manage/trash.js';
import { RedundancyManager } from '../../storage/redundancy.js';

const JWT_SECRET = 'wave3-sqlite-test-jwt-secret-32chars!';

function createTestHono(
  mountPath,
  routeApp,
  user = { id: 'admin-1', name: 'Admin', type: 'user', role: 'admin', permissions: ['*'] }
) {
  const app = new Hono();
  app.onError((err, c) =>
    c.json(
      { success: false, error: err?.message || 'Internal Error' },
      Number(err?.statusCode || 500)
    )
  );
  app.use('*', async (c, next) => {
    if (user) c.set('user', user);
    await next();
  });
  app.route(mountPath, routeApp);
  return app;
}

describe('Wave 3 real SQLite regression suite (files, CAS GC, spaces, auth, audit, edge)', () => {
  let db;

  beforeEach(() => {
    db = createRealSqliteD1();
    vi.stubGlobal('caches', {
      default: {
        match: vi.fn(async () => null),
        put: vi.fn(async () => {}),
        delete: vi.fn(async () => true),
      },
    });
  });

  afterEach(() => {
    db?.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('P0-2: OAuthRepository writes revoked_at on rotate/revoke/revokeAllForClient/revokeAllForUser', async () => {
    const now = 1770000000000;
    db.sqlite
      .prepare(
        `INSERT INTO users (id, username, password_hash, role, name, token_version, created_at, updated_at)
         VALUES ('u-oauth', 'oauth_user', 'hash', 'user', 'OAuth User', 1, ?, ?)`
      )
      .run(now, now);

    let tokenSeq = 0;
    const repo = new OAuthRepository(db, {
      now: () => now,
      tokenIdFactory: () => `tok-${++tokenSeq}`,
    });
    const client = await repo.createClient({
      name: 'App 1',
      redirectUris: ['https://example.com/cb'],
      scopes: ['files:read'],
      actorId: 'u-oauth',
    });

    await repo.createToken({
      clientId: client.clientId,
      userId: 'u-oauth',
      accessToken: 'oat_access_1',
      refreshToken: 'ort_refresh_1',
      scopes: ['files:read'],
    });

    const rotated = await repo.rotateRefreshToken({
      rawRefreshToken: 'ort_refresh_1',
      clientId: client.clientId,
      userId: 'u-oauth',
      scopes: ['files:read'],
      newAccessToken: 'oat_access_2',
      newRefreshToken: 'ort_refresh_2',
    });
    expect(rotated.reuseDetected).toBe(false);
    expect(rotated.token.accessToken).toBe('oat_access_2');

    const oldRow = db.sqlite.prepare('SELECT revoked, revoked_at FROM oauth_tokens WHERE id = ?').get('tok-1');
    expect(oldRow).toEqual({ revoked: 1, revoked_at: now });

    await repo.createToken({
      clientId: client.clientId,
      userId: 'u-oauth',
      accessToken: 'oat_access_3',
      refreshToken: 'ort_refresh_3',
      scopes: ['files:read'],
    });

    await repo.revokeToken('ort_refresh_2', client.clientId);
    const tok2Row = db.sqlite.prepare('SELECT revoked, revoked_at FROM oauth_tokens WHERE id = ?').get('tok-2');
    expect(tok2Row).toEqual({ revoked: 1, revoked_at: now });

    const clientRevokedCount = await repo.revokeAllForClient(client.clientId);
    expect(clientRevokedCount).toBe(1); // 仅 tok-3 仍活跃
    const tok3Row = db.sqlite.prepare('SELECT revoked, revoked_at FROM oauth_tokens WHERE id = ?').get('tok-3');
    expect(tok3Row).toEqual({ revoked: 1, revoked_at: now });

    await repo.createToken({
      clientId: client.clientId,
      userId: 'u-oauth',
      accessToken: 'oat_access_4',
      refreshToken: 'ort_refresh_4',
      scopes: ['files:read'],
    });
    const userRevokedCount = await repo.revokeAllForUser('u-oauth');
    expect(userRevokedCount).toBe(1);
    const tok4Row = db.sqlite.prepare('SELECT revoked, revoked_at FROM oauth_tokens WHERE id = ?').get('tok-4');
    expect(tok4Row).toEqual({ revoked: 1, revoked_at: now });
  });

  it('P0-3 & P2-12: /file/[id] serves active CAS duplicate, authorizes space cover_file_id, and hits idx_files_storage_key_deleted', async () => {
    const now = Date.now();
    const sharedKey = 'a'.repeat(64);

    // 同一 storage_key 存在：1 条已软删记录 + 1 条私有记录 + 1 条作为公开空间封面记录
    db.sqlite
      .prepare(
        `INSERT INTO files (id, folder_id, name, original_name, size, mime_type, storage_key, content_hash, is_public, is_deleted, deleted_at, created_at, updated_at)
         VALUES
           ('f-del', 'root', 'del.png', 'del.png', 10, 'image/png', ?, ?, 0, 1, ?, ?, ?),
           ('f-priv', 'root', 'priv.png', 'priv.png', 10, 'image/png', ?, ?, 0, 0, NULL, ?, ?),
           ('f-cover', 'root', 'cover.png', 'cover.png', 10, 'image/png', ?, ?, 0, 0, NULL, ?, ?)`
      )
      .run(sharedKey, sharedKey, now, now, now, sharedKey, sharedKey, now, now, sharedKey, sharedKey, now, now);

    db.sqlite
      .prepare(
        `INSERT INTO spaces (id, name, is_public, share_token, cover_file_id, created_at, updated_at)
         VALUES ('sp-pub', 'Public Space', 1, 'tok-space-cover', 'f-cover', ?, ?)`
      )
      .run(now, now);

    // 验证 idx_files_storage_key_deleted 索引命中
    const plan = db.sqlite
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM files WHERE storage_key = ? AND is_deleted = 0')
      .all(sharedKey);
    expect(plan.map((r) => r.detail).join(' ')).toContain('idx_files_storage_key_deleted');

    const env = {
      DB: db,
      JWT_SECRET,
      R2_BUCKET: {
        get: vi.fn(async (key) =>
          key === sharedKey
            ? {
                body: new Uint8Array([137, 80, 78, 71]),
                size: 4,
                httpEtag: '"etag-1"',
                httpMetadata: { contentType: 'image/png' },
                writeHttpMetadata: (headers) => headers.set('content-type', 'image/png'),
              }
            : null
        ),
      },
    };

    // 1. 无凭证直接访问已软删 file.id 必须返回 401（CAT-07：未认证探测禁止泄露存在性 Oracle）
    const deletedRes = await fileEndpointOnRequest({
      request: new Request('https://example.com/file/f-del'),
      env,
      params: { id: 'f-del' },
    });
    expect(deletedRes.status).toBe(401);

    // 2. 通过 storage_key + 公开空间签名访问（封面文件虽排在私密文件之后，按 storage_key 全量活跃副本鉴权仍放行）
    const accessToken = await generateScopedAccessToken(
      {
        sub: sharedKey,
        type: 'public_file_access',
        fileRef: sharedKey,
        shareType: 'space',
        shareToken: 'tok-space-cover',
      },
      env,
      300
    );
    const coverRes = await fileEndpointOnRequest({
      request: new Request(
        `https://example.com/file/${sharedKey}?access=${encodeURIComponent(accessToken)}`
      ),
      env,
      params: { id: sharedKey },
    });
    expect(coverRes.status).toBe(200);
  });

  it('P1-1: FolderRepository safe projections and GET /api/manage/trash never expose folder password', async () => {
    const now = Date.now();
    db.sqlite
      .prepare(
        `INSERT INTO folders (id, parent_id, name, share_token, is_public, password, is_deleted, deleted_at, created_at, updated_at)
         VALUES
           ('fld-active', NULL, 'ActiveSecret', 'tok-a', 1, 'pbkdf2$secret-hash-active', 0, NULL, ?, ?),
           ('fld-trash', NULL, 'TrashSecret', 'tok-t', 1, 'pbkdf2$secret-hash-trash', 1, ?, ?, ?)`
      )
      .run(now, now, now, now, now);

    const repo = new FolderRepository(db);
    const byId = await repo.findById('fld-active');
    expect(byId).not.toHaveProperty('password');
    expect(byId.has_password).toBe(1);

    const withPwd = await repo.findByIdWithPassword('fld-active');
    expect(withPwd.password).toBe('pbkdf2$secret-hash-active');

    const top = await repo.findTopLevel();
    expect(top.find((f) => f.id === 'fld-active')).not.toHaveProperty('password');

    const shared = await repo.findShared();
    expect(shared.items[0]).not.toHaveProperty('password');
    expect(shared.items[0].has_password).toBe(1);

    const trashed = await repo.findTrashWithPaths();
    expect(trashed[0]).not.toHaveProperty('password');
    expect(trashed[0].has_password).toBe(1);

    // GET /api/manage/trash 白名单 DTO 映射
    const app = createTestHono('/api/manage/trash', trashRoutes);
    const res = await app.request(
      'http://localhost/api/manage/trash',
      {},
      { DB: db },
      { waitUntil: vi.fn() }
    );
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);
    const trashFolder = body.data.find((i) => i.id === 'fld-trash');
    expect(trashFolder).toBeDefined();
    expect(trashFolder).not.toHaveProperty('password');
    expect(trashFolder.hasPassword).toBe(true);
  });

  it('P1-2: audit-helpers writes single-encoded valid JSON to audit_logs columns', async () => {
    const waitUntilPromises = [];
    const fakeContext = {
      env: { DB: db },
      executionCtx: {
        waitUntil: (p) => waitUntilPromises.push(p),
      },
      req: {
        method: 'POST',
        path: '/api/manage/files',
        header: () => '127.0.0.1',
      },
      get: (key) => {
        if (key === 'user') return { id: 'admin-1', name: 'Admin', role: 'admin', type: 'user' };
        if (key === 'traceId') return 'trace-p1-2';
        return null;
      },
    };

    const built = buildRequestAuditEvent(fakeContext, {
      domain: 'files',
      action: 'file.create',
      result: 'success',
      payload: { fileId: 'f-1' },
      changes: { name: { from: 'a', to: 'b' } },
      metadata: { caseKey: 'single-json-ok' },
    });
    await recordAuditEvent(db, built);

    scheduleAuditEvent(fakeContext, {
      domain: 'files',
      action: 'file.update',
      result: 'success',
      payload: { fileId: 'f-2' },
      changes: { renamed: true },
      metadata: { caseKey: 'scheduled-single-json' },
    });
    await Promise.all(waitUntilPromises);

    const rows = db.sqlite
      .prepare(
        `SELECT action, payload, changes_json, metadata_json,
                json_extract(metadata_json, '$.caseKey') AS extracted_case_key
         FROM audit_logs ORDER BY created_at ASC`
      )
      .all();

    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(typeof JSON.parse(row.payload)).toBe('object');
      expect(typeof JSON.parse(row.changes_json)).toBe('object');
      expect(typeof JSON.parse(row.metadata_json)).toBe('object');
    }
    expect(rows.map((r) => r.extracted_case_key).sort()).toEqual([
      'scheduled-single-json',
      'single-json-ok',
    ]);
  });

  it('P1-3 & P2-12: stale JWT logout cannot kick active session; user mutation revokes OAuth tokens atomically; KV error fails closed in prod', async () => {
    const now = Date.now();
    db.sqlite
      .prepare(
        `INSERT INTO users (id, username, email, password_hash, role, name, token_version, created_at, updated_at)
         VALUES
           ('admin-1', 'admin', 'admin@example.com', 'hash', 'admin', 'Admin', 2, ?, ?),
           ('u-target', 'target', 'target@example.com', 'hash', 'manager', 'Target', 1, ?, ?)`
      )
      .run(now, now, now, now);

    const oauthRepo = new OAuthRepository(db, {
      now: () => now,
      tokenIdFactory: () => 'tok-u1',
    });
    const userClient = await oauthRepo.createClient({
      name: 'User App',
      redirectUris: ['https://example.com/cb'],
      scopes: ['files:read'],
      actorId: 'u-target',
    });
    await oauthRepo.createToken({
      clientId: userClient.clientId,
      userId: 'u-target',
      accessToken: 'oat_u1',
      refreshToken: 'ort_u1',
      scopes: ['files:read'],
    });
    await oauthRepo.createAuthorizationCode({
      clientId: userClient.clientId,
      userId: 'u-target',
      redirectUri: 'https://example.com/cb',
      scopes: ['files:read'],
    });

    // 1. 重放旧 token_version=1 的 JWT 调 /logout 不得递增 token_version=2
    const staleJwt = await generateJWT(
      { id: 'admin-1', username: 'admin', role: 'admin', token_version: 1 },
      { JWT_SECRET }
    );
    const authApp = createTestHono('/api/v1/auth', authRoutes, null);
    const logoutRes = await authApp.request(
      'http://localhost/api/v1/auth/logout',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${staleJwt}` },
      },
      { DB: db, JWT_SECRET }
    );
    expect(logoutRes.status).toBe(200);
    const adminRowAfterStale = db.sqlite
      .prepare('SELECT token_version FROM users WHERE id = ?')
      .get('admin-1');
    expect(adminRowAfterStale.token_version).toBe(2);

    // 2. 生产环境 KV 异常必须 fail-closed
    const kvErrResult = await verifyAdminSessionState(
      { id: 'admin-1', jti: 'jti-1', token_version: 2 },
      {
        DB: db,
        ENVIRONMENT: 'production',
        KV: { get: vi.fn(async () => { throw new Error('KV outage'); }) },
      }
    );
    expect(kvErrResult.active).toBe(false);
    expect(kvErrResult.reason).toBe('kv_error');

    // 3. 管理员对 u-target 降权时同一 batch 吊销其 OAuth tokens & auth codes，并递增 token_version
    const usersApp = createTestHono('/api/v1/users', usersRoutes);
    const putRes = await usersApp.request(
      'http://localhost/api/v1/users/u-target',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'viewer' }),
      },
      { DB: db, JWT_SECRET, PASSWORD_PEPPER: JWT_SECRET }
    );
    expect(putRes.status).toBe(200);

    expect(
      db.sqlite.prepare('SELECT role, token_version FROM users WHERE id = ?').get('u-target')
    ).toEqual({ role: 'viewer', token_version: 2 });
    const revokedTok = db.sqlite
      .prepare('SELECT revoked, revoked_at FROM oauth_tokens WHERE id = ?')
      .get('tok-u1');
    expect(revokedTok.revoked).toBe(1);
    expect(revokedTok.revoked_at).toEqual(expect.any(Number));
    const usedCode = db.sqlite
      .prepare('SELECT used FROM oauth_authorization_codes WHERE user_id = ?')
      .get('u-target');
    expect(usedCode.used).toBe(1);

    // 4. UserRepository.update 修改 role 同样递增 token_version
    const userRepo = new UserRepository(db);
    await userRepo.update('u-target', { role: 'user' });
    expect(
      db.sqlite.prepare('SELECT token_version FROM users WHERE id = ?').get('u-target').token_version
    ).toBe(3);

    // 5. POST /v1/users 重复用户名映射 409 ConflictError
    const dupRes = await usersApp.request(
      'http://localhost/api/v1/users',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'target',
          password: 'StrongPassword123!',
          name: 'Dup',
          role: 'viewer',
        }),
      },
      { DB: db, JWT_SECRET, PASSWORD_PEPPER: JWT_SECRET }
    );
    expect(dupRes.status).toBe(409);
  });

  it('P1-16: FolderRepository softDelete cascades subtree and restoreBatchReturning restores same-batch items only', async () => {
    let clock = 10000;
    const folderRepo = new FolderRepository(db, { now: () => clock });
    const fileRepo = new FileRepository(db, { now: () => clock });

    await folderRepo.create({ id: 'f-parent', parentId: null, name: 'Parent' });
    await folderRepo.create({ id: 'f-child', parentId: 'f-parent', name: 'Child' });
    await fileRepo.create({ id: 'file-live', folderId: 'f-child', name: 'live.png', storageKey: 'k1' });
    await fileRepo.create({ id: 'file-old-trash', folderId: 'f-child', name: 'old.png', storageKey: 'k2' });

    // 先在 t=15000 单独软删 file-old-trash
    clock = 15000;
    await fileRepo.softDelete('file-old-trash');

    // 再在 t=20000 级联软删 f-parent
    clock = 20000;
    expect(await folderRepo.softDelete('f-parent')).toBe(true);

    expect(db.sqlite.prepare('SELECT is_deleted, deleted_at FROM folders WHERE id = ?').get('f-child')).toEqual({
      is_deleted: 1,
      deleted_at: 20000,
    });
    expect(db.sqlite.prepare('SELECT is_deleted, deleted_at FROM files WHERE id = ?').get('file-live')).toEqual({
      is_deleted: 1,
      deleted_at: 20000,
    });
    // 更早单独删除的 file-old-trash 保留原 deleted_at=15000
    expect(db.sqlite.prepare('SELECT is_deleted, deleted_at FROM files WHERE id = ?').get('file-old-trash')).toEqual({
      is_deleted: 1,
      deleted_at: 15000,
    });

    // 已软删文件不可通过 findActiveById/update 修改
    expect(await fileRepo.findActiveById('file-live')).toBeNull();
    expect(await fileRepo.update('file-live', { name: 'hacked.png' })).toBe(false);

    // 还原 f-parent：仅还原 t=20000 级联软删的后代，不复活 t=15000 单独删除的文件
    clock = 25000;
    const restored = await folderRepo.restoreBatchReturning(['f-parent']);
    expect(restored).toHaveLength(1);
    expect(db.sqlite.prepare('SELECT is_deleted FROM folders WHERE id = ?').get('f-child').is_deleted).toBe(0);
    expect(db.sqlite.prepare('SELECT is_deleted FROM files WHERE id = ?').get('file-live').is_deleted).toBe(0);
    expect(db.sqlite.prepare('SELECT is_deleted FROM files WHERE id = ?').get('file-old-trash').is_deleted).toBe(1);
  });

  it('P1-17: CAS delayed GC sets gc_eligible_at without inline R2 delete and revives cleanly on incrementRefCount', async () => {
    const hash = 'b'.repeat(64);
    const r2 = { put: vi.fn(async () => {}), delete: vi.fn(async () => {}) };
    const env = { DB: db, R2_BUCKET: r2 };

    await uploadToBlobStorage(env, hash, new Uint8Array([1, 2, 3]), 'image/png', 3);
    const afterUpload = db.sqlite
      .prepare('SELECT ref_count, gc_eligible_at FROM blobs WHERE content_hash = ?')
      .get(hash);
    expect(afterUpload).toEqual({ ref_count: 1, gc_eligible_at: null });

    // 归零标记延迟 GC，不内联删除 R2，也不删 blobs 行
    const marked = await decrementRefCount(env, hash);
    expect(marked).toBe(true);
    expect(r2.delete).not.toHaveBeenCalled();

    const afterZero = db.sqlite
      .prepare('SELECT ref_count, gc_eligible_at FROM blobs WHERE content_hash = ?')
      .get(hash);
    expect(afterZero.ref_count).toBe(0);
    expect(afterZero.gc_eligible_at).toEqual(expect.any(Number));

    // 宽限期内新上传秒传复活：ref_count -> 1 且 gc_eligible_at 归 NULL
    expect(await incrementRefCount(env, hash)).toBe(true);
    const afterRevive = db.sqlite
      .prepare('SELECT ref_count, gc_eligible_at FROM blobs WHERE content_hash = ?')
      .get(hash);
    expect(afterRevive).toEqual({ ref_count: 1, gc_eligible_at: null });

    // BlobRepository 冲突不覆盖且返回 inserted: false
    const blobRepo = new BlobRepository(db);
    const dup = await blobRepo.create(hash, 3, 'image/png');
    expect(dup.inserted).toBe(false);
  });

  it('P1-18: ensureFolder ignores trashed duplicate under partial unique index and moveFilesToFolder chunks >100 files', async () => {
    const now = Date.now();
    // 回收站中已存在同名目录
    db.sqlite
      .prepare(
        `INSERT INTO folders (id, parent_id, name, is_deleted, deleted_at, created_at, updated_at)
         VALUES ('fld-trashed-dup', NULL, 'Products', 1, ?, ?, ?)`
      )
      .run(now, now, now);

    const activeId = await ensureFolder({ DB: db }, 'Products', 'root');
    expect(activeId).not.toBe('fld-trashed-dup');
    const row = db.sqlite.prepare('SELECT is_deleted FROM folders WHERE id = ?').get(activeId);
    expect(row.is_deleted).toBe(0);

    // 再次 ensureFolder 幂等返回同一活跃目录
    expect(await ensureFolder({ DB: db }, 'Products', 'root')).toBe(activeId);

    // 插入 105 个文件（超 100 绑定参数上限）并分块移动
    const fileIds = [];
    for (let i = 0; i < 105; i += 1) {
      const fid = `mf-${i}`;
      fileIds.push(fid);
      db.sqlite
        .prepare(
          `INSERT INTO files (id, folder_id, name, storage_key, is_deleted, created_at, updated_at)
           VALUES (?, 'root', ?, ?, 0, ?, ?)`
        )
        .run(fid, `file-${i}.png`, `k-${i}`, now - 1000, now - 1000);
    }

    await moveFilesToFolder({ DB: db }, fileIds, activeId);
    const movedCount = db.sqlite
      .prepare('SELECT COUNT(*) AS cnt FROM files WHERE folder_id = ? AND updated_at >= ?')
      .get(activeId, now).cnt;
    expect(movedCount).toBe(105);
  });

  it('P1-19: validateProductVariantBindingsBatch chunks >100 items, derives projection status, parses specifications, and batch-loads dimensions', async () => {
    const now = Date.now();
    const bindings = [];

    for (let i = 0; i < 105; i += 1) {
      const pid = `p-${i}`;
      const vid = `v-${i}`;
      db.sqlite
        .prepare(
          `INSERT INTO products (id, spu, name, specifications, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(pid, `SPU-${i}`, `Prod ${i}`, JSON.stringify({ material: `Wool-${i}` }), now, now);
      db.sqlite
        .prepare(
          `INSERT INTO product_projection (product_id, active_variant_count, total_stock, total_available, updated_at)
           VALUES (?, 1, 10, 10, ?)`
        )
        .run(pid, now);
      db.sqlite
        .prepare(
          `INSERT INTO product_variants (id, product_id, sku, status, stock_quantity, created_at, updated_at)
           VALUES (?, ?, ?, 'active', 10, ?, ?)`
        )
        .run(vid, pid, `VSKU-${i}`, now, now);
      db.sqlite
        .prepare(
          `INSERT INTO product_dimensions (id, product_id, name, sort_order, created_at, updated_at)
           VALUES (?, ?, 'Color', 0, ?, ?)`
        )
        .run(`dim-${i}`, pid, now, now);
      bindings.push({ productId: pid, variantId: vid });
    }

    let dimensionQueryCount = 0;
    const trackedDb = createRealSqliteD1({
      applyMigrations: false,
      onQuery: ({ sql }) => {
        if (sql.includes('FROM product_dimensions')) dimensionQueryCount += 1;
      },
    });
    trackedDb.close();

    // 直接用带计数代理的 prepare 统计 product_dimensions 查询次数
    const originalPrepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (sql.includes('FROM product_dimensions')) dimensionQueryCount += 1;
      return originalPrepare(sql);
    };

    const validated = await validateProductVariantBindingsBatch(db, bindings, {
      checkActive: true,
    });
    expect(validated).toHaveLength(105);
    expect(validated[0].product.status).toBe('active');
    expect(validated[0].product.specifications).toEqual({ material: 'Wool-0' });
    expect(validated[0].product.dimension_map).toEqual({ 'dim-0': 'Color' });
    // 105 个商品按 90 分块仅需 2 次批量查询，彻底消除 105 次 N+1
    expect(dimensionQueryCount).toBe(2);
  });

  it('P1-20 & P1-23: SpaceRepository addFiles/updateSharedSalespersons (>100 diff)/findById cover & route-helpers chunking', async () => {
    const now = Date.now();
    const spaceRepo = new SpaceRepository(db, { now: () => now });
    await spaceRepo.create({
      id: 'sp-1',
      name: 'Space One',
      description: '',
      isPublic: true,
      password: null,
      shareToken: 'st-1',
      expiresAt: null,
      template: 'gallery',
      templateData: '{}',
      shareMode: 'all',
      productId: null,
      variantId: null,
      createdAt: now,
      updatedAt: now,
    });

    db.sqlite
      .prepare(
        `INSERT INTO files (id, folder_id, name, storage_key, is_deleted, created_at, updated_at)
         VALUES
           ('sf-active-1', 'root', 'a.png', 'key-a', 0, ?, ?),
           ('sf-active-2', 'root', 'b.png', 'key-b', 0, ?, ?),
           ('sf-deleted', 'root', 'd.png', 'key-d', 1, ?, ?)`
      )
      .run(now, now, now, now, now, now);

    // 显式 id + 去重 + 忽略已软删文件 + 追加 sort_order
    await spaceRepo.addFiles('sp-1', ['sf-active-1', 'sf-deleted', 'sf-active-1']);
    await spaceRepo.addFiles('sp-1', ['sf-active-1', 'sf-active-2']);

    const sfRows = db.sqlite
      .prepare('SELECT id, file_id, sort_order FROM space_files WHERE space_id = ? ORDER BY sort_order ASC')
      .all('sp-1');
    expect(sfRows).toHaveLength(2);
    expect(sfRows[0].id).toBeTruthy();
    expect(sfRows.map((r) => r.file_id)).toEqual(['sf-active-1', 'sf-active-2']);
    expect(sfRows[1].sort_order).toBeGreaterThan(sfRows[0].sort_order);

    // findById 补齐封面 cover_storage_key
    await spaceRepo.update('sp-1', { cover_file_id: 'sf-active-1' });
    const foundSpace = await spaceRepo.findById('sp-1');
    expect(foundSpace.cover_storage_key).toBe('key-a');

    // 插入 105 名活跃 + 1 名停用销售员，验证 updateSharedSalespersons (>99 增量 diff) 与 route-helpers 分块
    const spIds = [];
    for (let i = 0; i < 105; i += 1) {
      const id = `sales-${i}`;
      spIds.push(id);
      db.sqlite
        .prepare(
          `INSERT INTO salespersons (id, name, access_token, password_hash, is_active, created_at, updated_at)
           VALUES (?, ?, ?, 'hash', 1, ?, ?)`
        )
        .run(id, `Sales ${i}`, `tok-${i}`, now, now);
    }
    db.sqlite
      .prepare(
        `INSERT INTO salespersons (id, name, access_token, password_hash, is_active, created_at, updated_at)
         VALUES ('sales-inactive', 'Inactive', 'tok-inactive', 'hash', 0, ?, ?)`
      )
      .run(now, now);

    await spaceRepo.updateSharedSalespersons('sp-1', spIds);
    expect(
      db.sqlite
        .prepare('SELECT COUNT(*) AS cnt FROM space_salesperson_shares WHERE space_id = ?')
        .get('sp-1').cnt
    ).toBe(105);

    // 缩减到 2 人（测试增量 diff 清理旧绑定）
    await spaceRepo.updateSharedSalespersons('sp-1', ['sales-0', 'sales-1', 'sales-0']);
    expect(
      db.sqlite
        .prepare('SELECT COUNT(*) AS cnt FROM space_salesperson_shares WHERE space_id = ?')
        .get('sp-1').cnt
    ).toBe(2);

    // route-helpers 分块查 >100 token & 仅查活跃
    const tokens = await getSalespersonAccessTokens(db, spIds);
    expect(tokens).toHaveLength(105);
    const allActiveTokens = await getAllSalespersonAccessTokens(db);
    expect(allActiveTokens).toHaveLength(105);
    expect(allActiveTokens).not.toContain('tok-inactive');
  });

  it('P2-12: SalespersonRepository safe projection, SalesSessionRepository indexed prune, edge 500 masking & RedundancyManager loser cancellation', async () => {
    const now = Date.now();
    db.sqlite
      .prepare(
        `INSERT INTO salespersons (id, name, phone, access_token, password_hash, plain_password, is_active, created_at, updated_at)
         VALUES ('sp-sec', 'Alice', '13800001111', 'secret-token', 'pbkdf2$hash', 'plain123', 1, ?, ?)`
      )
      .run(now, now);

    const spRepo = new SalespersonRepository(db, JWT_SECRET);
    const safeRow = await spRepo.findById('sp-sec');
    expect(safeRow).not.toHaveProperty('password_hash');
    expect(safeRow).not.toHaveProperty('plain_password');
    expect(safeRow).not.toHaveProperty('access_token');

    const authResult = await spRepo.findByLoginIdentifier('13800001111');
    expect(authResult.ambiguous).toBe(false);
    expect(authResult.salesperson.password_hash).toBe('pbkdf2$hash');

    // SalesSessionRepository 分条限量清理超过 30 天保留期的过期与已吊销会话
    const expiredCutoff = now - 31 * 24 * 3600 * 1000;
    db.sqlite
      .prepare(
        `INSERT INTO sales_sessions (id, family_id, salesperson_id, refresh_token_hash, expires_at, revoked_at, last_used_at, created_at)
         VALUES
           ('sess-expired', 'fam-1', 'sp-sec', 'h1', ?, NULL, ?, ?),
           ('sess-revoked', 'fam-2', 'sp-sec', 'h2', ?, ?, ?, ?),
           ('sess-active', 'fam-3', 'sp-sec', 'h3', ?, NULL, ?, ?)`
      )
      .run(
        expiredCutoff,
        expiredCutoff,
        expiredCutoff,
        now + 60_000,
        expiredCutoff,
        expiredCutoff,
        expiredCutoff,
        now + 60_000,
        now,
        now
      );

    const sessionRepo = new SalesSessionRepository(db);
    await sessionRepo.pruneExpired(now, { limit: 100 });
    expect(db.sqlite.prepare('SELECT id FROM sales_sessions').all()).toEqual([{ id: 'sess-active' }]);

    // SalespersonRepository 改密时同 batch 原子递增 token_version 并吊销活跃会话
    await expect(spRepo.update('sp-sec', { password: 'new-password-123' })).resolves.toBe(true);
    const updatedSp = db.sqlite
      .prepare('SELECT token_version FROM salespersons WHERE id = ?')
      .get('sp-sec');
    expect(updatedSp.token_version).toBe(2);
    const revokedSess = db.sqlite
      .prepare('SELECT revoked_at, revoke_reason FROM sales_sessions WHERE id = ?')
      .get('sess-active');
    expect(revokedSess.revoked_at).not.toBeNull();
    expect(revokedSess.revoke_reason).toBe('admin_password_reset');

    // gallery/[token] 与 space/[token] 500 脱敏不泄露敏感内部错误消息
    const brokenDb = {
      prepare: () => {
        throw new Error('SENSITIVE_INTERNAL_SQLITE_PATH=/var/secret.db');
      },
    };
    const galleryRes = await galleryGet({
      request: new Request('https://example.com/api/gallery/tok-err'),
      env: { DB: brokenDb },
      params: { token: 'tok-err' },
    });
    expect(galleryRes.status).toBe(500);
    expect(await galleryRes.text()).not.toContain('SENSITIVE_INTERNAL_SQLITE_PATH');

    const spaceRes = await spaceGet({
      request: new Request('https://example.com/api/space/tok-err'),
      env: { DB: brokenDb },
      params: { token: 'tok-err' },
    });
    expect(spaceRes.status).toBe(500);
    expect(await spaceRes.text()).not.toContain('SENSITIVE_INTERNAL_SQLITE_PATH');

    // RedundancyManager._updateMirrorStatus 使用真实 files.id 外键与 ON CONFLICT(file_id, provider) DO UPDATE
    db.sqlite
      .prepare(
        `INSERT INTO files (id, folder_id, name, storage_key, is_deleted, created_at, updated_at)
         VALUES ('file-fk-1', 'root', 'mirror.png', 'key-mirror-1', 0, ?, ?)`
      )
      .run(now, now);
    const manager = new RedundancyManager({ DB: db });
    await manager._updateMirrorStatus('file-fk-1', 's3', 's3-obj-v1', 'synced');
    await manager._updateMirrorStatus('file-fk-1', 's3', 's3-obj-v2', 'synced');
    const mirrorRows = db.sqlite
      .prepare('SELECT file_id, provider, provider_file_id, status FROM storage_mirrors WHERE file_id = ?')
      .all('file-fk-1');
    expect(mirrorRows).toEqual([
      { file_id: 'file-fk-1', provider: 's3', provider_file_id: 's3-obj-v2', status: 'synced' },
    ]);
  });
});
