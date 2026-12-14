# 统一账号体系、多门店 Scoped RBAC 与成员管理 SOTA 架构设计（v3.1 终稿）

- **文档状态**：Final Architecture Spec（SOTA v3.1 — 含唯一主理人 Owner 防夺权、8 角色模板 + 自定义附加权限、`buyer` 品牌买手采购、多门店治理与分仓库存可见性策略）
- **更新日期**：2026-12-14
- **适用范围**：`kk-life v2.0.0` 全栈（Cloudflare Pages/Workers + D1 + KV + OPA WASM + Vue 3 SPA）

---

## 1. 架构目标与核心演进总览

趁系统尚处开发期（生产库 `orders = 0`、`salespersons = 2`），本方案从第一性原理彻底重构账号、权限、多门店组织与成员管理体系，消除全部历史演进债：

| 架构域 | 历史现状 / 妥协做法 | SOTA v3.1 终态设计 |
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

### 2.1 组织模型、身份模板（8 角色）与全站客户端/权限/可见性总览

公司内每一个可登录的人都是**成员（Member）**，创建账号统一采用**「基础信息 → 选择身份模板（支持多模板叠加）→ 按需自定义附加权限（`users.permissions`）」**模式；全站采用唯一统一登录入口 `/login`，按角色自动分流管理后台（`/admin/*`）与销售工作台（`/sales/*`）：

| 身份 / 模板角色 | 作用域 | 可进入客户端 & 默认落地页 | 双端互切 | 模板核心权限与特权边界 | 可查看页面、数据范围与脱敏边界 |
|---|---|---|---|---|---|
| **系统主理人（Owner）**<br>`admin` + `is_owner = 1`（全站唯一） | 全局 `*` | `/admin` + `/sales`<br>默认：`/admin/dashboard` | ✅ | 全站 `*`（`admin:full`）+ **4 项主理人专属红线**：任免/管理 `admin` 账号及直授 `admin:full` / `users:write`、凭密码移交主理人、数据库恢复（`restore`）、删除历史备份 | 全站全部页面与全量明细、采购成本与毛利（`canViewCost = true`）、全部在线设备/IP 与高危运维；免疫他人一切修改/停用/删除/踢下线操作 |
| **超级管理员（`admin`）**<br>`is_owner = 0` | 全局 `*` | `/admin` + `/sales`<br>默认：`/admin/dashboard` | ✅ | 全站业务与日常运维 `*`（`admin:full`），但**无上述 4 项主理人红线**：不可碰 Owner 或其他 `admin`、不可授 `admin` / `admin:full` / `users:write`、不可删/覆写恢复备份 | 与主理人一致的全站可读范围（`canViewCost = true`），可管所有非 `admin` 成员、门店、系统设置、手动备份/校验/预演、ERP、OAuth、审计与 Outbox |
| **总部运营（`manager`）** | 全局 `*` | 仅 `/admin`<br>默认：`/admin/dashboard` | 叠加 `sales` 可互切 | 文件/空间/商品/采购/盘点/订单（`orders:read + orders:manage`）/客户/应收/通知/统计读写；成员、门店、Webhook 只读 | 全门店业务读写与成本可见（`canViewCost = true`）；不可写成员/门店、不可进审计/设置/备份/ERP/OAuth |
| **品牌买手 / 采购（`buyer`）** | 全局 `*` | 仅 `/admin`<br>默认：`/admin/goods-overview` | 叠加 `sales` 可互切 | `products:{read,manage}`（商品、订货总览、采购单、库存看板、盘点）、`files:{read,write}`、`folders:read`、`spaces:read`、`stores:read`、`notifications:{read,write}` | 全司供应链读写与采购成本可见（`canViewCost = true`）；默认隔离客户通讯录、订单明细、应收账款与全司毛利；**可按需附加 `orders:read` 仅只读查看订单列表/详情与定制备注（仍隔离客户通讯录、应收看板与导出）** |
| **门店店长（`store_manager`）** | 门店 `store_id[]`（多店即区域督导） | 仅 `/admin`<br>默认：`/admin/dashboard` | 叠加 `sales` 可互切 | 所辖门店订单（`orders:read + orders:manage`）/客户/应收/统计/现货调拨 + 本店纯 `sales` 成员管理；商品/文件/空间/门店只读 | 严格按 `managedStores` 行级隔离；**`canViewCost = false`**（剥离成本、毛利、供应商）；裁剪他人跨店授权、直授权限、登录 IP/设备；跨店现货受全局/门店可见性开关控制 |
| **销售顾问（`sales`）** | 门店 `store_id[]`（多店即跨店支援导购） | **仅 `/sales`**（访问 `/admin/*` 自动跳回 `/sales` 且 API 返回 403） | 叠加管理角色才可互切 | `portal:sales` | 选品、搜索/搜图、收藏夹、零售价与总仓+本店库存（跨店现货受可见性开关控制）、共享给自己的空间、**仅本人名下**预订单与个人业绩；零成本、零他人数据 |
| **只读观察者（`viewer`）** | 全局 `*` | 仅 `/admin`<br>默认：`/admin/dashboard` | 叠加 `sales` 可互切 | 仪表盘/统计/文件/空间/商品/成员/门店/通知只读 | 全局只读 + **`canViewCost = false`**；默认不看订单/客户（可按需附加 `orders:read`） |
| **安全审计员（`auditor`）** | 全局 `*` | 仅 `/admin`<br>默认：`/admin/audit-logs` | 叠加 `sales` 可互切 | `audit:read`、`audit:export` | 仅操作审计日志与 Outbox 队列只读查看（不可触发重放）；与业务数据完全隔离 |
| **普通成员（`user`）** | 全局 `*` | 仅 `/admin`<br>默认：`/admin/files` | 叠加 `sales` 可互切 | `files:read`、`spaces:read`、`notifications:read` | 仅公共文件、共享空间与本人提醒只读（可按需附加细粒度只读权限） |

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
        INTEGER is_owner "1=唯一系统主理人(部分唯一索引), 0=否"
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
        TEXT role "admin|manager|buyer|store_manager|sales|viewer|auditor|user"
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

