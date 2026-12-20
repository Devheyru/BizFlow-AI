# Tasks: Feature 007 — Dashboard & Analytics

**Input**: Design documents from `specs/007-dashboard-analytics/`  
**Prerequisites**: [plan.md](./plan.md), [spec.md](./spec.md), [research.md](./research.md), [data-model.md](./data-model.md), [contracts/database-rpcs.md](./contracts/database-rpcs.md), [contracts/server-actions.md](./contracts/server-actions.md), [quickstart.md](./quickstart.md)  
**Approved Decisions Locked**: `C1: A` (Ex-tax Accrual Revenue vs. Cash Collected), `C2: A` (Costed POS Gross Profit only; explicit `uncostedSalesCount` / `uncostedReturnsCount` / `uncostedRevenue`; no Accounting Net Profit), `C3: A` (`dashboard:read`, `reports:read`, `analytics:profitability`, `reports:export`; UTF-8 BOM formula-safe CSV + WinAnsi PDF; preserve `financial_summaries:read` Owner/Admin boundary; `/api/v1` deferred).  
**Tests**: Automated unit, integration (PostgreSQL `NUMERIC` precision, timezone/DST boundaries, RBAC/cost isolation, Feature 006 summary parity, fail-closed export auditing), Playwright E2E, and Feature 004–006 non-regression suites are included per `spec.md` §11–12 and `plan.md` §9.

## Format: `[ID] [P?] [Story?] Description`

- **[P]**: Can run in parallel (targets distinct files with no unmet incomplete dependencies)
- **[US1]–[US6]**: Maps User Story tasks strictly to `spec.md` §6
- **Exact file paths**: Specified in every task description

### Same-File Sequential Execution Rules

Tasks modifying the same file MUST execute sequentially without concurrent edits:
1. `supabase/migrations/20261219000038_dashboard_analytics_schema.sql`: `T002` → `T003` → `T004` → `T005` → `T006` → `T007` (before `T008`).
2. `src/actions/analytics-actions.ts`: `T017` (`US1`) → `T024` (`US2`) → `T028` (`US3`) → `T033` (`US4`) → `T037` (`US5`).
3. `src/components/reports/reports-workspace.tsx` & `src/app/[slug]/reports/page.tsx`: `T026` (`US2`) → `T031` (`US3`) → `T035` (`US4`) → `T040` (`US5`) → `T046` (`US6`).
4. Cross-phase verification barriers: `T016` waits for `T009`, `T011`–`T015`; `T048` waits for `T022`, `T023`, `T027`, `T032`, `T036`, `T041`, `T046`, `T047`; `T049` waits for `T048`; `T050` waits for `T008`, `T049`; `T051` waits for `T049`, `T050`.

---

## Phase 1: Setup (Shared Dependencies & Migration Initialization)

**Purpose**: Install required charting/query packages and initialize the Feature 007 SQL migration with RBAC permissions and targeted read indexes (zero new transactional tables).

- [x] T001 Install `recharts` and `@tanstack/react-query` verifying React 19 peer compatibility in `package.json` and `package-lock.json` — Covers: `FR-006`, `NFR-005`, `NFR-006`
- [x] T002 Create migration `supabase/migrations/20261219000038_dashboard_analytics_schema.sql` adding transaction wrapper, inserting the 4 permission keys (`dashboard:read`, `reports:read`, `analytics:profitability`, `reports:export`) into `public.permissions` and exact `public.role_permissions` grants (`owner`: all 4; `admin`: all 4; `manager`: `dashboard:read`, `reports:read`, `analytics:profitability`; `cashier`: `dashboard:read` only), while preserving all `49` existing Feature 002–006 permissions/grants unmodified — Covers: `SEC-002`, `SEC-003`, `SEC-004`, `SEC-006`, `FR-030`
- [x] T003 Append the 4 selective B-tree read indexes (`idx_sale_returns_org_created`, `idx_payments_org_created`, `idx_refunds_org_status_updated`, `idx_customers_org_created`) in `supabase/migrations/20261219000038_dashboard_analytics_schema.sql` (sequential after `T002`) — Covers: `NFR-001`, `NFR-002`, `NFR-003`

---

## Phase 2: Foundational (Database RPCs, Permissions, Validations & Core Services)

**Purpose**: Core PostgreSQL read-only RPCs, TypeScript RBAC catalog, exact numeric serialization/validation layer, query isolation provider, chart fallback wrapper, and navigation gating required BEFORE any User Story (`US1`–`US6`) executes.

**⚠️ CRITICAL**: No user story work begins until `T008` passes database verification and `T015`–`T016` complete.

