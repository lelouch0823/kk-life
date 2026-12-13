# 统一账号体系、多门店 Scoped RBAC 与成员管理 SOTA 架构设计（v3.0 终稿）

- **文档状态**：Final Architecture Spec（SOTA v3.0 — 含多门店治理、店长自治、防自降权与分仓库存可见性策略）
- **更新日期**：2026-12-13
- **适用范围**：`kk-life v2.0.0` 全栈（Cloudflare Pages/Workers + D1 + KV + OPA WASM + Vue 3 SPA）

---

## 1. 架构目标与核心演进总览

趁系统尚处开发期（生产库 `orders = 0`、`salespersons = 2`），本方案从第一性原理彻底重构账号、权限、多门店组织与成员管理体系，消除全部历史演进债：

| 架构域 | 历史现状 / 妥协做法 | SOTA v3.0 终态设计 |
|---|---|---|
| **身份真源** | 环境变量 `BASIC_USER` / `users` / `salespersons` 三轨割裂 | **唯一身份真源 `users`**：统一承载认证、多角色授权、会话与通用成员资料；环境变量降级为**一次性 First-Boot Bootstrap**（库内有活跃超管后永久失效） |
| **组织与多门店** | 仅 `salespersons.store TEXT` 自由文本，订单实时 JOIN 易发生调岗业绩漂移 | **一等公民 `stores` 表 + `orders.store_id` 下单快照**：门店结构化治理、订单落库瞬间锁定归属门店与名称快照，调岗绝不污染历史财务报表 |
| **授权模型** | 单角色字符串 + 中间件手写特判 | **Scoped RBAC（`user_role_assignments`）+ OPA WASM 唯一真源**：角色绑定作用域（`global` / `store`），原生支持总部超管、多店区长/督导、单店店长兼销售、跨店支援导购；正交门户权限 `portal:admin` / `portal:sales` |
| **店长自治边界** | 无门店行级隔离与委派管理能力 | **统一 `ScopeContext` 行级过滤 + 委派管理 4 铁律**：店长仅管本店纯 `sales` 成员、看/审本店订单与客户与业绩；严禁跨店访问、严禁提权、自动隐藏采购成本/供应商/全局利润 |
| **会话与安全** | 管理端 7 天无状态 JWT，销售端 15m/14d 双令牌，CSRF 仅保护 `/api/sales/*` | **全站统一 `user_sessions`（15m `kk_access` + 14d `kk_refresh` 原子轮换 + 重放家族熔断）**、前端 Single-Flight 并发刷新锁、全站 Cookie 写请求 CSRF 守卫、首登强制改密、个人/管理员双视角设备中心、最后超管防锁死 |
| **共享目录与门店库存** | 仅全公司单一总账 `inventory_balances` | **共享统一商品目录（SPU/SKU）+ B1 总账保持纯净 + 门店本地现货扩展位 & 动态跨店库存可见性开关**（默认隔离，调货期可按全局/门店策略动态开启「有货提示」或「精确件数」） |
| **管理端 IA 与 UI** | 侧边栏“销售管理”与缺失的用户管理割裂；移动端“卡片套卡片 + 微型图标按钮” + 过时“专属链接” | **侧边栏唯一「成员管理」（`/admin/members`）+「门店管理」（`/admin/stores`）**；按角色与门店筛选，移动端单层扁平列表 + 44px 大热区带文字操作条 + 底部 Action Sheet；全站统一主站登录入口 `/login` |

---

## 2. 多门店组织与产品信息架构（IA）

### 2.1 组织模型与角色全景

公司内每一个可登录的人都是**成员（Member）**，不存在“普通成员 vs 特殊管理”的割裂心智；组织权限由 `(role, scope_type, scope_id)` 自由组合：