### 4.1 角色定义与 OPA 策略升级（`policy/authz.rego` v3.1）

OPA 策略（真实真源见 `policy/authz.rego` 与 `policy/metadata.json`）原生支持 **8 角色模板（含 `buyer`）**、**Scoped Assignment（角色 + 作用域）**、**委派管理防提权校验**、**`orders:read` / `orders:manage` 读写分离**与**全局直授权限作用域守卫**：

```rego
package kk.authz

import rego.v1

default allow := false

# 8 角色模板正交权限集（与 policy/authz.rego 真源一致）
role_permissions := {
  "admin": {"*"},
  "manager": {
    "portal:admin",
    "files:read", "files:write", "files:delete",
    "notifications:read", "notifications:write",
    "folders:read", "folders:write", "folders:delete",
    "spaces:read", "spaces:manage",
    "products:read", "products:manage",
    "orders:read", "orders:manage",
    "users:read",
    "stores:read",
    "webhooks:read",
    "stats:read"
  },
  # 品牌买手 / 采购：全局供应链读写，默认隔离客户通讯录/订单/应收，可按需附加 orders:read
  "buyer": {
    "portal:admin",
    "files:read", "files:write",
    "folders:read",
    "notifications:read", "notifications:write",
    "spaces:read",
    "products:read", "products:manage",
    "stores:read"
  },
  # 门店店长：仅在授权 store_id 作用域内生效；users:write 受 delegated_target_roles_safe 限制仅可管纯 sales
  "store_manager": {
    "portal:admin",
    "files:read",
    "notifications:read", "notifications:write",
    "spaces:read",
    "products:read",
    "orders:read", "orders:manage",
    "users:read", "users:write",
    "stores:read",
    "stats:read"
  },
  # 一线销售顾问：零管理后台权限
  "sales": {
    "portal:sales"
  },
  "viewer": {
    "portal:admin",
    "files:read", "notifications:read", "spaces:read",
    "products:read", "users:read", "stores:read", "stats:read"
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

store_scoped_roles := {"store_manager", "sales"}

# 过滤非法角色、空/通配门店作用域与门店角色伪全局化
is_invalid_assignment(a) if { not is_string(object.get(a, "role", null)) }
is_invalid_assignment(a) if { r := object.get(a, "role", ""); is_string(r); not role_permissions[r] }
is_invalid_assignment(a) if { store_scoped_roles[a.role]; object.get(a, "scope_type", "") != "store" }
is_invalid_assignment(a) if { object.get(a, "scope_type", "") == "store"; object.get(a, "scope_id", "") == "" }
is_invalid_assignment(a) if { object.get(a, "scope_type", "") == "store"; object.get(a, "scope_id", "") == "*" }

# 归一化授权列表（已加载 assignments 且为空时严禁回退全局）
normalized_assignments contains a if {
  some a in object.get(input.subject, "assignments", [])
  not is_invalid_assignment(a)
}
normalized_assignments contains {"role": r, "scope_type": "global", "scope_id": "*"} if {
  not object.get(input.subject, "assignments_loaded", false)
  count(object.get(input.subject, "assignments", [])) == 0
  r := object.get(input.subject, "role", "")
  is_string(r)
  role_permissions[r]
  not store_scoped_roles[r]
}

# 委派管理防提权：store_manager 执行 users:write 仅允许操作非空纯 {"sales"}
delegated_target_roles_safe(_, action) if { action != "users:write" }
delegated_target_roles_safe("admin", "users:write") if { true }
delegated_target_roles_safe("store_manager", "users:write") if {
  resource := object.get(input, "resource", {})
  object.get(resource, "type", "") == "api_route"
  not "target_roles" in object.keys(resource)
}
delegated_target_roles_safe("store_manager", "users:write") if {
  target_roles := object.get(object.get(input, "resource", {}), "target_roles", [])
  count(target_roles) > 0
  every r in target_roles { r == "sales" }
}

# 直授权限作用域守卫：仅允许持有合法全局角色的用户或匹配 scope 的 API Key 使用直授权限（orders:manage 单向蕴含 orders:read）
direct_permission_grants(perm, action) if { perm == action }
direct_permission_grants("orders:manage", "orders:read") if { true }

has_direct_permission if {
  some perm in object.get(input.subject, "permissions", [])
  direct_permission_grants(perm, input.action)
  direct_permission_scope_matches
}

allow if has_role_wildcard
allow if has_role_permission
allow if has_direct_permission
```