- [x] T004 Implement `public.get_dashboard_overview` (enforcing `auth.uid()`, active org `P0001`, active membership `P0002`, `dashboard:read`, no client tenant/permission trust, unknown permissions failing closed, `v_tz`/`v_org_today`/`v_decimals`, auto-granularity buckets, SQL `NULL` omission unless holding exact sub-section gates: `financial_summaries:read` for combined revenue/cash/receivables/expenses; `reports:read` + `sales:read` for sales KPIs; `analytics:profitability` + `inventory:read_valuation` + `products:read_cost` + `sales:read` for profitability; `inventory:read` for stock counts/low-stock + additionally `inventory:read_valuation` & `products:read_cost` for valuation; `customers:read` for active customers; `reports:read` + `refunds:read` for pending refunds; `invoices:read` for `overdue_invoices_alerts` (projecting top 10 individual overdue invoice rows `id`, `invoice_number`, `customer_name`, `due_date`, `days_overdue`, `status`, `currency`, `total_amount`, `paid_amount`, `outstanding_balance` with zero organization-wide aggregate receivable counts/totals/aging); `sales:read` for `recent_sales` projecting per-sale `totalAmount` only with zero unit costs/profit/aggregate store totals; `reports:read` + `sales:read`/`financial_summaries:read` for permitted trend series, `'FM9999999990.0000'`) and `public.get_sales_analytics_report` (same security preamble + `reports:read` + `sales:read`, `FM-01`–`FM-08`, optional `payments:read` tenders & `refunds:read` refunds, `generate_series` zero-fill, static `CASE` sort) in `supabase/migrations/20261219000038_dashboard_analytics_schema.sql` (sequential after `T003`) — Covers: `FR-002`–`FR-007`, `FR-009`–`FR-013`, `FR-031`, `FR-035`, `FM-01`–`FM-15`, `FM-17`, `FM-19`, `NFR-001`–`NFR-004`, `SEC-001`–`SEC-005`, `SEC-007`, `SEC-009`
- [x] T005 Implement `public.get_revenue_receivables_report` (enforcing `auth.uid()`, active org `P0001`, active membership `P0002`, `reports:read` + `financial_summaries:read`, unknown permissions failing closed, `FM-04`/`FM-07`/`FM-09`–`FM-13`, `FM-11` invoice payment method breakdown never allowing `invoice_payments:read` substitute, `1–30`/`31–60`/`61–90`/`90+` aging) and `public.get_expense_analytics_report` (same security preamble + `reports:read` + `financial_summaries:read`, `FM-14` `lifecycle_status = 'active'`, net/tax/total/paid/unpaid, archived category preservation, zero attachment URLs) in `supabase/migrations/20261219000038_dashboard_analytics_schema.sql` (sequential after `T004`) — Covers: `FR-014`–`FR-020`, `FR-031`, `FR-035`, `FM-04`, `FM-07`, `FM-09`–`FM-14`, `NFR-002`–`NFR-004`, `SEC-001`–`SEC-003`, `SEC-005`, `SEC-007`, `SEC-009`
- [x] T006 Implement `public.get_pos_profitability_report` (enforcing `auth.uid()`, active org `P0001`, active membership `P0002`, `reports:read` + `analytics:profitability` + `inventory:read_valuation` + `products:read_cost` + `sales:read`, optional `separate_operating_expenses_total` strictly gated on `financial_summaries:read`, `FM-15`, `si.unit_cost IS NOT NULL`, `uncosted_sales_count`, `uncosted_returns_count`, `uncosted_revenue`, zero `FM-16` Net Profit), `public.get_inventory_analytics_report` (same security preamble + `reports:read` + `inventory:read`, `FM-17`/`FM-18`, valuation gated by `inventory:read` + `inventory:read_valuation` + `products:read_cost`, `inventory:history` movements), and `public.get_customer_analytics_report` (same security preamble + `reports:read` + `customers:read` + `sales:read`, `FM-19`, active vs. archived, `walk_in_summary`, optional `invoiced_billed_total` column strictly gated on `financial_summaries:read`) in `supabase/migrations/20261219000038_dashboard_analytics_schema.sql` (sequential after `T005`) — Covers: `FR-021`–`FR-029`, `FR-031`, `FR-035`, `FM-14`–`FM-19`, `NFR-002`–`NFR-004`, `SEC-001`–`SEC-005`, `SEC-007`, `SEC-009`
- [x] T007 Implement `public.get_report_export_rows` (enforcing `auth.uid()`, active org `P0001`, active membership `P0002`, `reports:export` + exact underlying report permissions: `sales`→`reports:read + sales:read`, `revenue`/`expenses`→`reports:read + financial_summaries:read`, `inventory`→`reports:read + inventory:read` with valuation columns gated on `inventory:read_valuation + products:read_cost` & movements on `inventory:history`, `customers`→`reports:read + customers:read + sales:read` with billed column gated on `financial_summaries:read`, `profitability`→`reports:read + analytics:profitability + inventory:read_valuation + products:read_cost + sales:read`, `executive_summary`→`reports:read` with SQL `NULL` omission per held domain/`financial_summaries:read`/cost permissions; `<= 10,000` row limit raising `P0090`) and `public.log_report_export` (same security preamble + `reports:export` + identical per-report underlying permissions, inserting `'report.exported'` into `public.organization_audit_events` and returning non-null audit UUID), plus `OWNER TO postgres`, `SECURITY DEFINER`, `SET search_path = pg_catalog, public, pg_temp`, and `REVOKE ALL FROM PUBLIC, anon, service_role; GRANT EXECUTE TO authenticated;` (preserving existing RLS/`FORCE RLS`, zero `service_role` bypass) for all 9 RPCs in `supabase/migrations/20261219000038_dashboard_analytics_schema.sql` (sequential after `T006`) — Covers: `FR-032`–`FR-035`, `NFR-002`–`NFR-004`, `SEC-001`–`SEC-007`, `SEC-009`, `SEC-010`
- [x] T008 Apply and verify `supabase/migrations/20261219000038_dashboard_analytics_schema.sql` via `npx supabase db reset` confirming `53` `public.permissions` rows, `4` new read indexes, and all `9` `SECURITY DEFINER` RPCs per `specs/007-dashboard-analytics/quickstart.md` — Covers: `SEC-002`, `SEC-003`, `SEC-010`, `NFR-001`–`NFR-003`
- [x] T009 [P] Extend `PermissionKey` in `src/types/auth.ts`, `SYSTEM_PERMISSIONS` + `ROLE_PERMISSIONS` in `src/lib/auth/permissions.ts` (`53` keys, preserving Cashier F002–005 domain permissions and `financial_summaries:read` boundaries), and RPC types in `src/types/database.ts` (depends on `T008`) — Covers: `NFR-008`, `SEC-002`–`SEC-004`
- [x] T010 [P] Define strict TypeScript DTOs (`ExactMoneyValue`, `PeriodComparisonMetric`, `BusinessOverviewSummary`, `SalesAnalyticsReport`, `RevenueReceivablesReport`, `ExpenseAnalyticsReport`, `InventoryAnalyticsReport`, `CustomerAnalyticsReport`, `PosProfitabilityReport`, `ExportReportRequest`) in `src/types/analytics.ts` — Covers: `NFR-004`, `NFR-007`, `NFR-008`
- [x] T011 [P] Create Zod runtime validation schemas (`analyticsPeriodPresetSchema`, `analyticsDateRangeSchema` `<= 731d`, `granularitySchema` `<= 366` daily buckets, `reportPaginationSchema` max `100`, allowlisted `sortBy` enums, `exportQuerySchema`) in `src/lib/validations/analytics.ts` — Covers: `FR-002`, `FR-010`, `FR-031`, `FR-033`, `NFR-007`, `NFR-008`, `SEC-007`
- [x] T012 [P] Create SQLSTATE/error mapper (`08001`, `42501`, `P0001`, `P0002`, `P0009`, `P0071`, `P0090`, `EXPORT_AUDIT_FAILED`) in `src/lib/analytics/error-codes.ts` and delta/currency/timezone display formatters (`"—"` when prior `= 0`) in `src/lib/analytics/formatters.ts` — Covers: `FR-005`, `NFR-004`, `NFR-007`, `NFR-008`, `SEC-006`
- [x] T013 [P] Build tenant-, role-, and permission-isolated `AnalyticsQueryProvider` (`["f007", orgId, role, permFingerprint, surfaceKey, fromDate, toDate, filters]` query keys, helper `buildAnalyticsQueryKey`, `invalidateAnalyticsQueries`, safe provider-optional hook `useInvalidateAnalyticsQueries` returning no-op outside provider so Feature 003–006 unit tests remain isolated, automatic `queryClient.clear()` on `orgId`/role/permission-fingerprint change and Supabase `SIGNED_OUT` auth event) in `src/components/providers/analytics-query-provider.tsx` and accessible `AccessibleChartWrapper` (Recharts `ResponsiveContainer` + HTML `<table>` toggle + loading/empty/error states) in `src/components/reports/accessible-chart-wrapper.tsx` (depends on `T001`) — Covers: `FR-006`, `NFR-005`, `NFR-006`, `SEC-005`
- [x] T014 Implement reusable `"server-only"` RPC query module (using user-session SSR client only, zero cross-tenant `unstable_cache` or `service_role` bypass), `'FM9999999990.0000'` exact numeric parser (`normalizeExactDecimalInput` + `validateAndScaleBigInt` + `formatExactCurrency`), and `SEC-005` defensive permission stripper (stripping restricted aggregate KPIs, trend series, valuation/cost fields, and invoice totals while preserving domain-permitted operational data such as per-sale `recentSales.totalAmount` under `sales:read`) in `src/lib/analytics/queries.ts` (depends on `T009`–`T012`) — Covers: `FR-035`, `FR-036`, `NFR-003`, `NFR-004`, `NFR-007`, `NFR-008`, `SEC-001`–`SEC-005`, `SEC-007`, `SEC-010`
- [x] T015 Wire `canViewReports` (`reports:read`) into `src/app/[slug]/layout.tsx`, `src/components/layout/TenantHeader.tsx`, and `src/components/layout/tenant-nav.tsx`, mount `AnalyticsQueryProvider` in `src/app/[slug]/layout.tsx`, purge `["f007"]` TanStack Query cache on organization switch in `src/components/layout/OrganizationSwitcher.tsx` and sign-out in `src/components/layout/TenantHeader.tsx`, add additive server-side `revalidatePath("/[slug]/dashboard")` + `revalidatePath("/[slug]/reports")` on related mutations (`src/actions/sales-actions.ts`, `src/actions/invoice-actions.ts`, `src/actions/expense-actions.ts`, `src/actions/inventory-actions.ts`, `src/actions/customer-actions.ts`, `src/actions/product-actions.ts`, `src/actions/category-actions.ts`), AND invoke client-side TanStack Query invalidation (`useInvalidateAnalyticsQueries` invalidating `["f007", orgId]`) after successful mutation responses across `src/components/pos/checkout-handler.tsx`, `src/components/sales/{return-dialog,void-dialog,refund-actions}.tsx`, `src/components/invoices/{invoice-form,invoice-detail-view,invoice-payment-modal,reverse-payment-dialog,cancel-invoice-dialog}.tsx`, `src/components/expenses/{expense-form-modal,mark-paid-dialog,void-expense-dialog,correct-paid-expense-modal,expense-categories-modal}.tsx`, `src/components/inventory/{restock-modal,adjust-stock-modal,stocktake-modal,stocktake-workflow}.tsx`, `src/components/customers/{customer-form,customer-detail-view}.tsx`, and `src/components/products/{ProductForm,ProductEditForm,ProductLifecycleActions,CategoryManager,CategoryManagerModal}.tsx` (depends on `T009`, `T013`) — Covers: `FR-030`, `NFR-005`
- [x] T016 Write foundational unit tests for Zod range/span/bucket/sort schemas, error mapping, `validateAndScaleBigInt` delta formatting, `SEC-005` defensive permission stripper (`queries.ts`), `53`-permission RBAC rules (including unknown-key `false` for Owner and Cashier boundaries), and tenant/role/permission-fingerprint cache-key isolation + invalidation on org switch, sign-out & client mutation success in `tests/unit/analytics/validations.test.ts` and `tests/unit/analytics/formatters-and-permissions.test.ts` (depends on `T009`, `T011`, `T012`, `T013`, `T014`, `T015`) — Covers: `FR-002`, `FR-005`, `FR-031`, `NFR-004`, `NFR-005`, `NFR-008`, `SEC-003`–`SEC-005`, `SEC-007`, `AC-008`, `AC-009`, `AC-011`, `AC-012`

