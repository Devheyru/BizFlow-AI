# Database RPC Contracts: Feature 007 — Dashboard & Analytics

**Branch**: `007-dashboard-analytics` | **Date**: 2026-12-19 | **Spec**: [spec.md](../spec.md) | **Data Model**: [data-model.md](../data-model.md)

---

## 1. Mandatory Security, Snapshot & Arithmetic Preamble

Every Feature 007 PostgreSQL RPC (`9` RPCs total: `8` strictly read-only analytical/export RPCs + `1` export-audit RPC) MUST enforce all invariants below before accessing or aggregating any tenant table:

1. **Function Security Attributes**:
   ```sql
   LANGUAGE plpgsql
   SECURITY DEFINER
   SET search_path = pg_catalog, public, pg_temp
   ```
   Followed by:
   ```sql
   ALTER FUNCTION public.<fn_name>(...) OWNER TO postgres;
   REVOKE ALL ON FUNCTION public.<fn_name>(...) FROM PUBLIC, anon, service_role;
   GRANT EXECUTE ON FUNCTION public.<fn_name>(...) TO authenticated;
   ```
2. **Caller & Tenant Verification Order**:
   - Reject unauthenticated callers: `IF auth.uid() IS NULL THEN RAISE EXCEPTION USING ERRCODE = '08001', MESSAGE = 'UNAUTHENTICATED'; END IF;`
   - Resolve active organization (`id`, `currency`, `timezone`): `SELECT ... FROM public.organizations WHERE id = p_org_id AND is_active = TRUE` → else `P0001 ORGANIZATION_INACTIVE`.
   - Verify active membership: `EXISTS (SELECT 1 FROM public.organization_memberships WHERE organization_id = p_org_id AND user_id = auth.uid() AND status = 'active')` → else `P0002 MEMBERSHIP_INACTIVE`.
   - Verify required entry & domain permissions via `public.check_user_permission(p_org_id, auth.uid(), '<perm>')` → else `42501 INSUFFICIENT_PERMISSIONS`.
   - Validate calendar range (`p_from_date IS NOT NULL AND p_to_date IS NOT NULL AND p_to_date >= p_from_date AND (p_to_date - p_from_date + 1) <= 731`) → else `P0071 INVALID_DATE_RANGE`.
3. **Timezone, Half-Open Intervals & Precision**:
   - `v_tz := COALESCE(NULLIF(trim(v_org.timezone), ''), 'UTC');`
   - `v_org_today := (now() AT TIME ZONE v_tz)::DATE;`
   - `v_decimals := public.get_currency_exponent(v_org.currency);` (`0 | 2 | 3 | 4`, raises `P0009` if unsupported).
   - `TIMESTAMPTZ` bounds: `ts >= (p_from_date::timestamp AT TIME ZONE v_tz) AND ts < ((p_to_date + 1)::timestamp AT TIME ZONE v_tz)`.
   - `DATE` bounds: `col BETWEEN p_from_date AND p_to_date`.
   - Previous contiguous period: `v_days := (p_to_date - p_from_date) + 1; v_prev_from := p_from_date - v_days; v_prev_to := p_from_date - 1;`.
   - All numeric amounts rounded in PostgreSQL `NUMERIC` via `ROUND(val, v_decimals)` and serialized as `'FM9999999990.0000'` strings via `to_char(..., 'FM9999999990.0000')`.
4. **Zero Dynamic SQL (`SEC-007`) & Read-Only Guarantee (`FR-036`, `SEC-009`)**:
   - The `8` analytics and export-read RPCs (`2.1`–`2.8`) perform zero `INSERT`/`UPDATE`/`DELETE`/DDL/DML writes; `public.log_report_export` (`2.9`, inserting `'report.exported'` into `public.organization_audit_events`) is the sole authorized audit-log write exception. All RPCs use zero `EXECUTE format(...)` dynamic SQL; sorting uses typed static `CASE` branches with `id` tie-breakers.

---

## 2. RPC Catalog (9 Functions)

