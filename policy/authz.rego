package kk.authz

import rego.v1

default allow := false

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
    "users:read",
    "stores:read",
    "webhooks:read",
    "stats:read"
  },
  # 门店店长：仅在其授权的 store_id 作用域内生效，无权写商品/采购成本/审计/全局设置
  "store_manager": {
    "portal:admin",
    "files:read",
    "notifications:read", "notifications:write",
    "spaces:read",
    "orders:manage",
    "users:read", "users:write",
    "stores:read",
    "stats:read"
  },
  # 一线销售顾问：零管理后台权限，仅允许进入销售工作台
  "sales": {
    "portal:sales"
  },
  "viewer": {
    "portal:admin",
    "files:read",
    "notifications:read",
    "spaces:read",
    "users:read",
    "stores:read",
    "stats:read"
  },
  "auditor": {
    "portal:admin",
    "audit:read",
    "audit:export"
  },
  "user": {
    "portal:admin",
    "files:read",
    "notifications:read",
    "spaces:read"
  }
}

# 归一化授权列表：优先使用多角色作用域数组 assignments，兼容旧单字段 role
normalized_assignments contains a if {
  some a in object.get(input.subject, "assignments", [])
}

normalized_assignments contains {"role": r, "scope_type": "global", "scope_id": "*"} if {
  count(object.get(input.subject, "assignments", [])) == 0
  r := object.get(input.subject, "role", "")
  r != ""
}

# 作用域匹配：global 覆盖全部门店；store 仅匹配指定 store_id（或无特定 store_id 的通用路由入口校验）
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

# 委派成员管理防提权守卫：
# store_manager 执行 users:write 时，仅允许操作纯 {"sales"} 角色成员（严禁碰 admin/manager/store_manager 等）
delegated_target_roles_safe(_, action) if {
  action != "users:write"
}

delegated_target_roles_safe("admin", "users:write") if {
  true
}

# 路由入口级粗粒度放行（type == "api_route" 且未传入 target_roles；具体目标角色由服务层委派守卫二次拦截）
delegated_target_roles_safe("store_manager", "users:write") if {
  resource := object.get(input, "resource", {})
  object.get(resource, "type", "") == "api_route"
  not "target_roles" in object.keys(resource)
}

# 显式资源级或携带 target_roles 的校验：缺省 target_roles 为 []（fail-closed），仅允许非空纯 {"sales"}
delegated_target_roles_safe("store_manager", "users:write") if {
  resource := object.get(input, "resource", {})
  target_roles := object.get(resource, "target_roles", [])
  count(target_roles) > 0
  every r in target_roles {
    r == "sales"
  }
}

has_role_wildcard if {
  some a in normalized_assignments
  a.scope_type == "global"
  role_permissions[a.role]["*"]
}

has_role_permission if {
  some a in normalized_assignments
  role_permissions[a.role][input.action]
  scope_matches(a)
  delegated_target_roles_safe(a.role, input.action)
}

has_direct_permission if {
  some perm in object.get(input.subject, "permissions", [])
  perm == input.action
}

allow if has_role_wildcard
allow if has_role_permission
allow if has_direct_permission

decision := {"allow": allow, "reason": reason}

reason := "role_wildcard" if {
  has_role_wildcard
} else := "role_permission" if {
  has_role_permission
} else := "direct_permission" if {
  has_direct_permission
} else := "deny"
