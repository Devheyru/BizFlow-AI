# BizFlow AI — System Architecture

This document describes the **as-built** technical architecture of BizFlow AI across Features `001`–`007`.

---

## 1. Architectural Style & Technology Baseline

BizFlow AI is a **Next.js 15 App Router modular monolith** backed by **PostgreSQL 17 and Supabase Auth/Storage**:

- **Frontend / Server Runtime**: Next.js (`15.5.28` installed; `^15.1.6` in `package.json`), React (`19.3.1`), strict TypeScript (`5.9.3`), Tailwind CSS (`3.4.19`), shadcn/ui-pattern primitives + Lucide icons.
- **Forms & Validation**: React Hook Form + Zod (`3.25.76`) at all client forms, Server Action inputs, route query strings, and `src/lib/env.ts`.
- **Client Data & Visualization**: TanStack Query (`@tanstack/react-query` `5.108.9`) for dashboard/report cache isolation + Recharts (`3.11.3`) wrapped with accessible HTML `<table>` fallbacks.
- **Backend & Persistence**: Next.js Server Actions (`src/actions/*`), Route Handlers for binary CSV/PDF streams (`src/app/[slug]/invoices/[invoiceId]/pdf/route.ts`, `src/app/[slug]/reports/export/{csv,pdf}/route.ts`, `src/app/api/auth/callback/route.ts`), `@supabase/ssr`, and PostgreSQL `SECURITY DEFINER` RPCs with universal `FORCE ROW LEVEL SECURITY`.
- **Email Dispatch**: Supabase Auth SMTP for registration verification & password resets; Resend REST API (`src/lib/email/invitation-mailer.ts`) for Feature 002 workforce invitations.
- **Scheduled / Planned Extensions**: `/api/v1` REST API endpoints, Feature 008 AI Business Assistant, and Flutter Mobile Client (Features 009–014) are **not yet implemented**.

---

## 2. End-to-End Request & Security Topology

```mermaid
flowchart TD
    Browser["Web Browser\nReact 19 + TanStack Query + RHF/Zod"]

    subgraph NextRuntime["Next.js 15 App Router (Server + Edge)"]
        MW["Edge Middleware (src/middleware.ts)\n• Session refresh via updateSession()\n• Unverified user gate -> /verify-email\n• Invitation cookie capture\n• Exempts binary PDF/CSV export routes"]
        RSC["Server Pages & Layouts\nsrc/app/[slug]/*\n• layout.tsx, dashboard, reports,\n  products, inventory, pos, sales,\n  customers, invoices, expenses,\n  employees, settings/tax"]
        CTX["resolveTenantContext() / getTenantContext()\nsrc/lib/auth/context.ts\n• Calls get_tenant_context_payload(p_slug)\n• React request cache() memoization\n• Symbol + WeakSet provenance token"]
        SA["Server Actions (src/actions/*)\n• Zod boundary validation\n• hasPermission() gate\n• revalidatePath()"]
        Routes["Binary Route Handlers (Node.js runtime)\n• /invoices/[id]/pdf\n• /reports/export/csv & /pdf"]
    end

    subgraph Supabase["Supabase Platform (Local Docker / Cloud)"]
        Auth["GoTrue Auth\nPKCE, JWT, AMR recovery"]
        Storage["Private Storage Buckets\n• product-images (5 MB)\n• expense-attachments (5 MB + upload intents)"]
        PG["PostgreSQL 17\n• 32 public tables (43 migrations)\n• FORCE RLS on tenant tables\n• SECURITY DEFINER atomic RPCs"]
    end

    Browser -->|"HTTP + Session Cookie"| MW
    MW --> RSC
    MW --> Routes
    RSC --> CTX
    RSC --> SA
    CTX -->|"User JWT (ANON key)"| PG
    SA -->|"User JWT (ANON key)"| PG
    Routes -->|"User JWT (ANON key)"| PG
    SA -->|"1-hr signed URLs / intents"| Storage
    Auth -.->|"getUser() verification"| CTX
```

---

## 3. Routing Structure (`src/app/`)