**Checkpoint**: Database RPCs, permissions catalog, strict DTOs/validations, shared query layer, and navigation wiring are complete; user story slices (`US1`–`US6`) can now proceed cleanly.

---

## Phase 3: User Story 1 — Business Overview Dashboard & Role-Scoped KPIs (Priority: P1) 🎯 MVP

**Goal**: Replace the static Feature 001 placeholder on `/[slug]/dashboard` with a permission-aware, organization-timezone Business Overview Dashboard showing Period KPIs + comparisons, clearly badged `As of Today` balances, trend charts, operational alerts/links, and strict Cashier least-privilege isolation.

**Independent Test**: Seed mixed POS sales (with return + void), issued/paid/overdue invoices, active/voided/corrected expenses, low-stock items, and customers; render `/[slug]/dashboard` as Owner, Manager, and Cashier verifying exact `NUMERIC` KPI parity, `null`/omitted restricted blocks in SSR/network payloads for Manager and Cashier, and working store/POS context.

- [x] T017 [US1] Implement `getDashboardOverviewAction` (`dashboard:read` entry, `resolveTenantContext`, Zod period validation, single-flight `get_dashboard_overview` call) in `src/actions/analytics-actions.ts` (depends on `T014`) — Covers: `FR-001`–`FR-007`, `FR-035`, `NFR-008`, `SEC-001`, `SEC-003`–`SEC-005`, `SEC-010`
- [x] T018 [P] [US1] Build `DashboardKpiGrid` rendering Period KPIs `[fromDate – toDate]` with comparison badges vs. `As of Today (<asOfDate>)` point-in-time cards (Open/Overdue Receivables `FM-13`, Inventory Health counts via `inventory:read`, Inventory Asset Valuation + `unvaluedProductsCount` via `inventory:read` + `inventory:read_valuation` + `products:read_cost`, Total Active Customers `FM-19` via `customers:read`, Pending POS Refund Obligations `FM-08` via `reports:read` + `refunds:read`) and `FM-15` uncosted warning badge (`uncostedSalesCount`/`uncostedReturnsCount`/`uncostedRevenue`) strictly from non-null server blocks without CSS hiding in `src/components/dashboard/dashboard-kpi-grid.tsx` (depends on `T010`, `T012`) — Covers: `FR-003`–`FR-005`, `FR-008`, `FM-01`–`FM-17`, `FM-19`, `NFR-006`, `SEC-004`, `SEC-005`
- [x] T019 [P] [US1] Build `DashboardTrendChart` (Recharts multi-series time-series via `AccessibleChartWrapper` displaying auto-granularity buckets in `organizations.timezone`: daily `<= 31` days, ISO-weekly `32–180` days, monthly `> 180` days; rendering strictly server-populated authorized series with synchronized `formatExactCurrency` tooltips and HTML `<table>` fallback) in `src/components/dashboard/dashboard-trend-chart.tsx` (depends on `T012`, `T013`) — Covers: `FR-006`, `NFR-006`, `SEC-005`
- [x] T020 [P] [US1] Build `DashboardOperationalPanels` (read-only Store identity header + POS Checkout shortcut, `inventory:read` Low/Out-of-Stock alert links to `/[slug]/inventory` without costs/valuation, `invoices:read` Overdue Invoices alert displaying individual invoice rows `invoiceNumber`, `customerName`, `dueDate`, `daysOverdue`, `status`, `totalAmount`, `paidAmount`, `outstandingBalance` linking to `/[slug]/invoices/[invoiceId]` with zero organization-wide aggregate receivable counts/totals/aging, and `sales:read` Recent POS Sales links displaying per-sale `totalAmount` with zero unit costs, profit, or aggregate store totals) in `src/components/dashboard/dashboard-operational-panels.tsx` (depends on `T010`, `T012`) — Covers: `FR-001`, `FR-007`, `FR-008`, `SEC-005`, `SEC-008`, `SEC-009`
- [x] T021 [US1] Build `BusinessOverviewDashboard` (unified period preset & custom `[fromDate, toDate]` `<= 731d` filter anchored to `organizations.timezone` matching `This Month` default, TanStack Query state keyed cleanly per org/role/permissions, isolated section retry banners, zero mutation forms) in `src/components/dashboard/business-overview-dashboard.tsx` (depends on `T017`–`T020`) — Covers: `FR-001`–`FR-008`, `NFR-005`, `NFR-006`, `SEC-009`
- [x] T022 [US1] Upgrade `/[slug]/dashboard` SSR entry point to resolve `getTenantContext(slug)`, prefetch `getDashboardOverviewAction` (`dashboard:read`) in `organization.timezone`, and pass strictly server-authorized DTOs to `BusinessOverviewDashboard` in `src/app/[slug]/dashboard/page.tsx` (depends on `T015`, `T021`) — Covers: `FR-001`, `FR-035`, `SEC-001`, `SEC-005`, `SEC-010`
- [x] T023 [P] [US1] Write US1 integration and E2E tests covering Owner full dashboard reconciliation (Period + all `As of Today` balances), `NFR-001` (`< 250 ms` RPC p95 / `<= 2.0 s` E2E latency sanity), `FM-15`/`FM-17` permission gating, auto-granularity (`daily <= 31d`, ISO-`weekly 32–180d`, `monthly > 180d`) + org-timezone/DST boundaries, server-side `NULL` omission of restricted dashboard blocks & trend series (never CSS hiding) for Manager/Cashier/partial-permission roles in RSC/JSON payloads (confirming Cashier sees per-sale `Recent POS Sales` `totalAmount` via `sales:read` with zero aggregate revenue/KPIs/trend series/cost/valuation/invoices, and Manager sees individual `overdueInvoicesAlerts` rows via `invoices:read` while `receivablesSnapshot`/all `FM-13` aggregate open/overdue receivable counts, totals & aging remain SQL `NULL`), and end-to-end cache purge on org switch, sign-out & client-side TanStack Query invalidation after related domain mutations in `tests/integration/analytics/dashboard-overview.test.ts` and `tests/e2e/analytics/dashboard-overview.e2e.ts` (depends on `T022`) — Covers: `FR-001`–`FR-008`, `FR-035`, `NFR-001`, `NFR-005`, `NFR-006`, `SEC-001`–`SEC-005`, `SEC-009`, `AC-001`, `AC-009`, `AC-011`, `SC-001`, `SC-003`, `SC-004`