| 典型角色组合 | `user_role_assignments` 示例 | 可进工作台 | 数据范围与核心权限 |
|---|---|---|---|
| **总部超管（创始人）** | `(admin, global, '*')` | `/admin`（可预览 `/sales`） | 全站全部门店、商品/采购/成本/备份/审计/门店与全员管理；不挂 `sales` 则不污染一线业绩榜 |
| **总部运营经理** | `(manager, global, '*')` | `/admin` | 全部门店订单、商品、客户、空间与成员读取/协调 |
| **单店店长（兼开单）** | `(store_manager, store, 'st_hz')` + `(sales, store, 'st_hz')` | `/admin` + `/sales`（顶栏一键互切） | **管理端**：仅管理杭州天目里的纯 `sales` 销售、审/管本店订单与客户、看本店业绩与商品零售价（隐藏采购成本）；**销售端**：以杭州店身份选品开单 |
| **区域多店督导** | `(store_manager, store, 'st_hz')` + `(store_manager, store, 'st_sh')` | `/admin`（顶栏门店切换器） | 自动聚合管理杭州 + 上海两家门店的销售、订单、客户与业绩 |
| **一线销售顾问** | `(sales, store, 'st_hz')` | 仅 `/sales`（拦截 `/admin`） | 选品、以图搜图、开预订单、看本人订单与本人业绩 |
| **跨店支援导购** | `(sales, store, 'st_hz')` + `(sales, store, 'st_sh')` | 仅 `/sales` | 下单时默认归属主门店（`primary_store_id`），可一键切换当前服务门店 |
| **安全审计 / 只读** | `(auditor / viewer, global, '*')` | `/admin` 对应只读菜单 | 全局审计日志 / Outbox 运维 / 只读报表 |

### 2.2 管理端侧边栏与页面结构

- **「成员管理」（`/admin/members`，取代原「销售管理」）**：
  - 保留 `/admin/salespersons` 自动重定向到 `/admin/members?role=sales`；
  - 顶部统一操作栏：**「新建成员」** + **「复制统一登录入口（`index.kaylaart.com`）」**（彻底移除个人专属链接）；
  - 筛选栏：搜索框 + **角色 Tabs**（`全部` / `销售顾问` / `门店店长` / `总部运营` / `审计只读` / `已禁用`）+ **门店下拉筛选**（总部可见全部门店；单店店长自动锁定本店；多店督导仅见所辖门店）；
  - **移动端排版**：单层圆角白色容器 + `divide-y` 全宽分组行（彻底告别外层大卡套 2 列小卡），每行含 44px 头像状态点、姓名 + 角色/门店胶囊、手机号、右侧订单/在线设备锚点，底部为 **44px 高带文字操作条**（「编辑」「订单 / 设备」「更多 ⋯」）+ **底部 Action Sheet**（在线设备管理 / 强制全部下线 / 禁用启用 / 删除）。
- **「门店管理」（`/admin/stores`，仅总部 `stores:manage` 可见）**：
  - 维护门店基础档案（名称、唯一编码如 `HZ-TML`、城市/区域、地址、电话、启用态）；
  - 展示各店店长、销售人数、订单汇总；
  - 配置门店级库存策略开关：**是否启用门店本地现货库存**、**允许查看兄弟门店库存（继承全局 / 开启 / 关闭）**、**允许兄弟门店查看本店现货**。

---

## 3. 数据库 Schema 与 D1 安全迁移设计

### 3.1 严格遵守 D1 外键安全红线

全库核查确认：`orders` 被 9 张子表 `ON DELETE CASCADE` 引用，`salespersons(id)` 被 `orders.salesperson_id (ON DELETE RESTRICT)` 与 `space_salesperson_shares.salesperson_id (ON DELETE CASCADE)` 引用。
- **绝不 `DROP TABLE orders` 或 `DROP TABLE salespersons`**。
- **SOTA 解法**：
  1. `stores` + `users` + `user_role_assignments` + `user_sessions` 为全新核心真源；
  2. `salespersons` 降级为**被动外键锚点与兼容投影表**（通过共享主键 `salespersons.id = salespersons.user_id = users.id` 维系外键），由 `0119` 触发器保证字段单向自动同步，**零业务双写漂移**；
  3. `orders` 通过纯增式 `ALTER TABLE` 补充 `store_id` 与 `store_name_snapshot`，零重建风险。

### 3.2 核心实体关系（ER）

