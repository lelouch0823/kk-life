/**
 * @vitest-environment node
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRealSqliteD1 } from '../../../../test/helpers/real-sqlite-d1.js';
import {
  POLICY_ROLES,
  STORE_SCOPED_ROLES,
  GLOBAL_SCOPED_ROLES,
  validateRoleAssignments,
} from '../role-scope.js';
import { CreateMemberSchema, UpdateMemberSchema } from '../../hono/schemas/member.js';
import { CreateUserSchema, UpdateUserSchema } from '../../hono/schemas/user.js';
import { zodSchemaToOpenAPI } from '../../hono/utils/zod-to-openapi.js';
import { MemberService } from '../../../services/MemberService.js';
import { StoreRepository } from '../../../repositories/StoreRepository.js';

describe('OPA single-source role-scope validator (policy/metadata.json -> schemas -> MemberService)', () => {
  let db;

  beforeEach(() => {
    db = createRealSqliteD1();
  });

  afterEach(() => {
    db?.close();
  });

  it('derives STORE_SCOPED_ROLES and GLOBAL_SCOPED_ROLES directly from policy/metadata.json', () => {
    const metadata = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'policy/metadata.json'), 'utf8')
    );
    const expectedStoreRoles = Object.entries(metadata.roles)
      .filter(([, def]) => def.scope === 'store')
      .map(([role]) => role)
      .sort();
    const expectedGlobalRoles = Object.entries(metadata.roles)
      .filter(([, def]) => def.scope === 'global')
      .map(([role]) => role)
      .sort();

    expect([...STORE_SCOPED_ROLES].sort()).toEqual(expectedStoreRoles);
    expect([...GLOBAL_SCOPED_ROLES].sort()).toEqual(expectedGlobalRoles);
    expect([...POLICY_ROLES].sort()).toEqual([...expectedStoreRoles, ...expectedGlobalRoles].sort());
  });

  it('rejects store-scoped roles missing valid storeId across CreateMemberSchema, UpdateMemberSchema, CreateUserSchema, and UpdateUserSchema', () => {
    // 1. CreateMemberSchema
    expect(
      CreateMemberSchema.safeParse({
        name: 'No Store Sales',
        password: 'Password#1',
        assignments: [{ role: 'sales' }],
      }).success
    ).toBe(false);

    expect(
      CreateMemberSchema.safeParse({
        name: 'Global Sales Spoof',
        password: 'Password#1',
        assignments: [{ role: 'sales', scopeType: 'global', scopeId: '*' }],
      }).success
    ).toBe(false);

    expect(
      CreateMemberSchema.safeParse({
        name: 'Wildcard Store Manager',
        password: 'Password#1',
        assignments: [{ role: 'store_manager', scopeType: 'store', scopeId: '*' }],
      }).success
    ).toBe(false);

    expect(
      CreateMemberSchema.safeParse({
        name: 'Shorthand Roles Missing Store',
        password: 'Password#1',
        roles: ['sales'],
      }).success
    ).toBe(false);

    // 合法门店绑定均放行
    expect(
      CreateMemberSchema.safeParse({
        name: 'Valid Sales',
        password: 'Password#1',
        assignments: [{ role: 'sales', scopeType: 'store', scopeId: 'store-1' }],
      }).success
    ).toBe(true);
    expect(
      CreateMemberSchema.safeParse({
        name: 'Valid Fallback Primary Store Sales',
        password: 'Password#1',
        primaryStoreId: 'store-1',
        assignments: [{ role: 'sales' }],
      }).success
    ).toBe(true);

    // 2. UpdateMemberSchema：显式非法值（global/* 或显式传 primaryStoreId: null/''）立拒 400；
    // 省略 primaryStoreId 的局部 PATCH 放行至 MemberService.updateMember 结合库内存量 primary_store_id 校验
    expect(
      UpdateMemberSchema.safeParse({
        assignments: [{ role: 'store_manager', scopeType: 'global' }],
      }).success
    ).toBe(false);
    expect(
      UpdateMemberSchema.safeParse({
        assignments: [{ role: 'sales', scopeType: 'store', scopeId: '*' }],
      }).success
    ).toBe(false);
    expect(
      UpdateMemberSchema.safeParse({
        primaryStoreId: null,
        assignments: [{ role: 'sales' }],
      }).success
    ).toBe(false);
    expect(
      UpdateMemberSchema.safeParse({
        primaryStoreId: '',
        roles: ['sales'],
      }).success
    ).toBe(false);
    expect(
      UpdateMemberSchema.safeParse({
        assignments: [{ role: 'sales', scopeType: 'store', scopeId: 'store-1' }],
      }).success
    ).toBe(true);
    expect(
      UpdateMemberSchema.safeParse({
        roles: ['sales'],
      }).success
    ).toBe(true);
    expect(
      UpdateMemberSchema.safeParse({
        assignments: [{ role: 'sales' }],
      }).success
    ).toBe(true);

    // 3. CreateUserSchema & UpdateUserSchema
    expect(
      CreateUserSchema.safeParse({
        username: 'sales_bad',
        password: 'Password#1',
        name: 'Sales Bad',
        role: 'sales',
      }).success
    ).toBe(false);
    expect(
      CreateUserSchema.safeParse({
        username: 'mgr_bad',
        password: 'Password#1',
        name: 'Mgr Bad',
        role: 'store_manager',
      }).success
    ).toBe(false);
    expect(UpdateUserSchema.safeParse({ role: 'sales' }).success).toBe(false);
    expect(UpdateUserSchema.safeParse({ role: 'store_manager' }).success).toBe(false);
    expect(UpdateUserSchema.safeParse({ role: 'buyer' }).success).toBe(true);

    // 4. OpenAPI schema 转换不受 superRefine 影响
    const createDoc = zodSchemaToOpenAPI(CreateMemberSchema);
    const updateDoc = zodSchemaToOpenAPI(UpdateMemberSchema);
    expect(createDoc.type).toBe('object');
    expect(createDoc.properties?.assignments).toBeDefined();
    expect(updateDoc.type).toBe('object');
    expect(updateDoc.properties?.assignments).toBeDefined();
  });

  it('rejects missing storeId for sales/store_manager Fail-Closed (400) in real SQLite MemberService without persisting global/* rows', async () => {
    const now = Date.now();
    await db
      .prepare(
        `INSERT INTO users (id, username, password_hash, name, role, is_active, is_owner, created_at, updated_at)
         VALUES ('u-owner', 'owner', 'hash', 'Owner', 'admin', 1, 1, ?, ?)`
      )
      .bind(now, now)
      .run();
    await db
      .prepare(
        `INSERT INTO user_role_assignments (id, user_id, role, scope_type, scope_id, created_at)
         VALUES ('ura-owner', 'u-owner', 'admin', 'global', '*', ?)`
      )
      .bind(now)
      .run();

    const storeRepo = new StoreRepository(db);
    const storeA = await storeRepo.create({ code: 'ST-A', name: '上海门店', region: '华东' });

    const memberService = new MemberService(db, {
      passwordPepper: 'test-pepper-secret-0123456789',
    });
    const actor = {
      id: 'u-owner',
      type: 'user',
      role: 'admin',
      isOwner: true,
      assignments: [{ role: 'admin', scope_type: 'global', scope_id: '*' }],
    };
    const scope = { mode: 'global', storeIds: null, isGlobalAdmin: true, isOwner: true };

    // 缺 storeId 的 sales 创建必须 400 拒绝，且绝不落库 global/* 脏记录
    await expect(
      memberService.createMember(
        {
          username: 'dirty_sales',
          name: '无门店销售',
          password: 'Password#1',
          assignments: [{ role: 'sales' }],
        },
        { actor, scope }
      )
    ).rejects.toMatchObject({ statusCode: 400 });

    const dirtyRows = await db
      .prepare("SELECT * FROM user_role_assignments WHERE role = 'sales' AND scope_type = 'global'")
      .all();
    expect(dirtyRows.results).toHaveLength(0);

    // 正常带 storeId 创建销售成功，再尝试将其 updateMember 改为无 storeId sales -> 400 拒绝
    const validSales = await memberService.createMember(
      {
        username: 'clean_sales',
        name: '合法销售',
        password: 'Password#1',
        primaryStoreId: storeA.id,
        assignments: [{ role: 'sales', scopeType: 'store', scopeId: storeA.id }],
      },
      { actor, scope }
    );
    expect(validSales.assignments).toEqual([
      expect.objectContaining({ role: 'sales', scope_type: 'store', scope_id: storeA.id }),
    ]);

    await expect(
      memberService.updateMember(
        validSales.id,
        {
          primaryStoreId: null,
          assignments: [{ role: 'sales', scopeType: 'global', scopeId: '*' }],
        },
        { actor, scope }
      )
    ).rejects.toMatchObject({ statusCode: 400 });

    // 存量已有 primary_store_id 的成员省略 primaryStoreId 局部 PATCH（roles 或 assignments）应复用存量门店成功更新
    const partialRolesPatch = UpdateMemberSchema.parse({ roles: ['store_manager'] });
    const upgradedStoreMgr = await memberService.updateMember(validSales.id, partialRolesPatch, {
      actor,
      scope,
    });
    expect(upgradedStoreMgr.primaryStoreId).toBe(storeA.id);
    expect(upgradedStoreMgr.assignments).toEqual([
      expect.objectContaining({ role: 'store_manager', scope_type: 'store', scope_id: storeA.id }),
    ]);

    const partialAssignmentsPatch = UpdateMemberSchema.parse({
      assignments: [{ role: 'sales' }],
    });
    const downgradedSales = await memberService.updateMember(
      validSales.id,
      partialAssignmentsPatch,
      { actor, scope }
    );
    expect(downgradedSales.primaryStoreId).toBe(storeA.id);
    expect(downgradedSales.assignments).toEqual([
      expect.objectContaining({ role: 'sales', scope_type: 'store', scope_id: storeA.id }),
    ]);

    // 存量无 primary_store_id（如全局 viewer）成员省略 primaryStoreId 局部 PATCH 切换门店角色必须 400 Fail-Closed 拦截
    const globalViewer = await memberService.createMember(
      {
        username: 'global_viewer',
        name: '全局访客',
        password: 'Password#1',
        assignments: [{ role: 'viewer', scopeType: 'global', scopeId: '*' }],
      },
      { actor, scope }
    );
    expect(globalViewer.primaryStoreId).toBeNull();

    await expect(
      memberService.updateMember(globalViewer.id, UpdateMemberSchema.parse({ roles: ['sales'] }), {
        actor,
        scope,
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    await expect(
      memberService.updateMember(
        globalViewer.id,
        UpdateMemberSchema.parse({ assignments: [{ role: 'store_manager' }] }),
        { actor, scope }
      )
    ).rejects.toMatchObject({ statusCode: 400 });

    const stillNoGlobalStoreRole = await db
      .prepare(
        "SELECT * FROM user_role_assignments WHERE role IN ('sales', 'store_manager') AND scope_type = 'global'"
      )
      .all();
    expect(stillNoGlobalStoreRole.results).toHaveLength(0);

    // 验证 validateRoleAssignments 直接返回 Fail-Closed 错误
    expect(validateRoleAssignments([{ role: 'sales' }]).ok).toBe(false);
    expect(validateRoleAssignments([{ role: 'store_manager' }]).ok).toBe(false);
  });
});