| Route Pattern | Purpose | Auth / Tenant Gate |
|---|---|---|
| `/` | Root redirect to active org dashboard or `/onboarding/create-organization` | Session check |
| `/(auth)/sign-in`, `/sign-up`, `/verify-email`, `/forgot-password`, `/reset-password` | Authentication, verification, and single-use recovery flows | Public / auth-state gated |
| `/api/auth/callback` | Supabase PKCE code exchange & invitation redirect continuity (`runtime = "nodejs"`) | PKCE verification |
| `/invitations/accept` | Token validation and membership acceptance | Token cookie + verified session |
| `/onboarding/create-organization` | Atomic store provisioning (`create_organization_with_owner`) | Verified user |
| `/settings/profile` | User profile & authenticated password change | Verified user |
| `/[slug]/dashboard` | Business Overview Dashboard (`dashboard:read` + card-level gates) | `getTenantContext(slug)` |
| `/[slug]/products`, `/products/new`, `/products/[productId]`, `/products/[productId]/edit`, `/products/categories` | Product catalog, cost privacy, image upload, categories (`F003`) | `getTenantContext` + `products:*`/`categories:*` |
| `/[slug]/inventory`, `/inventory/history`, `/inventory/stocktake`, `/inventory/valuation`, `/stocktake` | Real-time stock, movements ledger, cycle count, valuation (`F004`) | `getTenantContext` + `inventory:*` |
| `/[slug]/pos`, `/sales`, `/sales/[saleId]` | POS checkout, sales history, returns, voids, thermal receipt print (`F005`) | `getTenantContext` + `sales:*`/`returns:*` |
| `/[slug]/customers`, `/customers/[customerId]` | Customer CRM directory and purchase/invoice history (`F005`/`F006`) | `getTenantContext` + `customers:*` |
| `/[slug]/invoices`, `/invoices/new`, `/invoices/[invoiceId]`, `/invoices/[invoiceId]/edit`, `/invoices/[invoiceId]/pdf` | Standalone billing lifecycle, payments, reversals, PDF/print receipts (`F006`) | `getTenantContext` + `invoices:*` |
| `/[slug]/expenses` | Operational expenses, categories, corrections, voids, attachments (`F006`) | `getTenantContext` + `expenses:*` |
| `/[slug]/reports`, `/reports/export/csv`, `/reports/export/pdf` | 6-tab analytics workspace + fail-closed audited CSV/PDF exports (`F007`) | `getTenantContext` + `reports:*` |
| `/[slug]/employees` | Team directory, role/status management, pending invitations (`F002`) | `getTenantContext` + `employees:*` |
| `/[slug]/settings/tax` | Organization tax rate & inclusive/exclusive mode configuration (`F005`) | `getTenantContext` + `tax_settings:update` |

---

## 4. Core Architectural Subsystems

### 4.1 Multi-Tenant Context & Anti-Enumeration (`src/lib/auth/context.ts`)
- `resolveTenantContext(slug)` calls the `SECURITY INVOKER` database RPC `public.get_tenant_context_payload(p_slug)` (introduced in migration `34`) wrapped in React's per-request `cache()`.
- Returns an **instance-frozen `TenantContext` tagged with a private `Symbol` and tracked in a `WeakSet`**. Downstream `assertResolvedTenantContext()` rejects forged, spread, or copied objects (`INVALID_TENANT_CONTEXT`).
- Unauthorized, inactive, or non-existent slugs trigger `notFound()` (`404`) in RSC pages to prevent tenant enumeration.

### 4.2 Immutable Inventory Mutation Architecture (`F004` + `F005`)
- **Layer 1 Core (`public._execute_inventory_mutation_core`)**: `SECURITY DEFINER`, revoked from `PUBLIC`/`authenticated`/`anon`. Locks `inventory` rows (`FOR UPDATE`) in deterministic `product_id ASC` order, enforces non-negative stock, updates balances, appends immutable `stock_movements` rows, snapshots `stock_movement_costs`, and increments OCC `version`.
- **Layer 2 Gateways**: `public.execute_stock_movement` (receives, adjustments, damage, loss, internal use, target physical count with `zero_delta_stocktakes`), `public.execute_sale`, `public.execute_sale_return`, and `public.void_sale`.
- **Strict Boundary**: Feature 006 Invoices and Expenses never mutate `public.inventory` or `public.stock_movements`.

