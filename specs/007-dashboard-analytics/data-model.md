# Data Model & Analytical Schema: Feature 007 — Dashboard & Analytics

**Branch**: `007-dashboard-analytics` | **Date**: 2026-12-19 | **Spec**: [spec.md](./spec.md)

Feature 007 introduces **zero new transactional tables**. All operational truth remains persisted in verified Feature 001–006 tables. Feature 007 adds **4 RBAC permission records**, **4 targeted read indexes**, **read-only PostgreSQL aggregation RPCs + `report.exported` audit RPC**, and strict **TypeScript / Zod analytical DTOs**.

---

## 1. RBAC Permission Seeds (`public.permissions` & `public.role_permissions`)

All 4 keys satisfy `CHECK (id ~ '^[a-z_]+:[a-z_]+$')` (`20261103000009` / `20261117000021`):

| Permission ID | Category | Description | Owner | Admin | Manager | Cashier |
|---|---|---|:---:|:---:|:---:|:---:|
| `dashboard:read` | `dashboard` | View organization workspace home and overview cards permitted by held domain permissions | ✓ | ✓ | ✓ | ✓ |
| `reports:read` | `reports` | Access multi-domain analytics and tabular reports under `/[slug]/reports` | ✓ | ✓ | ✓ | — |
| `analytics:profitability` | `analytics` | View POS COGS and costed POS Gross Profit (requires `inventory:read_valuation`, `products:read_cost`, and `sales:read`) | ✓ | ✓ | ✓ | — |
| `reports:export` | `reports` | Export permitted reports in CSV and PDF summary formats | ✓ | ✓ | — | — |

