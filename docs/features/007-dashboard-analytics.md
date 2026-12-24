# Feature 007: Dashboard & Analytics — Technical Reference

**Feature Branch:** `007-dashboard-analytics` (`HEAD: b52a1423ef23b3ed49a11980210a3a554f2c677e`)  
**Status:** Implemented & Verified (`51/51` tasks in [specs/007-dashboard-analytics/tasks.md](../../specs/007-dashboard-analytics/tasks.md); remote DB synced `43/43`; branch pending merge/web deploy verification)  
**Governing Documents:**
- [BizFlow AI Constitution v1.1.0](../../.specify/memory/constitution.md)
- [Feature 007 Specification](../../specs/007-dashboard-analytics/spec.md)
- [Feature 007 Plan](../../specs/007-dashboard-analytics/plan.md)
- [Feature 007 Implementation Report](../../specs/007-dashboard-analytics/implementation-report.md)

---

## 1. Approved Product & Financial Rules (`C1`–`C3`)

- **`C1` — Ex-Tax Revenue vs. Cash Collected**:
  - `POS Net Revenue (Ex-Tax)` + `Invoiced Revenue (Ex-Tax, issued/partially_paid/paid)` = `Combined Revenue (Ex-Tax)`.
  - `POS Gross Sales` and `POS Net Sales` remain separately labeled as tax-inclusive KPIs.
  - `Total Cash Collected` = `POS Net Collections + Recorded Invoice Payments Collected` (unpaid issued invoices are never counted as cash collected).
- **`C2` — Costed POS Profitability Only**:
  - `POS Gross Profit` = `POS Net Revenue (Ex-Tax, costed) − POS COGS`, strictly over `sale_items` where `unit_cost IS NOT NULL`.
  - Missing `unit_cost` (`NULL`) is never treated as `0`; dashboards and reports explicitly disclose `uncostedSalesCount`, `uncostedReturnsCount`, and `uncostedRevenue`.
  - `Active Operating Expenses` are disclosed separately; Accounting Net Profit is intentionally excluded.
- **`C3` — RBAC, Exports & API Boundary**:
  - Registers `4` permissions (`53` catalog total): `dashboard:read` (all 4 roles, cards independently permission-gated), `reports:read` (Owner/Admin/Manager), `analytics:profitability` (Owner/Admin/Manager + `inventory:read_valuation` + `products:read_cost` + `sales:read`), and `reports:export` (Owner/Admin only).
  - Preserves `financial_summaries:read` as Owner/Admin only (Managers see individual `overdueInvoicesAlerts` via `invoices:read`, zero org-wide receivable aggregates or aging totals; Cashiers see only operational non-cost stock/customer counts and per-sale `recentSales` totals via `sales:read`).
  - `/api/v1` REST endpoints remain deferred to mobile Features `009`–`010`.

---

## 2. Implemented Architecture & Components

- **Routes**:
  - `/[slug]/dashboard`: Upgraded Business Overview Dashboard (`BusinessOverviewDashboard`, `DashboardKpiGrid`, `DashboardTrendChart`, `DashboardOperationalPanels`), preventing stale previous-period fallback on failed preset/custom range fetches (`dashboard-period-loading` & `dashboard-period-error-state`).
  - `/[slug]/reports`: 6-tab Reports Workspace (`ReportsWorkspace`, `SalesReportTab`, `RevenueReceivablesTab`, `ExpensesReportTab`, `ProfitabilityReportTab`, `InventoryReportTab`, `CustomersReportTab`) with Recharts + accessible HTML `<table>` toggles.
  - `/[slug]/reports/export/csv` & `/[slug]/reports/export/pdf`: Node.js binary routes exempted from HTML login redirects in `src/middleware.ts`.
- **Client Cache & Invalidation**: `AnalyticsQueryProvider` (`["f007", orgId, role, permFingerprint, ...]`) clears caches on org switch, role/permission change, and `SIGNED_OUT`; domain server actions trigger `revalidatePath()`, while client mutations trigger `useInvalidateAnalyticsQueries()`.
- **Fail-Closed Export Security**: [`handleReportExportGet()`](../../src/lib/analytics/export-route-handler.ts) enforces `reports:export` + target report permissions, enforces the `10,000`-row guard (`P0090`), generates UTF-8 BOM formula-neutralized CSV (`csv-builder.ts`) or WinAnsi PDF (`pdf-summary-builder.ts`), and calls `public.log_report_export()` before returning bytes—failing closed (`500 EXPORT_AUDIT_FAILED`, zero bytes, sanitized JSON) if audit logging fails.
- **Database Migrations (`38`–`43`)**:
  - `38`: 4 permissions, initial indexes, and 9 `SECURITY DEFINER` RPCs (`OWNER TO postgres`, pinned `search_path`).
  - `39`–`42`: `width_bucket` time-series bucketing, zero-return fast paths, covering indexes, 4-way parallel card-group decomposition (`get_dashboard_{pos_sales,pos_prof,financial,operations}_card_group`), and tuned per-RPC `max_parallel_workers_per_gather`.
  - `43`: Drops redundant `idx_payments_org_created` while preserving `idx_payments_org_created_cover`.

---

## 3. Verification & Scale Benchmark Summary

- **Scale Benchmark (`2026-12-20`, `50k` sales, `20k` invoices, `20k` expenses, `10k` products, `N=30`)**: All 7 analytics query targets satisfied NFR HTTP p95 thresholds (`Dashboard` `198.0 ms < 250 ms`; Reports `52.2–282.8 ms < 300 ms`; `10k` CSV `499.3 ms < 5,000 ms`; PDF summary `16.8 ms < 5,000 ms`). *(See [implementation-report.md](../../specs/007-dashboard-analytics/implementation-report.md) for dataset & environment bounds.)*
- **Automated Verification (`2026-12-20`, post-remediation `b52a142`)**: Complete Vitest suite `203/203` files (`2,222/2,222` tests) passed; Feature 007 E2E `2/2` passed; `typecheck`, `lint`, and `build` passed. (`2026-12-24` offline re-check: `typecheck`, `lint`, and `131/131` unit files / `1,443/1,443` unit tests passed while local Docker Supabase was offline.)
