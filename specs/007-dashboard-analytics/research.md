# Technical Research: Feature 007 — Dashboard & Analytics

**Branch**: `007-dashboard-analytics` | **Date**: 2026-12-19 | **Spec**: [spec.md](./spec.md)

Every architectural decision below is grounded in direct inspection of the BizFlow AI repository (Features 001–006 migrations, TypeScript permissions, server actions, PDF/currency infrastructure, and middleware).

---

## 1. Aggregation Tier, Numeric Serialization & PostgREST Bounds

- **Decision**: Execute all KPI, time-series bucket, top-N, profitability, and inventory valuation aggregations inside read-only PostgreSQL `SECURITY DEFINER` RPCs using native `NUMERIC` arithmetic rounded via `public.get_currency_exponent(organizations.currency)`, serialized as canonical `'FM9999999990.0000'` strings in JSONB responses.
- **Repository Evidence**:
  - `public.get_currency_exponent` ([supabase/migrations/20261106000010_products_categories_schema.sql](../../supabase/migrations/20261106000010_products_categories_schema.sql#L172-L205)) supports `0`, `2`, `3`, and `4`-decimal ISO 4217 currencies (`JPY`/`KWD`/`CLF`/`USD`).
  - Feature 005 `get_sale_detail` ([supabase/migrations/20261117000021_customers_sales_schema.sql](../../supabase/migrations/20261117000021_customers_sales_schema.sql#L1007-L1085)) and Feature 006 `get_invoices_expenses_summary` ([supabase/migrations/20261128000026_invoices_expenses_schema.sql](../../supabase/migrations/20261128000026_invoices_expenses_schema.sql#L3746-L3798)) serialize all `NUMERIC(14,4)` totals via `to_char(..., 'FM9999999990.0000')`, decoded server-side with `normalizeExactDecimalInput`, `validateAndScaleBigInt`, and `formatExactCurrency` in [src/lib/invoices/print-formatters.ts](../../src/lib/invoices/print-formatters.ts#L72-L172).
  - By contrast, Feature 004 `getInventoryOverviewAction` ([src/actions/inventory-actions.ts](../../src/actions/inventory-actions.ts#L155-L218)) and `getInventoryValuationSummaryAction` ([src/actions/inventory-actions.ts](../../src/actions/inventory-actions.ts#L1278-L1407)) use `.from("inventory").select(...)` over PostgREST (subject to default `1,000`-row caps and Node.js `parseFloat` loops), and `getInventoryOverviewAction` omits `unvaluedProductsCount` while coercing missing `product_costs` to `0` (`costPrice = 0`).
- **Rationale**: Database-tier `NUMERIC` aggregation eliminates PostgREST 1,000-row truncation at `50,000` sales / `10,000` products (`NFR-003`), removes IEEE-754 float drift (`NFR-004`), and evaluates within a single PostgreSQL snapshot (`< 250 ms` target). Feature 004 actions remain untouched (`SC-005`).
- **Alternatives Considered**: Fetching paginated PostgREST rows in Next.js server actions and reducing in TypeScript. *Rejected*: Fails `NFR-001` latency (`50` round-trips at `50,000` sales), risks snapshot skew between pages, and violates `NFR-003`.

---

## 2. Feature 006 Summary Reuse vs. Ex-Tax / Breakdown Extensions

- **Decision**: Preserve `public.get_invoices_expenses_summary`, `getInvoicesExpensesSummaryAction` ([src/actions/financial-summary-actions.ts](../../src/actions/financial-summary-actions.ts)), and `FinancialSummaryDashboard` ([src/components/financials/financial-summary-dashboard.tsx](../../src/components/financials/financial-summary-dashboard.tsx)) unmodified for `/[slug]/invoices` and `/[slug]/expenses`. Reuse all Feature 006 calendar/currency/formatting modules directly (`src/lib/expenses/summary-helpers.ts`, `src/lib/invoices/financial-calc.ts`, `src/lib/invoices/print-formatters.ts`, `src/lib/invoices/pdf-builder.ts`, `src/lib/invoices/pdf-route-handler.ts` headers/parsing patterns), and mirror the exact Feature 006 SQL filter & `v_org_today` timezone predicates inside Feature 007 RPCs with the additional fields required by Feature 007.
- **Repository Evidence**:
  - `get_invoices_expenses_summary` ([20261128000026_invoices_expenses_schema.sql](../../supabase/migrations/20261128000026_invoices_expenses_schema.sql#L3683-L3801)) projects tax-inclusive `issued_total = SUM(total_amount)`, total `collected_payments_total`, open/overdue receivables, and `active_total`/`paid_total`/`unpaid_total` expenses, but omits:
    1. Ex-tax invoiced revenue (`SUM(total_amount - tax_amount)` for `FM-09` & `FM-10`),
    2. `invoice_payments` grouped by `payment_method` (`FM-11` / `FR-017`),
    3. Overdue receivables aging buckets (`1–30`, `31–60`, `61–90`, `90+`, `FR-017`),
    4. Expense `net_amount` vs `tax_amount` subtotals and time-series buckets (`FM-14` / `FR-019`), and
    5. Previous-period comparison values (`FR-005`).
- **Alternatives Considered**: Mutating `get_invoices_expenses_summary` signature or return payload to compute POS + Invoice + Expense combined data. *Rejected*: Risks breaking Feature 006 unit/integration/E2E contracts and mixes Feature 006 operational invoice/expense ownership with Feature 007 analytics. Feature 007 integration tests will assert exact 1:1 numerical parity with `get_invoices_expenses_summary` for all overlapping metrics (`FM-11`, `FM-13`, `FM-14`, gross `issuedTotal`).

---

## 3. Column-Level Cost Security & Profitability (`FM-15`) Isolation

- **Decision**: Compute POS COGS, costed POS Net Revenue (ex-tax), POS Gross Profit, and uncosted coverage (`uncostedSalesCount`, `uncostedReturnsCount`, `uncostedRevenueAmount`) exclusively inside `SECURITY DEFINER` PostgreSQL RPCs (`get_dashboard_overview` and `get_pos_profitability_report`) after verifying ALL FIVE permissions: `analytics:profitability`, `inventory:read_valuation`, `products:read_cost`, `sales:read`, and surface entry (`dashboard:read` or `reports:read`). Similarly, inventory valuation (`FM-17`) enforces **`inventory:read` AND `inventory:read_valuation` AND `products:read_cost`** uniformly across dashboard cards, reports, actions, and RPCs.
- **Repository Evidence**:
  - [supabase/migrations/20261117000021_customers_sales_schema.sql](../../supabase/migrations/20261117000021_customers_sales_schema.sql) revokes direct column `SELECT` on `sale_items.unit_cost` from `authenticated`, projecting `unit_cost` only inside `SECURITY DEFINER` `get_sale_detail` when `inventory:read_valuation AND products:read_cost` pass (lines 983–984, 1009).
  - [supabase/migrations/20261218000033_optimize_products_inventory_rls.sql](../../supabase/migrations/20261218000033_optimize_products_inventory_rls.sql#L70-L80) requires `inventory:read` for `public.inventory` and `products:read_cost` for `public.product_costs`.
  - [src/lib/auth/permissions.ts](../../src/lib/auth/permissions.ts#L191-L221) enforces 4-rule `hasPermission`, returning `false` for unknown keys even for `owner`.
- **Alternatives Considered**: Querying `sale_items` via PostgREST or defaulting `unit_cost IS NULL` to `0`. *Rejected*: PostgREST blocks `sale_items.unit_cost` via column-level grant, and treating missing costs as `0` violates `C2` Option A and Constitution Principle II.

---

## 4. Permission Boundary Preservation (Cashier & Manager)

- **Decision**: Append exactly 4 new keys (`dashboard:read`, `reports:read`, `analytics:profitability`, `reports:export`) to `SYSTEM_PERMISSIONS`, `PermissionKey`, `public.permissions`, and `public.role_permissions`, leaving all 49 existing permissions unchanged. Explicitly distinguish new F007 grants from retained F002–006 domain permissions:
  - Cashier receives **only** `dashboard:read` among new F007 permissions and retains Cashier's exact F002–005 domain permissions (`products:read`, `categories:read`, `inventory:read`, `customers:read`, `customers:create`, `customers:update`, `sales:read`, `sales:create`, `returns:read`, `payments:read`). Every dashboard widget independently checks its domain/financial permission server-side (`get_dashboard_overview` omits unauthorized sections as JSON `null` in PostgreSQL before RSC serialization).
  - Manager receives `dashboard:read`, `reports:read`, and `analytics:profitability`, while remaining strictly denied `financial_summaries:read` and `reports:export`. Crucially, Manager's retained `invoice_payments:read` ([20261128000026](../../supabase/migrations/20261128000026_invoices_expenses_schema.sql#L560), [src/actions/invoice-actions.ts](../../src/actions/invoice-actions.ts#L473)) remains scoped solely to per-invoice detail inspection and is **never** accepted as a substitute for `financial_summaries:read` on `FM-11` / `FR-017` period payment-method breakdowns.

---

## 5. Exports, Audit Logging & Middleware Route Handling

- **Decision**:
  - **CSV Exports**: Implement a zero-dependency pure TypeScript serializer (`src/lib/analytics/csv-builder.ts`) enforcing RFC 4180 quoting, UTF-8 BOM (`\uFEFF`), and leading-character formula neutralization (`'`), stripping or quoting control whitespace cleanly and formatting numbers/dates cleanly in `org.currency` and `org.timezone`. Cap synchronous exports at `10,000` rows (`FR-033`, `P0090` / `422`).
  - **PDF Summary Reports**: Build `src/lib/analytics/pdf-summary-builder.ts` composing the proven Feature 006 WinAnsi PDF 1.4 primitives (`escapePdfLiteral`, `sanitizePdfInput`, exact scaled decimal strings, multi-page A4 geometry) from [src/lib/invoices/pdf-builder.ts](../../src/lib/invoices/pdf-builder.ts).
  - **Route Handlers & Middleware**: Expose authenticated `GET /[slug]/reports/export/csv` and `GET /[slug]/reports/export/pdf` handlers (`runtime = "nodejs"`, `dynamic = "force-dynamic"`, `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`). Update [src/middleware.ts](../../src/middleware.ts#L59) alongside `isPdfExportRoute` so `/[slug]/reports/export/(csv|pdf)` returns fail-closed `401` JSON rather than HTML `307` redirects to `/sign-in`.
  - **Audit Logging**: Direct `INSERT` into `public.organization_audit_events` is blocked for `authenticated` by `audit_events_insert_deny` ([20261031000004_rls_policies.sql](../../supabase/migrations/20261031000004_rls_policies.sql#L115-L118)), and `service_role` is prohibited (`SEC-010`). Therefore, introduce `SECURITY DEFINER` RPC `public.log_report_export` verifying `reports:export` + target report permissions and inserting `event_type = 'report.exported'`. Exports execute fail-closed auditing: after payload generation and before streaming binary HTTP `200` output, `log_report_export` must return its created audit UUID; if the audit RPC fails, the route discards the generated bytes and returns a sanitized `500` JSON error (`EXPORT_AUDIT_FAILED`) with zero leaked SQL, tenant IDs, or report data.
- **Alternatives Considered**: Client-side Blob CSV generation or headless Chrome (`puppeteer`) PDF rendering. *Rejected*: Client-side CSV cannot reliably enforce server `reports:export` + `report.exported` audit logging (`SEC-006`) or consistent server snapshots; Puppeteer violates Vercel serverless size/latency constraints (`NFR-002`).

---

## 6. Charting, Query State & Caching Without Cross-Tenant Leakage

- **Decision**:
  - Install `recharts` and `@tanstack/react-query` during Feature 007 implementation ([spec.md §13 #4](./spec.md#L694); currently absent from [package.json](../../package.json)).
  - Use Next.js App Router Server Components for initial SSR data fetch (`resolveTenantContext(slug)` + server action/RPC) and pass serialized initial data into client dashboard/report shells managed by TanStack Query.
  - Anchor every TanStack Query key with `[ "f007", organizationId, role, permissionFingerprint, surfaceKey, fromDate, toDate, normalizedParams ]` (`NFR-005`), disable shared Next.js Data Cache (`dynamic = "force-dynamic"` / zero `unstable_cache` across tenants), configure `OrganizationSwitcher` and sign-out paths to purge `['f007']` cache on tenant change, and pair every Recharts chart with a toggleable/screen-reader-accessible semantic HTML `<table>` fallback (`NFR-006`).
- **Alternatives Considered**: Global React context cache or `unstable_cache` without permission keys. *Rejected*: Risks cross-tenant or cross-role (`manager` vs `owner`, `cashier` vs `manager`) metric leakage.

---

## 7. Read Indexing Strategy Without Materialized Views

- **Decision**: Add 4 targeted composite B-tree read indexes (`CREATE INDEX IF NOT EXISTS`) on verified unindexed timestamp/status predicates:
  1. `public.sale_returns (organization_id, created_at DESC)` — currently only `(organization_id, sale_id)` exists (`20261117000021` L202–203); avoids full `sale_returns` scan per period.
  2. `public.payments (organization_id, created_at DESC)` — currently only `(sale_id)` exists (`20261117000021` L177–178); accelerates period tender mix (`FM-07`).
  3. `public.refunds (organization_id, status, updated_at DESC)` — `idx_refunds_status` covers `(organization_id, status)` only; adding `updated_at DESC` supports settled-date period range + pending count (`FM-07`/`FM-08`).
  4. `public.customers (organization_id, created_at DESC)` — currently indexed by `(organization_id, status)` and `name` only (`20261117000021` L37–41); accelerates `new_customers` period counts (`FM-19`).
- **Alternatives Considered**: Materialized views refreshed by cron/triggers. *Rejected*: Unjustified at target SME scale (`<= 50k` sales / `<= 10k` products), creates stale read lag on real-time POS checkout, and violates `spec.md §8` simplicity rule.