### 2.1 `public.get_dashboard_overview`
- **Signature**: `(p_org_id UUID, p_from_date DATE, p_to_date DATE) RETURNS JSONB`
- **Entry Permission**: `dashboard:read`
- **Internal Per-Section SQL Permission Gates** *(returns `NULL` JSON value when omitted — `SEC-005`)*:
  - `financial_summary` & `receivables_snapshot`: `check_user_permission(..., 'financial_summaries:read')` *(Owner & Admin only)*
  - `sales_summary`: `check_user_permission(..., 'reports:read') AND check_user_permission(..., 'sales:read')`
  - `profitability_summary`: `check_user_permission(..., 'analytics:profitability') AND check_user_permission(..., 'inventory:read_valuation') AND check_user_permission(..., 'products:read_cost') AND check_user_permission(..., 'sales:read')`
  - `inventory_snapshot` (counts + low-stock list): `check_user_permission(..., 'inventory:read')`
  - `inventory_snapshot.valuation`: `check_user_permission(..., 'inventory:read') AND check_user_permission(..., 'inventory:read_valuation') AND check_user_permission(..., 'products:read_cost')`
  - `customers_snapshot`: `check_user_permission(..., 'customers:read')`
  - `pending_refunds_snapshot`: `check_user_permission(..., 'reports:read') AND check_user_permission(..., 'refunds:read')`
  - `overdue_invoices_alerts`: `check_user_permission(..., 'invoices:read')` — projects top `10` individual overdue invoices (`status IN ('issued','partially_paid') AND due_date < v_org_today`, oldest `due_date ASC`) with per-invoice fields (`id`, `invoice_number`, `customer_name`, `due_date`, `days_overdue`, `status`, `currency`, `total_amount`, `paid_amount`, `outstanding_balance`) only, never aggregate receivable counts/sums/aging (which stay strictly behind `financial_summaries:read` inside `receivables_snapshot`).
  - `recent_sales`: `check_user_permission(..., 'sales:read')` *(never projects `unit_cost` or profit)*
  - `trend_series`: auto-granularity (`daily` `<= 31d`, `weekly` `32–180d`, `monthly` `> 180d`), projecting `pos_net_sales` only when `reports:read + sales:read`, and revenue/cash/expense series only when `financial_summaries:read`.
- **Snapshot Consistency**: Executes within one PostgreSQL function invocation (`REPEATABLE READ` compatible) over the same `v_org_today`, `from/to`, and `prev_from/prev_to` window.

### 2.2 `public.get_sales_analytics_report`
- **Signature**: `(p_org_id UUID, p_from_date DATE, p_to_date DATE, p_granularity TEXT, p_filters JSONB, p_sort_by TEXT, p_sort_dir TEXT, p_page INTEGER, p_page_size INTEGER) RETURNS JSONB`
- **Required Permissions**: `reports:read` AND `sales:read`
- **Conditional Gates**:
  - `tender_mix`: populated iff `check_user_permission(..., 'payments:read')`, else `null`
  - `refund_breakdown`: populated iff `check_user_permission(..., 'refunds:read')`, else `null`
- **Semantics (`FM-01`–`FM-08`)**:
  - `FM-01` (`pos_gross_sales`): non-voided `sales` (`status IN ('completed', 'partially_returned', 'returned')`).
  - `FM-02` (`pos_returns`): `sale_returns` joined to non-voided `sales`.
  - `FM-03` (`pos_net_sales`): `FM-01 - FM-02`.
  - `FM-04` (`pos_net_revenue_ex_tax`): `SUM(si.taxable_amount)` on non-voided sales in period minus `SUM(ROUND(sri.refund_amount * (si.taxable_amount / NULLIF(si.total_price, 0)), v_decimals))` on `sale_returns` in period.
  - `FM-05` (`voided`): `sales` where `voided_at` in period (`status = 'voided'`).
  - `FM-06` (`tx_count`, `atv`): `COUNT(*)` of non-voided sales; `atv = CASE WHEN tx_count > 0 THEN ROUND(fm01 / tx_count, v_decimals) ELSE 0 END`.
  - `FM-07` (`pos_net_collections`): `SUM(payments.amount)` in period minus `SUM(refunds.amount)` where `refunds.status = 'completed'` and `refunds.updated_at` in period.
  - `trend_series`: `generate_series` in `v_tz` zero-filled (`<= 366` daily buckets guard).
  - `top_products` & `category_breakdown`: net quantity & net gross/ex-tax revenue after deducting returns, preserving `"Uncategorized"` and archived categories (`status = 'archived'`).