```mermaid
erDiagram
    stores ||--o{ users : "primary_store_id"
    stores ||--o{ orders : "store_id (下单快照)"
    stores ||--o{ store_inventory_balances : "Wave 6 分店现货"
    users ||--|{ user_role_assignments : "1:N Scoped RBAC (ON DELETE CASCADE)"
    users ||--o{ user_sessions : "1:N 统一双令牌会话 (ON DELETE CASCADE)"
    users ||--o| salespersons : "1:0..1 FK锚点(id = user_id, 触发器投影)"
    salespersons ||--o{ orders : "salesperson_id (ON DELETE RESTRICT)"
    salespersons ||--o{ space_salesperson_shares : "ON DELETE CASCADE"

    stores {
        TEXT id PK
        TEXT code UK "门店编码如 HZ-TML"
        TEXT name UK "门店名称"
        TEXT region "城市/大区"
        TEXT address
        TEXT phone
        INTEGER is_active "1=营业, 0=停用"
        INTEGER has_local_inventory "1=启用本店现货库存"
        INTEGER allow_cross_store_inventory_view "NULL=继承全局, 1=允许, 0=禁止"
        INTEGER share_inventory_to_peers "1=允许兄弟门店查看本店现货"
        INTEGER sort_order
        INTEGER created_at
        INTEGER updated_at
    }

    users {
        TEXT id PK
        TEXT username UK "精确登录名"
        TEXT phone UK "部分唯一索引(非空可作登录号)"
        TEXT password_hash "PBKDF2-SHA256 (<= 100,000 iter)"
        TEXT name "展示姓名"
        TEXT email
        TEXT primary_store_id FK "REFERENCES stores(id) ON DELETE SET NULL"
        TEXT store "展示冗余门店名(触发器同步)"
        TEXT role "主显示角色(最高优先级, 兼容旧只读)"
        TEXT permissions "额外直授权限 JSON 数组"
        INTEGER is_active "1=启用, 0=禁用"
        INTEGER must_change_password "1=首登强制改密"
        INTEGER token_version "DEFAULT 1"
        TEXT wechat_openid UK "部分唯一索引(非空)"
        INTEGER last_login_at
        TEXT last_login_ip
        TEXT last_login_device
        INTEGER created_at
        INTEGER updated_at
    }

    user_role_assignments {
        TEXT id PK
        TEXT user_id FK "REFERENCES users(id) ON DELETE CASCADE"
        TEXT role "admin|manager|store_manager|sales|viewer|auditor|user"
        TEXT scope_type "global|store"
        TEXT scope_id "'*' 或 stores.id"
        TEXT granted_by
        INTEGER created_at
    }

    user_sessions {
        TEXT id PK
        TEXT family_id "轮换家族 ID(重放熔断)"
        TEXT user_id FK "REFERENCES users(id) ON DELETE CASCADE"
        TEXT refresh_token_hash UK "域分离 SHA-256"
        INTEGER token_version
        TEXT client_surface "web|miniprogram|api"
        TEXT device_label
        TEXT user_agent
        TEXT ip_address
        INTEGER expires_at
        INTEGER rotated_at
        INTEGER revoked_at
        TEXT revoke_reason
        INTEGER last_used_at
        INTEGER created_at
    }
```

### 3.3 迁移文件拆分（严格分离 DDL 与 Trigger）

> 遵循 `AGENTS.md §4.3`：当前最新迁移为 `0117`，新迁移从 `0118_` 起；同步更新 `scripts/init-database.sql` 与 `functions/types/entities.ts`，受 `init-database-bootstrap-consistency.test.js` 全表一致性校验约束。

#### 1) `migrations/0118_stores_and_unified_identity.sql`（表、索引与幂等回填）
- **建 `stores` 表**，含 `code` / `name` 唯一索引、`is_active` 排序索引与库存策略字段；并按存量 `salespersons.store` 非空去重值幂等自动生成首批门店记录（如 `杭州天目里`），避免存量门店名称丢失。
- **增量扩展 `users` 表**：
  - `phone TEXT`、`primary_store_id TEXT REFERENCES stores(id) ON DELETE SET NULL`、`store TEXT`、`is_active INTEGER NOT NULL DEFAULT 1`、`must_change_password INTEGER NOT NULL DEFAULT 0`、`wechat_openid TEXT`、`last_login_at INTEGER`、`last_login_ip TEXT`、`last_login_device TEXT`。
  - 唯一部分索引：`idx_users_phone_unique`、`idx_users_wechat_openid_unique`；列表索引：`idx_users_active_created`、`idx_users_primary_store`。
- **建 `user_role_assignments` 表**：
  - `UNIQUE(user_id, role, scope_type, scope_id)`；
  - `CHECK((scope_type = 'global' AND scope_id = '*') OR (scope_type = 'store' AND scope_id != '' AND scope_id != '*'))`；
  - 索引：`idx_ura_user_id`、`idx_ura_scope_role ON user_role_assignments(scope_type, scope_id, role, user_id)`（支撑门店店长按 `store_id` 毫秒级查询本店成员）。
- **建 `user_sessions` 表**：含 4 条精准索引（`user`、`family`、`expires`、`revoked_at` 部分索引）。
- **增量扩展 `salespersons` 表**：
  - `ALTER TABLE salespersons ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE RESTRICT;`
  - `ALTER TABLE salespersons ADD COLUMN store_id TEXT REFERENCES stores(id) ON DELETE SET NULL;`
  - `CREATE UNIQUE INDEX IF NOT EXISTS idx_salespersons_user_id_unique ON salespersons(user_id) WHERE user_id IS NOT NULL;`