**Checkpoint**: User Story 1 MVP (`/ [slug]/dashboard`) is complete, independently tested, and role-safe.

---

## Phase 4: User Story 2 — Sales, Payment Method & Product/Category Analytics (Priority: P1)

**Goal**: Deliver the POS Sales Analytics report tab under `/[slug]/reports` (`reports:read` + `sales:read`) covering `FM-01`–`FM-08`, zero-filled org-timezone trend buckets, active tender mix (`payments:read`), refund breakdown (`refunds:read`), Top Products, Category rankings (retaining `"Uncategorized"` & archived categories), and paginated sales/returns rows.

**Independent Test**: Seed split-tender sales, partial returns, and voided sales crossing UTC/DST midnight in `America/New_York`; open `/[slug]/reports?tab=sales` and verify zero-filled daily buckets, void separation (`FM-05`), net product/category totals, and paginated sorting.

- [x] T024 [US2] Add `getSalesAnalyticsReportAction` (`reports:read` + `sales:read`, Zod filter/granularity/sort/pagination validation) in `src/actions/analytics-actions.ts` (sequential after `T017`) — Covers: `FR-009`–`FR-013`, `FR-031`, `FR-035`, `NFR-008`, `SEC-001`, `SEC-007`
- [x] T025 [P] [US2] Build `SalesReportTab` (`FM-01`–`FM-08` summary strip, zero-filled trend chart, `payments:read` tender breakdown, `refunds:read` refund breakdown, Top Products & Category rankings with `"Archived"`/`"Uncategorized"` badges, and paginated sortable table) in `src/components/reports/sales-report-tab.tsx` (depends on `T010`–`T013`) — Covers: `FR-009`–`FR-013`, `FR-031`, `FM-01`–`FM-08`, `NFR-006`, `SEC-005`
- [x] T026 [US2] Build `ReportsWorkspace` shell (`/[slug]/reports`, URL search-param synced period/filters/pagination, strictly authorized tabs) and SSR `src/app/[slug]/reports/page.tsx` wiring `SalesReportTab` in `src/components/reports/reports-workspace.tsx` and `src/app/[slug]/reports/page.tsx` (depends on `T015`, `T024`, `T025`) — Covers: `FR-009`, `FR-030`, `FR-031`, `FR-035`, `NFR-005`, `NFR-006`, `SEC-001`, `SEC-005`
- [x] T027 [P] [US2] Write US2 integration tests verifying `FM-01`–`FM-08`, UTC/DST midnight boundaries, `JPY`/`KWD`/`USD` rounding, void exclusion, archived categories, `payments:read`/`refunds:read` gating, `NFR-002` (`< 300 ms` report query p95), and `1,001+` row no-truncation parity in `tests/integration/analytics/sales-analytics.test.ts` (depends on `T024`) — Covers: `FR-009`–`FR-013`, `FR-031`, `FM-01`–`FM-08`, `NFR-002`–`NFR-004`, `SEC-001`, `SEC-007`, `AC-002`, `AC-008`, `AC-011`, `SC-002`, `SC-004`

**Checkpoint**: `/[slug]/reports` workspace foundation and Sales Analytics (`US2`) are functional and verified.

---

## Phase 5: User Story 3 — Revenue, Cash Collection, Receivables & Expense Analytics (Priority: P1)

**Goal**: Deliver `financial_summaries:read`-gated Revenue & Receivables (`FM-04`, `FM-07`, `FM-09`–`FM-13`, Invoice Payments by Method `FM-11`, overdue aging buckets) and Expense Analytics (`FM-14` active-only, net vs. tax, paid vs. unpaid, category trends) tabs with exact Feature 006 parity.

**Independent Test**: Seed ex-tax POS sales, issued/partial/paid invoices, reversed invoice payment, overdue invoices (`15`, `45`, `75`, `100` days), and paid/corrected/voided expenses; verify 1:1 parity with `get_invoices_expenses_summary`, unpaid invoices excluded from Cash Collected, and `403` denial for Manager even with `invoice_payments:read`/`expenses:read`.

- [x] T028 [US3] Add `getRevenueReceivablesReportAction` and `getExpenseAnalyticsReportAction` (`reports:read` + `financial_summaries:read` strictly enforced) in `src/actions/analytics-actions.ts` (sequential after `T024`) — Covers: `FR-014`–`FR-020`, `FR-031`, `FR-035`, `NFR-008`, `SEC-001`, `SEC-007`
- [x] T029 [P] [US3] Build `RevenueReceivablesTab` (`FM-04`, `FM-09`, `FM-10` ex-tax revenue cards strictly separated from `FM-07`, `FM-11`, `FM-12` cash collected, Invoice Payments by Method breakdown, `FM-13` + `1–30`/`31–60`/`61–90`/`90+` overdue aging chart/table, and paginated receivables) in `src/components/reports/revenue-receivables-tab.tsx` (depends on `T010`–`T013`) — Covers: `FR-014`–`FR-017`, `FR-031`, `FM-04`, `FM-07`, `FM-09`–`FM-13`, `NFR-006`
- [x] T030 [P] [US3] Build `ExpensesReportTab` (`FM-14` net/tax/total & paid/unpaid KPIs, trend chart, archived-safe category breakdown, and paginated active expenses table without private attachment URLs) in `src/components/reports/expenses-report-tab.tsx` (depends on `T010`–`T013`) — Covers: `FR-018`–`FR-020`, `FR-031`, `FM-14`, `NFR-006`
- [x] T031 [US3] Register `Revenue & Receivables` and `Expenses` tabs (`financial_summaries:read`-gated) in `src/components/reports/reports-workspace.tsx` and prefetch initial tab data in `src/app/[slug]/reports/page.tsx` (sequential after `T026`; depends on `T028`–`T030`) — Covers: `FR-014`–`FR-020`, `SEC-005`
- [x] T032 [P] [US3] Write US3 integration tests verifying accrual vs. cash separation, `FM-11` reversed payment exclusion, `FM-14` corrected/voided expense deduplication, Feature 006 `get_invoices_expenses_summary` parity, and Manager `403` denial (even with `invoice_payments:read`) in `tests/integration/analytics/revenue-and-expenses.test.ts` (depends on `T028`) — Covers: `FR-014`–`FR-020`, `FR-031`, `FM-04`, `FM-07`, `FM-09`–`FM-14`, `NFR-002`, `NFR-004`, `SEC-002`, `SEC-005`, `AC-003`, `AC-004`, `AC-009`, `SC-002`, `SC-005`

