# BizFlow AI — Testing & Quality Verification Guide

BizFlow AI enforces quality through static checks, Vitest unit and integration suites, architectural/security audits, and Playwright Chromium E2E tests.

---

## 1. Test Stack & File Inventory

- **Unit & Integration Runner**: Vitest (`3.2.7`) with React Testing Library (`16.2.0`), JSDOM (`26.0.0`), and `pg` (`8.23.1`), configured in [vitest.config.ts](../vitest.config.ts) (`fileParallelism: false`, `testTimeout: 30000`).
  - `tests/unit`: **131** test files
  - `tests/integration`: **72** test files
- **End-to-End Runner**: Playwright (`1.64.1`), configured in [playwright.config.ts](../playwright.config.ts) (Chromium, `workers: 1`, starts production server via `npm run start` on `http://localhost:3000`).
  - `tests/e2e`: **29** `.spec.ts` / `.e2e.ts` files

---

## 2. Commands & Environment Prerequisites

| Check | Command | Requires Docker / Local Supabase? | Notes |
|---|---|:---:|---|
| TypeScript Strict Check | `npm run typecheck` | No | Runs `tsc --noEmit` across `src/` and `tests/` |
| ESLint / Next Lint | `npm run lint` | No | Runs `next lint` |
| Production Build | `npm run build` | No | Required before `npm run test:e2e` (`playwright.config.ts` runs `npm run start`) |
| **Unit Suite** | `npm run test:unit` | **No** | Runs `vitest run tests/unit` (mocked server actions / Supabase clients) |
| **Integration Suite** | `npm run test:integration` | **Yes** | Connects to local Supabase (`127.0.0.1:54321` & PostgreSQL `127.0.0.1:54322`) |
| **Complete Vitest Suite** | `npm test` | **Yes** | Runs `vitest run` across all `203` unit + integration files |
| **E2E Suite** | `npm run test:e2e` | **Yes** | Requires local Supabase + prior `npm run build` |

> [!IMPORTANT]
> **Local Integration Safety**: `tests/helpers/local-test-env.ts` rejects any connection string that is not a loopback PostgreSQL database (`127.0.0.1` / `localhost` on port `54322`) or lacks local demo Supabase tokens, preventing integration/E2E tests from ever hitting production.

---

## 3. Running Specific Suites

```powershell
# 1. Static verification
npm run typecheck
npm run lint

# 2. Offline unit tests
npm run test:unit

# 3. Start local Supabase (required for integration and E2E)
npx supabase start
npx supabase migration up --local

# 4. Feature 007 targeted integration & security audit
npx vitest run tests/integration/analytics/

# 5. Architecture, Read-Only DML, UI-decoupling & live catalog audit (T051)
npx vitest run tests/integration/analytics/architecture-and-security-audit.test.ts

# 6. Production build + Feature 007 E2E
npm run build
npx playwright test tests/e2e/analytics/ --reporter=list
```

---

## 4. Architecture & Security Audit Tests

- **`tests/integration/analytics/architecture-and-security-audit.test.ts`**:
  - Statically inspects Feature 007 migrations (`38`–`43`) and source modules for zero forbidden DML (`public.log_report_export` is the sole permitted `organization_audit_events` write), zero dynamic SQL, zero `service_role` usage, and zero React/UI imports inside shared DTO/validation/formatter/export modules (`NFR-007`).
  - Queries the live local PostgreSQL catalog to verify all `53` permissions, exact role grants, `SECURITY DEFINER` attributes/ownership/pinned `search_path`, and verifies redundant `idx_payments_org_created` was removed while `idx_payments_org_created_cover` remains `indisvalid = true`.

---

## 5. Observed Verification Results (Explicit Date & Scope)

### `2026-12-24` (Today — Local Docker Supabase Offline)
- `npm run typecheck`: **Passed** (exit `0`)
- `npm run lint`: **Passed** (`0` warnings/errors, exit `0`)
- `npm run test:unit`: **131/131 files passed, 1,443/1,443 tests passed** (`0` failed, `0` skipped, exit `0`)
- `npm run test:integration` / `npm run test:e2e`: **Not run on `2026-12-24`** (local PostgreSQL `127.0.0.1:54322` stopped).

### `2026-12-20` (Commit `b52a142` Code State — Local Supabase Active)
- `npm run build`: **Passed** (`Next.js 15.5.28`, exit `0`)
- `npx vitest run` (complete repository suite): **203/203 files passed, 2,222/2,222 tests passed** (`0` failed, `0` skipped, exit `0`)
- `npx playwright test tests/e2e/analytics/ --reporter=list`: **2/2 passed** (exit `0`)
- `npx playwright test --reporter=list` (2 full 75-test runs):
  - **Run 1**: **74/75 passed, 1 failed** — `tests/e2e/sales-history-and-receipt.spec.ts` #4 (PDF text extraction missed items in Run 1; isolated rerun passed **4/4**).
  - **Run 2**: **74/75 passed, 1 failed** — `tests/e2e/analytics/dashboard-overview.e2e.ts` timed out waiting for `Alpha` slug after `/sign-in` landed on dual-org fixture's second org (`Beta Isolated Shop`); standalone rerun passed **1/1** and `sales-history-and-receipt.spec.ts` passed **4/4**.

---

## 6. Interpreting Failures & Known Flakes

- **Database Connection Refused (`ECONNREFUSED 127.0.0.1:54322`)**: Run `npx supabase start` before running `test:integration`, `npm test`, or `test:e2e`.
- **Dual-Org Sign-In Ordering (`dashboard-overview.e2e.ts`)**: Inserting two orgs for the same owner inside one test fixture can occasionally invert default org selection on `/sign-in`.
- **Slow Cold Integration Latency Assertion (`dashboard-overview.test.ts` `< 1500 ms`)**: Immediately after running migrations or `db reset`, cold PostgreSQL buffer warmup can exceed `1500 ms` on the very first run; subsequent runs typically settle under `~500 ms`.
- **Thermal PDF Pagination Timing (`sales-history-and-receipt.spec.ts` #4)**: Rare Chromium `page.pdf()` pagination timing variance under full-suite execution; re-run `npx playwright test tests/e2e/sales-history-and-receipt.spec.ts` to verify.
