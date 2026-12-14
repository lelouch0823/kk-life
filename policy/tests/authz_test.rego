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

# ==================== 品牌买手 / 采购（buyer）与 orders:read 细粒度只读拆分 ====================

test_buyer_supply_chain_allow_and_sales_customer_isolation if {
  buyer_subject := {
    "role": "buyer",
    "assignments": [{"role": "buyer", "scope_type": "global", "scope_id": "*"}],
    "assignments_loaded": true
  }
  # 放行商品/采购/订货总览/盘点/商品图上传/只读空间门店
  authz.allow with input as {
    "subject": buyer_subject,
    "action": "products:manage",
    "resource": {"type": "api_route"},
    "context": {"method": "POST"}
  }
  authz.allow with input as {
    "subject": buyer_subject,
    "action": "files:write",
    "resource": {"type": "api_route"},
    "context": {"method": "POST"}
  }
  # 默认隔离订单读写、客户应收、删除公共图库、统计毛利、成员、审计与系统设置
  not authz.allow with input as {
    "subject": buyer_subject,
    "action": "orders:read",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
  not authz.allow with input as {
    "subject": buyer_subject,
    "action": "orders:manage",
    "resource": {"type": "api_route"},
    "context": {"method": "PATCH"}
  }
  not authz.allow with input as {
    "subject": buyer_subject,
    "action": "files:delete",
    "resource": {"type": "api_route"},
    "context": {"method": "DELETE"}
  }
  not authz.allow with input as {
    "subject": buyer_subject,
    "action": "stats:read",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
  not authz.allow with input as {
    "subject": buyer_subject,
    "action": "users:read",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
  not authz.allow with input as {
    "subject": buyer_subject,
    "action": "portal:sales",
    "resource": {"type": "api_route"},
    "context": {"method": "GET"}
  }
}

test_buyer_with_custom_direct_orders_read_only if {
  buyer_with_orders_read := {
    "role": "buyer",
    "assignments": [{"role": "buyer", "scope_type": "global", "scope_id": "*"}],
    "assignments_loaded": true,
    "permissions": ["orders:read"]
  }
  authz.allow with input as {
    "subject": buyer_with_orders_read,
    "action": "orders:read",
    "resource": {"type": "order"},
    "context": {"method": "GET"}
  }
  not authz.allow with input as {
    "subject": buyer_with_orders_read,
    "action": "orders:manage",
    "resource": {"type": "order"},
    "context": {"method": "PATCH"}
  }
}

test_hybrid_buyer_and_store_manager_preserves_store_order_isolation if {
  hybrid := {
    "role": "buyer",
    "assignments": [
      {"role": "buyer", "scope_type": "global", "scope_id": "*"},
      {"role": "store_manager", "scope_type": "store", "scope_id": "store_hz"}
    ],
    "assignments_loaded": true
  }
  authz.allow with input as {
    "subject": hybrid,
    "action": "orders:read",
    "resource": {"type": "order", "store_id": "store_hz"},
    "context": {"method": "GET"}
  }
  not authz.allow with input as {
    "subject": hybrid,
    "action": "orders:read",
    "resource": {"type": "order", "store_id": "store_sh"},
    "context": {"method": "GET"}
  }
  not authz.allow with input as {
    "subject": hybrid,
    "action": "orders:manage",
    "resource": {"type": "order", "store_id": "store_sh"},
    "context": {"method": "PATCH"}
  }
}

test_store_scoped_and_revoked_users_cannot_use_global_direct_permissions if {
  # 纯门店店长残留直授 orders:read / users:write 不得穿透至其他门店或绕过 target_roles 防提权
  pure_store_mgr := {
    "type": "user",
    "role": "store_manager",
    "assignments": [{"role": "store_manager", "scope_type": "store", "scope_id": "store_hz"}],
    "assignments_loaded": true,
    "permissions": ["orders:read", "users:write"]
  }
  not authz.allow with input as {
    "subject": pure_store_mgr,
    "action": "orders:read",
    "resource": {"type": "order", "store_id": "store_sh"},
    "context": {"method": "GET"}
  }
  not authz.allow with input as {
    "subject": pure_store_mgr,
    "action": "users:write",
    "resource": {"type": "member", "store_id": "store_sh", "target_roles": ["sales"]},
    "context": {"method": "PATCH"}
  }
  not authz.allow with input as {
    "subject": pure_store_mgr,
    "action": "users:write",
    "resource": {"type": "member", "store_id": "store_hz", "target_roles": ["admin"]},
    "context": {"method": "PATCH"}
  }

  # 已撤权空授权用户即使残留 users.permissions 仍必须 fail-closed
  revoked_user := {
    "type": "user",
    "role": "buyer",
    "assignments": [],
    "assignments_loaded": true,
    "permissions": ["orders:read", "products:manage"]
  }
  not authz.allow with input as {
    "subject": revoked_user,
    "action": "orders:read",
    "resource": {"type": "order"},
    "context": {"method": "GET"}
  }
  not authz.allow with input as {
    "subject": revoked_user,
    "action": "products:manage",
    "resource": {"type": "product"},
    "context": {"method": "POST"}
  }
}

test_direct_orders_manage_implies_orders_read_one_way_preserving_store_scope if {
  store_api_key := {
    "type": "api_key",
    "scope_type": "store",
    "scope_id": "store_hz",
    "permissions": ["portal:admin", "orders:manage"]
  }
  authz.allow with input as {
    "subject": store_api_key,
    "action": "orders:read",
    "resource": {"type": "order", "store_id": "store_hz"},
    "context": {"method": "GET"}
  }
  not authz.allow with input as {
    "subject": store_api_key,
    "action": "orders:read",
    "resource": {"type": "order", "store_id": "store_sh"},
    "context": {"method": "GET"}
  }

  buyer_with_orders_manage := {
    "type": "user",
    "role": "buyer",
    "assignments": [{"role": "buyer", "scope_type": "global", "scope_id": "*"}],
    "assignments_loaded": true,
    "permissions": ["orders:manage"]
  }
  authz.allow with input as {
    "subject": buyer_with_orders_manage,
    "action": "orders:read",
    "resource": {"type": "order"},
    "context": {"method": "GET"}
  }
}

test_null_unknown_role_and_salesperson_cannot_synthesize_global_direct_permissions if {
  # salesperson 且 role: null 即使携带 permissions 也不得合成伪全局授权
  salesperson_null_role := {
    "type": "salesperson",
    "role": null,
    "permissions": ["orders:manage", "portal:admin"]
  }
  not authz.allow with input as {
    "subject": salesperson_null_role,
    "action": "orders:manage",
    "resource": {"type": "order"},
    "context": {"method": "POST"}
  }
  not authz.allow with input as {
    "subject": salesperson_null_role,
    "action": "portal:admin",
    "resource": {"type": "portal"},
    "context": {"method": "GET"}
  }

  # assignments 中包含未知角色或 null 角色不得被视为合法全局授权
  bogus_assignment_user := {
    "type": "user",
    "role": "bogus_role",
    "assignments": [
      {"role": "bogus_role", "scope_type": "global", "scope_id": "*"},
      {"role": null, "scope_type": "global", "scope_id": "*"}
    ],
    "assignments_loaded": true,
    "permissions": ["orders:read"]
  }
  not authz.allow with input as {
    "subject": bogus_assignment_user,
    "action": "orders:read",
    "resource": {"type": "order"},
    "context": {"method": "GET"}
  }

  # 未加载 assignments 但声明为门店角色（store_manager / sales）亦必须 fail-closed
  legacy_store_role_user := {
    "type": "user",
    "role": "store_manager",
    "permissions": ["orders:read"]
  }
  not authz.allow with input as {
    "subject": legacy_store_role_user,
    "action": "orders:read",
    "resource": {"type": "order"},
    "context": {"method": "GET"}
  }

  # 已加载 assignments 且为空或仅含未知角色时（含 guest）必须 fail-closed
  loaded_guest_empty := {
    "type": "user",
    "role": "guest",
    "assignments": [],
    "assignments_loaded": true,
    "permissions": ["users:read"]
  }
  not authz.allow with input as {
    "subject": loaded_guest_empty,
    "action": "users:read",
    "resource": {"type": "user"},
    "context": {"method": "GET"}
  }

  # 已撤权空授权且 role: null 亦必须 fail-closed
  revoked_null_role_user := {
    "type": "user",
    "role": null,
    "assignments": [],
    "assignments_loaded": true,
    "permissions": ["audit:export"]
  }
  not authz.allow with input as {
    "subject": revoked_null_role_user,
    "action": "audit:export",
    "resource": {"type": "audit"},
    "context": {"method": "GET"}
  }
}
