# Implementation Plan: Feature 007 — Dashboard & Analytics

**Branch**: `007-dashboard-analytics` | **Date**: 2026-12-19 | **Spec**: [spec.md](./spec.md)  
**Input**: Feature specification from [specs/007-dashboard-analytics/spec.md](./spec.md) (`C1: A`, `C2: A`, `C3: A` approved; final consistency remediation complete)

---

## 1. Summary & Technical Context

Feature 007 replaces the static Feature 001 metadata placeholder on `/[slug]/dashboard` ([src/app/[slug]/dashboard/page.tsx](../../src/app/[slug]/dashboard/page.tsx)) with a server-authorized, permission-aware **Business Overview Dashboard**, adds a tabbed **Analytics & Reports** workspace (`/[slug]/reports`), and provides authenticated **CSV (UTF-8 BOM + formula-safe)** and **WinAnsi PDF summary** exports (`GET /[slug]/reports/export/csv` & `/pdf`), while preserving all completed Features 001–006 workflows verbatim.

- **Language / Version**: TypeScript `^5.7.3` (`strict: true`, `noImplicitAny: true`, `strictNullChecks: true`, `noUncheckedIndexedAccess: true` in [tsconfig.json](../../tsconfig.json)), Next.js `^15.1.6` App Router, React `^19.0.0` ([package.json](../../package.json))
- **Primary Dependencies**:
  - **Already installed**: `@supabase/ssr` `^0.5.2`, `@supabase/supabase-js` `^2.48.1`, `zod` `^3.24.1`, `react-hook-form` `^7.54.2`, `lucide-react` `^0.474.0`, `tailwindcss` `^3.4.17`, `server-only` `^0.0.1`
  - **Planned for installation during implementation (`spec.md §13 #4`)**: `recharts`, `@tanstack/react-query` *(not yet in `package.json`; install and verify React 19 peer compatibility in implementation Step 1)*
- **Storage / Database**: PostgreSQL 15+ (Supabase) — **0 new transactional tables**, **4 RBAC permissions**, **4 targeted B-tree read indexes**, **8 strictly read-only analytical/export `SECURITY DEFINER` RPCs + 1 `log_report_export` audit RPC**, custom SQLSTATE `P0090` (`EXPORT_ROW_LIMIT_EXCEEDED`) alongside existing `08001`, `42501`, `P0001`, `P0002`, `P0009`, `P0071`
- **Testing**: Vitest `^3.0.4` (`tests/unit`, `tests/integration` with `pg`), Playwright `^1.50.1` (`tests/e2e`)
- **Target Platform**: Vercel Serverless (Next.js App Router, `nodejs` runtime for PDF/CSV routes) + Supabase Cloud PostgreSQL
- **Project Type**: Multi-tenant Next.js SaaS Web Application (structured modular services under `src/lib/analytics/` + `src/lib/validations/analytics.ts` for future Feature 009–010 `/api/v1` parity)
- **Performance Goals**: Dashboard overview `< 250 ms` RPC p95 / `< 2.0 s` E2E; paginated report RPCs `< 300 ms` p95; synchronous CSV/PDF exports (`<= 10,000` rows) `< 5 s`; zero PostgREST `1,000`-row truncation (`NFR-003`)
- **Constraints**: PostgreSQL `NUMERIC` rounding via `public.get_currency_exponent`, zero JS float authority, organization IANA timezone boundaries (`organizations.timezone`), zero `service_role` usage, fail-closed unknown permissions, `C1`–`C3` locked
- **Scale / Scope**: Up to `50,000` POS sales, `20,000` invoices, `20,000` expenses, `10,000` products per tenant without materialized views or background cron jobs

---

## 2. Constitution Check *(Pre- & Post-Design Gate)*

| Principle | Compliance Strategy (Repository-Verified) | Pre | Post |
|---|---|:---:|:---:|
| **I. Multi-Tenancy & Isolation** | Zero new tables (all queries filter existing `organization_id` tenant tables). Every page, action, export route, and RPC derives `organization_id` exclusively from server `resolveTenantContext(slug)` / `auth.uid()` + `organizations.is_active` + `organization_memberships.status = 'active'`. Client org IDs and cookies are never trusted. | PASS | PASS |
| **II. Financial & Inventory Invariance** | Zero mutations on `sales`, `sale_items`, `payments`, `sale_returns`, `refunds`, `invoices`, `invoice_payments`, `expenses`, `inventory`, `stock_movements`, or `stock_movement_costs` (`SEC-009`). All aggregations run in PostgreSQL `NUMERIC` via `ROUND(..., get_currency_exponent(currency))` serialized as `'FM9999999990.0000'`, formatted via `validateAndScaleBigInt`/`formatExactCurrency`. Missing `unit_cost` never defaults to `0`; Accounting Net Profit is excluded (`C2`). | PASS | PASS |
| **III. Strict Type Safety & Modular Architecture** | Strict TS (`zero any`), runtime Zod schemas (`src/lib/validations/analytics.ts`) on all filter/sort/pagination/export inputs, shared server-only query module (`src/lib/analytics/queries.ts`) cleanly decoupled from React UI and ready for future `/api/v1` parity (`NFR-007`). | PASS | PASS |
| **IV. Defense-in-Depth Security & RBAC** | 4 new `<resource>:<action>` permissions (`53` total in `SYSTEM_PERMISSIONS` + `public.permissions`); unknown keys fail closed (`false` even for Owner). SQL `SECURITY DEFINER` RPCs (`OWNER TO postgres`, `SET search_path = pg_catalog, public, pg_temp`, `REVOKE ALL FROM PUBLIC, anon, service_role`) enforce permissions before querying or reading `sale_items.unit_cost` / `product_costs.cost_price`, returning JSON `null` for unauthorized dashboard blocks before RSC serialization (`SEC-005`). Zero dynamic SQL; `service_role` prohibited (`SEC-010`). | PASS | PASS |
| **V. AI Guardrails** | Feature 007 contains zero AI/LLM generation or autonomous mutations (AI belongs to Feature 008). | PASS | PASS |
| **VI. Operational UX & Ergonomics** | Every widget, chart, and table implements Loading (skeleton), Empty, Error (retry), Unauthorized (omitted/denied), and Success states, WCAG 2.1 AA contrast, accessible HTML table fallbacks for all Recharts charts, responsive grids/cards, and explicit Period vs. `As of Today` labeling (`NFR-006`). | PASS | PASS |
| **VII. Quality Verification & Test Integrity** | Dedicated Unit, Integration/RLS/RBAC, Financial Precision, Tenant-Isolation, CSV/PDF Security, Feature 004–006 Non-Regression, and Playwright E2E test suites planned before delivery. | PASS | PASS |