### 4.2 成员治理与防锁死的 7 条硬性安全边界（防越权、防提权、防泄密、防夺权、防自锁死）

1. **强制行级数据作用域（`ScopeContext`）**：
   - `resolveDataScope(user)` 由中间件注入 `c.set('dataScope', scope)`：
     - 全局写权限（`admin` / `manager`）→ `{ mode: 'global', storeIds: null, canViewCost: true, isGlobalWrite: true }`
     - 全局供应链角色（`buyer`）→ `{ mode: 'global', storeIds: null, canViewCost: true, isGlobalWrite: false }`（严禁放入 `isGlobalWrite`，避免 `buyer + store_manager(A店)` 复合角色在订单/成员写操作上跨出 A 店；各业务路由按 `resolveActionScope(user, action)` 逐动作收敛）
     - 门店店长（仅含 `store_manager` 作用域）→ `{ mode: 'stores', storeIds: [...managedStoreIds], canViewCost: false }`
   - 所有受范围约束的查询（成员列表、订单列表、客户列表、门店业绩看板、通知）强制接收 `dataScope`，未传 `dataScope` 或 `storeIds` 为空一律 fail-closed 返回空集或拒绝。
   - 单实体读写（如 `GET/PATCH /api/manage/orders/:id`、`PATCH /api/manage/members/:id`）必须先校验目标实体的 `store_id` 属于 `dataScope.storeIds`，越界返回 `403 FORBIDDEN`。
2. **严禁权限升级与跨级操作（Delegated Admin Guard）**：
   - 店长在「成员管理」仅允许操作**归属于自己所辖门店、且现有角色与目标角色均为纯 `sales`** 的成员；
   - 即使某总部高管或本店另一位店长也兼有本店 `sales` 角色，因其持有非 `sales` 角色，普通店长无权编辑、改密、禁用或踢下线该成员；
   - 跨店调岗（将销售转去自己无权管辖的门店）仅限总部 `admin` / `manager`；
   - **自定义附加直授权限（`users.permissions`）防提权护栏**：仅全局 `admin`/主理人可配置附加权限；普通 `admin` 严禁授予 `admin:full` 或 `users:write`；附加权限仅允许配置给具备全局角色模板的成员（纯门店角色不得附加全局直授权限，避免跨店作用域污染）。
3. **敏感财务字段后端物理裁剪（`canViewCost = false`）**：
   - 商品、订单与统计接口在返回 DTO 前根据 `dataScope.canViewCost`（仅 `admin` / `manager` / `buyer` 为 `true`）物理剥离采购成本价（`costPrice`）、毛利/毛利率、供应商与采购单关联字段，绝不靠前端隐藏。