- **增量扩展 `orders` 表（门店快照防漂移）**：
  - `ALTER TABLE orders ADD COLUMN store_id TEXT REFERENCES stores(id) ON DELETE SET NULL;`
  - `ALTER TABLE orders ADD COLUMN store_name_snapshot TEXT;`
  - `CREATE INDEX IF NOT EXISTS idx_orders_store_created ON orders(store_id, created_at DESC) WHERE archived_at IS NULL;`
  - `CREATE INDEX IF NOT EXISTS idx_orders_store_status_created ON orders(store_id, status, created_at DESC) WHERE archived_at IS NULL;`
- **幂等数据回填**：
  - 存量 `users` → 写入 `user_role_assignments(role, 'global', '*')`；
  - 存量 `salespersons` → 按 `id` 幂等回填至 `users`（绑定对应 `stores.id`、清 `plain_password = NULL`）、写入 `user_role_assignments(id, 'sales', 'store', storeId)`（无门店时可落默认门店或 `global` 占位，迁移脚本文档明确）、回填 `salespersons.user_id = id` 与 `salespersons.store_id`；
  - 存量活跃 `sales_sessions` → 幂等迁入 `user_sessions`；
  - 存量 `orders`（如有）→ 按 `salespersons.store_id` 回填 `orders.store_id` 与 `orders.store_name_snapshot`。

#### 2) `migrations/0119_unified_identity_projection_triggers.sql`（单向投影触发器）
- `trg_stores_sync_name_to_users_and_salespersons`（`AFTER UPDATE OF name ON stores`）：门店改名时自动更新 `users.store` 与 `salespersons.store` 展示名（**绝不修改**历史 `orders.store_name_snapshot`！保证财务快照不可篡改）。
- `trg_users_sync_salesperson_projection`（`AFTER UPDATE OF name, primary_store_id, store, phone, is_active ON users`）：自动单向同步 `salespersons` 展示列，且仅当用户处于启用态且持有至少一条 `sales` 角色授权时 `salespersons.is_active = 1`。
- `trg_ura_sync_salesperson_active_insert` / `trg_ura_sync_salesperson_active_delete`：增删 `sales` 授权时自动联动 `salespersons.is_active`。

---

## 4. Scoped RBAC 权限体系、店长自治铁律与 OPA 真源

### 4.1 角色定义与 OPA 策略升级（`policy/authz.rego` v3）

安装 `opa` 并升级 `policy/authz.rego`，使 OPA 原生支持 **Scoped Assignment（角色 + 作用域）** 与 **委派管理校验**：

```rego
package kk.authz

import rego.v1

default allow := false

# 全局与门店正交权限集
role_permissions := {
  "admin": {"*"},
  "manager": {
    "portal:admin",
    "files:read", "files:write", "files:delete",
    "notifications:read", "notifications:write",
    "folders:read", "folders:write", "folders:delete",
    "spaces:read", "spaces:manage",
    "products:manage",
    "orders:manage",
    "customers:manage",
    "users:read", "users:write",
    "stores:read",
    "webhooks:read",
    "stats:read"
  },
  # 门店店长：仅在授权 store_id 作用域内生效
  "store_manager": {
    "portal:admin",
    "orders:store:manage",
    "customers:store:manage",
    "members:store:read",
    "members:store:manage_sales",
    "products:read",
    "spaces:read",
    "notifications:read", "notifications:write",
    "stats:store:read"
  },
  # 一线销售顾问：零管理后台权限
  "sales": {
    "portal:sales"
  },
  "viewer": {
    "portal:admin",
    "files:read", "notifications:read", "spaces:read",
    "users:read", "stores:read", "stats:read"
  },
  "auditor": {
    "portal:admin",
    "audit:read", "audit:export"
  },
  "user": {
    "portal:admin",
    "files:read", "notifications:read", "spaces:read"
  }
}

# 归一化授权列表（兼容旧 subject.role 单字段与新 subject.assignments 数组）
normalized_assignments contains a if {
  some a in object.get(input.subject, "assignments", [])
}
normalized_assignments contains {"role": r, "scope_type": "global", "scope_id": "*"} if {
  count(object.get(input.subject, "assignments", [])) == 0
  r := object.get(input.subject, "role", "")
  r != ""
}

# 作用域匹配：global 覆盖一切；store 仅匹配指定 store_id（或无特定 store 资源的入口校验）
scope_matches(assignment) if {
  assignment.scope_type == "global"
}
scope_matches(assignment) if {
  assignment.scope_type == "store"
  target_store := object.get(object.get(input, "resource", {}), "store_id", "")
  target_store == ""
}
scope_matches(assignment) if {
  assignment.scope_type == "store"
  target_store := object.get(object.get(input, "resource", {}), "store_id", "")
  target_store != ""
  assignment.scope_id == target_store
}

# 委派管理防提权：store_manager 执行 members:store:manage_sales 时，目标角色仅允许纯 {"sales"}
delegated_target_roles_safe(action) if {
  action != "members:store:manage_sales"
}
delegated_target_roles_safe("members:store:manage_sales") if {
  target_roles := object.get(object.get(input, "resource", {}), "target_roles", ["sales"])
  count(target_roles) > 0
  every r in target_roles { r == "sales" }
}

has_role_wildcard if {
  some a in normalized_assignments
  a.scope_type == "global"
  role_permissions[a.role]["*"]
}

has_scoped_role_permission if {
  some a in normalized_assignments
  role_permissions[a.role][input.action]
  scope_matches(a)
  delegated_target_roles_safe(input.action)
}

has_direct_permission if {
  some perm in object.get(input.subject, "permissions", [])
  perm == input.action
}

allow if has_role_wildcard
allow if has_scoped_role_permission
allow if has_direct_permission
```