*Complexity Tracking*: **None.** No constitutional violations, no materialized views, and no premature caching brokers or microservice layers are introduced.

---

## 3. Architecture Overview & Proposed Data Flow

### 3.1 Layered Request & Authorization Architecture

```mermaid
flowchart TD
    UI["Client / Browser<br/>/[slug]/dashboard & /[slug]/reports"] -->|"RSC Page Load / Server Action / Export GET"| MW["Next.js Middleware<br/>src/middleware.ts<br/>(Session refresh; /reports/export/(csv|pdf)<br/>allowed through for JSON 401/403/404)"]
    MW -->|"Server Boundary"| TC["resolveTenantContext(slug)<br/>src/lib/auth/context.ts<br/>auth.uid(), org.is_active, active membership"]
    TC -->|"Verified Frozen TenantContext"| AUTH["assertResolvedTenantContext + hasPermission<br/>src/lib/auth/permissions.ts<br/>(dashboard:read, reports:read, reports:export,<br/>analytics:profitability, financial_summaries:read,<br/>inventory:read + cost gates, domain reads)"]
    AUTH -->|"SSR / Action Calls"| SVC["Shared Analytics Service<br/>src/lib/analytics/queries.ts (server-only)<br/>Zod Input Validation + Strict Numeric Parsing"]
    AUTH -->|"Export Route Calls"| EXP["Export Handler<br/>src/lib/analytics/export-route-handler.ts<br/>csv-builder.ts (BOM + formula escape)<br/>pdf-summary-builder.ts (pdf-builder.ts primitives)"]
    SVC -->|"Supabase SSR Client (User JWT, NO service_role)"| RPC["PostgreSQL SECURITY DEFINER Read RPCs<br/>(get_dashboard_overview, get_*_analytics_report,<br/>get_report_export_rows)<br/>SQL auth.uid() + org + member + check_user_permission()"]
    EXP -->|"Rows <= 10,000"| RPC
    EXP -->|"Record Export Event"| AUDIT["public.log_report_export RPC<br/>-> organization_audit_events ('report.exported')"]
    RPC -->|"Read-Only Single SQL Snapshot<br/>NUMERIC ROUND(..., exponent) -> FM9999999990.0000"| DB["Existing Tenant Tables (F001–F006)<br/>sales, sale_items, payments, sale_returns, refunds,<br/>invoices, invoice_payments, expenses, inventory,<br/>stock_movements, product_costs, customers"]
    SVC -->|"Authorized DTO (unauthorized slices = null)"| RSC["Server Component Props -> Client Shells +<br/>TanStack Query (keyed by orgId + role + permHash + range)<br/>Recharts + Accessible HTML Table Fallbacks"]
```

