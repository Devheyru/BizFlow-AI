# Server Action, Service & Export Route Contracts: Feature 007

**Branch**: `007-dashboard-analytics` | **Date**: 2026-12-19 | **Spec**: [spec.md](../spec.md) | **RPCs**: [database-rpcs.md](./database-rpcs.md)

All TypeScript modules strictly forbid `any`, validate every boundary input with Zod, resolve tenant identity exclusively via `resolveTenantContext(slug)`, and return discriminated `ActionResult<T>` (`src/types/auth.ts`).

---

## 1. Shared Analytical Service & Validation Layer (`NFR-007` Parity)

Designed cleanly in `src/lib/analytics/` without React/Next.js UI imports so planned Feature 009–010 `/api/v1` mobile REST routes can invoke the exact same service/Zod contracts:

- **`src/lib/validations/analytics.ts`**:
  - `analyticsPeriodPresetSchema`: `z.enum(['today', 'last_7_days', 'this_month', 'last_30_days', 'this_year', 'custom'])`
  - `analyticsDateRangeSchema`: validates strict Proleptic Gregorian `YYYY-MM-DD` via `isStrictCalendarDate` (`src/lib/invoices/financial-calc.ts`), enforces `toDate >= fromDate`, and limits inclusive span `(toDate - fromDate + 1) <= 731`.
  - `granularitySchema`: `z.enum(['daily', 'weekly', 'monthly'])` (rejecting `daily` when span `> 366` days).
  - `reportPaginationSchema`: `page` (`int >= 1`, default `1`), `pageSize` (`int 1..100`, default `20`).
  - Per-report `sortBy` allowlist schemas (`salesSortBySchema`, `revenueSortBySchema`, `expenseSortBySchema`, `inventorySortBySchema`, `customerSortBySchema`, `profitabilitySortBySchema`) + `sortDirSchema` (`'asc' | 'desc'`).
  - `exportQuerySchema`: `{ reportKey, format: 'csv' | 'pdf', fromDate, toDate, granularity, sortBy, sortDir, filters }`.
- **`src/lib/analytics/queries.ts`** (`"server-only"`):
  - Accepts verified `(supabase, trustedContext, validatedInput)` (`assertResolvedTenantContext`).
  - Calls PostgreSQL RPCs (`get_dashboard_overview`, `get_*_report`, `get_report_export_rows`, `log_report_export`).
  - Parses every `'FM9999999990.0000'` numeric field using `normalizeExactDecimalInput` + `validateAndScaleBigInt` + `formatExactCurrency` (`src/lib/invoices/print-formatters.ts`), failing closed on currency mismatch (`expectedCurrency`).
  - Strips unauthorized optional fields defensively in TypeScript (`SEC-005`) as defense-in-depth alongside SQL omission.
- **`src/lib/analytics/error-codes.ts`**:
  - Maps `08001`, `42501`, `P0001`, `P0002`, `P0009`, `P0071`, `P0090` cleanly (extending Feature 006 pattern in `src/lib/invoices/error-codes.ts`).

---

## 2. Server Actions (`src/actions/analytics-actions.ts`)

Every action checks:
1. `resolveTenantContext(slug)` → maps errors to `UNAUTHENTICATED` / `NOT_FOUND` / `FORBIDDEN` without leaking org existence.
2. `assertResolvedTenantContext(context)`.
3. Granular server `hasPermission(context, ...)` per domain & surface (`§7.4B`).
4. `Zod` input validation (`VALIDATION_ERROR`).
5. Shared query service (`src/lib/analytics/queries.ts`).

| Action Function | Required Server Permissions | Output DTO |
|---|---|---|
| `getDashboardOverviewAction(slug, input)` | `dashboard:read` *(sub-sections gated independently inside SQL + mapper)* | `ActionResult<BusinessOverviewSummary>` |
| `getSalesAnalyticsReportAction(slug, input)` | `reports:read` + `sales:read` *(optional `payments:read`, `refunds:read`)* | `ActionResult<SalesAnalyticsReport>` |
| `getRevenueReceivablesReportAction(slug, input)` | `reports:read` + `financial_summaries:read` | `ActionResult<RevenueReceivablesReport>` |
| `getExpenseAnalyticsReportAction(slug, input)` | `reports:read` + `financial_summaries:read` | `ActionResult<ExpenseAnalyticsReport>` |
| `getInventoryAnalyticsReportAction(slug, input)` | `reports:read` + `inventory:read` *(optional `inventory:history`; valuation gated on `+ inventory:read_valuation + products:read_cost`)* | `ActionResult<InventoryAnalyticsReport>` |
| `getCustomerAnalyticsReportAction(slug, input)` | `reports:read` + `customers:read` + `sales:read` *(optional `financial_summaries:read`)* | `ActionResult<CustomerAnalyticsReport>` |
| `getPosProfitabilityReportAction(slug, input)` | `reports:read` + `analytics:profitability` + `inventory:read_valuation` + `products:read_cost` + `sales:read` *(optional `financial_summaries:read`)* | `ActionResult<PosProfitabilityReport>` |