### 4.2 成员治理与防锁死的 5 条硬性安全边界（防越权、防提权、防泄密、防自锁死）

1. **强制行级数据作用域（`ScopeContext`）**：
   - `resolveDataScope(user)` 由中间件注入 `c.set('dataScope', scope)`：
     - 全局权限（`admin` / `manager` / `viewer` / `auditor`）→ `{ mode: 'global', storeIds: null, canViewCost: isAdminOrManager }`
     - 门店店长（仅含 `store_manager` 作用域）→ `{ mode: 'stores', storeIds: [...managedStoreIds], canViewCost: false }`
   - 所有受范围约束的查询（成员列表、订单列表、客户列表、门店业绩看板、通知）强制接收 `dataScope`，未传 `dataScope` 或 `storeIds` 为空一律 fail-closed 返回空集或拒绝。
   - 单实体读写（如 `GET/PATCH /api/manage/orders/:id`、`PATCH /api/manage/members/:id`）必须先校验目标实体的 `store_id` 属于 `dataScope.storeIds`，越界返回 `403 FORBIDDEN`。
2. **严禁权限升级与跨级操作（Delegated Admin Guard）**：
   - 店长在「成员管理」仅允许操作**归属于自己所辖门店、且现有角色与目标角色均为纯 `sales`** 的成员；
   - 即使某总部高管或本店另一位店长也兼有本店 `sales` 角色，因其持有非 `sales` 角色，普通店长无权编辑、改密、禁用或踢下线该成员；
   - 跨店调岗（将销售转去自己无权管辖的门店）仅限总部 `admin` / `manager`。
3. **敏感财务字段后端物理裁剪（`canViewCost = false`）**：
   - 商品与订单接口在返回 DTO 前根据 `dataScope.canViewCost` 剥离采购成本价（`costPrice`）、毛利/毛利率、供应商与采购单关联字段，绝不靠前端隐藏。
4. **最后一位活跃超管防归零原子守卫（Atomic Last Active Admin Invariant）**：
   - 覆盖**全部**可能撤销、禁用或删除 `(admin, global, '*')` 授权的写路径（`/api/manage/members`、`/api/v1/users`、`/api/manage/salespersons`）；
   - 除前置快速校验外，**必须在同一 D1 `db.batch()` 写语句之后追加 `buildActiveGlobalAdminInvariantStatement(db)` 后置 SQL 原子断言**，保证即便两位超管在极端并发下同时互降/停用，数据库事务层仍严格保障 `COUNT(active global admin) >= 1`，断言失败整批原子回滚并返回 `409 CONFLICT`，彻底消除 TOCTOU 竞态。
