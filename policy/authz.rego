package kk.authz

import rego.v1

default allow := false

role_permissions := {
  "admin": {"*"},
  "manager": {
    "files:read", "files:write", "files:delete",
    "notifications:read", "notifications:write",
    "folders:read", "folders:write", "folders:delete",
    "spaces:read", "spaces:manage",
    "products:manage",
    "orders:manage",
    "users:read",
    "webhooks:read",
    "stats:read"
  },
  "sales": {
    "files:read", "files:write",
    "notifications:read", "notifications:write",
    "spaces:read", "spaces:manage",
    "orders:manage",
    "users:read"
  },
  "viewer": {
    "files:read",
    "notifications:read",
    "spaces:read",
    "users:read",
    "stats:read"
  },
  "auditor": {
    "audit:read",
    "audit:export"
  },
  "user": {
    "files:read",
    "notifications:read",
    "spaces:read"
  }
}

has_role_wildcard if {
  perms := role_permissions[input.subject.role]
  perms["*"]
}

has_role_permission if {
  perms := role_permissions[input.subject.role]
  perms[input.action]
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