**Checkpoint**: Revenue & Receivables and Expense Analytics (`US3`) are verified and preserve Feature 006 invariants.

---

## Phase 6: User Story 4 — POS Profitability & Cost-Coverage Analytics (Priority: P2)

**Goal**: Deliver costed POS Gross Profit & COGS analytics (`FM-15`) strictly gated by `reports:read` + `analytics:profitability` + `inventory:read_valuation` + `products:read_cost` + `sales:read`, explicitly disclosing `uncostedSalesCount`, `uncostedReturnsCount`, and `uncostedRevenue` without zero-cost fabrication or Accounting Net Profit (`FM-16`).

**Independent Test**: Seed costed sales, an uncosted sale (`unit_cost IS NULL`), restocked vs. damaged costed returns, and a cross-period return on a prior uncosted item; verify exact `posGrossProfit`, `uncostedSalesCount`, `uncostedReturnsCount`, `costed + uncosted = FM-04`, zero-cost defaults prevention, zero Net Profit figure, and `403` when missing any one required permission.

- [x] T033 [US4] Add `getPosProfitabilityReportAction` (`reports:read` + `analytics:profitability` + `inventory:read_valuation` + `products:read_cost` + `sales:read`) in `src/actions/analytics-actions.ts` (sequential after `T028`) — Covers: `FR-028`, `FR-029`, `FR-031`, `FR-035`, `NFR-008`, `SEC-001`, `SEC-004`, `SEC-007`
- [x] T034 [P] [US4] Build `ProfitabilityReportTab` (`FM-15` costed revenue, POS COGS, POS Gross Profit & Margin % cards, explicit uncosted coverage alert displaying `uncostedSalesCount`, `uncostedReturnsCount`, and `uncostedRevenue`, optional separate Operating Expenses reference card for `financial_summaries:read` holders, trend chart, and product/category margin tables) in `src/components/reports/profitability-report-tab.tsx` (depends on `T010`–`T013`) — Covers: `FR-028`, `FR-029`, `FR-031`, `FM-14`–`FM-16`, `NFR-006`, `SEC-004`, `SEC-005`
- [x] T035 [US4] Register `POS Profitability` tab (`analytics:profitability` + dual cost gate + `sales:read`) in `src/components/reports/reports-workspace.tsx` and `src/app/[slug]/reports/page.tsx` (sequential after `T031`; depends on `T033`, `T034`) — Covers: `FR-028`, `FR-029`, `SEC-004`, `SEC-005`
- [x] T036 [P] [US4] Write US4 integration & security tests verifying restocked (`restock_to_inventory = true`) vs. non-restocked return COGS, cross-period uncosted return disclosure (`uncostedReturnsCount` without double-counting), `costed + uncosted = FM-04`, zero Accounting Net Profit, and fail-closed `403` on single-permission subsets in `tests/integration/analytics/pos-profitability.test.ts` (depends on `T033`) — Covers: `FR-028`, `FR-029`, `FR-031`, `FM-15`, `FM-16`, `NFR-004`, `SEC-004`, `SEC-005`, `AC-005`, `AC-009`, `SC-002`, `SC-003`

**Checkpoint**: POS Profitability Analytics (`US4`) passes financial and dual-cost security verification.

---

## Phase 7: User Story 5 — Inventory, Stock Movement & Customer Analytics (Priority: P2)

**Goal**: Deliver Inventory & Stock Movement Analytics (`FM-17`, `FM-18` with valuation strictly gated by `inventory:read` + `inventory:read_valuation` + `products:read_cost`) and Customer Analytics (`FM-19` active/new/buying counts, isolated `"Walk-in / Unassigned"` summary, and Top Customers leaderboard).

**Independent Test**: Seed mixed stock statuses, 8 movement types, unvalued products, active/archived customers, and walk-in sales; verify movement totals, unvalued product exclusion with `unvaluedProductsCount`, archived customer exclusion from `totalActiveCustomers` while badging historical orders `"Archived"`, walk-in isolation, and zero DB writes.

- [x] T037 [US5] Add `getInventoryAnalyticsReportAction` (`reports:read` + `inventory:read`) and `getCustomerAnalyticsReportAction` (`reports:read` + `customers:read` + `sales:read`) in `src/actions/analytics-actions.ts` (sequential after `T033`) — Covers: `FR-021`–`FR-027`, `FR-031`, `FR-035`, `NFR-008`, `SEC-001`, `SEC-004`, `SEC-007`
- [x] T038 [P] [US5] Build `InventoryReportTab` (`FM-17` stock counts, `includeArchived` toggle, priority low/out-of-stock table, `inventory:history` movement trend & 8-type breakdown `FM-18`, and `inventory:read + inventory:read_valuation + products:read_cost` valuation summary + `unvaluedProductsCount`) in `src/components/reports/inventory-report-tab.tsx` (depends on `T010`–`T013`) — Covers: `FR-021`–`FR-024`, `FR-031`, `FM-17`, `FM-18`, `NFR-006`, `SEC-004`, `SEC-005`
- [x] T039 [P] [US5] Build `CustomersReportTab` (`FM-19` active/new/buying counts & frequency, `"Walk-in / Unassigned"` isolated summary, Top Customers leaderboard with `"Archived"` badges and optional `financial_summaries:read` invoiced column) in `src/components/reports/customers-report-tab.tsx` (depends on `T010`–`T013`) — Covers: `FR-025`–`FR-027`, `FR-031`, `FM-19`, `NFR-006`, `SEC-005`
- [x] T040 [US5] Register `Inventory` and `Customers` tabs in `src/components/reports/reports-workspace.tsx` and `src/app/[slug]/reports/page.tsx` (sequential after `T035`; depends on `T037`–`T039`) — Covers: `FR-021`–`FR-027`, `SEC-005`
- [x] T041 [P] [US5] Write US5 integration tests verifying `FM-17` valuation triple-gate (`inventory:read` + `inventory:read_valuation` + `products:read_cost`), `FM-18` movement totals, `FM-19` archived/walk-in rules, and `SEC-009` zero-write guarantee on `inventory`/`stock_movements` in `tests/integration/analytics/inventory-and-customers.test.ts` (depends on `T037`) — Covers: `FR-021`–`FR-027`, `FR-031`, `FM-17`–`FM-19`, `NFR-003`, `SEC-004`, `SEC-005`, `SEC-009`, `AC-006`, `AC-007`

**Checkpoint**: Inventory and Customer Analytics (`US5`) are verified and read-only.

---