5. **严禁自改权与自停用（No Self-Role/Permission/Active Mutation）**：
   - 任何登录主体（包括超级管理员）在成员或用户管理入口编辑**当前登录本人账号**时，仅允许修改基础资料（姓名、登录账号、手机号、邮箱）与密码，**严禁修改本人角色授权（`assignments` / `role`）、直授权限（`permissions`）与启用状态（`isActive`）**，且严禁删除本人账号（含经 `/api/manage/salespersons/:id` 联动禁用/删除自身统一账号），违规由后端直接返回 `400 BAD_REQUEST`；
   - 前端「成员管理」编辑弹窗在 `isSelf` 模式下必须将角色授权矩阵、门店绑定与「启用中」开关设为只读锁定并给出明确原因提示，且提交 payload 显式省略受保护字段（避免无意义触发后端拒绝或吊销当前会话）；「更多操作」抽屉对本人隐藏停用、删除与强制全部下线入口；
   - **超级管理员交接与灾难恢复原则**：严禁通过“允许自降后再走 Web 后门补建超管”的方式设计权限体系。超管卸任或转岗为普通销售时，必须执行双人交接流程：**先新建或提拔另一位超级管理员 → 新超管登录确认可用 → 由新超管调整或降级原账号**；极端灾难场景下的恢复仅允许运维侧通过受控 D1 CLI 执行。

---

## 5. 共享商品目录 + 多门店现货库存与跨店可见性动态开关

### 5.1 架构分层（保护 B1 总账引擎纯净）

- **商品主数据（SPU / SKU / 变体图片 / 零售价）**：全公司统一维护一套，所有门店共享目录。
- **库存双层架构（不破坏既有 B1 `inventory_balances` 唯一写入者契约）**：
  1. **总仓库存（既有 `inventory_balances`）**：继续由现有 `DemandService` + 采购收货 + 行级履约（B1 引擎）维护，零破坏。
  2. **门店本地现货库存（Wave 6 扩展表 `store_inventory_balances` & `store_inventory_transfers`）**：
     ```sql
     CREATE TABLE IF NOT EXISTS store_inventory_balances (
       store_id TEXT NOT NULL,
       variant_id TEXT NOT NULL,
       on_hand INTEGER NOT NULL DEFAULT 0 CHECK(on_hand >= 0),
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (store_id, variant_id),
       FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE RESTRICT,
       FOREIGN KEY (variant_id) REFERENCES product_variants(id) ON DELETE CASCADE
     );
     ```
     - 仅对 `stores.has_local_inventory = 1` 的门店启用本地现货记账与盘点；未启用的门店直接依赖总仓库存。
     - 门店间调货走独立单据流 `store_inventory_transfers`（`requested` → `approved` → `in_transit` → `received` / `cancelled`），原子扣减调出方 `on_hand`（`WHERE on_hand >= qty` + `changes()=1` 断言防负库存）并在签收时增加调入方 `on_hand`。

### 5.2 跨店库存可见性动态开关（免发版实时生效）

通过现有 `settings` 配置 + `stores` 门店级覆盖实现三档动态控制：

| 配置层 | 键 / 列 | 可选值与含义 |
|---|---|---|
| **全局默认策略**（`settings`） | `inventory.cross_store_visibility_mode` | `off`（默认：严格隔离，门店不可见其他门店库存）<br>`availability_only`（调货隐私模式：仅显示「其他门店有现货：门店名」，隐藏精确件数）<br>`exact_quantity`（调货透明模式：显示其他门店精确现货件数，便于快速电话/单据调货） |
| **查看方门店覆写**（`stores`） | `allow_cross_store_inventory_view` | `NULL`（继承全局策略） / `1`（单独允许本店查跨店） / `0`（单独禁止本店查跨店） |
| **被查看方门店隐私**（`stores`） | `share_inventory_to_peers` | `1`（允许兄弟门店在开关开启时看到本店现货） / `0`（本店现货仅总部与本店可见，不向他店展示） |

- **后端统一裁剪函数 `resolveVisibleStoreInventory(variantIds, userScope, globalMode)`**：
  - 总部（`global`）→ 永远返回总仓 + 全门店精确明细；
  - 门店店长/销售 → 永远返回总仓可用量 + 本店现货；仅当有效策略不为 `off` 时，附加 `share_inventory_to_peers = 1` 的兄弟门店库存（`availability_only` 模式仅返回 `{ storeId, storeName, inStock: true }`，绝不下发 `onHand` 数值）。

---

## 6. 全站统一有状态双令牌会话与安全机制

### 6.1 统一 Cookie 与令牌规范

- `kk_access`：15 分钟 HS256 JWT（`HttpOnly; Path=/; SameSite=Lax; Secure`），载荷含 `sub`, `name`, `assignments`（精简摘要）, `sid`, `tv`, `mcp`（是否需首登改密）, `jti`。
- `kk_refresh`：14 天 256-bit 随机串（`HttpOnly; Path=/api/v1/auth; SameSite=Strict; Secure`），D1 `user_sessions` 仅存域分离 SHA-256 哈希；刷新时原子轮换 + `family_id` 重放熔断。
- 登录/登出自动清除旧版 `ADMIN_AUTH`、`sales_token`、`sales_refresh` 遗留 Cookie。
- 兼容 `Authorization: Bearer`（小程序/脚本）与 `X-API-Key`。

