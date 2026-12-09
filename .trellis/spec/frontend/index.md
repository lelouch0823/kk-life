# Frontend Development Guidelines

> Executable contracts and architecture conventions for the Vue 3.5 + Vite 6 + Tailwind CSS v4 frontend (`src/`) in `kk-life v2.0.0`.

---

## Overview

This directory defines frontend engineering contracts for `src/`.
For repository-wide architecture, command matrices, and cross-cutting red lines, see [AGENTS.md](../../../AGENTS.md).

---

## Guidelines Index

| Guide | Description | Status |
|-------|-------------|--------|
| [Directory Structure](./directory-structure.md) | Single-entry SPA layout (`src/`), Design System layers, and `src/config/admin-features.ts` feature manifest | Active |
| [Component Guidelines](./component-guidelines.md) | Overlays/modal stack, double-submit, `AppInput` numeric, `AppTable` `:row-class`, charts, a11y minimums | Active |
| [Hook Guidelines](./hook-guidelines.md) | `useI18n` missing-key semantics, `authFetch` contract, `useToast` durations, downloads, batch payloads | Active |
| [State Management](./state-management.md) | Module-singleton composables, `useResource` server state, Keep-Alive lifecycle, and single-owner global polling | Active |
| [Quality Guidelines](./quality-guidelines.md) | Automation selectors, Vue SFC ESLint syntax, audit/event display fields, Chart.js helpers, abort/timeout, authFetch wrappers, PWA cache & `noopener` | Active |
| [Type Safety](./type-safety.md) | Mixed `.vue`/`.ts` conventions, `pnpm typecheck:frontend` (`vue-tsc`) gate, explicit type imports, narrow dynamic interfaces | Active |

---

## Maintaining These Guidelines

When updating or adding a frontend contract:

1. Document **actual verified codebase conventions** (cite real paths and symbols).
2. Include **Good / Bad examples** and **required verification tests**.
3. Keep high-level summaries in `AGENTS.md` and detailed scenario contracts here without duplicating long prose.

---

**Language Boundary**: Technical contracts under `.trellis/spec/` are maintained in **English** (preserving established contract structure and terminology). User communication, source code comments, and product/operations documentation use **Simplified Chinese (`简体中文`)** per [AGENTS.md](../../../AGENTS.md).