### 2.3 `public.get_revenue_receivables_report`
- **Signature**: `(p_org_id UUID, p_from_date DATE, p_to_date DATE, p_granularity TEXT, p_sort_by TEXT, p_sort_dir TEXT, p_page INTEGER, p_page_size INTEGER) RETURNS JSONB`
- **Required Permissions**: `reports:read` AND `financial_summaries:read` *(strictly Owner & Admin; never accepts `invoice_payments:read` as a substitute)*
- **Semantics (`FM-04`, `FM-07`, `FM-09`–`FM-13`, `FR-017`)**:
  - `invoiced_revenue_ex_tax` (`FM-09`): `SUM(total_amount - tax_amount)` for `invoices` where `status IN ('issued', 'partially_paid', 'paid')` and `issue_date BETWEEN p_from_date AND p_to_date`. Also projects `invoiced_gross_total = SUM(total_amount)` matching Feature 006 `get_invoices_expenses_summary`.
  - `combined_revenue_ex_tax` (`FM-10`): `FM-04 + FM-09`.
  - `invoice_payments_collected` (`FM-11`) & `invoice_payment_methods`: `public.invoice_payments` where `status = 'recorded'` and `payment_date BETWEEN p_from_date AND p_to_date`, totaled and grouped by `payment_method`.
  - `total_cash_collected` (`FM-12`): `FM-07 + FM-11`.
  - `receivables_snapshot` (`FM-13`) & `overdue_aging_buckets` *(point-in-time `v_org_today`)*: `status IN ('issued', 'partially_paid')`, grouping `due_date < v_org_today` into `1_30`, `31_60`, `61_90`, `90_plus` `(v_org_today - due_date)` day buckets.

### 2.4 `public.get_expense_analytics_report`
- **Signature**: `(p_org_id UUID, p_from_date DATE, p_to_date DATE, p_granularity TEXT, p_filters JSONB, p_sort_by TEXT, p_sort_dir TEXT, p_page INTEGER, p_page_size INTEGER) RETURNS JSONB`
- **Required Permissions**: `reports:read` AND `financial_summaries:read`
- **Semantics (`FM-14`, `FR-018`–`FR-020`)**:
  - Strictly filters `lifecycle_status = 'active'` and `expense_date BETWEEN p_from_date AND p_to_date` (excluding `'voided'` and `'corrected'`).
  - Aggregates `net_total`, `tax_total`, `active_total`, `paid_total`, `unpaid_total`, `by_category` (preserving archived `expense_categories`), trend buckets, prior-period delta, and paginated rows (never projecting `expense_attachments` / signed URLs).

### 2.5 `public.get_inventory_analytics_report`
- **Signature**: `(p_org_id UUID, p_from_date DATE, p_to_date DATE, p_granularity TEXT, p_include_archived BOOLEAN, p_filters JSONB, p_sort_by TEXT, p_sort_dir TEXT, p_page INTEGER, p_page_size INTEGER) RETURNS JSONB`
- **Required Permissions**: `reports:read` AND `inventory:read`
- **Conditional Gates**:
  - `movements` (`FM-18`): `check_user_permission(..., 'inventory:history')`
  - `valuation` (`FM-17`) & row `cost_price`/`line_valuation`: `check_user_permission(..., 'inventory:read') AND check_user_permission(..., 'inventory:read_valuation') AND check_user_permission(..., 'products:read_cost')`
- **Semantics**: Computes `in_stock` / `low_stock` / `out_of_stock` counts inside PostgreSQL matching `calculateStockStatus`; sums `ROUND(GREATEST(inv.quantity, 0) * pc.cost_price, v_decimals)` over existing `product_costs` rows only, reporting `unvalued_products_count`; aggregates `stock_movements` (`FM-18`) by `movement_type` and date bucket without reading/exposing `stock_movement_costs` unless valuation permissions pass.

### 2.6 `public.get_customer_analytics_report`
- **Signature**: `(p_org_id UUID, p_from_date DATE, p_to_date DATE, p_sort_by TEXT, p_sort_dir TEXT, p_page INTEGER, p_page_size INTEGER) RETURNS JSONB`
- **Required Permissions**: `reports:read` AND `customers:read` AND `sales:read`
- **Conditional Gate**: `invoiced_billed_total` per customer populated iff `check_user_permission(..., 'financial_summaries:read')`, else `null`.
- **Semantics (`FM-19`)**: Excludes `customers.status = 'archived'` from `total_active_customers`; includes historical period orders for archived buyers with `customer_status = 'archived'`; isolates `customer_id IS NULL` into `walk_in_summary`.