## Phase 8: User Story 6 — Paginated Reports & Fail-Closed CSV / PDF Exports (Priority: P2)

**Goal**: Deliver authenticated CSV (`UTF-8` BOM `\uFEFF`, formula neutralization, `<= 10,000` rows) and printable/PDF summary report exports (`GET /[slug]/reports/export/csv` & `/pdf`) restricted to `reports:export` (Owner/Admin), reconciled 1:1 with on-screen report totals, and enforcing **fail-closed `log_report_export` auditing** (`500 EXPORT_AUDIT_FAILED` with zero bytes returned if audit logging fails).

**Independent Test**: Export Sales and Profitability reports containing `=SUM(A1:A2)` via `/csv` and `/pdf` as Owner confirming BOM, `'=SUM(...)` escaping, 1:1 numeric parity, `report.exported` audit record creation, Manager/Cashier/cross-tenant `403`/`404` & unauthenticated `401` JSON rejections, and `500 EXPORT_AUDIT_FAILED` with zero bytes when `log_report_export` fails.

- [x] T042 [P] [US6] Implement zero-dependency RFC 4180 CSV serializer (`buildAnalyticsCsvBuffer` with UTF-8 BOM `\uFEFF`, column semantic-type enforcement preserving validated numeric/negative monetary values without `'`, formula-neutralizing untrusted text fields whose raw or trimmed value starts with `=`, `+`, `-`, `@`, `\t`, or `\r` using `'`, exact `exactAmount` decimals, org-timezone formatting, summary totals footer) in `src/lib/analytics/csv-builder.ts` (depends on `T010`, `T012`) — Covers: `FR-032`, `FR-033`, `NFR-004`, `NFR-007`, `NFR-008`, `SEC-008`
- [x] T043 [P] [US6] Implement deterministic WinAnsi PDF summary builder (`buildAnalyticsSummaryPdfBuffer` reusing `escapePdfLiteral`, `sanitizePdfInput`, `formatExactCurrency`, and A4 multi-page layout from `src/lib/invoices/pdf-builder.ts`, omitting Accounting Net Profit and restricted fields) in `src/lib/analytics/pdf-summary-builder.ts` (depends on `T010`, `T012`) — Covers: `FR-032`–`FR-034`, `NFR-004`, `NFR-007`, `NFR-008`, `SEC-008`
- [x] T044 [US6] Implement shared fail-closed export route handler `handleReportExportGet` (`resolveTenantContext`, `reports:export` + target report permissions, Zod validation, `<= 10,000` row check, in-memory payload build, **pre-stream `public.log_report_export` returning non-null UUID else `500 EXPORT_AUDIT_FAILED` JSON discarding bytes and leaking zero SQL/tenant/report details**, `NO_STORE_HEADERS`) in `src/lib/analytics/export-route-handler.ts` (depends on `T014`, `T042`, `T043`) — Covers: `FR-032`–`FR-035`, `NFR-002`, `NFR-007`, `NFR-008`, `SEC-001`–`SEC-008`, `SEC-010`
- [x] T045 [P] [US6] Create `GET` handlers in `src/app/[slug]/reports/export/csv/route.ts` and `src/app/[slug]/reports/export/pdf/route.ts` (`runtime = "nodejs"`, `dynamic = "force-dynamic"`) and update `src/middleware.ts` to exempt `/[slug]/reports/export/(csv|pdf)` from HTML `/sign-in` redirects (depends on `T044`) — Covers: `FR-032`–`FR-035`, `SEC-001`, `SEC-006`, `SEC-010`
- [x] T046 [US6] Wire `reports:export`-gated **Export CSV** and **Export PDF Summary** triggers (preserving active filters/dates and displaying sanitized export error banners cleanly) in `src/components/reports/reports-workspace.tsx` (sequential after `T040`; depends on `T045`) — Covers: `FR-032`, `FR-033`, `NFR-006`
- [x] T047 [P] [US6] Write unit and integration/security tests verifying CSV UTF-8 BOM, numeric negative amount preservation vs. formula neutralization of malicious text (`=`, `+`, `-`, `@`, `\t`, `\r`), `P0090` 10k-row guard, `< 5 s` export timing (`NFR-002`), PDF rendering/Net Profit omission, Manager/Cashier/cross-tenant/unauthenticated denials, `'report.exported'` persistence on success, and **fail-closed `500 EXPORT_AUDIT_FAILED` abort with zero bytes returned, zero leaked details, and zero false audit rows when `log_report_export` fails** in `tests/unit/analytics/export-builders.test.ts` and `tests/integration/analytics/export-security-and-audit.test.ts` (depends on `T042`–`T045`) — Covers: `FR-032`–`FR-035`, `NFR-002`, `NFR-004`, `SEC-001`, `SEC-004`, `SEC-006`, `SEC-008`, `AC-009`, `AC-010`, `SC-002`, `SC-003`

**Checkpoint**: Export routes, serializers, fail-closed auditing, and permission enforcement (`US6`) are verified.

---

## Phase 9: Polish, E2E Suite & Non-Regression Verification

**Purpose**: End-to-end Playwright validation across all roles and reports, static analysis/production build verification, Feature 004–006 non-regression pass, and quickstart reconciliation closure.

- [x] T048 Write Playwright E2E suite covering Owner/Manager/Cashier `/[slug]/reports` workflows, `Reports` nav link gating (`FR-030`), accessible chart HTML table toggles, dark/light contrast, empty-store currency-neutral zero rendering, CSV/PDF export downloads + `'report.exported'` verification, fail-closed audit-failure UI/no-download regression, and cross-tenant/`401`/`403` export route checks in `tests/e2e/analytics/reports-and-exports.e2e.ts` (depends on `T022`, `T023`, `T027`, `T032`, `T036`, `T041`, `T046`, `T047`) — Covers: `FR-009`–`FR-035`, `NFR-005`, `NFR-006`, `SEC-001`–`SEC-006`, `SEC-008`, `SEC-009`, `AC-002`–`AC-007`, `AC-009`–`AC-011`, `SC-003`
- [x] T049 Execute strict static & production build gates (`npm run typecheck`, `npm run lint`, `npm run build`) verifying zero TypeScript `any` or ESLint errors across `src/` and `tests/` (depends on `T016`, `T023`, `T027`, `T032`, `T036`, `T041`, `T047`, `T048`) — Covers: `NFR-008`, `AC-012`
- [x] T050 Execute full automated verification (`npm run test`, `npm run test:e2e`, plus Feature 004–006 non-regression coverage including `tests/unit/pages/financial-summary-pages.test.tsx`, `tests/integration/expenses/*`, `tests/e2e/invoices-expenses/phase8-us6-summary-nav.e2e.ts`, and inventory/sales suites) and confirm all reconciliation & security checks in `specs/007-dashboard-analytics/quickstart.md` pass with zero failures (depends on `T008`, `T049`) — Covers: `FR-020`, `AC-001`–`AC-011`, `SC-001`–`SC-005`
- [x] T051 Write and execute Feature 007 architectural boundary, decoupling, read-only DML, and security-invariance verification covering: (1) static SQL & application-path inspection confirming all Feature 007 analytics/read RPCs, `src/actions/analytics-actions.ts`, `src/lib/analytics/*`, and `src/app/[slug]/reports/export/*` execute zero `INSERT`, `UPDATE`, `DELETE`, or prohibited DML with `public.log_report_export` (`organization_audit_events` `'report.exported'` only) as the sole authorized audit write exception, plus confirming zero AI Feature 008, Flutter mobile, or `/api/v1` REST route files exist (`FR-036`); (2) static import audit AND runtime import tests verifying `src/lib/validations/analytics.ts`, `src/types/analytics.ts`, and `src/lib/analytics/{error-codes,formatters,queries,csv-builder,pdf-summary-builder}.ts` import cleanly without React, JSX, or client UI dependencies (`NFR-007`); (3) zero `service_role` usage (`SEC-010`), static `CASE` / SQLi checks (`SEC-007`), and `npm run typecheck` (`NFR-008`) in `tests/integration/analytics/architecture-and-security-audit.test.ts` (depends on `T049`, `T050`) — Covers: `FR-035`, `FR-036`, `NFR-007`, `NFR-008`, `SEC-007`, `SEC-009`, `SEC-010`, `AC-009`, `AC-012`, `AC-013`