### 6.2 全站安全基线

1. **First-Boot Bootstrap**：`BASIC_USER`/`BASIC_PASS` 仅当 DB 中活跃全局 `admin` 数为 0 时生效，首次登录自动落库为正式 `users` + `(admin, global, '*')` 并签发 `user_sessions`，此后环境变量密码彻底失效。
2. **全站 Cookie 写请求 CSRF 守卫**：`Origin` / `Sec-Fetch-Site` 守卫覆盖 `/api/v1/*`、`/api/manage/*`、`/api/sales/*` 全部 Cookie 写请求。
3. **前端 Single-Flight Refresh 并发锁**：`src/composables/useAuth.ts` 模块级 `activeRefreshPromise` 确保并发 401 只触发唯一 1 次 `/api/v1/auth/refresh`，杜绝多接口并发续期误触重放熔断。
4. **首登强制改密与个人安全中心**：
   - `must_change_password = 1` 时后端中间件与前端路由双双锁定仅放行 `/change-password` 与 `/api/v1/auth/{me,change-password,logout}`；
   - 本人改密原子保留当前设备会话、踢掉其他全部设备；管理员代改密/禁用/变更角色/强制下线原子踢掉该成员全部设备。
5. **跨店销售下单门店选择**：
   - 仅属于 1 家门店的销售：下单默认且锁定为该 `store_id`；
   - 跨店支援导购（拥有多家门店 `sales` 授权）：销售端顶栏与下单页可选择当前服务门店（后端严格校验提交的 `store_id` 在其授权门店列表内），自动写入 `orders.store_id` 与 `orders.store_name_snapshot`。

---

## 7. 统一 API 契约

### 7.1 认证与个人安全（`/api/v1/auth/*`）
- `POST /login`（用户名或手机号精确登录 + Turnstile + 单次 PBKDF2，返回 `user`、`assignments`、`managedStores`、`salesStores`、`capabilities`、`defaultHome`、`mustChangePassword`）
- `POST /refresh`、`POST /logout`、`POST /logout-all`
- `GET /me`、`POST /change-password`、`GET /sessions`、`DELETE /sessions/:sid`
- `POST /wechat-login`、`POST /bind-wechat`

### 7.2 成员与门店管理（`/api/manage/members/*`、`/api/manage/stores/*`）
- **成员管理**（总部按全局权限、店长按 `dataScope.storeIds` 自动隔离且限纯 `sales`）：
  - `GET /api/manage/members`（支持 `search`、`role`、`storeId`、`isActive`、分页，附带 `assignments[]`、`orderCount`、`activeSessionCount`）
  - `POST /api/manage/members`、`GET /api/manage/members/:id`、`PATCH /api/manage/members/:id`、`DELETE /api/manage/members/:id`
  - `GET /api/manage/members/:id/sessions`、`DELETE /api/manage/members/:id/sessions/:sid`、`POST /api/manage/members/:id/force-logout`
- **门店管理**：
  - `GET /api/manage/stores`（总部返回全部门店；店长/销售返回自己归属的门店）
  - `POST /api/manage/stores`、`PATCH /api/manage/stores/:id`、`DELETE /api/manage/stores/:id`（仅总部 `admin` / `stores:manage`，存在关联订单或成员时禁止物理删除仅可停用）
- **跨店库存开关与分店现货（Wave 6）**：
  - `GET/PUT /api/manage/settings` 中的 `inventory.cross_store_visibility_mode`（`off` / `availability_only` / `exact_quantity`）
  - `GET/POST /api/manage/stores/:id/inventory`、`POST /api/manage/store-transfers`

### 7.3 过渡期兼容层
- `/api/sales/auth/*`、`/api/manage/salespersons*`、`/api/v1/users*` 统一收敛为指向 `AuthSessionService` 与 `MemberService` 的薄兼容适配层，避免既有测试与小程序断链。

---

## 8. 分波次实施路线图（Wave 0 – Wave 6）