### 2.7 `public.get_pos_profitability_report`
- **Signature**: `(p_org_id UUID, p_from_date DATE, p_to_date DATE, p_granularity TEXT, p_filters JSONB, p_sort_by TEXT, p_sort_dir TEXT, p_page INTEGER, p_page_size INTEGER) RETURNS JSONB`
- **Required Permissions**: `reports:read` AND `analytics:profitability` AND `inventory:read_valuation` AND `products:read_cost` AND `sales:read`
- **Conditional Gate**: `separate_operating_expenses_total` (`FM-14`) populated iff `check_user_permission(..., 'financial_summaries:read')`, else `null` (never combined into a "Net Profit" figure).
- **Semantics (`FM-15`)**:
  - `costed_pos_net_rev = ROUND(SUM(si.taxable_amount) FILTER (WHERE si.unit_cost IS NOT NULL) - SUM(ret_ex_tax) FILTER (WHERE si.unit_cost IS NOT NULL), v_decimals)`
  - `pos_cogs = ROUND(SUM(si.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL) - SUM(sri.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL AND sri.restock_to_inventory = TRUE), v_decimals)`
  - `pos_gross_profit = ROUND(costed_pos_net_rev - pos_cogs, v_decimals)`
  - `uncosted_revenue = ROUND(FM04 - costed_pos_net_rev, v_decimals)`
  - `uncosted_sales_count = COUNT(DISTINCT s.id) FILTER (WHERE s.created_at in range AND si.unit_cost IS NULL)`
  - `uncosted_returns_count = COUNT(DISTINCT sr.id) FILTER (WHERE sr.created_at in range AND si.unit_cost IS NULL)`

### 2.8 `public.get_report_export_rows`
- **Signature**: `(p_org_id UUID, p_report_key TEXT, p_from_date DATE, p_to_date DATE, p_filters JSONB, p_sort_by TEXT, p_sort_dir TEXT) RETURNS JSONB`
- **Required Permissions**: `reports:export` AND target report's exact permission set (e.g., `sales` → `reports:read + sales:read`; `revenue` / `expenses` → `reports:read + financial_summaries:read`; `inventory` → `reports:read + inventory:read` with valuation columns gated on `inventory:read_valuation + products:read_cost`; `customers` → `reports:read + customers:read + sales:read`; `profitability` → `reports:read + analytics:profitability + inventory:read_valuation + products:read_cost + sales:read`).
- **Bounds & Consistency**: Counts total matching rows first; if `total_count > 10000`, raises `P0090` (`EXPORT_ROW_LIMIT_EXCEEDED`). Otherwise returns `columns`, unpaginated ordered `rows` (`<= 10000`), and exact `summary_totals` reconciling 1:1 with the corresponding report RPC.

### 2.9 `public.log_report_export`
- **Signature**: `(p_org_id UUID, p_report_key TEXT, p_format TEXT, p_from_date DATE, p_to_date DATE, p_row_count INTEGER, p_filters JSONB) RETURNS UUID`
- **Required Permissions**: `reports:export` AND target report's exact permission set (enforced identically to `get_report_export_rows`)
- **Behavior & Fail-Closed Contract**: Validates caller (`auth.uid()`), active org, active membership, `p_report_key` (`sales | revenue | expenses | inventory | customers | profitability | executive_summary`), `p_format` (`csv | pdf`), `p_from_date`/`p_to_date`, and `p_row_count >= 0`; inserts `event_type = 'report.exported'` into `public.organization_audit_events` (`audit_events_insert_deny` blocks direct `authenticated` table inserts) and returns the non-null created audit event UUID. Executed synchronously **before** streaming binary export output; any SQL error or missing UUID forces the export route handler to fail closed (`500 EXPORT_AUDIT_FAILED`, zero bytes delivered).

---

## 3. Feature 007 Error Code Additions

| SQLSTATE | Constant Code | HTTP Status | Description |
|---|---|---|---|
| `08001` | `UNAUTHENTICATED` | `401` | Caller is unauthenticated (`auth.uid() IS NULL`) |
| `42501` | `INSUFFICIENT_PERMISSIONS` | `403` | Caller lacks required domain, cost, financial, report, or export permission |
| `P0001` | `ORGANIZATION_INACTIVE` | `403` | Organization does not exist or `is_active = false` |
| `P0002` | `MEMBERSHIP_INACTIVE` | `403` | Caller is not an active member |
| `P0009` | `INVALID_CURRENCY` | `422` | Unsupported ISO 4217 currency in `get_currency_exponent` |
| `P0071` | `INVALID_DATE_RANGE` | `422` | Missing date, malformed date, `toDate < fromDate`, or span `> 731` days |
| `P0090` | `EXPORT_ROW_LIMIT_EXCEEDED` | `422` | Export exceeds synchronous `10,000`-row cap (`FR-033`) |
