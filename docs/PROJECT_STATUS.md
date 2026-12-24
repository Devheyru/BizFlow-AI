# BizFlow AI — Project Status & Implementation Reality

**Last Audited**: `2026-12-24`  
**Active Feature Branch**: `007-dashboard-analytics` (`HEAD: b52a1423ef23b3ed49a11980210a3a554f2c677e`)  
**Migration Baseline**: `43` sequential migrations (`20261031000001` through `20261220000043`)  
**Remote Supabase Project (`BizFlow-AI`, ref `lzamaipzrabnscpolnba`)**: `43/43` migrations synced (verified `2026-12-24` via `npx supabase migration list --remote`)

> [!IMPORTANT]
> **Status Distinction Policy**: This document separates what is **Implemented in Source**, **Verified by Automated Tests**, **Synced in Remote Supabase**, **Seeded with Demo Data**, and **Planned/Deferred**. Availability of a Next.js production URL or Vercel deployment state is marked **Not Verified** unless directly observed from configuration or tool output.

---

## 1. Executive Summary Matrix

| Feature | Scope | Code & UI Status | Database Migrations | Automated Test Status | Remote DB Migration Sync |
|---|---|---|---|---|---|
| **001 — Auth & Organizations** | Auth, PKCE, profiles, recovery grants, onboarding, org switching | **Implemented** | `01`–`08` | Passed (`2026-12-20` full suite + `2026-12-24` unit suite) | Synced (`01`–`08`) |
| **002 — Employees & RBAC** | Invitations (Resend), 4 roles, granular permissions, owner invariant | **Implemented** | `09` | Passed (`2026-12-20` full suite + `2026-12-24` unit suite) | Synced (`09`) |
| **003 — Products & Categories** | Catalog, categories, isolated `product_costs`, private `product-images`, OCC, trigram search | **Implemented** | `10`–`16`, `33`–`37` | Passed (`2026-12-20` full suite + `2026-12-24` unit suite) | Synced (`10`–`16`, `33`–`37`) |
| **004 — Inventory & Stock** | Immutable `stock_movements` ledger, stocktake, thresholds, valuation | **Implemented** | `17`–`20`, `33`, `40` | Passed (`2026-12-20` full suite + `2026-12-24` unit suite) | Synced (`17`–`20`, `33`, `40`) |
| **005 — Customers & Sales** | Customer CRM, atomic POS checkout, split tenders, returns, voids, refunds, thermal print, tax settings | **Implemented** | `21`–`25` | Passed (`2026-12-20` Vitest; E2E `74/75` run 1 flake in `sales-history-and-receipt.spec.ts` #4, passed `4/4` on rerun) | Synced (`21`–`25`) |
| **006 — Invoices & Expenses** | **P0 Implemented**: Draft/Issue/Pay/Reverse/Cancel invoices, PDF/print receipts, expenses, categories, private `expense-attachments` upload intents, summary dashboard.<br>**Optional P1 Deferred**: `FR-014` (`duplicate_invoice`, `T018`/`T039`/`T040`/`T070`) | **P0 Implemented** *(P1 `FR-014` pending)* | `26`–`32` | Passed (`2026-12-20` full suite + `2026-12-24` unit suite) | Synced (`26`–`32`) |
| **007 — Dashboard & Analytics** | Overview dashboard, 6 report tabs, `C1`–`C3` metrics, TanStack Query, Recharts + HTML tables, fail-closed CSV/PDF exports, performance tuning | **Implemented** | `38`–`43` | Passed (`2026-12-20` Vitest `203/203`, `2,222/2,222`; Feature 007 E2E `2/2`; Scale benchmark `N=30` all `<250/<300 ms`) | Synced (`38`–`43`) |
| **008 — AI Business Assistant** | Natural-language Q&A, insights, OpenAI structured pipeline | **Planned / Not Started** | None | N/A | N/A |
| **REST API (`/api/v1/*`) & 009–014 Flutter Mobile** | Shared REST endpoints & iOS/Android companion app | **Deferred / Not Started** | None | N/A | N/A |

---

## 2. Deployed Environment & Production Data Status

- **Linked Remote Supabase (`BizFlow-AI`, `lzamaipzrabnscpolnba`, `eu-central-1`, PostgreSQL 17)**:
  - All `43` repository migrations (`20261031000001`–`20261220000043`) are applied remotely (verified `2026-12-24`).
  - **Authorized Demo Seeding (`f007-prod-demo-seed-20261221-v1`)**: Executed on `2026-12-21` across the `3` existing remote organizations (`Top Men's Collection`, `T-shirts`, and `Huletegna`) using domain PostgreSQL RPCs:
    - Products (`48` / `50` / `46`), Customers (`35` / `38` / `35`), Stock Movements (`307` / `330` / `337` across all 8 types), Sales (`114` / `126` / `132`), Returns (`6` / `6` / `6`), Invoices (`48` / `48` / `44` across 11 months of 2026), Expenses (`49` / `50` / `45` across all 12 months of 2026).
    - Reconciliation checks on remote DB verified `0` mismatches across inventory ledger, sale line/payment sums, invoice balances/payments, and cross-tenant FKs.
    - `expense_attachments` intentionally remained `0` (skipped rather than bypassing durable upload-intent storage triggers).
- **Production Web Frontend (Vercel)**:
  - Feature 006 P0 was reported as production-verified before Feature 007. However, this status has not been independently re-verified from the current workspace, and a repository-backed frontend deployment record or manual/physical acceptance sign-off artifact is not available.
  - Feature 007 (`007-dashboard-analytics`) has **not yet been merged to `main` or verified as deployed on a Vercel production URL** from this workspace (`git branch --show-current` = `007-dashboard-analytics`).

---

## 3. Verification & Test Evidence Summary

### Latest Checks on `2026-12-24` (Local Docker Supabase Stopped)
- `npm run typecheck` (`tsc --noEmit`): **Passed** (exit `0`)
- `npm run lint` (`next lint`): **Passed** (`0` warnings/errors, exit `0`)
- `npm run test:unit`: **131/131 test files passed, 1,443/1,443 tests passed** (exit `0`)
- `npm run test:integration` / `npm run test:e2e`: **Not re-run on `2026-12-24`** because local Docker Supabase (`127.0.0.1:54321` / `54322`) is currently offline (`ECONNREFUSED`).

### Full Post-Edit Suite Runs on `2026-12-20` (Commit `b52a142` Code State)
- `npm run build`: **Passed** (`Next.js 15.5.28`, exit `0`)
- `npx vitest run` (complete unit + integration suite): **203/203 files passed, 2,222/2,222 tests passed** (`0` failed, `0` skipped, exit `0`)
- `npx playwright test tests/e2e/analytics/ --reporter=list`: **2/2 passed** (exit `0`)
- `npx playwright test --reporter=list` (2 full 75-test runs):
  - **Run 1**: **74/75 passed, 1 failed** — `tests/e2e/sales-history-and-receipt.spec.ts` Test #4 (multi-page PDF text check; isolated rerun passed **4/4**).
  - **Run 2**: **74/75 passed, 1 failed** — `tests/e2e/analytics/dashboard-overview.e2e.ts` timed out waiting for `Alpha` slug redirect when `/sign-in` selected `Beta Isolated Shop` first in the dual-org fixture; standalone rerun passed **1/1** and `sales-history-and-receipt.spec.ts` passed **4/4**.

---

## 4. Known Deferred Work, Technical Debt & Caveats

1. **Feature 006 Optional P1 (`FR-014` `Duplicate as Draft`)**: Tasks `T018`, `T039`, `T040`, and `T070` in [specs/006-invoices-expenses/tasks.md](../specs/006-invoices-expenses/tasks.md) remain unchecked and deferred.
2. **Feature 003 Search Performance Exception (Option B)**: Under RLS with `products:read` and 10,000 products, `tests/integration/catalog-performance.test.ts` accepts documented E2E HTTP exceptions for unconstrained `ILIKE` substring/prefix searches (while DB execution p95 stays `< 100 ms`). Migrations `33`–`37` significantly improved catalog RLS and GIN `fastupdate=off` indexing.
3. **Flaky Dual-Org Fixture in `dashboard-overview.e2e.ts`**: Inserting two organizations for the same owner within milliseconds in `beforeAll` can occasionally cause default-org resolution at `/sign-in` to redirect to `orgBSlug` instead of `orgSlug`.
4. **Transient Thermal Receipt PDF Pagination Flake (`sales-history-and-receipt.spec.ts` #4)**: Observed once in Run 1 (`2026-12-20`) while passing on isolated rerun (`4/4`) and full Run 2.
5. **Catalog Product UOM Normalization Note**: Migration `10` initially checked `'l'` in `products.unit_of_measure`, while migrations `18`/`21`/`25` use `liter` in discrete/continuous checks; verify unit-of-measure allowlists before modifying catalog UOM constraints.
6. **Branch / Merge State**: Feature 007 commits (`13c578c`..`b52a142`) reside on branch `007-dashboard-analytics` and have not been merged to `main`.