### Permission Catalog Synchronization
- **SQL Migration**: `INSERT INTO public.permissions` + `INSERT INTO public.role_permissions` (`owner`, `admin`, `manager`, `cashier`) preserving idempotent `ON CONFLICT DO UPDATE`.
- **TypeScript Catalog**: Append the 4 literals to `PermissionKey` ([src/types/auth.ts](../../src/types/auth.ts#L29-L80)) and `SYSTEM_PERMISSIONS` + `ROLE_PERMISSIONS` ([src/lib/auth/permissions.ts](../../src/lib/auth/permissions.ts#L7-L179)), bringing the total registered catalog from `49` to `53` keys.
- **Unchanged Existing Keys**: `financial_summaries:read` remains Owner & Admin only; `invoice_payments:read` remains per-invoice history only; `products:read_cost` + `inventory:read_valuation` remain dual-gated; Cashier's existing F002–005 domain permissions remain untouched.

---

## 2. Targeted Read Indexes (No Transactional Table Changes)

Existing indexes verified in [20261117000021](../../supabase/migrations/20261117000021_customers_sales_schema.sql) and [20261128000026](../../supabase/migrations/20261128000026_invoices_expenses_schema.sql) already cover `sales (organization_id, created_at DESC)`, `invoices (organization_id, issue_date DESC)`, `invoices (organization_id, status, due_date)`, `invoice_payments (organization_id, payment_date DESC) WHERE status = 'recorded'`, `expenses (organization_id, lifecycle_status, expense_date DESC)`, and `stock_movements (organization_id, created_at DESC)`.

Feature 007 adds exactly **4 selective B-tree read indexes**:

```sql
CREATE INDEX IF NOT EXISTS idx_sale_returns_org_created
    ON public.sale_returns (organization_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payments_org_created
    ON public.payments (organization_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_refunds_org_status_updated
    ON public.refunds (organization_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_customers_org_created
    ON public.customers (organization_id, created_at DESC);
```

- **Justification**: Every index directly backs date-range analytics queries (`FM-02`/`FM-04`/`FM-15`, `FM-07`, `FM-08`, and `FM-19`) so multi-tenant datasets (`50,000` sales, `20,000` invoices/expenses) execute via Index/Index-Only Scans scoped by leading `organization_id`.

---

## 3. Authoritative Monetary & Comparison Primitives (`src/types/analytics.ts`)

Every monetary field returned from PostgreSQL is transmitted as a canonical `'FM9999999990.0000'` string, validated via `normalizeExactDecimalInput` + `validateAndScaleBigInt`, and mapped into exact UI/export primitives:

```typescript
export interface ExactMoneyValue {
  /** Exact canonical decimal string from PostgreSQL (`to_char(..., 'FM9999999990.0000')`), used for BigInt formatting and CSV/PDF parity. */
  exactAmount: string;
  /** Finite JS numeric projection for chart plotting / numeric sorting only (never authoritative for persisted calculations). */
  amount: number;
  /** Server-formatted display string in `organizations.currency` rounded to `get_currency_exponent`. */
  formatted: string;
}

export interface PeriodComparisonMetric {
  current: ExactMoneyValue;
  previous: ExactMoneyValue;
  delta: ExactMoneyValue;
  /** Percentage change rounded to 1 decimal place; `null` when `previous == 0` (rendered as `"—"`). */
  pctChange: number | null;
}

export interface PeriodCountComparison {
  current: number;
  previous: number;
  delta: number;
  pctChange: number | null;
}
```

---

## 4. Analytical Read Models (DTOs)

### 4.1 `BusinessOverviewSummary` (Dashboard Home `/[slug]/dashboard`)
Authorized slices are populated only when all required server permissions hold; unauthorized sections are **strictly `null`** inside PostgreSQL before RSC serialization (`SEC-005`):

| Field Group | Required Permissions (after `dashboard:read`) | Contents / Financial Metrics |
|---|---|---|
| `metadata` | `dashboard:read` | `organizationName`, `slug`, `businessType`, `country`, `currency`, `timezone`, `role`, `periodPreset`, `fromDate`, `toDate`, `prevFromDate`, `prevToDate`, `asOfDate`, `granularity` (`daily`\|`weekly`\|`monthly`) |
| `financialSummary` | `financial_summaries:read` | `combinedRevenueExTax` (`FM-10`), `posNetRevenueExTax` (`FM-04`), `invoicedRevenueExTax` (`FM-09`), `invoicedGrossTotal` (`FM-09`), `totalCashCollected` (`FM-12`), `posNetCollections` (`FM-07`), `invoicePaymentsCollected` (`FM-11`), `activeExpenses` (`FM-14`: `total`, `paid`, `unpaid`, `net`, `tax`), all with prior-period comparisons; `openReceivables` & `overdueReceivables` (`FM-13`, `asOfDate`) |
| `salesSummary` | `reports:read` + `sales:read` | `posGrossSales` (`FM-01`), `posReturns` (`FM-02`), `posNetSales` (`FM-03`), `transactionCount` (`FM-06`), `averageTransactionValue` (`FM-06`), `voidedCount` & `voidedAmount` (`FM-05`), all with prior-period comparisons |
| `profitabilitySummary` | `analytics:profitability` + `inventory:read_valuation` + `products:read_cost` + `sales:read` | `costedPosNetRevenueExTax` (`FM-15`), `posCogs` (`FM-15`), `posGrossProfit` (`FM-15`), `posGrossMarginPct` (`number \| null`), `uncostedSalesCount`, `uncostedReturnsCount`, `uncostedRevenue` (`ExactMoneyValue`), prior-period comparison (explicitly excludes `FM-16` Net Profit) |
| `inventorySnapshot` | `inventory:read` *(+ `inventory:read_valuation` + `products:read_cost` for valuation)* | `asOfDate`, `totalTrackedProducts`, `inStockCount`, `lowStockCount`, `outOfStockCount` (`FM-17`); `valuation`: `{ totalValuation, valuedProductsCount, unvaluedProductsCount } \| null`; `lowStockAlerts` (top 10 urgent items) |
| `customersSnapshot` | `customers:read` | `asOfDate`, `totalActiveCustomers` (`FM-19`), `newCustomersInPeriod` *(period count)* |
| `pendingRefundsSnapshot` | `reports:read` + `refunds:read` | `asOfDate`, `pendingRefundCount`, `pendingRefundAmount` (`FM-08`) |
| `trendSeries` | `reports:read` + (`sales:read` \| `financial_summaries:read`) | Continuous zero-filled buckets (`bucketKey`, `bucketLabel`, optional `posNetSales`, `posNetRevenueExTax`, `invoicedRevenueExTax`, `combinedRevenueExTax`, `cashCollected`, `activeExpenses`, omitted/null per permission) |
| `overdueInvoicesAlerts` | `invoices:read` | Top 10 individual `issued`/`partially_paid` overdue invoices (`due_date < asOfDate`, ordered oldest `due_date ASC`): `id`, `invoiceNumber`, `customerName`, `dueDate`, `daysOverdue`, `status`, `currency`, `totalAmount`, `paidAmount`, `outstandingBalance` *(strictly individual invoice values consistent with Feature 006 `invoices:read`; excludes all organization-wide aggregate `FM-13` counts, totals, and aging buckets, which require `financial_summaries:read`)* |
| `recentSales` | `sales:read` | Latest 10 non-voided/all recent POS sales (`id`, `saleNumber`, `createdAt`, `customerName`, `totalAmount`, `status` — zero cost/profit fields) |

### 4.2 Dedicated Report DTOs (`/[slug]/reports`)
- **`SalesAnalyticsReport`**: `summary` (`FM-01`–`FM-08`), `trendSeries`, `tenderMix` (`payments:read`, active tender counts + amounts), `refundsByMethod` (`refunds:read`), `topProducts` (net qty/revenue, archived badging), `categoryBreakdown` (`"Uncategorized"` fallback + archived category preservation), `rows` (paginated `sales` & `sale_returns` table with `totalCount`, `page`, `pageSize`).
- **`RevenueReceivablesReport`**: `summary` (`FM-04`, `FM-07`, `FM-09`, `FM-10`, `FM-11`, `FM-12`, `FM-13`), `trendSeries`, `invoicePaymentMethods` (`cash`, `card`, `bank_transfer`, `other`, strictly gated by `reports:read` + `financial_summaries:read`), `overdueAgingBuckets` (`1-30`, `31-60`, `61-90`, `90+` days past `due_date`), `rows` (paginated qualifying issued/open invoices).
- **`ExpenseAnalyticsReport`**: `summary` (`FM-14` `net`, `tax`, `total`, `paid`, `unpaid`, `activeCount`, `paidCount`, `unpaidCount`, plus prior comparison), `trendSeries`, `categoryBreakdown` (retaining archived categories), `rows` (paginated `'active'` expenses excluding `'voided'` and `'corrected'`; zero private receipt URLs).
- **`InventoryAnalyticsReport`**: `snapshot` (`FM-17` stock counts, `valuation` gated strictly by `inventory:read` + `inventory:read_valuation` + `products:read_cost` + `reports:read` with `unvaluedProductsCount`), `movementSummary` (`FM-18` `stockInUnits`, `stockOutUnits`, `movementCount`, breakdown by 8 types & trend, gated by `inventory:history`), `lowStockPriorityRows`, `valuationRows` (omitting `costPrice`/`lineValuation` unless all valuation permissions hold).
- **`CustomerAnalyticsReport`**: `summary` (`FM-19` `totalActiveCustomers`, `newCustomers`, `activeBuyingCustomers`, `avgOrdersPerBuyingCustomer`, `walkInSummary` for `customer_id IS NULL`), `rows` (paginated `topCustomers` ranked by net POS spend with `status: 'active' | 'archived'`, plus optional `invoicedBilledTotal` populated strictly when `financial_summaries:read` holds).
- **`PosProfitabilityReport`**: `summary` (`FM-15` `costedPosNetRevenueExTax`, `posCogs`, `posGrossProfit`, `posGrossMarginPct`, `uncostedSalesCount`, `uncostedReturnsCount`, `uncostedRevenue`), `separateOperatingExpensesTotal` (populated strictly when `financial_summaries:read` holds; `null` for Manager; never subtracted into "Net Profit"), `trendSeries`, `categoryBreakdown`, `rows` (paginated product profitability breakdown).

---

## 5. Audit Event Additions (`public.organization_audit_events`)

- **`event_type = 'report.exported'`**: Inserted exclusively inside `SECURITY DEFINER` RPC `public.log_report_export` (returning the created audit `UUID`) after payload generation and strictly **before** any CSV/PDF binary bytes are returned to the client. If audit creation fails, the export aborts fail-closed (`500 EXPORT_AUDIT_FAILED`, zero bytes delivered, no sensitive/SQL details leaked), ensuring every delivered export has an authoritative audit record (`SEC-006`). Metadata schema:
  ```json
  {
    "report_key": "sales | revenue | expenses | inventory | customers | profitability | executive_summary",
    "format": "csv | pdf",
    "from_date": "YYYY-MM-DD",
    "to_date": "YYYY-MM-DD",
    "row_count": 42,
    "filters": {}
  }
  ```

---

## 6. Validation & State Rules (`src/lib/validations/analytics.ts`)

- **Date Bounds**: Strict `YYYY-MM-DD` Proleptic Gregorian validation reusing `isStrictCalendarDate` (`src/lib/invoices/financial-calc.ts`), enforcing `toDate >= fromDate` and inclusive span `<= 731` days (`MAX_ANALYTICS_SPAN_DAYS`).
- **Period Presets**: `'today' | 'last_7_days' | 'this_month' | 'last_30_days' | 'this_year' | 'custom'` anchored to `organizations.timezone` via `getOrgLocalDateString`.
- **Pagination & Sorting**: `page >= 1`, `pageSize` bounded `1..100` (default `20`), strict Zod literal enum allowlists for `sortBy` per report (never interpolating raw user strings into SQL), deterministic tie-breaker `id DESC`/`ASC`.
- **Export Limits**: `MAX_CSV_EXPORT_ROWS = 10_000`; `exportReportSchema` validates `reportKey`, `format`, `fromDate`, `toDate`, and report-specific filter enums.