---

## Dependencies & Execution Order

### Story & Phase Dependency Graph

```text
Phase 1 (T001–T003: Packages + Migration Header, Permissions, Indexes)
   │
   ▼
Phase 2 (T004–T008: 9 RPCs + db reset ──▶ T009–T015: Types, Zod, Formatters, Providers, queries.ts, Nav/Cache ──▶ T016: Foundational Unit Tests)
   ├──▶ Phase 3 [US1] (T017–T022: Business Overview Dashboard — P1 MVP 🎯 ──▶ T023: US1 Integration & E2E Tests) ──────────────────────────┐
   └──▶ Phase 4 [US2] (T024–T026: Reports Shell & Sales Analytics — P1 ──▶ T027: US2 Tests) ───────────────────────────────────────────────┼──▶ Phase 9 (T048: Full Reports & Export E2E ──▶ T049: Build/Lint/Types ──▶ T050: Full Suite & F004–006 Non-Regression ──▶ T051: Architecture/Scope/SQLi/Service-Role Audit)
           └──▶ Phase 5 [US3] (T028–T031: Revenue, Receivables & Expenses — P1 ──▶ T032: US3 Tests) ─────────────────────────────────────┤
                   └──▶ Phase 6 [US4] (T033–T035: POS Profitability — P2 ──▶ T036: US4 Tests) ─────────────────────────────────────────────┤
                           └──▶ Phase 7 [US5] (T037–T040: Inventory & Customers — P2 ──▶ T041: US5 Tests) ─────────────────────────────────┤
                                   └──▶ Phase 8 [US6] (T042–T046: Fail-Closed CSV/PDF Exports — P2 ──▶ T047: Export Unit & Audit Tests) ──┘
```

### Parallel Opportunities per Story

- **Phase 2 (Foundational)**: Once `T008` completes, run `T009`, `T010`, `T011`, `T012`, and `T013` concurrently across separate files; then run `T014` (`queries.ts`) and `T015` (layout/nav/cache invalidation) in parallel after their prerequisites, followed by `T016` (`validations.test.ts` + `formatters-and-permissions.test.ts`) once `T009`–`T015` are in place.
- **Phase 3 (`US1`)**: Run `T018` (`dashboard-kpi-grid.tsx`), `T019` (`dashboard-trend-chart.tsx`), and `T020` (`dashboard-operational-panels.tsx`) concurrently before `T021` → `T022` → `T023`.
- **Phase 4 (`US2`)**: Run `T025` (`sales-report-tab.tsx`) and `T027` (`sales-analytics.test.ts` once `T024` lands) in parallel with `T026` wiring.
- **Phase 5 (`US3`)**: After `T028`, run `T029` (`revenue-receivables-tab.tsx`), `T030` (`expenses-report-tab.tsx`), and `T032` (`revenue-and-expenses.test.ts`) concurrently before `T031`.
- **Phase 6 (`US4`)**: Run `T034` (`profitability-report-tab.tsx`) and `T036` (`pos-profitability.test.ts`) concurrently once `T033` completes.
- **Phase 7 (`US5`)**: After `T037`, run `T038` (`inventory-report-tab.tsx`), `T039` (`customers-report-tab.tsx`), and `T041` (`inventory-and-customers.test.ts`) in parallel before `T040`.
- **Phase 8 (`US6`)**: Run `T042` (`csv-builder.ts`) and `T043` (`pdf-summary-builder.ts`) in parallel before `T044` → `T045` → `T046` & `T047`.
- **Phase 9 (Closure)**: Strictly sequential barrier `T048` (requires all implementation + `T023`, `T027`, `T032`, `T036`, `T041`, `T046`, `T047`) → `T049` (`typecheck`, `lint`, `build`) → `T050` (full `test`, `test:e2e`, `quickstart.md`, and Feature 004–006 non-regression) → `T051` (module decoupling, scope lock, SQLi & zero-`service_role` verification).

---

## Implementation Strategy (MVP First, Incremental Delivery)

1. **MVP Increment 1 (Foundation + Dashboard Overview — `T001`–`T023`)**: Delivers upgraded `/[slug]/dashboard` with Role/Permission-aware Period KPIs, `As of Today` snapshots, trend visualization, operational alerts/links, and Cashier least-privilege enforcement (`US1`).
2. **P1 Analytics Increment (`T024`–`T032`)**: Delivers `/[slug]/reports` workspace (`TenantNav` gated link) with **Sales Analytics** (`US2`) and **Revenue, Receivables & Expenses Analytics** (`US3`).
3. **P2 Full Suite & Exports (`T033`–`T051`)**: Adds **POS Profitability** (`US4`), **Inventory & Customer Analytics** (`US5`), **Fail-Closed CSV & PDF Exports** (`US6`), and full Playwright + Feature 004–006 non-regression + architectural boundary verification.

---

## Requirement → Task Coverage

Implementation tasks and verification tasks are tracked separately below. Every `FR`, `NFR`, and `SEC` has both implementation and independent verification coverage.

