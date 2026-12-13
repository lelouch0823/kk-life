package kk.authz_test

import rego.v1
import data.kk.authz

test_admin_allow_any if {
  authz.allow with input as {
    "subject": {"role": "admin"},
    "action": "files:delete",
    "resource": {"type": "api_route"},
    "context": {"method": "DELETE"}
  }
}

test_manager_allow_files_read if {
  authz.allow with input as {
    "subject": {"role": "manager"},
    "action": "files:read",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
}

test_viewer_deny_files_delete if {
  not authz.allow with input as {
    "subject": {"role": "viewer"},
    "action": "files:delete",
    "resource": {"type": "api_route"},
    "context": {"method": "DELETE"}
  }
}

test_admin_role_and_direct_permission_no_conflict if {
  decision := authz.decision with input as {
    "subject": {"role": "admin", "permissions": ["admin:full"]},
    "action": "admin:full",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
  decision.allow == true
  decision.reason == "role_wildcard"
}

test_auditor_can_read_audit if {
  authz.allow with input as {
    "subject": {"role": "auditor"},
    "action": "audit:read",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
}

test_direct_audit_export_permission if {
  authz.allow with input as {
    "subject": {"role": "viewer", "permissions": ["audit:export"]},
    "action": "audit:export",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
}

test_manager_allow_spaces_read if {
  authz.allow with input as {
    "subject": {"role": "manager"},
    "action": "spaces:read",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
}

test_manager_allow_webhooks_read if {
  authz.allow with input as {
    "subject": {"role": "manager"},
    "action": "webhooks:read",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
}

test_manager_deny_webhooks_write if {
  not authz.allow with input as {
    "subject": {"role": "manager"},
    "action": "webhooks:write",
    "resource": {"type": "api_route"},
    "context": {"method": "POST"}
  }
}

test_manager_deny_users_write_least_privilege if {
  not authz.allow with input as {
    "subject": {
      "assignments": [{"role": "manager", "scope_type": "global", "scope_id": "*"}]
    },
    "action": "users:write",
    "resource": {"type": "member", "store_id": "store_hz", "target_roles": ["sales"]},
    "context": {"method": "POST"}
  }
}

# ==================== 纯销售角色强隔离 ====================

test_sales_allow_portal_sales if {
  authz.allow with input as {
    "subject": {
      "assignments": [{"role": "sales", "scope_type": "store", "scope_id": "store_hz"}]
    },
    "action": "portal:sales",
    "resource": {"type": "portal", "store_id": "store_hz"},
    "context": {"method": "GET"}
  }
}

test_sales_deny_portal_admin_and_all_manage_actions if {
  not authz.allow with input as {
    "subject": {"role": "sales"},
    "action": "portal:admin",
    "resource": {"type": "portal"},
    "context": {"method": "GET"}
  }
  not authz.allow with input as {
    "subject": {"role": "sales"},
    "action": "orders:manage",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
  not authz.allow with input as {
    "subject": {"role": "sales"},
    "action": "users:read",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
  not authz.allow with input as {
    "subject": {"role": "sales"},
    "action": "webhooks:read",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
}

# ==================== 门店店长 Scoped RBAC & 委派防提权 ====================

test_store_manager_allow_own_store_orders_and_sales_members if {
  authz.allow with input as {
    "subject": {
      "assignments": [{"role": "store_manager", "scope_type": "store", "scope_id": "store_hz"}]
    },
    "action": "orders:manage",
    "resource": {"type": "order", "store_id": "store_hz"},
    "context": {"method": "PATCH"}
  }
  authz.allow with input as {
    "subject": {
      "assignments": [{"role": "store_manager", "scope_type": "store", "scope_id": "store_hz"}]
    },
    "action": "users:write",
    "resource": {"type": "member", "store_id": "store_hz", "target_roles": ["sales"]},
    "context": {"method": "POST"}
  }
}

test_store_manager_deny_other_store_access if {
  not authz.allow with input as {
    "subject": {
      "assignments": [{"role": "store_manager", "scope_type": "store", "scope_id": "store_hz"}]
    },
    "action": "orders:manage",
    "resource": {"type": "order", "store_id": "store_sh"},
    "context": {"method": "GET"}
  }
  not authz.allow with input as {
    "subject": {
      "assignments": [{"role": "store_manager", "scope_type": "store", "scope_id": "store_hz"}]
    },
    "action": "users:write",
    "resource": {"type": "member", "store_id": "store_sh", "target_roles": ["sales"]},
    "context": {"method": "PATCH"}
  }
}

test_store_manager_deny_privilege_escalation if {
  not authz.allow with input as {
    "subject": {
      "assignments": [{"role": "store_manager", "scope_type": "store", "scope_id": "store_hz"}]
    },
    "action": "users:write",
    "resource": {"type": "member", "store_id": "store_hz", "target_roles": ["store_manager"]},
    "context": {"method": "PATCH"}
  }
  not authz.allow with input as {
    "subject": {
      "assignments": [{"role": "store_manager", "scope_type": "store", "scope_id": "store_hz"}]
    },
    "action": "users:write",
    "resource": {"type": "member", "store_id": "store_hz", "target_roles": ["manager", "sales"]},
    "context": {"method": "PATCH"}
  }
  not authz.allow with input as {
    "subject": {
      "assignments": [{"role": "store_manager", "scope_type": "store", "scope_id": "store_hz"}]
    },
    "action": "products:manage",
    "resource": {"type": "product", "store_id": "store_hz"},
    "context": {"method": "PATCH"}
  }
  not authz.allow with input as {
    "subject": {
      "assignments": [{"role": "store_manager", "scope_type": "store", "scope_id": "store_hz"}]
    },
    "action": "audit:read",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
}

test_store_manager_users_write_fail_closed_when_target_roles_missing_on_resource if {
  subject := {
    "assignments": [{"role": "store_manager", "scope_type": "store", "scope_id": "store_hz"}]
  }
  # 路由入口级（type == "api_route" 且未指定 target_roles）允许进入，由服务层继续校验
  authz.allow with input as {
    "subject": subject,
    "action": "users:write",
    "resource": {"type": "api_route"},
    "context": {"method": "POST"}
  }
  # 显式资源级未提供 target_roles 时必须 fail-closed 拒绝
  not authz.allow with input as {
    "subject": subject,
    "action": "users:write",
    "resource": {"type": "member", "store_id": "store_hz"},
    "context": {"method": "POST"}
  }
  not authz.allow with input as {
    "subject": subject,
    "action": "users:write",
    "resource": {"type": "action"},
    "context": {"method": "POST"}
  }
  # 即使在 api_route 上显式提供非法或空 target_roles 也必须拒绝
  not authz.allow with input as {
    "subject": subject,
    "action": "users:write",
    "resource": {"type": "api_route", "target_roles": ["admin"]},
    "context": {"method": "POST"}
  }
  not authz.allow with input as {
    "subject": subject,
    "action": "users:write",
    "resource": {"type": "member", "store_id": "store_hz", "target_roles": []},
    "context": {"method": "POST"}
  }
  # 显式传入纯 sales 放行
  authz.allow with input as {
    "subject": subject,
    "action": "users:write",
    "resource": {"type": "action", "target_roles": ["sales"]},
    "context": {"method": "POST"}
  }
}

# ==================== 多角色 & 多店督导组合 ====================

test_dual_role_store_manager_and_sales_union if {
  subject := {
    "assignments": [
      {"role": "store_manager", "scope_type": "store", "scope_id": "store_hz"},
      {"role": "sales", "scope_type": "store", "scope_id": "store_hz"}
    ]
  }
  authz.allow with input as {"subject": subject, "action": "portal:admin", "resource": {"type": "portal"}}
  authz.allow with input as {"subject": subject, "action": "portal:sales", "resource": {"type": "portal", "store_id": "store_hz"}}
  not authz.allow with input as {"subject": subject, "action": "portal:sales", "resource": {"type": "portal", "store_id": "store_sh"}}
}

test_multi_store_supervisor_scope if {
  subject := {
    "assignments": [
      {"role": "store_manager", "scope_type": "store", "scope_id": "store_hz"},
      {"role": "store_manager", "scope_type": "store", "scope_id": "store_sh"}
    ]
  }
  authz.allow with input as {"subject": subject, "action": "orders:manage", "resource": {"type": "order", "store_id": "store_hz"}}
  authz.allow with input as {"subject": subject, "action": "orders:manage", "resource": {"type": "order", "store_id": "store_sh"}}
  not authz.allow with input as {"subject": subject, "action": "orders:manage", "resource": {"type": "order", "store_id": "store_bj"}}
}

# ==================== CORE-01 安全回归：撤权反提权与角色组合提权阻断 ====================

test_revoked_empty_assignments_must_never_fallback_to_global if {
  # 撤权清空 assignments 后，无论旧 role 为 store_manager 还是 admin 均必须拒绝
  not authz.allow with input as {
    "subject": {
      "role": "store_manager",
      "assignments": [],
      "assignments_loaded": true
    },
    "action": "orders:manage",
    "resource": {"type": "order", "store_id": "store_hz"},
    "context": {"method": "PATCH"}
  }
  not authz.allow with input as {
    "subject": {
      "role": "admin",
      "assignments": [],
      "assignments_loaded": true
    },
    "action": "admin:full",
    "resource": {"type": "api_route"},
    "context": {"method": "POST"}
  }
  # 即使未设置 assignments_loaded，store_scoped_roles（store_manager/sales）也绝不能回退合成 global
  not authz.allow with input as {
    "subject": {
      "role": "store_manager"
    },
    "action": "orders:manage",
    "resource": {"type": "order", "store_id": "store_hz"},
    "context": {"method": "GET"}
  }
  not authz.allow with input as {
    "subject": {
      "assignments": [{"role": "store_manager", "scope_type": "global", "scope_id": "*"}],
      "assignments_loaded": true
    },
    "action": "orders:manage",
    "resource": {"type": "order", "store_id": "store_hz"},
    "context": {"method": "GET"}
  }
}

test_hybrid_manager_and_store_manager_users_write_strict_scope if {
  hybrid := {
    "role": "manager",
    "assignments_loaded": true,
    "assignments": [
      {"role": "manager", "scope_type": "global", "scope_id": "*"},
      {"role": "store_manager", "scope_type": "store", "scope_id": "store_hz"}
    ]
  }
  # 允许管理自己管辖门店 store_hz 下的 sales
  authz.allow with input as {
    "subject": hybrid,
    "action": "users:write",
    "resource": {"type": "member", "store_id": "store_hz", "target_roles": ["sales"]},
    "context": {"method": "POST"}
  }
  # 严禁跨店操作 store_sh 的 sales（manager 不拥有 users:write，不能放大 store_manager 边界）
  not authz.allow with input as {
    "subject": hybrid,
    "action": "users:write",
    "resource": {"type": "member", "store_id": "store_sh", "target_roles": ["sales"]},
    "context": {"method": "POST"}
  }
  # 严禁在 store_hz 内修改/赋予非 sales 角色（如 auditor/manager/store_manager）
  not authz.allow with input as {
    "subject": hybrid,
    "action": "users:write",
    "resource": {"type": "member", "store_id": "store_hz", "target_roles": ["auditor"]},
    "context": {"method": "PATCH"}
  }
  not authz.allow with input as {
    "subject": hybrid,
    "action": "users:write",
    "resource": {"type": "member", "store_id": "store_hz", "target_roles": ["manager"]},
    "context": {"method": "PATCH"}
  }
}

test_store_scoped_api_key_direct_permission if {
  subject := {
    "type": "api_key",
    "permissions": ["orders:manage"],
    "scope_type": "store",
    "scope_id": "store_hz",
    "assignments": [],
    "assignments_loaded": true
  }
  authz.allow with input as {
    "subject": subject,
    "action": "orders:manage",
    "resource": {"type": "order", "store_id": "store_hz"},
    "context": {"method": "PATCH"}
  }
  not authz.allow with input as {
    "subject": subject,
    "action": "orders:manage",
    "resource": {"type": "order", "store_id": "store_sh"},
    "context": {"method": "PATCH"}
  }
}

# ==================== B-P1-6：products:read 只读检索授权与写边界隔离 ====================

test_products_read_allow_for_admin_manager_store_manager_and_viewer if {
  authz.allow with input as {
    "subject": {"role": "admin"},
    "action": "products:read",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
  authz.allow with input as {
    "subject": {"role": "manager"},
    "action": "products:read",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
  authz.allow with input as {
    "subject": {
      "assignments": [{"role": "store_manager", "scope_type": "store", "scope_id": "store_hz"}],
      "assignments_loaded": true
    },
    "action": "products:read",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
  authz.allow with input as {
    "subject": {"role": "viewer"},
    "action": "products:read",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
}

test_products_read_and_manage_boundaries if {
  # store_manager 与 viewer 绝不获得 products:manage
  not authz.allow with input as {
    "subject": {
      "assignments": [{"role": "store_manager", "scope_type": "store", "scope_id": "store_hz"}],
      "assignments_loaded": true
    },
    "action": "products:manage",
    "resource": {"type": "api_route"},
    "context": {"method": "POST"}
  }
  not authz.allow with input as {
    "subject": {"role": "viewer"},
    "action": "products:manage",
    "resource": {"type": "api_route"},
    "context": {"method": "POST"}
  }
  # sales / auditor / user 均无权访问管理端 products:read
  not authz.allow with input as {
    "subject": {
      "assignments": [{"role": "sales", "scope_type": "store", "scope_id": "store_hz"}],
      "assignments_loaded": true
    },
    "action": "products:read",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
  not authz.allow with input as {
    "subject": {"role": "auditor"},
    "action": "products:read",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
  not authz.allow with input as {
    "subject": {"role": "user"},
    "action": "products:read",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
  # 被撤权的 store_manager 不得回退获取 products:read
  not authz.allow with input as {
    "subject": {
      "role": "store_manager",
      "assignments": [],
      "assignments_loaded": true
    },
    "action": "products:read",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
}