### 4.3 Financial Precision & Domain Separation (`F005`, `F006`, `F007`)
- **PostgreSQL `NUMERIC(14,4)`** performs all authoritative calculations, tax allocations, proportional discount allocations, and currency exponent scaling (`public.get_currency_exponent` supporting 0, 2, and 3 decimal places).
- **TypeScript `BigInt` Arithmetic**: `src/lib/analytics/queries.ts`, `src/lib/invoices/financial-calc.ts`, and `src/lib/sales/financial-calc.ts` scale canonical `'FM9999999990.0000'` strings to `BigInt` minor units (`validateAndScaleBigInt`) so IEEE-754 floating-point math never touches money. `Number` conversion is strictly limited to visual Recharts coordinate plotting (`projectDecimalForCharting`).
- **Domain Separation**:
  - POS `sales`/`payments`/`refunds` stay completely isolated from `invoices`/`invoice_payments` and `expenses`.
  - Feature 007 approved metrics (`C1`–`C3`): Ex-tax accrual revenue (`Combined Revenue = POS Net Revenue Ex-Tax + Invoiced Revenue Ex-Tax`) stays distinct from tax-inclusive `POS Gross/Net Sales` and `Total Cash Collected`; `POS Gross Profit` includes only `sale_items.unit_cost IS NOT NULL` rows while disclosing `uncostedSalesCount`, `uncostedReturnsCount`, and `uncostedRevenue`; Accounting Net Profit is intentionally excluded.

### 4.4 Parallel Dashboard & Analytics Orchestration (`F007`, Migrations `38`–`43`)
- Initial `get_dashboard_overview` was decomposed in migrations `40`–`42` into **4 concurrent read RPCs** executed via `Promise.all` inside `fetchDashboardOverview()` (`src/lib/analytics/queries.ts`), keeping bit-for-bit parity with monolithic `get_dashboard_overview`:
  1. `get_dashboard_pos_sales_card_group`
  2. `get_dashboard_pos_prof_card_group`
  3. `get_dashboard_financial_card_group`
  4. `get_dashboard_operations_card_group`
- Migrations `39`–`43` added `width_bucket` time-series binning, zero-return fast paths, tuned per-RPC `max_parallel_workers_per_gather`, covering indexes, and removed redundant `idx_payments_org_created` in favor of `idx_payments_org_created_cover`.

### 4.5 Query Caching & Cross-Module Invalidation (`src/components/providers/analytics-query-provider.tsx`)
- Client query keys follow `["f007", orgId, role, permFingerprint, surfaceKey, fromDate, toDate, filters]` (`staleTime: 60s`).
- `AnalyticsQueryProvider` automatically clears the entire cache when `orgId`, `role`, `permFingerprint`, or Supabase auth state (`SIGNED_OUT`) changes.
- Domain server actions (`sales`, `invoices`, `expenses`, `inventory`, `customers`, `products`, `categories`) call Next.js `revalidatePath()`, while client mutation handlers call `useInvalidateAnalyticsQueries()`.
- `BusinessOverviewDashboard` renders `overviewQuery.data ?? null` with explicit loading and `dashboard-period-error-state` views when a newly selected date preset/range fails, preventing stale previous-period KPI fallback.

### 4.6 Export & Storage Architecture (`F003`, `F006`, `F007`)
- **CSV & PDF Exports (`F007`)**: Shared handler [`handleReportExportGet()`](../src/lib/analytics/export-route-handler.ts) enforces `reports:export` + target report permissions, limits exports to `<= 10,000` rows (`P0090`), generates UTF-8 BOM formula-neutralized CSV (`csv-builder.ts`) or WinAnsi PDF (`pdf-summary-builder.ts`), and executes **fail-closed `public.log_report_export`** before returning bytes.
- **Private Storage (`F003`, `F006`)**: `product-images` uses 1-hour signed URLs + `scripts/purge-orphaned-images.ts`; `expense-attachments` uses durable `expense_attachment_upload_intents` enforced by `storage.objects` triggers (with TUS resumable inserts disabled in migration `31`–`32`) + `scripts/purge-abandoned-expense-uploads.ts`.