| Requirement ID | Implementation Task(s) | Verification Task(s) | Mapped AC(s) |
|---|---|---|---|
| `FR-001` | `T017`, `T020`, `T021`, `T022` | `T023` | `AC-001` |
| `FR-002` | `T004`, `T011`, `T017`, `T021` | `T016`, `T023` | `AC-001`, `AC-008` |
| `FR-003` | `T004`, `T017`, `T018`, `T021` | `T023` | `AC-001`, `AC-005` |
| `FR-004` | `T004`, `T017`, `T018`, `T021` | `T023` | `AC-001` |
| `FR-005` | `T004`, `T012`, `T017`, `T018`, `T021` | `T016`, `T023` | `AC-001`, `AC-011` |
| `FR-006` | `T001`, `T004`, `T013`, `T017`, `T019`, `T021` | `T023` | `AC-001`, `AC-011` |
| `FR-007` | `T004`, `T017`, `T020`, `T021` | `T023` | `AC-001`, `AC-009` |
| `FR-008` | `T018`, `T020`, `T021` | `T023` | `AC-001` |
| `FR-009` | `T004`, `T024`, `T025`, `T026` | `T027`, `T048` | `AC-002` |
| `FR-010` | `T004`, `T011`, `T024`, `T025` | `T027`, `T048` | `AC-002`, `AC-008` |
| `FR-011` | `T004`, `T024`, `T025` | `T027`, `T048` | `AC-002` |
| `FR-012` | `T004`, `T024`, `T025` | `T027`, `T048` | `AC-002` |
| `FR-013` | `T004`, `T024`, `T025` | `T027`, `T048` | `AC-002` |
| `FR-014` | `T005`, `T028`, `T029`, `T031` | `T032`, `T048` | `AC-003` |
| `FR-015` | `T005`, `T028`, `T029`, `T031` | `T032`, `T048` | `AC-003` |
| `FR-016` | `T005`, `T028`, `T029`, `T031` | `T032`, `T048` | `AC-003` |
| `FR-017` | `T005`, `T028`, `T029`, `T031` | `T032`, `T048` | `AC-003`, `AC-009` |
| `FR-018` | `T005`, `T028`, `T030`, `T031` | `T032`, `T048` | `AC-004` |
| `FR-019` | `T005`, `T028`, `T030`, `T031` | `T032`, `T048` | `AC-004` |
| `FR-020` | `T005`, `T028`, `T030`, `T031` | `T032`, `T048`, `T050` | `AC-004` |
| `FR-021` | `T006`, `T037`, `T038`, `T040` | `T041`, `T048` | `AC-006` |
| `FR-022` | `T006`, `T037`, `T038`, `T040` | `T041`, `T048` | `AC-006` |
| `FR-023` | `T006`, `T037`, `T038`, `T040` | `T041`, `T048` | `AC-006` |
| `FR-024` | `T006`, `T037`, `T038`, `T040` | `T041`, `T048` | `AC-006` |
| `FR-025` | `T006`, `T037`, `T039`, `T040` | `T041`, `T048` | `AC-007` |
| `FR-026` | `T006`, `T037`, `T039`, `T040` | `T041`, `T048` | `AC-007` |
| `FR-027` | `T006`, `T037`, `T039`, `T040` | `T041`, `T048` | `AC-007` |
| `FR-028` | `T006`, `T033`, `T034`, `T035` | `T036`, `T048` | `AC-005` |
| `FR-029` | `T006`, `T033`, `T034`, `T035` | `T036`, `T048` | `AC-005` |
| `FR-030` | `T002`, `T015`, `T026` | `T023`, `T048`, `T050` | `AC-010`, `AC-009` |
| `FR-031` | `T004`–`T006`, `T011`, `T024`–`T025`, `T028`–`T030`, `T033`–`T034`, `T037`–`T039` | `T016`, `T027`, `T032`, `T036`, `T041`, `T048` | `AC-010` |
| `FR-032` | `T007`, `T042`, `T043`, `T044`, `T045`, `T046` | `T047`, `T048` | `AC-010` |
| `FR-033` | `T007`, `T011`, `T042`, `T043`, `T044`, `T045`, `T046` | `T047`, `T048` | `AC-010` |
| `FR-034` | `T007`, `T043`, `T044`, `T045` | `T047`, `T048` | `AC-010` |
| `FR-035` | `T004`–`T007`, `T014`, `T017`, `T022`, `T024`, `T026`, `T028`, `T033`, `T037`, `T044`, `T045` | `T023`, `T047`, `T048`, `T051` | `AC-009` |
| `FR-036` | `T004`–`T007`, `T014`, `T017`, `T024`, `T028`, `T033`, `T037`, `T044`, `T045` | `T051` | `AC-013` |
| `NFR-001` | `T003`, `T004` | `T008`, `T023` | `AC-011` |
| `NFR-002` | `T003`, `T004`–`T007`, `T044` | `T008`, `T027`, `T047` | `AC-011` |
| `NFR-003` | `T003`, `T004`–`T007`, `T014` | `T008`, `T027`, `T041` | `AC-011` |
| `NFR-004` | `T004`–`T007`, `T010`, `T012`, `T014`, `T042`, `T043` | `T016`, `T027`, `T032`, `T036`, `T047` | `AC-008` |
| `NFR-005` | `T001`, `T013`, `T015`, `T021`, `T026` | `T016`, `T023`, `T048` | `AC-011` |
| `NFR-006` | `T001`, `T013`, `T018`–`T021`, `T025`, `T026`, `T029`, `T030`, `T034`, `T038`, `T039`, `T046` | `T023`, `T048` | `AC-001`, `AC-011` |
| `NFR-007` | `T010`, `T011`, `T012`, `T014`, `T042`, `T043`, `T044` | `T051` | `AC-013` |
| `NFR-008` | `T009`–`T012`, `T014`, `T017`, `T024`, `T028`, `T033`, `T037`, `T042`–`T044` | `T016`, `T049`, `T051` | `AC-012` |
| `SEC-001` | `T004`–`T007`, `T014`, `T017`, `T022`, `T024`, `T026`, `T028`, `T033`, `T037`, `T044`, `T045` | `T023`, `T027`, `T047`, `T048` | `AC-009` |
| `SEC-002` | `T002`, `T004`–`T007`, `T009`, `T014` | `T008`, `T023`, `T032` | `AC-009` |
| `SEC-003` | `T002`, `T004`–`T007`, `T009`, `T014`, `T017` | `T008`, `T016`, `T023`, `T048` | `AC-009` |
| `SEC-004` | `T002`, `T004`, `T006`, `T007`, `T009`, `T014`, `T017`, `T018`, `T033`–`T035`, `T037`, `T038` | `T016`, `T023`, `T036`, `T041`, `T047`, `T048` | `AC-005`, `AC-009` |
| `SEC-005` | `T004`–`T006`, `T013`, `T014`, `T017`–`T020`, `T022`, `T025`, `T026`, `T031`, `T034`, `T035`, `T038`–`T040` | `T016`, `T023`, `T032`, `T036`, `T041`, `T048` | `AC-009` |
| `SEC-006` | `T002`, `T007`, `T012`, `T044`, `T045` | `T047`, `T048` | `AC-010` |
| `SEC-007` | `T004`–`T007`, `T011`, `T014`, `T024`, `T028`, `T033`, `T037`, `T044` | `T016`, `T027`, `T051` | `AC-012` |
| `SEC-008` | `T020`, `T042`, `T043`, `T044` | `T047`, `T048` | `AC-010` |
| `SEC-009` | `T004`–`T007`, `T020`, `T021` | `T023`, `T041`, `T048` | `AC-006` |
| `SEC-010` | `T007`, `T014`, `T017`, `T022`, `T044`, `T045` | `T008`, `T051` | `AC-009` |

### Acceptance Criteria (`AC-001`–`AC-013`) → Verification Task Coverage

| AC ID | Verification Task(s) |
|---|---|
| `AC-001` | `T023`, `T050` |
| `AC-002` | `T027`, `T048`, `T050` |
| `AC-003` | `T032`, `T048`, `T050` |
| `AC-004` | `T032`, `T048`, `T050` |
| `AC-005` | `T036`, `T048`, `T050` |
| `AC-006` | `T041`, `T048`, `T050` |
| `AC-007` | `T041`, `T048`, `T050` |
| `AC-008` | `T016`, `T027`, `T050` |
| `AC-009` | `T016`, `T023`, `T032`, `T036`, `T047`, `T048`, `T050`, `T051` |
| `AC-010` | `T047`, `T048`, `T050` |
| `AC-011` | `T016`, `T023`, `T027`, `T048`, `T050` |
| `AC-012` | `T016`, `T049`, `T051` |
| `AC-013` | `T051` |
