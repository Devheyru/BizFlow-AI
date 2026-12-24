# BizFlow AI

> **A multi-tenant retail business management SaaS platform built with Next.js 15 App Router, React 19, strict TypeScript, Supabase, and PostgreSQL Row-Level Security.**

[![Next.js](https://img.shields.io/badge/Next.js-15.5-black?style=flat&logo=next.js)](https://nextjs.org/)
[![React](https://img.shields.io/badge/React-19.3-blue?style=flat&logo=react)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-3.4-38B2AC?style=flat&logo=tailwind-css&logoColor=white)](https://tailwindcss.com/)
[![Supabase](https://img.shields.io/badge/Supabase-Auth_%26_PostgreSQL-3ECF8E?style=flat&logo=supabase&logoColor=white)](https://supabase.com/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-17-4169E1?style=flat&logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Vitest](https://img.shields.io/badge/Vitest-3.2.7-6E9F18?style=flat&logo=vitest&logoColor=white)](https://vitest.dev/)
[![Playwright](https://img.shields.io/badge/Playwright-1.64.1-2EAD33?style=flat&logo=playwright&logoColor=white)](https://playwright.dev/)

---

## Documentation Navigation

| Document | Purpose |
|---|---|
| **[Project Status](docs/PROJECT_STATUS.md)** | Authoritative feature status, remote DB sync (`43/43`), test runs, and known deferred items |
| **[System Architecture](docs/ARCHITECTURE.md)** | Next.js 15 App Router, tenant context provenance, financial math, caching, and exports |
| **[Security Architecture](docs/SECURITY.md)** | `FORCE RLS`, `53`-permission RBAC matrix, cost isolation, storage guards, fail-closed exports |
| **[Database Reference](docs/DATABASE.md)** | `32` public tables, `43` sequential migrations (`01`–`43`), private storage buckets, RPCs |
| **[Testing Guide](docs/TESTING.md)** | Running Vitest unit/integration suites, Playwright E2E, architecture audit, and local Supabase setup |
| **[Production Deployment](docs/PRODUCTION_DEPLOYMENT.md)** | Vercel + Supabase Cloud setup, Resend SMTP/REST config, smoke checks, rollback |
| **[Master Blueprint](docs/MASTER_PROJECT_BLUEPRINT.md)** | Long-term product & Flutter/AI roadmap (with historical synchronization notes) |
| **[Feature Docs](docs/features/001-auth-organization.md)** | As-built references for Features `001` through `007` |

---

## Product Overview

**BizFlow AI** unifies core retail operations for multi-location small and medium businesses into one tenant-isolated web platform:

- **Multi-Organization Workspaces**: Users can belong to multiple stores with independent roles (`owner`, `admin`, `manager`, `cashier`), currency/timezone configuration, and server-verified context switching.
- **Catalog, Cost Isolation & Immutable Inventory**: Categorized products with OCC versioning, private product images, cost privacy (`product_costs`), cycle-count stocktaking, low-stock alerts, and an immutable `stock_movements` ledger (`_execute_inventory_mutation_core`).
- **POS Checkout, Returns & Customer CRM**: Atomic multi-item POS checkouts with split payments, tax settings, partial returns, voids, refund tracking, thermal receipt printing, and customer purchase histories.
- **Standalone Invoicing & Expenses**: Customer billing lifecycle (`draft`, `issued`, `partially_paid`, `paid`, `overdue`, `cancelled`), invoice PDF downloads, payment reversals, categorized operating expenses, linked paid corrections, and durable private attachment uploads.
- **Business Overview Dashboard & Analytics**: Role-scoped KPIs distinguishing ex-tax accrual revenue vs. cash collected, costed POS gross profit with explicit uncosted disclosures, 6 interactive report tabs with HTML table accessibility toggles, and fail-closed audited CSV/PDF exports.

---

## Current Implementation Status

| Milestone | Scope | Implementation Status | Reference |
|---|---|---|---|
| **001 — Auth & Organizations** | Auth, PKCE, profiles, recovery grants, onboarding, org switching | Implemented | [docs/features/001-auth-organization.md](docs/features/001-auth-organization.md) |
| **002 — Employees & RBAC** | Resend invitations, 4 system roles, `53` granular permissions | Implemented | [docs/features/002-employee-rbac.md](docs/features/002-employee-rbac.md) |
| **003 — Products & Categories** | Catalog, categories, `product_costs`, private `product-images`, OCC | Implemented | [docs/features/003-products-categories.md](docs/features/003-products-categories.md) |
| **004 — Inventory & Stock** | Immutable `stock_movements` ledger, stocktakes, thresholds, valuation | Implemented | [docs/features/004-inventory-stock-management.md](docs/features/004-inventory-stock-management.md) |
| **005 — Customers & Sales** | Customer CRM, POS checkout, split tenders, returns, voids, receipts | Implemented | [docs/features/005-customers-sales.md](docs/features/005-customers-sales.md) |
| **006 — Invoices & Expenses** | **P0 Implemented** (invoices, PDFs, payments, expenses, upload intents); optional P1 `FR-014` (`duplicate_invoice`) deferred | P0 Implemented | [docs/features/006-invoices-expenses.md](docs/features/006-invoices-expenses.md) |
| **007 — Dashboard & Analytics** | Overview dashboard, 6 report tabs, `C1`–`C3` metrics, CSV/PDF exports | Implemented *(on `007-dashboard-analytics`)* | [docs/features/007-dashboard-analytics.md](docs/features/007-dashboard-analytics.md) |
| **008 — AI Assistant & 009–014 Mobile** | Natural-language AI assistant, `/api/v1` REST API, Flutter client | Planned / Deferred | [docs/PROJECT_STATUS.md](docs/PROJECT_STATUS.md) |

---

## Technology Stack

- **Web & Runtime**: Next.js 15 App Router (`^15.1.6`), React 19 (`^19.0.0`), strict TypeScript (`^5.7.3`)
- **UI & Visualization**: Tailwind CSS (`^3.4.17`), Lucide React, Recharts (`^3.11.3`), TanStack Query (`^5.108.9`)
- **Validation & Forms**: Zod (`^3.24.1`), React Hook Form (`^7.54.2`), `@hookform/resolvers`
- **Database, Auth & Storage**: PostgreSQL 17, Supabase (`@supabase/ssr`, `@supabase/supabase-js`), `pg`
- **Testing & Tooling**: Vitest (`^3.0.4`), Testing Library, Playwright (`^1.50.1`), ESLint 9

---

## Architecture & Security Highlights

1. **Multi-Tenancy & `FORCE RLS`**: Every tenant table (`32` public tables across `43` migrations) carries `organization_id` with `FORCE ROW LEVEL SECURITY`. Server context resolution (`resolveTenantContext` via `get_tenant_context_payload`) tags frozen `TenantContext` instances with a private `Symbol` + `WeakSet` provenance guard and returns `404` on unauthorized workspace slugs.
2. **Server-Enforced Granular RBAC**: `53` `<resource>:<action>` permissions are enforced on both Next.js boundaries (`hasPermission()`) and PostgreSQL RPCs (`check_user_permission()`, `get_permitted_organization_ids()`). Unknown keys fail closed even for `owner`.
3. **Immutable Ledgers & Precision**: Stock changes go through `public._execute_inventory_mutation_core`; completed sales, issued invoices, and financial ledgers are immutable; money math uses PostgreSQL `NUMERIC(14,4)` and TypeScript `BigInt` minor units.
4. **Confidentiality & Export Guardrails**: Costs (`product_costs`, `stock_movement_costs`, `sale_items.unit_cost`) require explicit cost/valuation permissions; Cashiers are isolated from back-office financials and aggregate revenue/profit KPIs; CSV/PDF exports execute **fail-closed `log_report_export`** before streaming bytes.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/SECURITY.md](docs/SECURITY.md) for detailed diagrams and rules.

---

## Project Structure

```text
BizFlow-AI/
├── .specify/                  # Spec Kit constitution (v1.1.0), templates, & workflows
├── artifacts/                 # Showcase screenshots/video & demo inventory (historical F001-005 snapshot)
├── docs/                      # Architecture, Security, Database, Testing, Deployment, Status, & Feature docs
├── scripts/                   # Maintenance utilities (orphan product image & abandoned upload intent cleanup)
├── specs/                     # Feature specifications, plans, data models, contracts, & tasks (001-007)
├── src/
│   ├── actions/               # 15 Zod-validated Next.js Server Action modules
│   ├── app/                   # App Router pages & binary route handlers (auth, onboarding, [slug]/*)
│   ├── components/            # Domain UI modules (auth, dashboard, reports, pos, sales, invoices, expenses, ...)
│   ├── lib/                   # Tenant context, RBAC, Supabase SSR, financial math, CSV/PDF builders, validations
│   ├── types/                 # Strict TypeScript domain DTOs & Supabase generated types
│   └── middleware.ts          # Session refresh, verification gate, invitation cookie, binary route exemptions
├── supabase/
│   ├── config.toml            # Local Supabase ports & service settings
│   └── migrations/            # 43 sequential PostgreSQL migrations (20261031000001 .. 20261220000043)
├── tests/
│   ├── unit/                  # 131 Vitest unit test suites (offline JSDOM)
│   ├── integration/           # 72 Vitest integration & security audit suites (requires local Supabase)
│   └── e2e/                   # 29 Playwright Chromium E2E test suites
├── AGENTS.md                  # AI coding agent & constitution compliance rules
├── .env.example               # Required and optional environment variable template
└── package.json               # Scripts and dependencies
```

---

## Prerequisites & Local Setup

### Prerequisites
- **Node.js** `20.x+` (tested with Node 22) and **npm** `10.x+`
- **Docker Desktop** (required for local Supabase PostgreSQL, GoTrue Auth, Storage, and Mailpit)
- **Supabase CLI** (`npx supabase`)

### Setup Steps

```powershell
# 1. Install dependencies
npm install

# 2. Start local Supabase stack (PostgreSQL on 54322, API on 54321, Mailpit on 54324)
npx supabase start

# 3. Copy environment template and populate keys from `npx supabase status`
Copy-Item .env.example .env.local

# 4. Apply all 43 database migrations cleanly
npx supabase db reset

# 5. Start Next.js development server
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). Local verification/invitation emails delivered via Supabase Auth appear in Mailpit at [http://127.0.0.1:54324](http://127.0.0.1:54324).

### Environment Variables ([`.env.example`](.env.example))

| Variable | Scope | Purpose | Required |
|---|---|---|:---:|
| `NEXT_PUBLIC_SUPABASE_URL` | Public | Supabase API URL (`http://127.0.0.1:54321` locally) | Yes |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Public | Supabase anonymous key | Yes |
| `NEXT_PUBLIC_APP_URL` | Public | Canonical app URL for auth callbacks (`http://localhost:3000` locally) | Yes (Prod) |
| `RECOVERY_GRANT_SECRET` | Server-Only | HMAC-SHA256 secret (min 32 chars; `openssl rand -hex 32` in prod) | Yes (Recovery) |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-Only | Admin key for local integration tests & cleanup scripts only | Yes (Tests) |
| `RESEND_API_KEY` | Server-Only | Resend API key for workforce invitation emails | Yes (Invites) |
| `EMAIL_FROM` | Server-Only | Verified sender email (`BizFlow AI <noreply@yourdomain.com>`) | Yes (Invites) |

---

## Testing, Build & Deployment Commands

```powershell
npm run typecheck         # Strict TypeScript compiler check
npm run lint              # Next.js ESLint check
npm run build             # Production Next.js build
npm run start             # Serve compiled production build
npm run test:unit         # Offline Vitest unit suite (131 files)
npm run test:integration  # Vitest integration suite (72 files; requires local Supabase)
npm test                  # Complete Vitest unit + integration suite (203 files)
npm run test:e2e          # Playwright E2E suite (29 files; requires local Supabase + build)
```

- **Testing details & latest verified runs**: See [docs/TESTING.md](docs/TESTING.md).
- **Production deployment (Vercel + Supabase Cloud)**: See [docs/PRODUCTION_DEPLOYMENT.md](docs/PRODUCTION_DEPLOYMENT.md).

---

## Visual Showcase (Historical Local Snapshot)

Dark-mode screenshots and a 68-second walkthrough video captured at Feature 001–005 completion live in [artifacts/upwork-showcase/README.md](artifacts/upwork-showcase/README.md).