| 波次 | 目标 | 核心产出 | 必过门禁 |
|---|---|---|---|
| **Wave 0：多门店 & 统一身份 Schema** | 一次建成 `stores`、`users` 扩展、`user_role_assignments`、`user_sessions`、`orders.store_id` 快照与单向投影触发器 | `migrations/0118_stores_and_unified_identity.sql`、`migrations/0119_unified_identity_projection_triggers.sql`、`scripts/init-database.sql`、`functions/types/entities.ts` | `pnpm db:migrations:check-prefix`、`init-database-bootstrap-consistency.test.js`、真实 SQLite 迁移回填与触发器同步测试 |
| **Wave 1：OPA v3 Scoped RBAC 真源** | 安装 `opa`，升级 `policy/authz.rego` 支持 Scoped Assignment + 店长委派防提权，重编 WASM | `policy/authz.rego`、`policy/metadata.json`、`policy/tests/*`、`functions/lib/authz/generated/policy-artifact.{js,wasm}` | `pnpm authz:policy:test && pnpm authz:policy:build`、穷举越权/跨店/提权 Rego 单测 |
| **Wave 2：后端统一认证、成员与门店服务** | 落地 `UserSessionRepository`、`StoreRepository`、`AuthSessionService`、`MemberService`、全站 CSRF 守卫、统一中间件与 Last Admin 防锁死 | `functions/_middleware.js`、`functions/lib/hono/middleware/*`、`functions/services/{AuthSessionService,MemberService}.js`、`functions/lib/hono/routes/{v1/auth,manage/members,manage/stores}.js` | 真实 SQLite 原子 `batch`、重放熔断、店长越权 403、Last Admin 409、`pnpm lint`、`tsc`、`pnpm test:audit`、`pnpm qa:check-audit-route-coverage` |
| **Wave 3：前端统一登录、单飞刷新与设备中心** | 统一 `/login` 自动分流、`/change-password` 首登改密、`useAuth.ts` Single-Flight Refresh、双端顶栏互切、跨店门店切换器、个人设备安全抽屉 | `src/composables/useAuth.ts`、`src/router/index.ts`、`src/views/{Login,ChangePassword}.vue`、`src/components/AccountSecurityModal.vue`、`AdminLayout.vue`、`Sales.vue` | 并发 401 单飞刷新单测、角色分流与开放重定向单测、`pnpm typecheck:frontend` |
| **Wave 4：「成员管理」&「门店管理」SOTA UI** | 侧边栏升级为「成员管理」+「门店管理」；落地移动端单层扁平列表 + 44px 大热区 + Action Sheet + 角色/门店筛选 + 店长自治精简表单；清除所有“个人专属链接”残留 | `src/config/admin-features.ts`、`src/views/{Members,Stores}.vue`、`src/components/member/*`、`src/locales/{zh-CN,en}/*` | `pnpm qa:check-design-system`、`pnpm qa:check-direct-protected-fetch`、`pnpm qa:check-i18n`、`pnpm build` |
| **Wave 5：全站业务行级隔离与成本脱敏** | 将 `ScopeContext` 接入订单、客户、业绩统计、商品/订单成本字段脱敏与下单门店快照校验；完成全量回归与 E2E 冒烟 | `OrderRepository`、`OrderStatsRepository`、`CustomerRepository`、`SystemStatsRepository`、订单/商品路由 DTO 裁剪、`e2e/` | 全量 `pnpm test`、`pnpm test:e2e`、纯 ESM 导入校验、本地迁移演练 |
| **Wave 6（扩展）：门店现货库存与跨店动态可见性开关** | 在 `stores` 基础上生长 `store_inventory_balances`、`store_inventory_transfers`、动态开关 `inventory.cross_store_visibility_mode` 与跨店调货查询 UI（保持 B1 总账纯净） | `migrations/0120_store_inventory_and_transfers.sql`、`StoreInventoryService.js`、设置页开关与销售端/店长端跨店现货提示 | 并发扣减防负库存真实 SQLite 测试、3 档跨店隐私可见性越权测试 |

---

## 9. 上线与回滚保障

1. **D1 额度前置**：远端执行 `0118`/`0119` 迁移前确认 Cloudflare 已升级 **Workers Paid**，避免迁移触发 `D1_QUOTA_EXCEEDED`。
2. **零破坏平滑回滚**：`0118`/`0119` 为纯增量演进，保留历史表与列不破坏任何外键；若新版本上线出现异常，可直接回滚 Pages 部署至上一版本，零数据丢失。
3. **平滑会话过渡**：发布后旧版 7 天 `ADMIN_AUTH` Cookie 首次访问时自动引导至 `/login` 换取统一双令牌会话；活跃销售会话经 `0118` 迁入 `user_sessions` 可继续无感使用。