### 3.2 Key Architectural Design Invariants
1. **Single-Flight Server Snapshot (`get_dashboard_overview`)**: Loading `/[slug]/dashboard` calls one PostgreSQL `SECURITY DEFINER` RPC per request rather than 8 separate client fetches, avoiding snapshot skew (e.g., a checkout occurring mid-render between Sales and Cash KPIs) and eliminating N+1 queries.
2. **Defense-in-Depth Two-Tier Omission (`SEC-005`)**: Both SQL (`get_dashboard_overview`) and TypeScript (`queries.ts`) withhold restricted metric blocks as `null` whenever a caller lacks domain, cost, profitability, or `financial_summaries:read` permissions—preventing serialized RSC payload or network inspection leakage.
3. **Middleware Binary-Export Parity**: Because [src/middleware.ts](../../src/middleware.ts#L59-L77) redirects unauthenticated requests to `/sign-in` unless exempted like `isPdfExportRoute`, extending that regex to `/^\/[^/]+\/reports\/export\/(csv|pdf)\/?$/i` guarantees unauthenticated API/export requests fail closed with HTTP `401` JSON rather than HTTP `307`.

---

## 4. Existing Infrastructure Reused vs. New Feature 007 Modules

### 4.1 Reused Existing Modules (Unmodified Unless Scoped)
- **Tenant & Auth Core** *(Unmodified)*: `resolveTenantContext`, `getTenantContext`, `assertResolvedTenantContext` ([src/lib/auth/context.ts](../../src/lib/auth/context.ts)), `hasPermission` 4-rule engine ([src/lib/auth/permissions.ts](../../src/lib/auth/permissions.ts)), `public.check_user_permission`, `public.get_currency_exponent` ([20261106000010](../../supabase/migrations/20261106000010_products_categories_schema.sql#L172-L205)).
- **Feature 006 Summary & Financial Calculation Helpers** *(Unmodified)*:
  - `FinancialSummaryDashboard` ([src/components/financials/financial-summary-dashboard.tsx](../../src/components/financials/financial-summary-dashboard.tsx)), `getInvoicesExpensesSummaryAction` ([src/actions/financial-summary-actions.ts](../../src/actions/financial-summary-actions.ts)), and `public.get_invoices_expenses_summary` ([20261128000026](../../supabase/migrations/20261128000026_invoices_expenses_schema.sql#L3650-L3803)) remain untouched for `/[slug]/invoices` and `/[slug]/expenses`.
  - Date helpers: `shiftCalendarDate`, `resolveDefaultSummaryDateRange`, `getSummaryDatePresetRange`, `resolveInitialSummaryDateRange` ([src/lib/expenses/summary-helpers.ts](../../src/lib/expenses/summary-helpers.ts#L14-L84)).
  - Validation & timezone: `validateAuthoritativeCurrency`, `getAuthoritativeCurrencyExponent`, `isStrictCalendarDate`, `getOrgLocalDateString` ([src/lib/invoices/financial-calc.ts](../../src/lib/invoices/financial-calc.ts#L25-L43,L226-L249,L718-L743)).
  - Exact decimals & PDF formatting: `validateAndScaleBigInt`, `normalizeExactDecimalInput`, `scaledBigIntToDecimalString`, `formatExactCurrency`, `InvalidFinancialValueError`, `UNICODE_WINANSI_OCTAL` ([src/lib/invoices/print-formatters.ts](../../src/lib/invoices/print-formatters.ts#L7-L200)); `escapePdfLiteral`, `sanitizePdfInput`, WinAnsi PDF 1.4 object layout ([src/lib/invoices/pdf-builder.ts](../../src/lib/invoices/pdf-builder.ts#L70-L100)); `NO_STORE_HEADERS` pattern ([src/lib/invoices/pdf-route-handler.ts](../../src/lib/invoices/pdf-route-handler.ts#L19-L22)).
- **Feature 004 Status & UI** *(Unmodified)*: `calculateStockStatus`, `formatStockQuantity` ([src/lib/inventory/formatters.ts](../../src/lib/inventory/formatters.ts#L50-L150)); existing `src/components/ui/*` primitives (`alert`, `button`, `card`, `dropdown-menu`, `input`, `label`) and `OrganizationSwitcher` ([src/components/layout/OrganizationSwitcher.tsx](../../src/components/layout/OrganizationSwitcher.tsx)).
- **Minimal Scoped Integrations into Existing Files**:
  - [src/types/auth.ts](../../src/types/auth.ts) & [src/lib/auth/permissions.ts](../../src/lib/auth/permissions.ts): add 4 permission keys (`53` total).
  - [src/types/database.ts](../../src/types/database.ts): add typed signatures for the `9` new Feature 007 RPCs.
  - [src/app/[slug]/layout.tsx](../../src/app/[slug]/layout.tsx), [src/components/layout/TenantHeader.tsx](../../src/components/layout/TenantHeader.tsx), [src/components/layout/tenant-nav.tsx](../../src/components/layout/tenant-nav.tsx): pass `canViewReports = hasPermission(context, "reports:read")` and render **Reports** link (`/[slug]/reports`) strictly when `canViewReports === true` (keeping all existing nav links intact).
  - [src/middleware.ts](../../src/middleware.ts#L59): add `/^\/[^/]+\/reports\/export\/(csv|pdf)\/?$/i` to binary export bypass so unauthenticated callers get `401` JSON instead of HTML redirect.
  - [src/app/[slug]/dashboard/page.tsx](../../src/app/[slug]/dashboard/page.tsx): replace metadata-only cards with permission-aware SSR overview + retained store status/access header.
  - `OrganizationSwitcher` / sign-out client cleanup: clear `["f007"]` TanStack Query cache on org switch (`NFR-005`).

### 4.2 Planned New Modules & Files (`src/` & `supabase/migrations/`)

```text
supabase/migrations/
└── <timestamp>_dashboard_analytics_schema.sql   # 4 permissions, role seeds, 4 read indexes, 9 RPCs + grants

src/
├── types/
│   └── analytics.ts                             # ExactMoneyValue, BusinessOverviewSummary, 6 Report DTOs, Export types
├── lib/
│   ├── validations/
│   │   └── analytics.ts                         # Date presets/ranges (<=731d), granularity, sort allowlists, pagination, export schema
│   └── analytics/
│       ├── error-codes.ts                       # P0071, P0090, 42501, P0001, P0002, P0009 mapper
│       ├── formatters.ts                        # Comparison delta badges ("—"), CSV-safe/currency label formatters
│       ├── queries.ts                           # "server-only" reusable RPC caller, exact numeric parser, SEC-005 defensive stripper
│       ├── csv-builder.ts                       # RFC 4180 UTF-8 BOM (\uFEFF) + formula-injection neutralization (' prefix)
│       ├── pdf-summary-builder.ts               # Reuses pdf-builder.ts WinAnsi primitives for A4 multi-page report PDFs
│       └── export-route-handler.ts              # Shared GET handler for CSV & PDF (401/403/404/422, headers, log_report_export)
├── actions/
│   └── analytics-actions.ts                     # 7 permission-gated Server Actions (Overview + 6 Report tabs)
├── components/
│   ├── providers/
│   │   └── analytics-query-provider.tsx         # Per-session TanStack QueryClientProvider + tenant-change purge hook
│   ├── dashboard/
│   │   ├── business-overview-dashboard.tsx      # Unified period filter, KPI cards, As of Today cards, alerts, recent sales
│   │   ├── dashboard-kpi-grid.tsx               # Permission-aware KPI cards + prior-period delta badges
│   │   ├── dashboard-trend-chart.tsx            # Recharts responsive chart + accessible HTML table toggle/fallback
│   │   └── dashboard-operational-panels.tsx     # Low-stock alerts, Overdue invoices, Recent POS sales, Store info/POS shortcut
│   └── reports/
│       ├── reports-workspace.tsx                # URL-synced tab shell showing strictly permitted tabs + Export CSV/PDF triggers
│       ├── sales-report-tab.tsx                 # FM-01..08, trend, tender mix, refunds, top products, categories, paginated table
│       ├── revenue-receivables-tab.tsx          # FM-04,07,09..13, invoice payment methods, overdue aging, paginated invoices
│       ├── expenses-report-tab.tsx              # FM-14 categories, paid/unpaid, trend, paginated active expenses
│       ├── inventory-report-tab.tsx             # FM-17..18 health counts, gated valuation, movement trends, paginated items
│       ├── customers-report-tab.tsx             # FM-19 active/new/buying, walk-in card, paginated top customers
│       ├── profitability-report-tab.tsx         # FM-15 costed gross profit/COGS, uncosted warning, separate active expenses
│       └── accessible-chart-wrapper.tsx         # Shared Recharts ResponsiveContainer + View-as-Table toggle + states
└── app/[slug]/
    ├── dashboard/page.tsx                       # Upgraded Business Overview SSR page
    └── reports/
        ├── page.tsx                             # Tabbed Analytics & Reports SSR page (reports:read)
        └── export/
            ├── csv/route.ts                     # Authenticated CSV Route Handler (reports:export)
            └── pdf/route.ts                     # Authenticated PDF Summary Route Handler (reports:export)
```

---

## 5. Authoritative Permission Design & Security Model

Verified against [src/lib/auth/permissions.ts](../../src/lib/auth/permissions.ts#L7-L221) and [specs/007-dashboard-analytics/spec.md §7.4](./spec.md#L575-L614):

### 5.1 New Grants vs. Retained Domain Permissions (`C3` Option A)
- **New Feature 007 Keys (4)**: `dashboard:read` (Owner, Admin, Manager, Cashier); `reports:read` & `analytics:profitability` (Owner, Admin, Manager); `reports:export` (Owner, Admin).
- **Retained Feature 002–006 Keys**: Unknown keys return `false` even for Owner (`hasPermission` Rule 1 & SQL `check_user_permission`). Cashier retains only `products:read`, `categories:read`, `inventory:read`, `customers:read`, `customers:create`, `customers:update`, `sales:read`, `sales:create`, `returns:read`, `payments:read`—holding zero financial-summary, cost, valuation, invoice, expense, or refund-payout permissions. Manager retains `invoice_payments:read` for per-invoice inspection ([src/actions/invoice-actions.ts](../../src/actions/invoice-actions.ts#L473)) and remains denied `financial_summaries:read` and `reports:export`.

### 5.2 Complete Authorization Boundary Matrix

| Capability / Surface | Exact Server Permissions Enforced (UI + Action/Route + SQL RPC) | Owner | Admin | Manager | Cashier |
|---|---|:---:|:---:|:---:|:---:|
| `/[slug]/dashboard` Entry & Store Info | `dashboard:read` | ✓ | ✓ | ✓ | ✓ |
| Financial Summary Cards (`FM-09`–`FM-14`, `FM-07` in cash card) | `dashboard:read` + `financial_summaries:read` | ✓ | ✓ | — | — |
| POS Sales Summary Cards (`FM-01`–`FM-06`) & Sales Chart | `dashboard:read` + `reports:read` + `sales:read` | ✓ | ✓ | ✓ | — |
| POS Gross Profit & COGS Card (`FM-15`) | `dashboard:read` + `analytics:profitability` + `inventory:read_valuation` + `products:read_cost` + `sales:read` | ✓ | ✓ | ✓ | — |
| Inventory Valuation Tile (`FM-17`) | `dashboard:read` + `inventory:read` + `inventory:read_valuation` + `products:read_cost` | ✓ | ✓ | ✓ | — |
| Inventory Stock Counts & Low-Stock Alerts (`FM-17`) | `dashboard:read` + `inventory:read` | ✓ | ✓ | ✓ | ✓ |
| Active Customers Count (`FM-19`) | `dashboard:read` + `customers:read` | ✓ | ✓ | ✓ | ✓ |
| Recent POS Sales Panel (no cost/profit) | `dashboard:read` + `sales:read` | ✓ | ✓ | ✓ | ✓ |
| Overdue Invoices Alert Panel | `dashboard:read` + `invoices:read` | ✓ | ✓ | ✓ | — |
| Pending Refund Obligations (`FM-08`) | `dashboard:read` + `reports:read` + `refunds:read` | ✓ | ✓ | ✓ | — |
| `/[slug]/reports` Navigation & Page | `reports:read` | ✓ | ✓ | ✓ | — |
| Sales Report Tab (`FM-01`–`FM-08`) | `reports:read` + `sales:read` *(+ `payments:read` for tenders; + `refunds:read` for refunds)* | ✓ | ✓ | ✓ | — |
| Revenue, Receivables & Expense Reports *(incl. `FM-11` Invoice Payments by Method)* | `reports:read` + `financial_summaries:read` *(NEVER `invoice_payments:read` fallback)* | ✓ | ✓ | — | — |
| Inventory & Stock Movement Report | `reports:read` + `inventory:read` *(+ `inventory:history` for movements; + `inventory:read_valuation` + `products:read_cost` for valuation)* | ✓ | ✓ | ✓ | — |
| Customer Analytics Report | `reports:read` + `customers:read` + `sales:read` *(+ `financial_summaries:read` for invoice billed col)* | ✓ | ✓ | ✓ | — |
| POS Profitability Report | `reports:read` + `analytics:profitability` + `inventory:read_valuation` + `products:read_cost` + `sales:read` *(+ `financial_summaries:read` for separate expenses reference)* | ✓ | ✓ | ✓ | — |
| CSV / PDF Exports (`/[slug]/reports/export/*`) | `reports:export` + target report's exact permission set above | ✓ | ✓ | — | — |

---

## 6. Planning-Level Financial Metric & Data-Source Matrix (`FM-01`–`FM-19`)

Every metric aggregates in PostgreSQL `NUMERIC`, rounds with `ROUND(..., public.get_currency_exponent(organizations.currency))`, serializes as `'FM9999999990.0000'`, and evaluates `[p_from_date, p_to_date]` strictly in `organizations.timezone` (half-open `[from::timestamp AT TIME ZONE tz, (to+1)::timestamp AT TIME ZONE tz)` for `TIMESTAMPTZ`, closed `BETWEEN` for `DATE`).

| Metric | Authoritative Source & Status Inclusion / Exclusion | Exact PostgreSQL Formula & Null/Missing-Cost Rule | Date & Tax Basis | Required Permissions |
|---|---|---|---|---|
| **FM-01 POS Gross Sales** | `public.sales`: `status IN ('completed','partially_returned','returned')`; excludes `'voided'` | `ROUND(COALESCE(SUM(total_amount),0), e)`; empty→`0` | Period (`sales.created_at`); **Tax-Inclusive** | `reports:read` + `sales:read` |
| **FM-02 POS Returns** | `public.sale_returns` joined to `sales` (`s.status <> 'voided'`); void refunds excluded | `ROUND(COALESCE(SUM(sr.total_refund_amount),0), e)`; empty→`0` | Period (`sr.created_at`); **Tax-Inclusive** | `reports:read` + `sales:read` |
| **FM-03 POS Net Sales** | Derived `FM-01 - FM-02` | `ROUND(fm01 - fm02, e)` | Period; **Tax-Inclusive** | `reports:read` + `sales:read` |
| **FM-04 POS Net Revenue (Ex-Tax)** | `public.sale_items` (`s.status <> 'voided'`) less returned ex-tax via `sale_return_items` | `ROUND(COALESCE(SUM(si.taxable_amount),0) - COALESCE(SUM(ROUND(sri.refund_amount * (si.taxable_amount / NULLIF(si.total_price,0)), e)),0), e)` *(0 if `si.total_price=0`)* | Period (`s.created_at` / `sr.created_at`); **Ex-Tax** | `reports:read + sales:read` (or `financial_summaries:read` for `FM-10` on overview/revenue) |
| **FM-05 Voided POS Sales** | `public.sales`: `status = 'voided'` *(reported separately, never in Gross/Net)* | `COUNT(*)`, `ROUND(COALESCE(SUM(total_amount),0), e)` | Period (`sales.voided_at`); **Tax-Inclusive** | `reports:read` + `sales:read` |
| **FM-06 Tx Count & ATV** | Non-voided `public.sales` | `tx_count = COUNT(*)`; `atv = CASE WHEN tx_count>0 THEN ROUND(fm01/tx_count, e) ELSE 0 END` | Period (`sales.created_at`); **Tax-Inclusive** | `reports:read` + `sales:read` |
| **FM-07 POS Net Collections** | `public.payments` less settled `public.refunds` (`status='completed'`); `'pending'`/`'failed'` refunds excluded | `ROUND(COALESCE(SUM(pay.amount),0) - COALESCE(SUM(ref.amount) FILTER (WHERE ref.status='completed'),0), e)`; active tenders grouped separately (`payments:read`) | Period (`pay.created_at` / `ref.updated_at`); **Cash Flow** | `financial_summaries:read` (or `reports:read + sales:read + payments:read/refunds:read` in Sales) |
| **FM-08 Pending Refunds** | `public.refunds`: `status = 'pending'` | `COUNT(*)`, `ROUND(COALESCE(SUM(amount),0), e)` | **Point-in-Time (`asOfDate`)**; **Cash Liability** | `reports:read` + `refunds:read` |
| **FM-09 Invoiced Revenue (Ex-Tax)** *(+ Gross ref)* | `public.invoices`: `status IN ('issued','partially_paid','paid')`; excludes `'draft'`,`'cancelled'` | `ROUND(COALESCE(SUM(total_amount - tax_amount),0), e)` *(gross ref = `SUM(total_amount)`)*. Unpaid invoices never cash! | Period (`issue_date`); **Ex-Tax** | `financial_summaries:read` |
| **FM-10 Combined Revenue (Ex-Tax)** | Disjoint union of `FM-04` + `FM-09` (no double counting) | `ROUND(fm04 + fm09, e)` | Period; **Ex-Tax Accrual** | `financial_summaries:read` |
| **FM-11 Invoice Payments Collected** | `public.invoice_payments`: `status = 'recorded'`; excludes `'reversed'` | `ROUND(COALESCE(SUM(amount),0), e)` + `GROUP BY payment_method` (`cash`,`card`,`bank_transfer`,`other`) | Period (`payment_date`); **Cash Flow** | `financial_summaries:read` *(+ `reports:read` in Reports; NEVER `invoice_payments:read` alone)* |
| **FM-12 Total Cash Collected (Net)** | Disjoint sum `FM-07 + FM-11` | `ROUND(fm07 + fm11, e)` | Period; **Cash Flow** | `financial_summaries:read` |
| **FM-13 Open & Overdue Receivables** | `public.invoices`: `status IN ('issued','partially_paid')`; excludes `'draft'`,`'paid'`,`'cancelled'` | Open: `COUNT(*), ROUND(SUM(outstanding_balance), e)`; Overdue: `due_date < v_org_today`; Aging `1-30`, `31-60`, `61-90`, `90+` days (`v_org_today - due_date`) | **Point-in-Time (`asOfDate = v_org_today`)** | `financial_summaries:read` |
| **FM-14 Active Operating Expenses** | `public.expenses`: `lifecycle_status = 'active'`; excludes `'voided'` & `'corrected'` | `net=SUM(net_amount)`, `tax=SUM(tax_amount)`, `total=SUM(total_amount)`, `paid`/`unpaid` (`payment_status`), `by_category` (retaining archived categories) | Period (`expense_date`); **Net & Tax-Inclusive** | `financial_summaries:read` |
| **FM-15 POS COGS & POS Gross Profit** | `sale_items` (`s.status<>'voided'`) + `sale_return_items`; strictly `si.unit_cost IS NOT NULL`; missing cost NEVER zero | `costed_rev = FM04_where(unit_cost NOT NULL)`; `cogs = SUM(si.qty*si.unit_cost) - SUM(sri.qty*si.unit_cost WHERE restock_to_inventory)`; `gp = costed_rev - cogs`; `margin = gp/costed_rev*100` (`NULL` if 0); `uncosted_rev = fm04 - costed_rev`; `uncosted_sales_count = COUNT(DISTINCT s.id)` (`unit_cost IS NULL`); `uncosted_returns_count = COUNT(DISTINCT sr.id)` (`unit_cost IS NULL`) | Period (`s.created_at` / `sr.created_at`); **Ex-Tax** | `analytics:profitability` + `inventory:read_valuation` + `products:read_cost` + `sales:read` (+ surface `dashboard:read`/`reports:read`) |
| **FM-16 Accounting Net Profit** | **Excluded / Unsupported** (`C2`) | Never computed or implied (`POS Gross Profit − Expenses` forbidden as "Net Profit") | N/A | Denied / Not Implemented |
| **FM-17 Inventory Health & Valuation** | `inventory` + `products` (`status <> 'archived'` default) + `product_costs` | `out_of_stock` (`qty<=0`), `low_stock` (`0<qty<=rp`), `in_stock`; Valuation = `ROUND(SUM(GREATEST(qty,0)*cost_price), e)` across valued rows only + `unvalued_products_count` | **Point-in-Time (`asOfDate`)** | Counts: `inventory:read`; Valuation: `inventory:read` + `inventory:read_valuation` + `products:read_cost` |
| **FM-18 Stock Movement Volume** | `public.stock_movements` (8 types) | `count=COUNT(*)`, `in=SUM(delta FILTER >0)`, `out=SUM(ABS(delta) FILTER <0)`, grouped by type & bucket | Period (`created_at` in `v_tz`) | `reports:read` + `inventory:read` + `inventory:history` |
| **FM-19 Customer Activity & Top Buyers** | `public.customers` (`active`/`archived`) + non-voided `sales` + `sale_returns` | `total_active` (`asOfDate`, `status='active'`); `new_customers`; `active_buying` (`customer_id NOT NULL`); `avg_orders`; `top_customers` by `net_pos_spend` (`walk_in_summary` isolated for `customer_id IS NULL`) | Counts: `asOfDate`/Period; Rankings: Period | `customers:read` *(rankings + `sales:read`; invoice col + `financial_summaries:read`)* |

---

## 7. Frontend, Cache, Export & Performance Design

### 7.1 Frontend & Partial-Permission UX
- **Business Overview Dashboard (`/[slug]/dashboard`)**:
  - Top bar preserves store status badge, slug, currency, timezone, role, and quick POS shortcut (preserving Cashier usability) alongside the unified period selector (`This Month` default, `Today`, `Last 7 Days`, `Last 30 Days`, `This Year`, `Custom`), displaying exact active `[fromDate – toDate] (timezone)` range.
  - Renders **only** widget cards returned non-null by the server (`SEC-005`). Period KPIs display delta badges (`+X.X%` / `—` if prior `= 0`); Point-in-Time KPIs render distinct **`As of Today (<asOfDate>)`** badges; Profit card shows uncosted warning badge (`uncostedSalesCount`, `uncostedReturnsCount`, `uncostedRevenue`) whenever `> 0` or `< 0`; Operational panels link directly to `/[slug]/inventory`, `/[slug]/sales/[id]`, and `/[slug]/invoices/[id]` without embedding write forms (`FR-008`).
- **Reports & Analytics (`/[slug]/reports`)**:
  - Tabbed workspace (`Sales`, `Revenue & Receivables`, `Expenses`, `Inventory`, `Customers`, `POS Profitability`) rendering only tabs permitted by `§7.4B`, defaulting to the user's first authorized tab, preserving active filters/sort/pagination (`default 20, max 100`) cleanly in URL search params.
  - All Recharts visualizations (`ResponsiveContainer`, theme-matched colors, synchronized `formatExactCurrency` tooltips) provide a 1-click **"View Data Table"** toggle / screen-reader-accessible `<table>` sharing identical totals (`NFR-006`).

### 7.2 Cache & Cross-Tenant Isolation (`NFR-005`)
- SSR routes set `export const dynamic = "force-dynamic"`—zero shared cross-request Next.js `unstable_cache` across organizations.
- `AnalyticsQueryProvider` isolates client TanStack Query caches with composite keys:
  `["f007", organization.id, role, permissionFingerprint, surfaceKey, fromDate, toDate, stableFilterHash]`, with `staleTime = 30_000`, zero cross-tenant persistence (`gcTime` cleared immediately when `organization.id` changes in `OrganizationSwitcher` or on sign-out).

### 7.3 Export Architecture (`FR-032`–`FR-034`, `SEC-006`, `SEC-008`)
- Authenticated Route Handlers (`GET /[slug]/reports/export/csv` & `pdf`) enforce strict fail-closed sequencing:
  1. Resolve tenant context (`resolveTenantContext`) and verify `reports:export` + target report's exact domain/cost/financial permissions (`401`/`403`/`404` JSON, zero bytes on failure).
  2. Validate inputs with Zod `exportQuerySchema` and retrieve authorized report rows (`<= 10,000` row guard, `P0090` / `422`).
  3. Generate complete CSV/PDF payload synchronously in memory (`csv-builder.ts` or `pdf-summary-builder.ts`).
  4. Record `'report.exported'` in `public.organization_audit_events` via `public.log_report_export` **before** returning a `200` binary response. If `log_report_export` fails, throws, or returns no audit UUID, **fail closed**: abort delivery, discard generated bytes, never return the CSV/PDF as successful, and respond with sanitized HTTP `500` JSON (`{ error: { code: "EXPORT_AUDIT_FAILED", message: "Unable to complete export audit logging. Please try again." } }`, `NO_STORE_HEADERS`) containing zero raw SQL errors, stack traces, tenant IDs, or report data.
  5. Only after audit logging succeeds, stream the binary file with `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff` (zero public Storage objects).
- **CSV (`csv-builder.ts`)**: UTF-8 BOM `\uFEFF`, RFC 4180 escaping, leading `=`, `+`, `-`, `@`, `\t`, `\r` neutralized with `'`, exact `exactAmount` decimal formatting, org timezone timestamps, and summary footer matching UI totals 1:1.
- **PDF (`pdf-summary-builder.ts`)**: Uses `pdf-builder.ts` WinAnsi sanitization/escaping primitives for deterministic multi-page A4 executive/report summaries, omitting Accounting Net Profit and restricted metrics.

### 7.4 Performance & Indexing
- `4` new B-tree indexes (`sale_returns`, `payments`, `refunds`, `customers`) pair with verified existing `invoices`, `invoice_payments`, `expenses`, `sales`, `stock_movements`, and `inventory` indexes so every report executes as tenant-leading PostgreSQL aggregations with `LIMIT`/`OFFSET` pagination and `COUNT(*) OVER()` total counts.

---

## 8. Error Handling & Observability
- Known SQLSTATE codes (`08001`, `42501`, `P0001`, `P0002`, `P0009`, `P0071`, `P0090`) and export audit failures (`EXPORT_AUDIT_FAILED` `500`) map deterministically in `src/lib/analytics/error-codes.ts` / `export-route-handler.ts` to safe user messages without leaking internal SQL traces, cross-tenant IDs, tenant identifiers, or sensitive report payloads.
- Partial widget resilience: `get_dashboard_overview` returns all authorized sections in one RPC; if an unexpected client query refresh fails on a widget/tab, isolated inline error banners expose a `Retry` action without crashing peer cards (`Edge Cases: Partial Widget Failure`).
- Every delivered CSV/PDF export creates a durable `'report.exported'` entry in `organization_audit_events` prior to streaming bytes (`SEC-006`), failing closed if auditing cannot complete.

---

## 9. Testing Strategy *(Implemented Later in `/speckit-implement`)*

1. **Unit Tests (`tests/unit/analytics/`)**:
   - `validations.test.ts`: strict calendar dates, `toDate < fromDate`, `731`-day span cap, `daily` `366`-bucket cap, sort/enum allowlists.
   - `csv-builder.test.ts`: `\uFEFF` BOM byte check, neutralization of `=cmd|`, `+1`, `-2`, `@SUM`, `\t=`, `\r+`, RFC 4180 quotes/newlines, `JPY`/`KWD`/`CLF`/`USD` decimals.
   - `pdf-summary-builder.test.ts`: valid PDF 1.4 header/EOF, `escapePdfLiteral`, WinAnsi `INR`/`EUR`/`GBP`, zero Accounting Net Profit text.
   - `formatters-and-mapper.test.ts`: `validateAndScaleBigInt` parity, `pctChange = null` → `"—"`, `SEC-005` defensive stripping of unauthorized fields.
2. **Integration, SQL/RPC & Security Tests (`tests/integration/analytics/`)**:
   - **Financial & Timezone Precision**: Negative UTC & DST spring-forward/fall-back boundaries; `JPY`/`KWD`/`USD`; voided sales netting in `FM-07` & isolation in `FM-05`; returns proportional `ret_ex_tax`; uncosted `FM-15` cross-period returns (`uncostedReturnsCount`, `uncostedSalesCount`, zero-cost fallback prohibition, `costed + uncosted = FM-04`); Feature 006 parity assertion against `get_invoices_expenses_summary`; `1,001+`-row dataset parity proving zero `1,000`-row PostgREST truncation; performance sanity under load (`< 250 ms`).
   - **RBAC, Multi-Tenant Isolation & Export Audit Failure**: Cross-tenant `404`/`FORBIDDEN`; unknown key fails closed for `owner`; Cashier receives `null` on all financial/cost/valuation/invoice/expense sections in `get_dashboard_overview` and `403` on `/reports` & `/reports/export`; Manager receives `403` on `financial_summaries:read` & `FM-11`/`FR-017` breakdowns (even holding `invoice_payments:read`), and `403` on exports; single-cost-permission holder (`products:read_cost` without `inventory:read_valuation` or vice versa, or lacking `inventory:read` on valuation, or lacking `sales:read` on profitability) fails closed; successful CSV/PDF exports write `'report.exported'`; **induced `log_report_export` RPC failure aborts fail-closed with HTTP `500` JSON (`EXPORT_AUDIT_FAILED`), zero binary bytes returned, zero leaked SQL/tenant IDs/report data, and zero false audit rows**.
3. **E2E Playwright Tests (`tests/e2e/analytics/`)**:
   - Owner dashboard period switching + comparison deltas + `As of Today` stability; Manager partial dashboard + reports tabs; Cashier least-privilege dashboard + zero financial props inspection; CSV & PDF export downloads + `report.exported` verification; **fail-closed export audit-failure regression verifying aborted export yields safe UI error + zero file download**; cross-tenant/Manager `403`/`404`/unauthenticated `401` export route checks; accessible chart table toggles + dark/light visibility.
4. **Feature 004–006 Regression Verification**: Existing Vitest + Playwright suites (`tests/unit/pages/financial-summary-pages.test.tsx`, `tests/integration/expenses/*`, `tests/e2e/invoices-expenses/phase8-us6-summary-nav.e2e.ts`, inventory valuation & sales tests) must pass unmodified.

---

## 10. Dependency-Ordered Implementation Sequencing *(No Tasks Created Here)*

1. **Database & RBAC Foundation**: Migration (`4` permissions, `role_permissions`, `4` read indexes, `9` `SECURITY DEFINER` RPCs) + update `src/types/auth.ts`, `src/lib/auth/permissions.ts`, `src/types/database.ts`.
2. **Core Validation, Error Mapping, Service & Export Builders**: `src/types/analytics.ts`, `src/lib/validations/analytics.ts`, `src/lib/analytics/*` (`error-codes`, `formatters`, `queries`, `csv-builder`, `pdf-summary-builder`, `export-route-handler`), `src/middleware.ts` export route exemption, `src/actions/analytics-actions.ts`, export Route Handlers (`csv/route.ts`, `pdf/route.ts`).
3. **Frontend Infrastructure & Dashboard Overview (P1 — US1)**: Install `recharts` + `@tanstack/react-query`, wire `TenantLayout`/`TenantHeader`/`TenantNav` (`reports:read`), `AnalyticsQueryProvider`, upgrade `/[slug]/dashboard/page.tsx` and dashboard components.
4. **Multi-Domain Reports Workspace (P1/P2 — US2–US6)**: `/[slug]/reports/page.tsx`, `ReportsWorkspace`, 6 domain report tabs with accessible Recharts charts, paginated tables, and CSV/PDF export triggers.
5. **Comprehensive Verification & Regression Pass**: Execute Unit, Integration/Security, E2E Playwright, `typecheck`, `lint`, and Feature 004–006 regression checks.

---

## 11. Risks, Mitigations & Explicit Non-Goals

| Risk | Mitigation |
|---|---|
| React 19 peer dependency warning/conflict with `recharts` | Pin/verify React 19-compatible Recharts release during Step 3 install; wrap chart canvas with error boundary and HTML table fallback (`NFR-006`). |
| `getInventoryOverviewAction` (F004) uses JS float math + 1000-row PostgREST | Feature 007 computes `FM-17` inside PostgreSQL RPCs (`get_dashboard_overview`, `get_inventory_analytics_report`) enforcing `inventory:read` + `inventory:read_valuation` + `products:read_cost`, preserving F004 intact. |
| Large CSV export exceeding serverless timeout or memory | Hard SQL count pre-check caps at `10,000` rows (`P0090`); concise column sets keep serialized payloads `< 5 MB`. |
| Middleware redirecting unauthenticated export fetches to HTML `/sign-in` | Update `src/middleware.ts` binary route regex to match `/[slug]/reports/export/(csv|pdf)`. |

**Explicit Non-Goals (Out of Scope per `spec.md §9`)**: AI assistant/insights (Feature 008); Flutter mobile UI & `/api/v1` REST routes (Features 009–010); Accounting Net Profit / GL / Balance Sheet / tax filing (`C2`); POS/invoice/expense/inventory mutation workflows; multi-currency FX; ML forecasting.

---

## 12. Quality Gates Verification & Specification Traceability

### 12.1 Seven Planning Quality Gates

| Gate | Review Result | Evidence |
|---|---|---|
| **Gate 1 — Spec Traceability** | **PASS** | `FR-001`–`FR-036`, `NFR-001`–`NFR-008`, `SEC-001`–`SEC-010`, `FM-01`–`FM-19`, `SC-001`–`SC-005`, and `AC-001`–`AC-013` mapped below. |
| **Gate 2 — Architecture Compatibility** | **PASS** | Reuses `resolveTenantContext`, `hasPermission`, Feature 006 date/currency/PDF primitives, `AppRouter` SSR + `ActionResult<T>`, and `supabase` RPC conventions (`OWNER TO postgres`, `'FM9999999990.0000'`). |
| **Gate 3 — Security Review** | **PASS** | Dual cost-gate preserved + `sales:read` on profitability + `inventory:read` on valuation; `financial_summaries:read` never substituted by `invoice_payments:read`; Cashier limited to `dashboard:read` + F002–005 operational reads; SQL `null` omission (`SEC-005`); middleware `401` export guard; fail-closed `log_report_export` audit RPC (`500 EXPORT_AUDIT_FAILED`, zero bytes on audit failure, `SEC-006`). |
| **Gate 4 — Financial Correctness** | **PASS** | Tax-inclusive (`FM-01`–`FM-03`) separated from ex-tax accrual (`FM-04`, `FM-09`, `FM-10`) and cash (`FM-07`, `FM-11`, `FM-12`); unpaid invoices excluded from cash; corrected/voided expenses excluded; `FM-15` strictly `unit_cost IS NOT NULL` + `uncostedReturnsCount`; PostgreSQL `NUMERIC` authoritative. |
| **Gate 5 — Performance & Scalability** | **PASS** | Single-flight overview RPC; PostgreSQL aggregation (no PostgREST 1,000-row cap); `4` targeted B-tree indexes; `731`-day/`366`-bucket/`10,000`-row export bounds; zero MVs. |
| **Gate 6 — Implementation Sequencing** | **PASS** | 5 strictly ordered layers (DB/RBAC → Services/Actions/Routes → Dashboard → Reports → Verification) with zero circular dependencies. |
| **Gate 7 — Independent Consistency Review** | **PASS** | Caught and solved middleware HTML redirect on exports, `audit_events_insert_deny` blocking direct client audit inserts, fail-closed `log_report_export` audit enforcement (`500 EXPORT_AUDIT_FAILED`, zero bytes on audit failure), `get_invoices_expenses_summary` missing ex-tax/method fields, `getInventoryOverviewAction` missing `unvaluedProductsCount`, and `FR-003` + `FM-15` `sales:read` alignment. |

### 12.2 Full Requirement Traceability Matrix

| Requirement Range | Planned Architectural Implementation | Verification Target |
|---|---|---|
| `FR-001`–`FR-008` | `get_dashboard_overview` RPC + `/[slug]/dashboard/page.tsx` + `BusinessOverviewDashboard` (presets, period KPIs, `As of Today` cards, deltas, trend chart, alert/recent link panels) | `AC-001`, `SC-001`–`SC-004` |
| `FR-009`–`FR-013` | `get_sales_analytics_report` + `SalesReportTab` (`FM-01`–`FM-08`, zero-filled `generate_series`, `payments:read` tenders, `refunds:read` refunds, archived categories) | `AC-002`, `AC-008` |
| `FR-014`–`FR-017` | `get_revenue_receivables_report` + `RevenueReceivablesTab` (`FM-04`, `FM-07`, `FM-09`–`FM-13`, `payment_method` breakdown, `1–30/31–60/61–90/90+` aging, F006 parity) | `AC-003`, `SC-005` |
| `FR-018`–`FR-020` | `get_expense_analytics_report` + `ExpensesReportTab` (`FM-14` active-only, net/tax/total, archived categories, F006 `/invoices` & `/expenses` preserved) | `AC-004`, `SC-005` |
| `FR-021`–`FR-024` | `get_inventory_analytics_report` + `InventoryReportTab` (`FM-17`, `FM-18`, `inventory:read` + dual cost gate on valuation, strictly read-only) | `AC-006` |
| `FR-025`–`FR-027` | `get_customer_analytics_report` + `CustomersReportTab` (`FM-19`, active vs. archived, walk-in isolation, conditional `financial_summaries:read` invoice col) | `AC-007` |
| `FR-028`–`FR-029` | `get_pos_profitability_report` + `ProfitabilityReportTab` (`FM-15`, `uncostedSalesCount`, `uncostedReturnsCount`, `uncostedRevenue`, no `FM-16` Net Profit, separate Expenses) | `AC-005` |
| `FR-030`–`FR-036` | `TenantNav` (`reports:read`), paginated reports, `/export/csv` (`csv-builder`), `/export/pdf` (`pdf-summary-builder`), `log_report_export`, `resolveTenantContext`, scope lock | `AC-009`, `AC-010`, `AC-013`, `SC-003` |
| `NFR-001`–`NFR-008` | Single SQL snapshots `< 250ms`/`300ms`, `4` indexes, no 1000-row cap, `NUMERIC` + `BigInt` formatters, `["f007", orgId, ...]` cache keys, WCAG tables & states, `src/lib/analytics/` separation, strict TS + Zod | `AC-008`, `AC-011`, `AC-012`, `AC-013`, `SC-001`–`SC-004` |
| `SEC-001`–`SEC-010` | `resolveTenantContext`, `SECURITY DEFINER` + `FORCE RLS`, unknown keys `false`, dual cost + `inventory:read` / `sales:read`, SQL `null` omission, `log_report_export`, static `CASE` sort, JSX/PDF/CSV sanitization, read-only SQL, zero `service_role` | `AC-005`, `AC-006`, `AC-009`, `AC-010`, `AC-012`, `SC-003` |

---

## 13. Open Questions / Blockers
**None.** All business decisions (`C1: A`, `C2: A`, `C3: A`) are approved, all repository schemas/RPCs/permissions are verified, and zero unresolved ambiguities remain. Feature 007 is ready for `/speckit-tasks`.
