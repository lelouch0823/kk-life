# Type Safety

> TypeScript / JavaScript coexistence and type-check quality gates for `src/`.

---

## Overview

The web frontend currently uses a **mixed `.ts` + plain-JS `.vue` SFC** model:

- Core modules under `src/composables/`, `src/utils/`, `src/config/`, `src/router/`, and `src/design-system/` are authored in TypeScript (`.ts`).
- Vue SFCs (`*.vue`) do **not** currently declare `<script setup lang="ts">` because `pnpm lint` (ESLint) parses `.vue` scripts with the JavaScript parser.
- Locale dictionaries (`src/locales/{zh-CN,en}/*.js`) remain JavaScript modules verified by `src/locales/__tests__/locale-parity.test.js`.

---

## Type Organization & Boundaries

- Place shared API DTOs, error shapes, domain helpers, and complex generic logic in `.ts` files under `src/utils/`, `src/config/`, or `src/composables/`.
- Never create duplicate `foo.js` + `foo.ts` files for the same module.
- Keep `shared/utils/` runtime-agnostic: never import frontend-only or backend-only (`functions/`) modules from `shared/utils/`.
- Remember that `pnpm lint` currently skips `.ts` files — do **not** assume a clean `pnpm lint` run validated TypeScript code.

---

## Convention: Root Frontend Typecheck Is A Quality Gate

**What**: The root Vue/Vite frontend must pass `pnpm typecheck:frontend` (`vue-tsc --noEmit -p tsconfig.json`) before frontend remediation work is considered complete.

**Why**: Vite can build Vue and TypeScript files while still allowing type-only imports used as runtime/local type names, invalid library config fields, or dynamic `{}` object inference to slip through. Root `vue-tsc` catches these failures.

**Required pattern**:

```bash
pnpm typecheck:frontend
```

**Checklist**:

- Import shared types both as local bindings and exported types when a file uses them internally:
  ```ts
  import type { ApiResponse } from '@/utils/api-types';
  export type { ApiResponse } from '@/utils/api-types';
  ```
- For dynamic import/mapping rows, define a narrow `Record<string, unknown>`-based interface instead of relying on `{}` inference.
- Validate third-party config objects against their current TypeScript types; remove unsupported fields instead of suppressing errors.
- Keep Vue SFC scripts aligned with the project ESLint parser constraints; put TypeScript-heavy helpers in `.ts` files.
