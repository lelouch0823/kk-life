# Backend Development Guidelines

> Executable contracts and architecture conventions for `functions/` and `migrations/` in `kk-life v2.0.0`.

---

## Overview

This directory defines backend engineering contracts for the Cloudflare Pages Functions + Hono + D1 + R2 + KV stack.
For repository-wide architecture, command matrices, and cross-cutting red lines, see [AGENTS.md](../../../AGENTS.md).

---

## Guidelines Index

| Guide | Description | Status |
|-------|-------------|--------|
| [Directory Structure](./directory-structure.md) | `functions/` layout, Hono primary routes vs. preserved file-based routes, layering, pure ESM `.js` boundary | Active |
| [Database Guidelines](./database-guidelines.md) | D1 parameterization, batch/bind 100 limits, `executeBatchChunks` atomicity boundary, `changes()=1` assertions, migrations, B1 inventory ledger, [snapshot validation and failure recovery](./database-guidelines.md#snapshot-validation-and-failure-recovery) | Active |
| [Error Handling](./error-handling.md) | Hono `AppError` hierarchy & `c.json()`, `malformed json` → 409 mapping, file-route `response.js`, `waitUntil` guards, SSRF/outbound timeouts & transient-error caching bans | Active |
| [Quality Guidelines](./quality-guidelines.md) | Cross-layer security, product projection & cache ordering, external boundary & archive hardening, runtime JS module loading contracts | Active |
| [Logging Guidelines](./logging-guidelines.md) | `traceIdMiddleware`, structured redaction (`maskSensitiveData` / `serializeLogSafe`), secret/PII bans, `scheduleAuditEvent` & `auditRouteDeclarations` contract | Active |

---

## Maintaining These Guidelines

When updating or adding a backend contract:

1. Document **actual verified codebase conventions** (cite real file paths and function signatures).
2. Include **Good / Bad examples** and **required test assertions**.
3. Keep cross-cutting summaries in `AGENTS.md` and detailed scenario contracts here without duplicating long prose.

---

**Language Boundary**: Technical contracts under `.trellis/spec/` are maintained in **English** (preserving established contract structure and terminology). User communication, source code comments, and product/operations documentation use **Simplified Chinese (`简体中文`)** per [AGENTS.md](../../../AGENTS.md).