4. **最后一位活跃超管防归零原子守卫（Atomic Last Active Admin Invariant）**：
   - 覆盖**全部**可能撤销、禁用或删除 `(admin, global, '*')` 授权的写路径（`/api/manage/members`、`/api/v1/users`、`/api/manage/salespersons`）；
   - 除前置快速校验外，**必须在同一 D1 `db.batch()` 写语句之后追加 `buildActiveGlobalAdminInvariantStatement(db)` 后置 SQL 原子断言**，保证即便两位超管在极端并发下同时互降/停用，数据库事务层仍严格保障 `COUNT(active global admin) >= 1`，断言失败整批原子回滚并返回 `409 CONFLICT`，彻底消除 TOCTOU 竞态。
5. **严禁自改权与自停用（No Self-Role/Permission/Active Mutation）**：
   - 任何登录主体（包括主理人与超级管理员）在成员或用户管理入口编辑**当前登录本人账号**时，仅允许修改基础资料（姓名、登录账号、手机号、邮箱）与密码，**严禁修改本人角色授权（`assignments` / `role`）、直授权限（`permissions`）与启用状态（`isActive`）**，且严禁删除本人账号（含经 `/api/manage/salespersons/:id` 联动禁用/删除自身统一账号），违规由后端直接返回 `400 BAD_REQUEST`；
   - 前端「成员管理」编辑弹窗在 `isSelf` 模式下必须将角色授权矩阵、门店绑定、附加权限与「启用中」开关设为只读锁定并给出明确原因提示，且提交 payload 显式省略受保护字段；「更多操作」抽屉对本人隐藏停用、删除与强制全部下线入口。
6. **唯一主理人（Owner）防夺权、买手角色约束与 4 项主权红线（Migrations `0124`–`0126`）**：
   - `users` 表增设 `is_owner INTEGER NOT NULL DEFAULT 0 CHECK (is_owner IN (0, 1))` 与全局唯一部分索引 `idx_users_single_owner ON users(is_owner) WHERE is_owner = 1`，全库由数据库层硬约束最多 1 位主理人（First-Boot Bootstrap 自动置 1；存量库幂等将最早的活跃全局 `admin` 置 1）。
   - **4 项主理人专属红线**（后端实时读取 D1 `users.is_owner` 强校验，杜绝 JWT 过期窗口残留；非 Owner 一律返回 `403 FORBIDDEN`）：
     1. **主理人免疫与 `admin` 任免独占**：非主理人（含普通 `admin`）绝对不可编辑、改密、降权、停用、删除、查看设备、踢下线或重置令牌于主理人或其他普通 `admin` 账号，也不可创建/授予 `admin` 角色或直授 `admin:full` / `users:write`；
     2. **显式移交主理人**：`POST /api/manage/members/:id/transfer-ownership` 仅当前启用主理人可调用，须校验当前密码，目标须为启用中的全局 `admin` 且非本人；在单次 `db.batch()` 内原子执行「原 Owner `is_owner = 0`（+ `changes() = 1`）→ 目标 `is_owner = 1`（+ `changes() = 1`）→ `buildActiveGlobalOwnerInvariantStatement(db)`」，记录 `critical` 审计日志 `member.ownership.transfer`；
     3. **数据库恢复（覆盖全库）**：`POST /api/manage/backups/:filename/restore` 仅主理人可执行，防止普通 `admin` 用旧备份覆盖回滚主理人身份与审计记录；
     4. **删除历史备份**：`DELETE /api/manage/backups/:filename` 仅主理人可执行，防止销毁灾难恢复底稿（普通 `admin` 仍可列表、新建备份、下载、校验与 `dry-run` 演练）。
   - **主理人卸任标准流程**：先新建或提拔接任 `admin` → 凭密码执行「移交主理人」→ 原主理人自动转为普通 `admin` → 由新主理人按需调整原账号角色或停用；严禁留存 Web 建超管后门。
7. **订单只读（`orders:read`）与读写（`orders:manage`）分离**：
   - `/api/manage/orders` 读接口（列表、统计、详情、物流、收款记录）仅需 `orders:read`，导出（`GET /export`）与全部写接口需 `orders:manage`；客户通讯录（`/api/manage/customers`）与应收看板（`/api/manage/receivables`）保持 `orders:manage`，保障买手附加 `orders:read` 时仅能只读核对订单备注而不泄露客户通讯录与应收账款。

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
  - `POST /api/manage/members/:id/transfer-ownership`（仅主理人可用，需密码复验，原子移交唯一主理人身份）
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
