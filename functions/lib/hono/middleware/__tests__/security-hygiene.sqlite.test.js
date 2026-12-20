/**
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createRealSqliteD1 } from '../../../../../test/helpers/real-sqlite-d1.js';
import { SettingsRepository } from '../../../../repositories/SettingsRepository.js';
import { WebhookNotificationService } from '../../../../services/WebhookNotificationService.js';
import { EmailService } from '../../../../services/EmailService.js';
import ordersListApp from '../../routes/manage/orders/list.js';
import salesProfileApp from '../../routes/sales/profile.js';
import salesProductsApp from '../../routes/sales/products.js';

describe('Task 8 security hygiene: encrypted settings env forwarding, no-store headers, json_each store hydration, and visual-search size guard', () => {
  let db;
  let env;

  beforeEach(() => {
    db = createRealSqliteD1();
    env = {
      DB: db,
      JWT_SECRET: 'jwt-secret-hygiene-0123456789',
      SETTINGS_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef',
      VISUAL_SEARCH_MAX_IMAGE_BYTES: '65536',
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db?.close();
  });

  it('forwards { env } to SettingsRepository in WebhookNotificationService and EmailService so encrypted secrets decrypt cleanly', async () => {
    const repo = new SettingsRepository(db, { env });
    await repo.batchUpsert([
      {
        key: 'NOTIFY_WEBHOOK_WECHAT_WORK_URL',
        value: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc',
        category: 'notifications',
      },
      {
        key: 'NOTIFY_WEBHOOK_SECRET_TOKEN',
        value: 'super-secret-notify-token',
        category: 'notifications',
      },
      {
        key: 'EMAIL_ENABLED',
        value: 'true',
        category: 'email',
      },
      {
        key: 'EMAIL_FROM',
        value: 'noreply@example.com',
        category: 'email',
      },
      {
        key: 'EMAIL_API_KEY',
        value: 're_encrypted_email_secret',
        category: 'email',
      },
    ]);

    const notifyService = new WebhookNotificationService(db, { env });
    const channels = await notifyService.getConfiguredChannels();
    expect(channels).toEqual([
      expect.objectContaining({
        channel: 'wechat_work',
        enabled: true,
      }),
    ]);

    const emailService = new EmailService(env);
    const emailConfig = await emailService.getConfig();
    expect(emailConfig).toEqual({
      enabled: true,
      from: 'noreply@example.com',
    });
  });

  it('applies Cache-Control: private, no-store, max-age=0 on CSV order export and sales media-token routes', async () => {
    const app = new Hono();
    app.onError((err, c) =>
      c.json({ success: false, error: err?.message || 'Error' }, Number(err?.statusCode || 500))
    );
    app.use('/api/manage/orders/*', async (c, next) => {
      c.set('user', {
        id: 'admin-1',
        role: 'admin',
        type: 'user',
        assignments: [{ role: 'admin', scope_type: 'global', scope_id: '*' }],
      });
      c.set('dataScope', { mode: 'global', storeIds: null, canViewCost: true });
      await next();
    });
    app.route('/api/manage/orders', ordersListApp);

    app.use('/api/sales/*', async (c, next) => {
      c.set('salesperson', {
        id: 'sp-1',
        userId: 'u-sp-1',
        isUnifiedUser: true,
        name: 'Sales A',
        store: 'Store 1',
        storeId: 'st-1',
        phone: '13800138000',
        sessionId: 'sess-1',
        token_version: 1,
      });
      await next();
    });
    app.route('/api/sales', salesProfileApp);

    const exportRes = await app.request('https://app.example.com/api/manage/orders/export', {}, env);
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers.get('Cache-Control')).toBe('private, no-store, max-age=0');
    expect(exportRes.headers.get('Pragma')).toBe('no-cache');
    expect(exportRes.headers.get('Vary')).toContain('Authorization');
    expect(exportRes.headers.get('Vary')).toContain('Cookie');

    const mediaTokenRes = await app.request(
      'https://app.example.com/api/sales/auth/media-token',
      {},
      env
    );
    expect(mediaTokenRes.status).toBe(200);
    expect(mediaTokenRes.headers.get('Cache-Control')).toBe('private, no-store, max-age=0');
    expect(mediaTokenRes.headers.get('Pragma')).toBe('no-cache');
    expect(mediaTokenRes.headers.get('Vary')).toContain('Authorization');
    expect(mediaTokenRes.headers.get('Vary')).toContain('Cookie');
    const tokenBody = await mediaTokenRes.json();
    expect(tokenBody.data.token).toBeTruthy();
  });

  it('hydrates >50 stores on GET /api/sales/auth/me via json_each(?) without 50-store truncation', async () => {
    const now = Date.now();
    const storeStmts = [];
    const salesStores = [];
    for (let i = 1; i <= 55; i += 1) {
      const id = `store-${i}`;
      storeStmts.push(
        db
          .prepare(
            `INSERT INTO stores (id, code, name, region, is_active, created_at, updated_at)
             VALUES (?, ?, ?, '华东', 1, ?, ?)`
          )
          .bind(id, `C${i}`, `门店-${i}`, now, now)
      );
      salesStores.push({ id, name: '' });
    }
    await db.batch(storeStmts);

    const app = new Hono();
    app.use('/api/sales/*', async (c, next) => {
      c.set('salesperson', {
        id: 'sp-multi',
        userId: 'u-sp-multi',
        isUnifiedUser: true,
        name: 'Multi Store Sales',
        store: '门店-1',
        storeId: 'store-1',
        phone: '13800138001',
        salesStores,
      });
      await next();
    });
    app.route('/api/sales', salesProfileApp);

    const res = await app.request('https://app.example.com/api/sales/auth/me', {}, env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.salesStores).toHaveLength(55);
    expect(body.data.salesStores[54]).toEqual({
      id: 'store-55',
      name: '门店-55',
      code: 'C55',
    });
  });

  it('rejects oversized visual-search upload with 413 IMAGE_TOO_LARGE before calling imageEntry.arrayBuffer()', async () => {
    const app = new Hono();
    app.use('/api/sales/products/*', async (c, next) => {
      c.set('salesperson', { id: 'sp-visual-1', name: 'Sales Visual' });
      await next();
    });
    app.route('/api/sales/products', salesProductsApp);

    const arrayBufferSpy = vi.spyOn(Blob.prototype, 'arrayBuffer');
    const formData = new FormData();
    formData.append(
      'image',
      new File([new Uint8Array(70_000)], 'oversized.jpg', { type: 'image/jpeg' })
    );

    const res = await app.request(
      'https://app.example.com/api/sales/products/visual-search',
      {
        method: 'POST',
        body: formData,
      },
      env
    );
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.code).toBe('IMAGE_TOO_LARGE');
    // 必须在 arrayBuffer() 读取进内存前直接拦截！
    expect(arrayBufferSpy).not.toHaveBeenCalled();
  });
});
