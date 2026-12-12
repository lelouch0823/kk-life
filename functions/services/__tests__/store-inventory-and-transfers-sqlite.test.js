import { afterEach, describe, expect, it } from 'vitest';
import { createRealSqliteD1 } from '../../../test/helpers/real-sqlite-d1.js';
import { app } from '../../lib/hono/app.js';

function extractCookies(response) {
  const raw =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean);
  const jar = {};
  for (const line of raw) {
    const first = String(line || '').split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) {
      jar[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
    }
  }
  return jar;
}

function cookieHeader(jar) {
  return Object.entries(jar)
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function createMemoryKv() {
  const map = new Map();
  return {
    async get(k) {
      return map.has(k) ? map.get(k) : null;
    },
    async put(k, v) {
      map.set(k, String(v));
    },
    async delete(k) {
      map.delete(k);
    },
  };
}

describe('Wave 6B: Store Local Inventory, 3-Tier Cross-Store Visibility & Atomic Transfers (real SQLite)', () => {
  const closers = [];
  afterEach(() => {
    while (closers.length > 0) {
      try {
        closers.pop()();
      } catch {
        // ignore
      }
    }
  });

  it('enforces 3-tier dynamic visibility, peer privacy, zero negative stock, atomic transfers, and cross-store order authorization', async () => {
    const db = createRealSqliteD1();
    closers.push(() => db.close());

    const env = {
      DB: db,
      KV: createMemoryKv(),
      JWT_SECRET: 'test-jwt-secret-wave6b-32bytes-minimum!!',
      PASSWORD_PEPPER: 'test-pepper-wave6b-32bytes-minimum!!',
      BASIC_USER: 'rootadmin',
      BASIC_PASS: 'RootPass#123',
      ENVIRONMENT: 'test',
    };

    const req = (path, { method = 'GET', cookies = null, body = null, headers = {} } = {}) =>
      app.request(
        `https://app.example.com${path}`,
        {
          method,
          headers: {
            ...(body ? { 'Content-Type': 'application/json' } : {}),
            ...(cookies ? { Cookie: cookieHeader(cookies) } : {}),
            Origin: 'https://app.example.com',
            ...headers,
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        },
        env
      );

    // 1. Bootstrap 超管登录
    const adminLogin = await req('/api/v1/auth/login', {
      method: 'POST',
      body: { username: 'rootadmin', password: 'RootPass#123' },
    });
    expect(adminLogin.status).toBe(200);
    const adminCookies = extractCookies(adminLogin);

    // 2. 创建三家门店（均开启本地库存：A/B 共享，C 隐私关闭 shareInventoryToPeers=false）
    const storeA = (
      await (
        await req('/api/manage/stores', {
          method: 'POST',
          cookies: adminCookies,
          body: { code: 'HZ-TML', name: '杭州天目里', hasLocalInventory: true, shareInventoryToPeers: true },
        })
      ).json()
    ).data;
    const storeB = (
      await (
        await req('/api/manage/stores', {
          method: 'POST',
          cookies: adminCookies,
          body: { code: 'SH-JA', name: '上海静安', hasLocalInventory: true, shareInventoryToPeers: true },
        })
      ).json()
    ).data;
    const storeC = (
      await (
        await req('/api/manage/stores', {
          method: 'POST',
          cookies: adminCookies,
          body: { code: 'BJ-SLT', name: '北京三里屯', hasLocalInventory: true, shareInventoryToPeers: false },
        })
      ).json()
    ).data;

    // 3. 插入测试商品与变体
    const nowMs = Date.now();
    await db
      .prepare(
        `INSERT INTO products (id, name, spu, created_at, updated_at)
         VALUES ('prod_1', '手工陶瓷花瓶', 'SPU-VASE-01', ?, ?)`
      )
      .bind(nowMs, nowMs)
      .run();
    await db
      .prepare(
        `INSERT INTO product_variants (id, product_id, sku, price, stock_quantity, status, created_at, updated_at)
         VALUES ('var_1', 'prod_1', 'SKU-VASE-WHITE', 880, 10, 'active', ?, ?)`
      )
      .bind(nowMs, nowMs)
      .run();
    await db
      .prepare(
        `INSERT INTO product_projection (product_id, min_price, total_stock, total_available, active_variant_count, updated_at)
         VALUES ('prod_1', 880, 10, 10, 1, ?)`
      )
      .bind(nowMs)
      .run();

    // 4. 创建单店销售（仅门店 A）、双店支援销售（门店 A + 门店 B）、门店 A 店长
    await req('/api/manage/members', {
      method: 'POST',
      cookies: adminCookies,
      body: {
        username: 'sales_a_only',
        name: '杭州单店销售',
        password: 'Password123',
        primaryStoreId: storeA.id,
        assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeA.id }],
      },
    });
    await req('/api/manage/members', {
      method: 'POST',
      cookies: adminCookies,
      body: {
        username: 'sales_dual',
        name: '跨店支援导购',
        password: 'Password123',
        primaryStoreId: storeA.id,
        assignments: [
          { role: 'sales', scopeType: 'store', scopeId: storeA.id },
          { role: 'sales', scopeType: 'store', scopeId: storeB.id },
        ],
      },
    });
    await req('/api/manage/members', {
      method: 'POST',
      cookies: adminCookies,
      body: {
        username: 'mgr_a',
        name: '杭州店长',
        password: 'Password123',
        primaryStoreId: storeA.id,
        assignments: [{ role: 'store_manager', scopeType: 'store', scopeId: storeA.id }],
      },
    });

    // 5. 录入三店现货：A=5, B=8, C=12，并校验扣减防负库存
    expect(
      (
        await req(`/api/manage/stores/${storeA.id}/inventory`, {
          method: 'POST',
          cookies: adminCookies,
          body: { variantId: 'var_1', mode: 'set', quantity: 5 },
        })
      ).status
    ).toBe(200);
    expect(
      (
        await req(`/api/manage/stores/${storeB.id}/inventory`, {
          method: 'POST',
          cookies: adminCookies,
          body: { variantId: 'var_1', mode: 'set', quantity: 8 },
        })
      ).status
    ).toBe(200);
    expect(
      (
        await req(`/api/manage/stores/${storeC.id}/inventory`, {
          method: 'POST',
          cookies: adminCookies,
          body: { variantId: 'var_1', mode: 'set', quantity: 12 },
        })
      ).status
    ).toBe(200);

    // 超扣防负库存 -> 409
    const overDeduct = await req(`/api/manage/stores/${storeA.id}/inventory`, {
      method: 'POST',
      cookies: adminCookies,
      body: { variantId: 'var_1', mode: 'delta', quantity: -6 },
    });
    expect(overDeduct.status).toBe(409);

    // 6. 登录单店销售 A，测试三档动态跨店可见性开关实时生效
    const salesALogin = await req('/api/v1/auth/login', {
      method: 'POST',
      body: { username: 'sales_a_only', password: 'Password123' },
    });
    const salesACookies = extractCookies(salesALogin);

    // 6.1 默认 off：仅见本店 5 件，不可见他店
    const detailOff = await (
      await req('/api/sales/products/prod_1', { cookies: salesACookies })
    ).json();
    const invOff = detailOff.data.variants[0].store_inventory;
    expect(invOff.visibilityMode).toBe('off');
    expect(invOff.ownStores).toEqual([
      expect.objectContaining({ storeId: storeA.id, onHand: 5, inStock: true }),
    ]);
    expect(invOff.peerStores).toEqual([]);

    // 6.2 切换为 availability_only：可见 B 有货但不含 onHand；C(share=false) 仍隐藏
    expect(
      (
        await req('/api/manage/stores/inventory/policy', {
          method: 'PUT',
          cookies: adminCookies,
          body: { visibilityMode: 'availability_only' },
        })
      ).status
    ).toBe(200);

    const detailAvail = await (
      await req('/api/sales/products/prod_1', { cookies: salesACookies })
    ).json();
    const invAvail = detailAvail.data.variants[0].store_inventory;
    expect(invAvail.visibilityMode).toBe('availability_only');
    expect(invAvail.peerStores).toHaveLength(1);
    expect(invAvail.peerStores[0]).toEqual({
      storeId: storeB.id,
      storeName: '上海静安',
      storeCode: 'SH-JA',
      inStock: true,
    });
    expect(invAvail.peerStores[0].onHand).toBeUndefined();

    // 6.3 切换为 exact_quantity：可见 B 精确 8 件；C(share=false) 仍隐藏
    await req('/api/manage/stores/inventory/policy', {
      method: 'PUT',
      cookies: adminCookies,
      body: { visibilityMode: 'exact_quantity' },
    });
    const detailExact = await (
      await req('/api/sales/products/prod_1', { cookies: salesACookies })
    ).json();
    const invExact = detailExact.data.variants[0].store_inventory;
    expect(invExact.visibilityMode).toBe('exact_quantity');
    expect(invExact.peerStores).toEqual([
      { storeId: storeB.id, storeName: '上海静安', storeCode: 'SH-JA', inStock: true, onHand: 8 },
    ]);

    // 6.4 门店 A 独立覆写关闭跨店查看（allowCrossStoreInventoryView = false）-> 即使全局 exact_quantity 也严格隔离
    await req(`/api/manage/stores/${storeA.id}`, {
      method: 'PATCH',
      cookies: adminCookies,
      body: { allowCrossStoreInventoryView: false },
    });
    const detailStoreOverrideDeny = await (
      await req('/api/sales/products/prod_1', { cookies: salesACookies })
    ).json();
    expect(detailStoreOverrideDeny.data.variants[0].store_inventory.peerStores).toEqual([]);

    // 7. 门店间调拨单原子流转：B(8) -> A(5) 调拨 3 件
    const trfRes = await req('/api/manage/store-transfers', {
      method: 'POST',
      cookies: adminCookies,
      body: { fromStoreId: storeB.id, toStoreId: storeA.id, variantId: 'var_1', quantity: 3, note: '周末活动调货' },
    });
    expect(trfRes.status).toBe(201);
    const trf = (await trfRes.json()).data;
    expect(trf.status).toBe('requested');

    // 调出（原子扣减 B 8 -> 5）
    const dispatchRes = await req(`/api/manage/store-transfers/${trf.id}/dispatch`, {
      method: 'POST',
      cookies: adminCookies,
    });
    expect(dispatchRes.status).toBe(200);
    expect((await dispatchRes.json()).data.status).toBe('in_transit');

    // 重复调出 -> 409 CAS 拦截
    const dupDispatch = await req(`/api/manage/store-transfers/${trf.id}/dispatch`, {
      method: 'POST',
      cookies: adminCookies,
    });
    expect(dupDispatch.status).toBe(409);

    // 签收（原子增加 A 5 -> 8）
    const mgrALogin = await req('/api/v1/auth/login', {
      method: 'POST',
      body: { username: 'mgr_a', password: 'Password123' },
    });
    const mgrACookies = extractCookies(mgrALogin);
    const receiveRes = await req(`/api/manage/store-transfers/${trf.id}/receive`, {
      method: 'POST',
      cookies: mgrACookies,
    });
    expect(receiveRes.status).toBe(200);
    expect((await receiveRes.json()).data.status).toBe('received');

    const invRowA = await db
      .prepare('SELECT on_hand FROM store_inventory_balances WHERE store_id = ? AND variant_id = ?')
      .bind(storeA.id, 'var_1')
      .first();
    const invRowB = await db
      .prepare('SELECT on_hand FROM store_inventory_balances WHERE store_id = ? AND variant_id = ?')
      .bind(storeB.id, 'var_1')
      .first();
    expect(invRowA.on_hand).toBe(8);
    expect(invRowB.on_hand).toBe(5);

    // 在途取消自动退回 B 库存：再建一单调 2 件，调出后取消 -> B 仍保持 5
    const trf2 = (
      await (
        await req('/api/manage/store-transfers', {
          method: 'POST',
          cookies: adminCookies,
          body: { fromStoreId: storeB.id, toStoreId: storeA.id, variantId: 'var_1', quantity: 2 },
        })
      ).json()
    ).data;
    await req(`/api/manage/store-transfers/${trf2.id}/dispatch`, { method: 'POST', cookies: adminCookies });
    const cancelRes = await req(`/api/manage/store-transfers/${trf2.id}/cancel`, {
      method: 'POST',
      cookies: adminCookies,
      body: { reason: '客户取消需求' },
    });
    expect(cancelRes.status).toBe(200);
    const invRowBAfterCancel = await db
      .prepare('SELECT on_hand FROM store_inventory_balances WHERE store_id = ? AND variant_id = ?')
      .bind(storeB.id, 'var_1')
      .first();
    expect(invRowBAfterCancel.on_hand).toBe(5);

    // 8. 跨店销售下单门店校验：单店销售伪造 storeB -> 403；双店销售选 storeB -> 201 且快照为上海静安
    const spoofOrderRes = await req('/api/sales/orders', {
      method: 'POST',
      cookies: salesACookies,
      headers: { 'Idempotency-Key': 'idem-wave6-spoof-1' },
      body: { name: '测试花瓶', quantity: 1, storeId: storeB.id },
    });
    expect(spoofOrderRes.status).toBe(403);

    const dualLogin = await req('/api/v1/auth/login', {
      method: 'POST',
      body: { username: 'sales_dual', password: 'Password123' },
    });
    const dualCookies = extractCookies(dualLogin);
    const dualOrderRes = await req('/api/sales/orders', {
      method: 'POST',
      cookies: dualCookies,
      headers: { 'Idempotency-Key': 'idem-wave6-dual-1' },
      body: { name: '跨店支援花瓶', quantity: 1, storeId: storeB.id },
    });
    expect(dualOrderRes.status).toBe(201);
    const createdDualOrderId = (await dualOrderRes.json()).data.id;
    const savedOrder = await db
      .prepare('SELECT store_id, store_name_snapshot FROM orders WHERE id = ?')
      .bind(createdDualOrderId)
      .first();
    expect(savedOrder.store_id).toBe(storeB.id);
    expect(savedOrder.store_name_snapshot).toBe('上海静安');

    // 9. 安全回归：A店销售伪造 ?storeId=storeB 查询跨店商品库存，绝不能泄露 storeB 精确件数（策略切回 off 验证）
    await req('/api/manage/stores/inventory/policy', {
      method: 'PUT',
      cookies: adminCookies,
      body: { visibilityMode: 'off' },
    });
    const spoofVisRes = await req(
      `/api/sales/products/prod_1?includeOutOfStock=1&storeId=${storeB.id}`,
      { cookies: salesACookies }
    );
    expect(spoofVisRes.status).toBe(200);
    const spoofVisBody = await spoofVisRes.json();
    const spoofVarInv = spoofVisBody.data.variants[0].store_inventory;
    expect(spoofVarInv.ownStores.map((s) => s.storeId)).toEqual([storeA.id]);
    expect(spoofVarInv.peerStores).toEqual([]);

    // 管理端 /inventory/visibility 传入未授权 storeId 应直接 403
    const mgrSpoofVisRes = await req(
      `/api/manage/stores/inventory/visibility?variantIds=var_1&storeId=${storeB.id}`,
      { cookies: mgrACookies }
    );
    expect(mgrSpoofVisRes.status).toBe(403);

    // 10. 安全回归：在途调拨单禁止调入方单边取消（仅调出方或总部可取消）
    const trf3Res = await req('/api/manage/store-transfers', {
      method: 'POST',
      cookies: adminCookies,
      body: { fromStoreId: storeB.id, toStoreId: storeA.id, variantId: 'var_1', quantity: 1 },
    });
    expect(trf3Res.status).toBe(201);
    const trf3 = (await trf3Res.json()).data;
    await req(`/api/manage/store-transfers/${trf3.id}/dispatch`, {
      method: 'POST',
      cookies: adminCookies,
    });
    const toStoreCancelRes = await req(`/api/manage/store-transfers/${trf3.id}/cancel`, {
      method: 'POST',
      cookies: mgrACookies,
      body: { reason: '调入方试图单边取消在途单' },
    });
    expect(toStoreCancelRes.status).toBe(403);
  });
});