*(Note: Feature 006 `getInvoicesExpensesSummaryAction` in `src/actions/financial-summary-actions.ts` remains 100% untouched.)*

---

## 3. Authenticated Export Route Handlers & Serializers

### Endpoints
- `GET /[slug]/reports/export/csv` (`src/app/[slug]/reports/export/csv/route.ts`)
- `GET /[slug]/reports/export/pdf` (`src/app/[slug]/reports/export/pdf/route.ts`)
- Export shared handler: `handleReportExportGet(request, { slug }, format)` (`src/lib/analytics/export-route-handler.ts`), `runtime = "nodejs"`, `dynamic = "force-dynamic"`.
- **Middleware Exception (`src/middleware.ts` L59)**: Update `isPdfExportRoute` matcher to also allow `/^\/[^/]+\/reports\/export\/(csv|pdf)\/?$/i` so unauthenticated callers receive `401` JSON rather than `/sign-in` `307` HTML redirect.

### Authorization & Response Contract
1. Verify `resolveTenantContext(slug)`:
   - `unauthenticated` / `unverified` → `401` JSON `{ error: { code: "UNAUTHENTICATED" } }`
   - `not_found` / `no_organizations` → `404` JSON `{ error: { code: "NOT_FOUND" } }`
   - `forbidden` → `403` JSON `{ error: { code: "FORBIDDEN" } }`
2. Verify `hasPermission(context, "reports:export")` AND every required permission for `reportKey` (e.g., `reports:read`, `financial_summaries:read`, `analytics:profitability`, `inventory:read`, `inventory:read_valuation`, `products:read_cost`, `sales:read`, `customers:read`). Failure returns `403` JSON with zero file bytes.
3. Validate query parameters with `exportQuerySchema` (`422 VALIDATION_ERROR` on invalid dates/span `> 731`d/invalid enums; `422 EXPORT_ROW_LIMIT_EXCEEDED` if row count `> 10,000`).
4. Retrieve authorized report rows via `public.get_report_export_rows` (or authorized executive summary dataset for `executive_summary` PDF) and generate the complete CSV or PDF payload synchronously in memory:
   - **CSV (`src/lib/analytics/csv-builder.ts`)**:
     - Prepends UTF-8 BOM `\uFEFF`.
     - Escapes formula injection: any string cell starting with `=`, `+`, `-`, `@`, `\t`, or `\r` is prefixed with `'` (`'${cell}`).
     - RFC 4180 quotes fields containing `,`, `"`, `\r`, or `\n` (`""` escaping); formats money using `exactAmount` / `get_currency_exponent` decimals cleanly without precision loss.
     - Headers: `Content-Type: text/csv; charset=utf-8`, `Content-Disposition: attachment; filename="bizflow-<slug>-<reportKey>-<fromDate>-to-<toDate>.csv"`, `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`.
   - **PDF Summary (`src/lib/analytics/pdf-summary-builder.ts`)**:
     - Reuses `escapePdfLiteral`, `sanitizePdfInput`, WinAnsi octal encoding (`print-formatters.ts`), `formatExactCurrency`, and A4 multi-page PDF 1.4 layout from `src/lib/invoices/pdf-builder.ts`.
     - Renders executive/report header (Org name, slug, currency, timezone, `[fromDate – toDate]`, `asOfDate`), authorized KPI summary tables (excluding Accounting Net Profit and omitting restricted sections cleanly), and footer with page counts (`Page X of Y`).
     - Headers: `Content-Type: application/pdf`, `Content-Disposition: attachment; filename="bizflow-<slug>-<reportKey>-<fromDate>-to-<toDate>.pdf"`, `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`.
5. **Fail-Closed Export Audit Guarantee (`SEC-006`)**: After generating the export payload and **before** returning a `200` binary response, call `public.log_report_export` to durably insert `'report.exported'` into `public.organization_audit_events` and verify a non-null audit UUID is returned.
   - **If `public.log_report_export` fails, throws, or returns an invalid result**: The export handler MUST abort immediately, discard the generated CSV/PDF bytes, NEVER stream the export payload or return HTTP `200`, and return HTTP `500` JSON `{ error: { code: "EXPORT_AUDIT_FAILED", message: "Unable to complete export audit logging. Please try again." } }` with `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff`. Error responses MUST NOT expose internal SQL errors, stack traces, tenant `organization_id` values, or sensitive report data.
   - **Only after audit recording succeeds**: Stream the generated CSV or PDF bytes with HTTP `200` and the headers above.
