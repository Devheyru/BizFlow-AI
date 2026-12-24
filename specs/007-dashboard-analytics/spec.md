# Feature Specification: Dashboard & Analytics

**Feature ID**: 007  
**Feature Branch**: `007-dashboard-analytics`  
**Created**: 2026-12-19  
**Updated**: 2026-12-19 (Approved Project Owner Decisions `C1`–`C3` Incorporated & Audited)  
**Status**: Implemented & Verified on `007-dashboard-analytics` *(Historical Specification Preserved — see [Implementation Report](./implementation-report.md) & [Feature 007 Reference](../../docs/features/007-dashboard-analytics.md))*
**Development Phase**: Web MVP (Next.js App Router; shared domain service/Zod parity with planned Flutter Companion Client in Features 009–010)  
**Governing Documents**:
- [BizFlow AI Constitution v1.1.0](../../.specify/memory/constitution.md)
- [Master Project Blueprint](../../docs/MASTER_PROJECT_BLUEPRINT.md)
- [Feature 001 Specification — Auth & Organizations](../001-auth-organization/spec.md)
- [Feature 002 Specification — Employee Management & RBAC](../002-employee-rbac/spec.md)
- [Feature 003 Specification — Products & Categories](../003-products-categories/spec.md)
- [Feature 004 Specification — Inventory & Stock Management](../004-inventory-stock-management/spec.md)
- [Feature 005 Specification — Customers & Sales](../005-customers-sales/spec.md)
- [Feature 006 Specification — Invoices & Expenses](../006-invoices-expenses/spec.md)

**Input**: User description: `# BIZFLOW AI — FEATURE 007 MASTER SPECIFICATION PROMPT — Dashboard & Analytics` (with Approved Clarifications `C1: A`, `C2: A`, `C3: A`)

---

## 1. Feature Overview & Business Problem

### 1.1 Feature Overview
Feature 007 transforms BizFlow AI's tenant workspace home (`/[slug]/dashboard`, currently displaying only Feature 001 store configuration and access-level metadata in `src/app/[slug]/dashboard/page.tsx`) into a comprehensive, permission-aware **Business Overview Dashboard**, and introduces a dedicated **Analytics & Reports** workspace (`/[slug]/reports`) with authorized CSV and printable/PDF report exports.

Feature 007 integrates directly with the completed Feature 001–006 foundation without duplicating business logic, altering historical migrations, or bypassing established domain invariants:
- **Feature 001**: `public.organizations` (`currency`, `timezone`, `is_active`, `name`, `slug`), `public.organization_audit_events`, and server-side tenant context resolution (`resolveTenantContext`, `getTenantContext`, `get_tenant_context_payload`).
- **Feature 002**: `public.permissions`, `public.role_permissions`, `public.check_user_permission`, `public.get_permitted_organization_ids`, `hasPermission`, and `SYSTEM_PERMISSIONS` / `ROLE_PERMISSIONS`.
- **Feature 003**: `public.products`, `public.product_categories`, and `public.product_costs` (strictly gated by `products:read_cost`).
- **Feature 004**: `public.inventory`, `public.stock_movements`, `public.stock_movement_costs`, `getInventoryOverviewAction`, `getInventoryValuationSummaryAction`, `canViewValuation`, and `calculateStockStatus`.
- **Feature 005**: `public.customers`, `public.sales`, `public.sale_items` (including column-level-restricted `unit_cost` snapshots), `public.payments`, `public.sale_returns`, `public.sale_return_items`, and `public.refunds`.
- **Feature 006**: `public.invoices`, `public.invoice_items`, `public.invoice_payments`, `public.expense_categories`, `public.expenses`, `public.get_invoices_expenses_summary`, `getInvoicesExpensesSummaryAction`, `FinancialSummaryDashboard`, `summary-helpers.ts`, `financial-calc.ts`, `print-formatters.ts`, and `pdf-builder.ts` encoding/sanitization patterns.

### 1.2 Business Problem
With Features 001–006 complete, organizations actively record products, stock movements, POS checkouts, customer profiles, standalone invoices, and operational expenses, yet two visibility gaps remain:
1. `/[slug]/dashboard` renders only static Feature 001 metadata cards (`Store Configuration`, `Contact & Registration`, `Your Access Level`) with no operational KPIs, sales/revenue trends, inventory alerts, or recent transactions.
2. Feature 006 provides an invoice-and-expense operational summary inside `/[slug]/invoices` and `/[slug]/expenses` (`FinancialSummaryDashboard`), leaving owners, admins, and managers without unified cross-domain analytics, period-over-period comparisons, sales/customer/inventory-movement reporting, or authorized exports.
3. Businesses require mathematically unambiguous definitions so POS gross/net sales, ex-tax revenue, standalone invoice issuance, cash collected, open/overdue receivables, active expenses, and costed POS gross profit are never conflated, double-counted, or leaked to unauthorized roles.

### 1.3 Product Goals
- **PG-001 (Unified Overview Visibility)**: Deliver an accurate, permission-aware Business Overview Dashboard on `/[slug]/dashboard` combining period KPIs, period comparisons, trend charts, inventory alerts, overdue invoice alerts, and recent activity.
- **PG-002 (Multi-Domain Analytics & Reporting)**: Deliver dedicated Sales, Revenue & Receivables, Expense, Inventory & Stock Movements, Customer, and POS Profitability analytics and paginated reports under `/[slug]/reports`.
- **PG-003 (Financial Precision & Semantic Clarity)**: Define every financial metric with an explicit business meaning, authoritative SQL source, formula, tax basis, inclusion/exclusion rules, refund/reversal/correction treatment, PostgreSQL `NUMERIC` rounding, and organization-timezone boundaries.
- **PG-004 (Least-Privilege Security & Cost Isolation)**: Enforce server-side tenant resolution, RLS, granular RBAC permissions, and dual cost-permission gating (`inventory:read_valuation` AND `products:read_cost`) on every dashboard card, chart, report, and export.
- **PG-005 (Preserve & Reuse Existing Foundations)**: Reuse Feature 004 and Feature 006 calculations, timezone/currency helpers, and summary RPC semantics while leaving completed Feature 001–006 workflows intact.

---

## 2. User Personas & Stakeholders

Roles follow Feature 002 (`public.app_role`: `owner`, `admin`, `manager`, `cashier`) and granular `<resource>:<action>` permissions enforced server-side:

| Persona | Primary Goals in Feature 007 | Verified Access Scope (`C3` Approved) |
|---|---|---|
| **Owner** | Full oversight of combined ex-tax revenue, POS sales, cash collected, expenses, receivables, inventory valuation, POS gross profit, customer contribution, and CSV/PDF exports. | Automatic access to all registered Feature 007 permissions (unknown keys still fail closed). |
| **Admin** | Full operational and financial analytics, financial summaries, profitability analysis, and CSV/PDF exports. | Granted `dashboard:read`, `reports:read`, `analytics:profitability`, `reports:export`, and retains `financial_summaries:read` plus all domain/cost permissions. |
| **Manager** | Monitor POS sales analytics, product/category velocity, inventory & movement reports, customer insights, and costed POS profitability. | Granted `dashboard:read`, `reports:read`, `analytics:profitability` (with existing `inventory:read_valuation` + `products:read_cost`). Strictly denied `financial_summaries:read` and `reports:export` (preserving Feature 006 boundaries). |
| **Cashier** | View workspace home (`/[slug]/dashboard`), store context, POS shortcut, non-cost stock health counts (`inventory:read`), active customer count (`customers:read`), and recent POS sales (`sales:read`). | **New Feature 007 grant**: `dashboard:read` only (denied `reports:read`, `analytics:profitability`, `reports:export`). **Retained Feature 002–005 domain permissions** (unchanged): `products:read`, `categories:read`, `inventory:read`, `customers:read`, `customers:create`, `customers:update`, `sales:read`, `sales:create`, `returns:read`, `payments:read`. Strictly denied `financial_summaries:read`, `products:read_cost`, `inventory:read_valuation`, `invoices:*`, `invoice_payments:*`, `expenses:*`, and `refunds:read`. Dashboard widgets independently enforce domain permissions server-side: Cashier may see per-sale checkout rows (including per-sale `totalAmount`) in Recent POS Sales under existing `sales:read`, while receiving zero aggregate store revenue, sales KPI totals, cash collected, trend series, expense, profit, cost, valuation, or invoice figures. |
| **Custom / Future Role** | Evaluated deterministically per individual `<resource>:<action>` key in `public.role_permissions`, never by role name string heuristics. | Fail-closed (`false`) unless explicit permission key(s) are granted. |

---

## 3. Clarification Record (Approved Project Owner Decisions)

All critical business, financial, RBAC, and export ambiguities have been explicitly resolved and approved by the Project Owner on **2026-12-19**:

| ID | Topic | Approved Decision | Mandatory Specification Impact |
|---|---|---|---|
| **C1** | **Revenue Definition & Tax Presentation (POS vs. Standalone Invoices)** | **Option A Approved** | • **POS Net Revenue (ex-tax)** (`FM-04`) and **Invoiced Revenue (ex-tax, issued/partially_paid/paid)** (`FM-09`) are reported separately.<br>• **Combined Revenue (ex-tax)** (`FM-10`) = `POS Net Revenue (ex-tax) + Invoiced Revenue (ex-tax)`.<br>• **POS Gross Sales** (`FM-01`) and **POS Net Sales** (`FM-03`) remain separately labeled as **tax-inclusive**.<br>• **Total Cash Collected** (`FM-12`) is strictly separate from revenue and equals `POS Net Collections + Recorded Invoice Payments Collected`, keeping both channels distinguishable.<br>• Unpaid issued invoices MUST NEVER be represented as collected cash. |
| **C2** | **Profitability Scope (POS Gross Profit vs. Net Profit)** | **Option A Approved** | • Support **POS Gross Profit** (`FM-15`) strictly over costed POS items (`sale_items.unit_cost IS NOT NULL`): `POS Net Revenue (ex-tax, costed) − POS COGS`.<br>• Exclude items with `unit_cost IS NULL` from costed COGS and costed revenue; NEVER interpret missing costs as zero.<br>• Explicitly disclose `uncostedSalesCount`, `uncostedReturnsCount`, and `uncostedRevenueAmount` alongside costed coverage.<br>• **Exclude Accounting Net Profit** as unsupported by the schema (`invoice_items` has no `unit_cost`; no GL/depreciation/AP ledger).<br>• Display **Active Operating Expenses** (`FM-14`) separately; NEVER imply `POS Gross Profit − Active Expenses` is complete business net profit. |
| **C3** | **RBAC Permissions, Reporting, Exports & API Scope** | **Option A Approved** | • Register `dashboard:read` (all roles; dashboard widgets independently gated by domain/financial permissions).<br>• Register `reports:read` (Owner, Admin, Manager).<br>• Register `analytics:profitability` (Owner, Admin, Manager — additionally requiring both `inventory:read_valuation` and `products:read_cost`).<br>• Register `reports:export` (Owner and Admin only).<br>• Support **CSV exports** (UTF-8 with BOM + formula-injection neutralization) and **printable/PDF summary reports**.<br>• Preserve `financial_summaries:read` as **Owner and Admin only**.<br>• Defer `/api/v1` REST endpoints to mobile Features 009–010 while structuring shared Zod schemas and server services cleanly for parity. |

---

## 4. Authoritative Data Sources & Financial Metric Definitions

### 4.1 Verified Existing Data Sources (Features 001–006)
All Feature 007 read operations MUST query exclusively from verified existing tables and RPCs (plus read-only Feature 007 aggregation RPCs), without modifying historical migrations or introducing shadow transactional tables:

| Domain | Authoritative Table(s) / RPC(s) | Verified Columns, Statuses & Security Notes |
|---|---|---|
| **Tenant & Localization** | `public.organizations`, `get_tenant_context_payload` | `id`, `slug`, `currency` (ISO 4217 validated via `get_currency_exponent`), `timezone` (IANA string, default `'UTC'`), `is_active`. |
| **Catalog** | `public.products`, `public.product_categories`, `public.product_costs` | `products.status` (`'active'`, `'inactive'`, `'archived'`), `selling_price`, `category_id`, `unit_of_measure`; `product_costs.cost_price` (RLS gated by `products:read_cost`). |
| **Inventory** | `public.inventory`, `public.stock_movements`, `public.stock_movement_costs`, `getInventoryOverviewAction` | `inventory.quantity`, `reorder_point`; `stock_movements.movement_type` (`'initial'`, `'restock'`, `'adjustment'`, `'damage'`, `'loss'`, `'internal_use'`, `'sale'`, `'return'`), `quantity_delta`, `created_at`; `stock_movement_costs.unit_cost` (RLS dual-gated: `inventory:read_valuation` AND `products:read_cost`). |
| **Customers** | `public.customers` | `id`, `name`, `status` (`'active'`, `'archived'`), `created_at`. |
| **POS Sales & Tenders** | `public.sales`, `public.sale_items`, `public.payments` | `sales.status` (`'completed'`, `'voided'`, `'partially_returned'`, `'returned'`), `payment_status` (`'paid'`, `'partially_refunded'`, `'refunded'`), `subtotal`, `order_discount_amount`, `tax_amount`, `total_amount`, `created_at`, `voided_at`; `sale_items`: `quantity`, `unit_price`, `unit_cost NUMERIC(14,4) NULL` (direct column `SELECT` revoked from `authenticated`—readable only inside `SECURITY DEFINER` RPCs enforcing dual cost gate), `taxable_amount`, `allocated_tax_amount`, `total_price`; `payments`: `payment_method` (`'cash'`, `'card'`, `'bank_transfer'`, `'other'`), `amount`, `created_at`. |
| **POS Returns & Refunds** | `public.sale_returns`, `public.sale_return_items`, `public.refunds` | `sale_returns.total_refund_amount`, `created_at`; `sale_return_items`: `sale_item_id`, `quantity`, `refund_amount`, `restock_to_inventory`; `refunds`: `status` (`'completed'`, `'pending'`, `'failed'`), `refund_method`, `amount`, `return_id` (`NULL` for void-sale refunds, non-`NULL` for return refunds), `created_at`, `updated_at`. |
| **Invoices & Collections** | `public.invoices`, `public.invoice_items`, `public.invoice_payments`, `get_invoices_expenses_summary` | `invoices.status` (`'draft'`, `'issued'`, `'partially_paid'`, `'paid'`, `'cancelled'`), `issue_date DATE`, `due_date DATE`, `taxable_amount`, `tax_amount`, `total_amount`, `paid_amount`, `outstanding_balance`; `invoice_items` has **no `unit_cost` column**; `invoice_payments`: `status` (`'recorded'`, `'reversed'`), `payment_date DATE`, `payment_method`, `amount`. |
| **Expenses** | `public.expenses`, `public.expense_categories`, `get_invoices_expenses_summary` | `expenses.lifecycle_status` (`'active'`, `'voided'`, `'corrected'`), `payment_status` (`'unpaid'`, `'paid'`), `net_amount`, `tax_amount`, `total_amount`, `expense_date DATE`, `payment_date DATE NULL`, `payment_method`, `supersedes_expense_id`, `corrected_by_expense_id`. |

### 4.2 Existing Feature 006 Summary Reuse Contract
Feature 006 already provides `public.get_invoices_expenses_summary(p_org_id, p_from_date, p_to_date)` (`20261128000026_invoices_expenses_schema.sql`), `getInvoicesExpensesSummaryAction` (`src/actions/financial-summary-actions.ts`), `FinancialSummaryDashboard` (`src/components/financials/financial-summary-dashboard.tsx`), `summary-helpers.ts`, `financial-calc.ts`, and `print-formatters.ts`:
1. **Preserved in Feature 006**: The inline operational summary panels inside `/[slug]/invoices` and `/[slug]/expenses` remain owned by Feature 006 and MUST continue to function without behavioral changes or permission regression (`financial_summaries:read` for Owner & Admin only).
2. **Reused by Feature 007**: Feature 007 MUST reuse `get_invoices_expenses_summary` (or identical SQL filter semantics), `summary-helpers.ts` (`resolveDefaultSummaryDateRange`, `getSummaryDatePresetRange`, `shiftCalendarDate`), `financial-calc.ts` (`getOrgLocalDateString`, `isStrictCalendarDate`, `validateAuthoritativeCurrency`, `getAuthoritativeCurrencyExponent`), `print-formatters.ts` (`formatExactCurrency`, `validateAndScaleBigInt`, `InvalidFinancialValueError`), and `pdf-builder.ts` WinAnsi/exact-decimal formatting primitives.

### 4.3 Mandatory Financial & Operational Metric Definitions (`FM-01`–`FM-19`)
All monetary calculations MUST execute in PostgreSQL `NUMERIC` and round to `e = public.get_currency_exponent(organizations.currency)` (`0`, `2`, `3`, or `4` decimal places). Empty datasets MUST return `0` (or `NULL` for undefined ratios like `% change` / `gross_margin_pct` when denominator is `0`). All queries MUST scope strictly to server-resolved `organization_id`.

#### Metric Specification Matrix (All 13 Required Attributes)

1. **`FM-01`: POS Gross Sales (Tax-Inclusive)**
   - **Business Meaning**: Total tax-inclusive billed value of non-voided POS checkout transactions created in the period, before deducting customer returns.
   - **Authoritative Source & Statuses**: `public.sales` where `status IN ('completed', 'partially_returned', 'returned')`.
   - **Exact Formula & Rounding**: `ROUND(COALESCE(SUM(total_amount), 0.0000), e)`.
   - **Currency & Precision**: `organizations.currency`; PostgreSQL `NUMERIC(14,4)` summed exactly then rounded to `e`.
   - **Date/Time Interpretation**: Period-based on `sales.created_at` in `organizations.timezone` (`[from, to]` inclusive calendar days).
   - **Inclusion / Exclusion**: Includes `completed`, `partially_returned`, `returned`; excludes `voided`.
   - **Refund / Reversal Treatment**: Voided sales excluded entirely; merchandise returns are NOT subtracted here (they appear in `FM-02` and are subtracted in `FM-03`).
   - **Tenant & Permission Scope**: `organization_id` server-resolved; requires `reports:read` + `sales:read`.
   - **Empty Data & Test Scenarios**: Returns `0`; tested with completed, partial-return, full-return, and voided sales + JPY/KWD/USD rounding.

2. **`FM-02`: POS Returns (Tax-Inclusive)**
   - **Business Meaning**: Total gross (tax-inclusive) value of customer returns processed in the period against POS sales.
   - **Authoritative Source & Statuses**: `public.sale_returns` joined to `public.sales` (`sales.status <> 'voided'`).
   - **Exact Formula & Rounding**: `ROUND(COALESCE(SUM(sr.total_refund_amount), 0.0000), e)`.
   - **Currency & Precision**: `organizations.currency`; `NUMERIC` rounded to `e`.
   - **Date/Time Interpretation**: Period-based on `sale_returns.created_at` in `organizations.timezone`.
   - **Inclusion / Exclusion**: Includes all `sale_returns` processed in period; excludes void-sale refunds (which have `return_id IS NULL` and correspond to `voided` sales).
   - **Refund / Reversal Treatment**: Reflects return transaction value regardless of whether the resulting outbound refund is `completed`, `pending`, or replaced after `failed`.
   - **Tenant & Permission Scope**: `organization_id`; requires `reports:read` + `sales:read` (return detail views additionally check `returns:read`).
   - **Empty Data & Test Scenarios**: Returns `0`; tested with partial return, multi-return residual rounding, and cross-period return.

3. **`FM-03`: POS Net Sales (Tax-Inclusive)**
   - **Business Meaning**: Net tax-inclusive POS sales activity in the period after subtracting returns processed in the period.
   - **Authoritative Source & Statuses**: Derived from `FM-01` (`public.sales`) and `FM-02` (`public.sale_returns`).
   - **Exact Formula & Rounding**: `ROUND(FM-01 - FM-02, e)`. (Note: can be negative in a period if cross-period returns exceed new sales.)
   - **Currency & Precision**: `organizations.currency`; `NUMERIC` rounded to `e`.
   - **Date/Time Interpretation**: Period-based (`sales.created_at` and `sale_returns.created_at` in `organizations.timezone`).
   - **Inclusion / Exclusion / Refund Treatment**: Excludes voided sales (`FM-05`); deducts returns (`FM-02`).
   - **Tenant & Permission Scope**: `organization_id`; requires `reports:read` + `sales:read`.
   - **Empty Data & Test Scenarios**: Returns `0`; tested for same-period return, cross-period negative net sales, and `0`-value promotional sales.

4. **`FM-04`: POS Net Revenue (Ex-Tax)** *(Approved `C1` Option A)*
   - **Business Meaning**: POS commercial revenue excluding collected sales tax/VAT, net of the ex-tax portion of returns processed in the period.
   - **Authoritative Source & Statuses**: `public.sale_items` (`si`) joined to `public.sales` (`s`, `s.status <> 'voided'`) minus ex-tax return deductions from `public.sale_return_items` (`sri`) joined to `public.sale_returns` (`sr`) and `public.sale_items` (`si`).
   - **Exact Formula & Rounding**:
     - Verified SQL invariant (`execute_sale`): for every `sale_items` row, `si.total_price = si.taxable_amount + si.allocated_tax_amount`, so `si.taxable_amount` is always the exact ex-tax net amount (under both `is_tax_inclusive = true` and `false`).
     - Ex-tax return portion per `sri`: `CASE WHEN si.total_price > 0 THEN sri.refund_amount * (si.taxable_amount / si.total_price) ELSE 0.0000 END`.
     - `FM-04 = ROUND(COALESCE(SUM(si.taxable_amount), 0) - COALESCE(SUM(ret_ex_tax), 0), e)`.
   - **Currency & Precision**: `organizations.currency`; unrounded `NUMERIC` ratio summed before final `ROUND(..., e)` to avoid intermediate rounding drift.
   - **Date/Time Interpretation**: Period-based (`s.created_at` for sales, `sr.created_at` for returns, in `organizations.timezone`).
   - **Inclusion / Exclusion / Refund Treatment**: Excludes `s.status = 'voided'`; excludes collected sales tax (`allocated_tax_amount`); deducts ex-tax return amounts.
   - **Tenant & Permission Scope**: `organization_id`; requires `reports:read` + `sales:read` (and `financial_summaries:read` on Combined Revenue Overview cards per §7.4).
   - **Empty Data & Test Scenarios**: Returns `0`; tested across tax-inclusive (10%), tax-exclusive (15%), zero-tax, and partial-return cases.

5. **`FM-05`: POS Voided Sales**
   - **Business Meaning**: Count and tax-inclusive gross value of POS sales cancelled via `void_sale` during the period.
   - **Authoritative Source & Statuses**: `public.sales` where `status = 'voided'`.
   - **Exact Formula & Rounding**: `void_count = COUNT(*)`; `void_total = ROUND(COALESCE(SUM(total_amount), 0.0000), e)`.
   - **Currency & Precision / Timezone**: `organizations.currency`; `NUMERIC` rounded to `e`; period-based on `sales.voided_at` in `organizations.timezone`.
   - **Inclusion / Exclusion / Reversal**: Excluded from `FM-01`, `FM-03`, `FM-04`, `FM-06`; reported strictly as an audit/operational cancellation indicator.
   - **Tenant & Permission Scope**: `organization_id`; requires `reports:read` + `sales:read`.
   - **Empty Data & Test Scenarios**: Returns `0` / `0.00`; tested when sale is created in Period 1 and voided in Period 2.

6. **`FM-06`: POS Transaction Count & Average Transaction Value (ATV)**
   - **Business Meaning**: Count of non-voided POS checkout transactions and average gross transaction value.
   - **Authoritative Source & Statuses**: `public.sales` (`status IN ('completed', 'partially_returned', 'returned')`).
   - **Exact Formula & Rounding**: `tx_count = COUNT(*)`; `atv_gross = CASE WHEN tx_count > 0 THEN ROUND(FM-01 / tx_count, e) ELSE 0.0000 END`.
   - **Date/Time & Scope**: Period-based (`sales.created_at` in `organizations.timezone`); requires `reports:read` + `sales:read`.
   - **Empty Data & Test Scenarios**: `tx_count = 0`, `atv_gross = 0` (no division by zero).

7. **`FM-07`: POS Tender Collections & Net POS Cash/Tender Collections**
   - **Business Meaning**: Distinguishes **(a) Active Sales Payment Mix** (tenders on non-voided sales for Sales Analytics) from **(b) Gross POS Tenders Received** (`payments` across all POS sales) minus **Completed POS Refunds** (`FM-08`) = **POS Net Collections** (used in `FM-12` Cash Collected so voided sales + completed void refunds net to zero cleanly).
   - **Authoritative Source & Statuses**: `public.payments` (`p`) + `public.sales` (`s`) + `public.refunds` (`r`).
   - **Exact Formula & Rounding**:
     - `(a) Active Sales Tender Breakdown`: `ROUND(COALESCE(SUM(p.amount), 0), e)` where `s.status <> 'voided'` and `p.created_at` in period, grouped by `p.payment_method`.
     - `(b) Gross POS Tenders Received`: `ROUND(COALESCE(SUM(p.amount), 0), e)` for all `p.created_at` in period (regardless of later void).
     - `POS Net Collections = ROUND(Gross POS Tenders Received - FM-08_Completed_Refunds, e)`.
   - **Currency / Timezone / Permissions**: `organizations.currency`; `p.created_at` and `r.updated_at` in `organizations.timezone`; requires `reports:read` + `payments:read` (and `refunds:read` for refund breakdown; `financial_summaries:read` for overview cash-collected KPI).
   - **Empty Data & Test Scenarios**: Returns `0`; tested with split cash+card tender, cash change (`amount` stored net of `change_due`, never `amount_tendered`), and voided card sale with pending→completed refund.

8. **`FM-08`: POS Completed Refunds & Pending Refund Obligations**
   - **Business Meaning**: Separates settled outbound POS refunds (`status = 'completed'`) from open external refund liabilities (`status = 'pending'`), excluding `status = 'failed'` rows.
   - **Authoritative Source & Statuses**: `public.refunds` (`status = 'completed'` vs `'pending'`; excludes `'failed'`).
   - **Exact Formula & Rounding**: `completed_refunds = ROUND(COALESCE(SUM(amount), 0), e)` (period-based by `updated_at`, which captures both immediate cash refund creation and `confirm_refund_reimbursement` settlement timestamp); `pending_refunds = ROUND(COALESCE(SUM(amount), 0), e)` (point-in-time).
   - **Refund / Reversal Treatment**: When a `pending` non-cash refund fails (`status = 'failed'`) and is replaced via `issue_replacement_refund`, only the active replacement row (`pending` or `completed`) is counted—never the `failed` predecessor.
   - **Tenant & Permission Scope**: `organization_id`; requires `refunds:read` (plus `reports:read` in Reports).
   - **Empty Data & Test Scenarios**: Returns `0`; tested with failed refund + replacement cash refund lineage.

9. **`FM-09`: Invoiced Revenue (Ex-Tax) & Gross Invoiced Value** *(Approved `C1` Option A & Feature 006 Reuse)*
   - **Business Meaning**: Standalone customer billing revenue recognized on invoice issuance (excluding collected invoice tax/VAT for ex-tax revenue, while preserving Feature 006's `issued_total` tax-inclusive figure).
   - **Authoritative Source & Statuses**: `public.invoices` where `status IN ('issued', 'partially_paid', 'paid')` (excludes `'draft'` and `'cancelled'`).
   - **Exact Formula & Rounding**:
     - Verified SQL invariant (`_f006_compute_invoice_totals`): for every invoice, `total_amount - tax_amount` is the exact ex-tax billed revenue across tax-inclusive, tax-exclusive, tax-exempt, and mixed taxable/non-taxable lines.
     - `Invoiced Revenue (Ex-Tax) = ROUND(COALESCE(SUM(total_amount - tax_amount), 0.0000), e)`.
     - `Gross Invoiced Value (Tax-Inclusive) = ROUND(COALESCE(SUM(total_amount), 0.0000), e)` (matches `get_invoices_expenses_summary.period_invoices.issued_total`).
   - **Date/Time & Exclusion Rules**: Period-based on `invoices.issue_date BETWEEN p_from_date AND p_to_date`; excludes `'draft'` and `'cancelled'`.
   - **Tenant & Permission Scope**: `organization_id`; requires `financial_summaries:read` (Owner & Admin only).
   - **Empty Data & Test Scenarios**: Returns `0`; tested with draft, issued, partially_paid, paid, cancelled, tax-inclusive, and tax-exempt invoices.

10. **`FM-10`: Combined Revenue (Ex-Tax)** *(Approved `C1` Option A)*
    - **Business Meaning**: Total organization accrual ex-tax revenue across both non-overlapping commercial channels (`POS Net Revenue Ex-Tax` + `Invoiced Revenue Ex-Tax`).
    - **Authoritative Source & Statuses**: Derived from `FM-04` and `FM-09`.
    - **Exact Formula & Rounding**: `ROUND(FM-04 + FM-09, e)`.
    - **Inclusion / Exclusion**: Strictly ex-tax; never mixes tax-inclusive POS totals with invoices; never counts unpaid invoices as cash; zero double-counting because Feature 006 invoices never generate `sales` rows.
    - **Tenant & Permission Scope**: `organization_id`; requires `financial_summaries:read` (Owner & Admin only, preventing unauthorized roles from inferring invoice revenue via combined totals).
    - **Empty Data & Test Scenarios**: Returns `0`; tested with simultaneous POS sales and issued invoices verifying exact sum `FM-04 + FM-09`.

11. **`FM-11`: Invoice Payments Collected** *(Feature 006 Reuse)*
    - **Business Meaning**: Actual recorded customer payments collected against standalone invoices during the period, plus period-level breakdown by `payment_method` (`cash`, `card`, `bank_transfer`, `other`).
    - **Authoritative Source & Statuses**: `public.invoice_payments` where `status = 'recorded'` (excludes `'reversed'`).
    - **Exact Formula & Rounding**: `ROUND(COALESCE(SUM(amount), 0.0000), e)` (matches `get_invoices_expenses_summary.period_invoices.collected_payments_total`), grouped by `payment_method` for method breakdown.
    - **Date/Time & Reversal Treatment**: Period-based on `invoice_payments.payment_date BETWEEN p_from_date AND p_to_date`; reversed payments (`status = 'reversed'`) are strictly excluded.
    - **Tenant & Permission Scope**: `organization_id`; period-aggregated totals and payment-method breakdowns strictly require `financial_summaries:read` (Owner/Admin only, matching `get_invoices_expenses_summary`, plus `reports:read` on `/[slug]/reports`). Feature 006 `invoice_payments:read` (held by Manager) governs per-invoice payment history and receipt inspection only and MUST NOT grant access to Feature 006/007 aggregated financial summary metrics or breakdowns.
    - **Empty Data & Test Scenarios**: Returns `0`; tested with partial payments, cross-month payments on prior-month invoices, reversed payments, and Manager denial (`FORBIDDEN` / hidden financial summary breakdown).

12. **`FM-12`: Total Cash Collected (Net)** *(Approved `C1` Option A)*
    - **Business Meaning**: Total actual tender/cash inflows collected across POS and Invoices during the period, net of completed POS refunds. Strictly distinct from Revenue (`FM-10`) and Issued Invoices (`FM-09`). Unpaid issued invoices contribute `0`.
    - **Authoritative Source & Statuses**: `FM-07` (`POS Net Collections`) + `FM-11` (`Invoice Payments Collected`).
    - **Exact Formula & Rounding**: `ROUND((pos_gross_tenders - completed_refunds) + invoice_payments_collected, e)`.
    - **Currency / Timezone / Scope**: `organizations.currency`; org timezone; requires `financial_summaries:read` (Owner & Admin only).
    - **Empty Data & Test Scenarios**: Returns `0`; tested when an unpaid `$200` invoice is issued (Cash Collected remains `0` until `record_invoice_payment` runs) and when a POS sale is voided and refunded.

13. **`FM-13`: Open & Overdue Receivables** *(Feature 006 Reuse)*
    - **Business Meaning**: Point-in-time unpaid customer invoice balances as of `org_today`, independent of selected period filter dates.
    - **Authoritative Source & Statuses**: `public.invoices` where `status IN ('issued', 'partially_paid')`; Overdue additionally requires `due_date < v_org_today`.
    - **Exact Formula & Rounding**: `open_balance = ROUND(COALESCE(SUM(outstanding_balance), 0), e)`; `overdue_balance = ROUND(COALESCE(SUM(outstanding_balance) FILTER (WHERE due_date < v_org_today), 0), e)` (matches `get_invoices_expenses_summary.current_receivables`).
    - **Date/Time & Scope**: **Point-in-time** (`as_of_date = (now() AT TIME ZONE org.timezone)::DATE`); requires `financial_summaries:read` (Owner & Admin only).
    - **Empty Data & Test Scenarios**: Returns `0`; tested across midnight boundary in negative UTC offset timezone and across filter date changes (receivables stay constant).

14. **`FM-14`: Active Operating Expenses (Total, Paid, Unpaid, By Category)** *(Feature 006 Reuse & `C2` Option A)*
    - **Business Meaning**: Valid operational business expenses in the period, split into settled (`paid`) vs. unsettled (`unpaid`) and grouped by category, displayed separately from POS Gross Profit.
    - **Authoritative Source & Statuses**: `public.expenses` (`e`) joined to `public.expense_categories` (`c`) where `e.lifecycle_status = 'active'` (strictly excludes `'voided'` and `'corrected'`).
    - **Exact Formula & Rounding**:
      - `active_total = ROUND(COALESCE(SUM(e.total_amount), 0), e)`
      - `paid_total = ROUND(COALESCE(SUM(e.total_amount) FILTER (WHERE e.payment_status = 'paid'), 0), e)`
      - `unpaid_total = ROUND(COALESCE(SUM(e.total_amount) FILTER (WHERE e.payment_status = 'unpaid'), 0), e)`
      - `net_subtotal = ROUND(COALESCE(SUM(e.net_amount), 0), e)`, `tax_subtotal = ROUND(COALESCE(SUM(e.tax_amount), 0), e)` (exposed in Expense Analytics detail).
    - **Date/Time & Correction Treatment**: Period-based on `e.expense_date BETWEEN p_from_date AND p_to_date`; `correct_paid_expense` marks the original row `'corrected'` and creates one `'active'` `'paid'` replacement row, so filtering `lifecycle_status = 'active'` guarantees zero double-counting. Preserves archived categories for historical expenses.
    - **Tenant & Permission Scope**: `organization_id`; requires `financial_summaries:read` (Owner & Admin only).
    - **Empty Data & Test Scenarios**: Returns `0`; tested with paid, unpaid, voided, corrected+replacement expenses, and archived expense categories.

15. **`FM-15`: POS Cost of Goods Sold (COGS) & POS Gross Profit** *(Approved `C2` Option A)*
    - **Business Meaning**: Gross profit generated on **costed POS sales items** (`sale_items.unit_cost IS NOT NULL`) after deducting COGS net of restocked return quantities. Uncosted POS items (`unit_cost IS NULL`) are strictly excluded from costed revenue and COGS, never defaulted to zero, and disclosed separately via `uncostedSalesCount`, `uncostedReturnsCount`, and `uncostedRevenueAmount`.
    - **Authoritative Source & Statuses**: `public.sale_items` (`si`) + `public.sales` (`s`, `s.status <> 'voided'`) + `public.sale_return_items` (`sri`) + `public.sale_returns` (`sr`). Accessed exclusively via `SECURITY DEFINER` PostgreSQL RPC enforcing authorization before reading `si.unit_cost`.
    - **Exact Formula & Rounding**:
      - **Costed POS Net Revenue (Ex-Tax)**: `FM-04` restricted strictly to `si.unit_cost IS NOT NULL`:
        `costed_pos_net_rev = ROUND(COALESCE(SUM(si.taxable_amount) FILTER (WHERE si.unit_cost IS NOT NULL), 0) - COALESCE(SUM(ret_ex_tax) FILTER (WHERE si.unit_cost IS NOT NULL), 0), e)`.
      - **POS COGS**: Outbound cost on non-voided costed sales in period minus recovered cost on restocked returns (`sri.restock_to_inventory = true`) of costed items in period:
        `pos_cogs = ROUND(COALESCE(SUM(si.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL), 0) - COALESCE(SUM(sri.quantity * si.unit_cost) FILTER (WHERE si.unit_cost IS NOT NULL AND sri.restock_to_inventory = TRUE), 0), e)`.
        *(Note: Damaged/non-restocked returns with `restock_to_inventory = false` reduce revenue via `FM-04` without recovering inventory cost, accurately reflecting unrecovered cost.)*
      - **POS Gross Profit**: `pos_gross_profit = ROUND(costed_pos_net_rev - pos_cogs, e)`.
      - **POS Gross Margin %**: `CASE WHEN costed_pos_net_rev > 0 THEN ROUND((pos_gross_profit / costed_pos_net_rev) * 100, 1) ELSE NULL END`.
      - **Uncosted Coverage Disclosure**:
        - `uncosted_revenue` (`uncostedRevenueAmount`): `ROUND(FM-04 - costed_pos_net_rev, e)` — equivalently `SUM(si.taxable_amount)` for non-voided sales in period where `si.unit_cost IS NULL`, minus `SUM(ret_ex_tax)` for `sale_returns` in period referencing `si.unit_cost IS NULL` (ensuring `costed_pos_net_rev + uncosted_revenue = FM-04` exactly to the minor unit, including negative `uncosted_revenue` when cross-period returns of uncosted items exceed current-period uncosted sales).
        - `uncosted_sales_count` (`uncostedSalesCount`): `COUNT(DISTINCT s.id)` of non-voided sales with `s.created_at` in period having `>= 1` `sale_items` row with `si.unit_cost IS NULL`.
        - `uncosted_returns_count` (`uncostedReturnsCount`): `COUNT(DISTINCT sr.id)` of `sale_returns` with `sr.created_at` in period (excluding any return linked to a voided sale) having `>= 1` `sale_return_items` row whose linked `sale_items` row has `si.unit_cost IS NULL`. Always computed and returned alongside `uncosted_sales_count` and `uncosted_revenue` so cross-period returns of previously uncosted items are explicitly accounted for (even when `uncosted_sales_count = 0`) without double-counting returns against sales or defaulting missing costs to zero.
    - **Tenant & Permission Scope**: `organization_id`; requires `analytics:profitability` AND `inventory:read_valuation` AND `products:read_cost` AND `sales:read` (plus `dashboard:read` on Dashboard or `reports:read` in Reports).
    - **Empty Data & Test Scenarios**: Returns `0` (`gross_margin_pct = NULL`, `uncosted_sales_count = 0`, `uncosted_returns_count = 0`); tested with 100% costed items, mixed costed+uncosted items (verifying `costed + uncosted = FM-04` and zero-cost fabrication prevention), cross-period return of prior uncosted item (`uncosted_sales_count = 0`, `uncosted_returns_count = 1`, negative `uncosted_revenue` reconciling to `FM-04`), multiple partial returns on the same uncosted sale (counting distinct `sr.id` without double-counting), restocked vs. non-restocked returns, and dual-permission denial.

16. **`FM-16`: Accounting Net Profit** *(Approved `C2` Option A — Excluded)*
    - **Status**: **Explicitly Excluded / Unsupported**. Because `invoice_items` has no `unit_cost` column, invoices support custom non-inventory services, POS items may lack cost snapshots, and no General Ledger/depreciation/AP accrual model exists, Feature 007 MUST NOT compute or display "Net Profit" or imply that `POS Gross Profit − Active Operating Expenses` equals total business net profit.

17. **`FM-17`: Inventory Status Counts & Asset Valuation** *(Feature 004 Reuse)*
    - **Business Meaning**: Point-in-time product stock health (`in_stock`, `low_stock`, `out_of_stock`) and replacement-cost asset valuation of on-hand inventory.
    - **Authoritative Source & Statuses**: `public.inventory` + `public.products` (`status <> 'archived'` by default) + `public.product_costs` (via `getInventoryOverviewAction` / `getInventoryValuationSummaryAction` or authorized valuation RPC).
    - **Exact Formula & Rounding**:
      - `out_of_stock`: `quantity <= 0`
      - `low_stock`: `quantity > 0 AND reorder_point IS NOT NULL AND reorder_point > 0 AND quantity <= reorder_point`
      - `in_stock`: `quantity > 0 AND (reorder_point IS NULL OR reorder_point <= 0 OR quantity > reorder_point)`
      - `total_valuation`: `ROUND(SUM(GREATEST(quantity, 0) * cost_price), e)` across valued products (`product_costs` row exists), omitting unvalued items and reporting `unvaluedProductsCount`.
    - **Date/Time & Permission Scope**: **Point-in-time** (`as_of_date = org_today`); counts require `inventory:read`; inventory valuation strictly requires `inventory:read` AND `inventory:read_valuation` AND `products:read_cost` uniformly across dashboard cards (`+ dashboard:read`), report queries (`+ reports:read`), server actions, and direct RPC/DB calls (`public.inventory` RLS requires `inventory:read` and `product_costs` RLS requires `products:read_cost`, while `inventory:read_valuation` preserves the dual cost-permission gate).
    - **Empty Data & Test Scenarios**: Counts = `0`, Valuation = `0` (or `null` if any of the three required permissions is missing).

18. **`FM-18`: Stock Movement Volume (Stock-In vs. Stock-Out)**
    - **Business Meaning**: Inbound and outbound physical inventory unit movements and transaction counts over the selected period.
    - **Authoritative Source & Statuses**: `public.stock_movements` (`movement_type IN ('initial', 'restock', 'adjustment', 'damage', 'loss', 'internal_use', 'sale', 'return')`).
    - **Exact Formula & Rounding**:
      - `movement_count = COUNT(*)`
      - `stock_in_units = COALESCE(SUM(quantity_delta) FILTER (WHERE quantity_delta > 0), 0.0000)`
      - `stock_out_units = COALESCE(SUM(ABS(quantity_delta)) FILTER (WHERE quantity_delta < 0), 0.0000)`
      - Breakdown by `movement_type` and date bucket in `organizations.timezone`.
    - **Tenant & Permission Scope**: `organization_id`; requires `inventory:read` AND `inventory:history`.
    - **Empty Data & Test Scenarios**: Returns `0`; tested with `restock`, `sale`, `return`, positive/negative `adjustment`, `damage`, `loss`, `internal_use`.

19. **`FM-19`: Customer Counts, Activity & Top Customer Contribution**
    - **Business Meaning**: Active customer base size (point-in-time), new customer registrations in period, active buying customers in period, purchase frequency, and top customer rankings separated from anonymous walk-in sales.
    - **Authoritative Source & Statuses**: `public.customers` (`status IN ('active', 'archived')`) + `public.sales` (`status <> 'voided'`) + `public.sale_returns`.
    - **Exact Formula & Rounding**:
      - `total_active_customers` *(point-in-time)*: `COUNT(*) FROM customers WHERE status = 'active'`.
      - `new_customers` *(period)*: `COUNT(*) FROM customers WHERE created_at IN [from, to]`.
      - `active_buying_customers` *(period)*: `COUNT(DISTINCT customer_id) FROM sales WHERE status <> 'voided' AND customer_id IS NOT NULL AND created_at IN [from, to]`.
      - `customer_tx_count` *(period)*: `COUNT(*) FROM sales WHERE status <> 'voided' AND customer_id IS NOT NULL AND created_at IN [from, to]`.
      - `avg_orders_per_buying_customer`: `CASE WHEN active_buying_customers > 0 THEN ROUND(customer_tx_count::numeric / active_buying_customers, 2) ELSE 0 END`.
      - `top_customers`: ranked by tax-inclusive `net_pos_spend` (`ROUND(SUM(sales.total_amount) - SUM(sale_returns.total_refund_amount), e)` over period sales and returns linked to that customer's sales, consistent with Feature 005 `getCustomerDetailAction`) `DESC`, displaying `order_count`, `atv`, `last_purchase_at`, and `status` badge if `'archived'`. Walk-in POS sales (`customer_id IS NULL`) aggregated into a separate `walk_in_summary` object, never mixed into customer rankings.
    - **Tenant & Permission Scope**: `organization_id`; base counts require `customers:read`; purchase metrics require `customers:read` AND `sales:read` (optional billed-invoice column in Customer Report additionally requires `financial_summaries:read`).
    - **Empty Data & Test Scenarios**: Returns `0`; tested with zero-purchase active customers, archived customers with historical sales, and walk-in sales.

### 4.4 Anti-Double-Counting & Arithmetic Guarantees
1. **Channel Separation**: Feature 006 invoices never insert `sales` rows; Feature 005 POS sales never insert `invoices` rows. Combined Revenue (`FM-10`) and Cash Collected (`FM-12`) sum disjoint tables.
2. **Corrected & Voided Expenses**: `expenses` analytics strictly filter `lifecycle_status = 'active'` so `'corrected'` and `'voided'` rows are never summed alongside replacement rows.
3. **Failed & Pending Refunds**: `refunds` analytics filter `status = 'completed'` for cash outflows and `status = 'pending'` for open refund obligations; `'failed'` rows are never summed.
4. **Reversed Invoice Payments & Cancelled Invoices**: `invoice_payments` filter `status = 'recorded'`; `invoices` filter `status IN ('issued', 'partially_paid', 'paid')`.
5. **PostgreSQL `NUMERIC` & Exact Decimal Formatting**: All aggregation arithmetic runs in PostgreSQL `NUMERIC` using `ROUND(..., get_currency_exponent(currency))`. TypeScript formatting uses `formatExactCurrency` and `validateAndScaleBigInt` (`src/lib/invoices/print-formatters.ts`)—never IEEE-754 `Number.toFixed()`.

---

## 5. Date, Timezone & Period Comparison Rules

1. **Authoritative Organization Timezone**: All date presets, calendar filters, chart buckets, and timestamp comparisons MUST use `public.organizations.timezone` (IANA timezone name, falling back safely to `'UTC'` if empty/invalid, matching `getOrgLocalDateString` and PostgreSQL `(now() AT TIME ZONE tz)::DATE`). Browser and server host timezones MUST NEVER be used.
2. **Inclusive Calendar Boundaries & DST Safety**:
   - `DATE` columns (`invoices.issue_date`, `invoice_payments.payment_date`, `expenses.expense_date`): `col BETWEEN p_from_date AND p_to_date`.
   - `TIMESTAMPTZ` columns (`sales.created_at`, `sales.voided_at`, `sale_returns.created_at`, `payments.created_at`, `refunds.updated_at`, `stock_movements.created_at`, `customers.created_at`): half-open interval in organization timezone:
     `ts >= (p_from_date::timestamp AT TIME ZONE v_tz) AND ts < ((p_to_date + 1)::timestamp AT TIME ZONE v_tz)`.
   - Half-open `[start, next_day_start)` guarantees exact behavior across 23-hour spring-forward and 25-hour fall-back DST transition days.
3. **Supported Period Presets**:
   - `today`: `[org_today, org_today]`
   - `last_7_days`: `[shiftCalendarDate(org_today, -6), org_today]`
   - `this_month` *(default)*: `[YYYY-MM-01, org_today]` (matching Feature 006 `resolveDefaultSummaryDateRange`)
   - `last_30_days`: `[shiftCalendarDate(org_today, -29), org_today]`
   - `this_year`: `[YYYY-01-01, org_today]`
   - `custom`: User-supplied inclusive `[fromDate, toDate]` (`YYYY-MM-DD`, validated by `isStrictCalendarDate`, `toDate >= fromDate`, and bounded to `<= 731` inclusive days to protect query latency).
4. **Previous-Period Comparison**:
   - For any `N`-day inclusive range `[from_date, to_date]` (`N = (to_date - from_date) + 1`), the previous comparison period is `[from_date - N, from_date - 1]`.
   - `delta = ROUND(curr_value - prev_value, e)`.
   - `pct_change = CASE WHEN prev_value > 0 THEN ROUND(((curr_value - prev_value) / prev_value) * 100, 1) ELSE NULL END` (UI renders `"—"` when `NULL`, never dividing by zero).
5. **Period-Based vs. Point-in-Time Distinction**:
   - Every UI card and report header MUST label Period KPIs with `[fromDate – toDate]` (`organizations.timezone`) and label Point-in-Time KPIs (`Open Receivables`, `Overdue Receivables`, `Inventory Stock Counts`, `Inventory Valuation`, `Total Active Customers`, `Pending Refunds`) as **`As of Today (<asOfDate>) · Independent of period dates`**.
6. **Future & Invalid Dates**:
   - Invalid calendar dates (`2026-02-30`), `toDate < fromDate`, or spans `> 731` days MUST return `INVALID_DATE_RANGE` (`P0071` / `VALIDATION_ERROR`).
   - Future dates beyond `org_today` return `0` actual activity for future buckets without fabricating forecasts.

---

## 6. User Scenarios & Testing *(mandatory)*

### User Story 1 — Business Overview Dashboard & Role-Scoped KPIs (Priority: P1)

As an authorized business owner, admin, manager, or cashier, I want `/[slug]/dashboard` to display my organization's verified performance overview (or strictly permitted operational widgets for my role) using our store currency and timezone, so I can monitor business health immediately upon sign-in without seeing unauthorized financial or cost data.

**Why this priority**: Replacing the Feature 001 metadata-only placeholder on `/[slug]/dashboard` with an accurate, permission-aware business overview is the primary P1 value of Feature 007.

**Independent Test**: Seed an organization with POS sales (including a return and a voided sale), issued/partially paid/paid/cancelled invoices, active/voided/corrected expenses, low/out-of-stock products, and customers; open `/[slug]/dashboard` as Owner, Manager, and Cashier and verify exact reconciliation and strict server-side permission omission.

**Acceptance Scenarios**:

1. **Owner Full-Authority Business Overview**:
   - **Given** Owner accesses `/[slug]/dashboard` (`currency = USD`, `timezone = America/New_York`) with default `This Month` period,
   - **When** Server aggregates authorized metrics,
   - **Then** Dashboard renders:
     - **Period KPIs (`[from – to]`)**: Combined Revenue Ex-Tax (`FM-10`, showing POS Net Revenue `FM-04` + Invoiced Revenue `FM-09` sub-values), Total Cash Collected (`FM-12`, showing POS Net Collections + Invoice Payments Collected), POS Net Sales Tax-Inclusive (`FM-03`, with Gross Sales & Returns sub-values), Active Operating Expenses (`FM-14`, Paid vs. Unpaid), and POS Gross Profit (`FM-15`, showing Costed Margin % and uncosted-coverage warning if any item has `unit_cost IS NULL`).
     - **Point-in-Time Snapshot (`As of Today`)**: Open & Overdue Receivables (`FM-13`), Inventory Health (`totalTrackedProducts`, `lowStockCount`, `outOfStockCount`, `totalValuation`), and Total Active Customers (`FM-19`).
     - **Visualizations & Operational Panels**: Multi-series trend chart, Low-Stock/Out-of-Stock Alert list, Overdue Invoices Alert list, and Recent Transactions list—all reconciled to PostgreSQL `NUMERIC` totals and never displaying an Accounting Net Profit figure.
2. **Manager Partial-Permission Dashboard**:
   - **Given** Manager holds `dashboard:read`, `reports:read`, `analytics:profitability`, `sales:read`, `inventory:read`, `inventory:read_valuation`, `products:read_cost`, `customers:read`, `invoices:read`, `expenses:read`, and lacks `financial_summaries:read` and `reports:export`,
   - **When** Manager opens `/[slug]/dashboard`,
   - **Then** Manager sees POS Sales KPIs (`FM-01`–`FM-06`), POS Gross Profit (`FM-15`), Inventory Health & Valuation (`FM-17`), Customer counts (`FM-19`), and operational alerts/recent POS sales, while `financial_summaries:read`-gated cards (`Combined Revenue`, `Total Cash Collected`, `Active Expenses Summary`, `Open/Overdue Receivables Summary`) are omitted at the server boundary.
3. **Cashier Least-Privilege Dashboard**:
   - **Given** Cashier holds only `dashboard:read` among new Feature 007 permissions, alongside Cashier's retained Feature 002–005 domain permissions (`products:read`, `categories:read`, `inventory:read`, `customers:read`, `customers:create`, `customers:update`, `sales:read`, `sales:create`, `returns:read`, `payments:read`), and lacks `reports:read`, `analytics:profitability`, `reports:export`, `financial_summaries:read`, `products:read_cost`, `inventory:read_valuation`, `invoices:*`, `invoice_payments:*`, `expenses:*`, and `refunds:read`,
   - **When** Cashier opens `/[slug]/dashboard`,
   - **Then** Server-side domain permission checks independently gate each widget: Cashier sees Store Info & POS Checkout shortcut, Stock Health counts (`totalTrackedProducts`, `inStockCount`, `lowStockCount`, `outOfStockCount` + low-stock list without unit costs/valuation via `inventory:read`), Active Customer count (`customers:read`), and recent POS sales list (`sales:read`, showing per-sale `totalAmount` without unit costs, profit, or aggregate store totals)—and receives **zero** aggregate store revenue, sales KPI totals, cash collected, trend series, expense, receivable, profit, cost, valuation, or invoice figures in UI or serialized RSC/JSON payloads.

---

### User Story 2 — Sales, Payment Method & Product/Category Analytics (Priority: P1)

As an authorized manager, admin, or owner, I want to analyze POS sales volume, gross vs. net sales, tax-inclusive vs. ex-tax revenue, returns, voids, payment method mix, top-selling products, and category performance across daily, weekly, monthly, and custom ranges, so I can optimize store merchandising and monitor returns/voids.

**Why this priority**: POS sales velocity, product/category rankings, and payment/return monitoring drive daily retail decisions.

**Independent Test**: Seed multi-day POS sales with split tenders, discounts, partial returns, and voided sales in an IANA timezone; query Sales Analytics (`reports:read` + `sales:read`) and verify daily zero-filled buckets, payment totals, product/category rankings, and midnight boundary placement.

**Acceptance Scenarios**:

1. **Sales Trend & Void/Return Accounting**:
   - **Given** Period includes 4 completed sales (`$400`), 1 partial return (`$50`), and 1 voided sale (`$100`),
   - **When** Authorized user opens `/[slug]/reports?tab=sales`,
   - **Then** POS Gross Sales = `$400.00`, POS Returns = `$50.00`, POS Net Sales = `$350.00`, Transaction Count = `4`, ATV = `$100.00`, Voided Sales = `1` (`$100.00`) shown separately, and daily trend buckets zero-fill days with no sales.
2. **Product & Category Rankings With Archived Category Preservation**:
   - **Given** Product A (archived Category `"Seasonal"`) sold 10 units with 2 returned, and Product B (no category) sold 3 units,
   - **When** User views Top Products and Sales by Category,
   - **Then** Product A reflects net quantity `8` and net ex-tax/gross revenue under `"Seasonal"` (badged `Archived`), and Product B appears under `"Uncategorized"`.
3. **Organization-Timezone Midnight Boundary**:
   - **Given** Organization timezone is `America/New_York` (`UTC-5` in Dec) and sale occurs at `2026-12-15T03:30:00Z` (`2026-12-14 22:30` local),
   - **When** User filters `[2026-12-14, 2026-12-14]`,
   - **Then** Sale is counted in `2026-12-14` and excluded from `2026-12-15`.

---

### User Story 3 — Revenue, Cash Collection, Receivables & Expense Analytics (Priority: P1)

As an owner or admin holding `financial_summaries:read`, I want dedicated Revenue & Receivables and Expense Analytics views showing POS ex-tax revenue, issued invoice ex-tax revenue, combined accrual revenue, actual cash collected across both channels, open/overdue receivables, and deduplicated categorized expenses, so I never confuse billed invoices with collected cash or double-count corrected expenses.

**Why this priority**: Enforces approved decision `C1` (Accrual Ex-Tax Revenue vs. Cash Collected) and preserves Feature 006's financial integrity.

**Independent Test**: Seed `$100` ex-tax POS sale (`$110` cash collected), `$200` ex-tax issued invoice (`$220` gross, `$75` collected via `invoice_payments`, `$145` open), and a `$500` paid expense corrected to `$50`; verify Revenue & Receivables and Expense Analytics reconcile 1:1 with `get_invoices_expenses_summary` and `FM-09`–`FM-14`.

**Acceptance Scenarios**:

1. **Revenue vs. Cash Collected Separation**:
   - **Given** Period has `$100` ex-tax POS sales (`$110` gross tender), `$200` ex-tax issued invoice (`$220` gross, `$75` collected),
   - **When** Owner opens Revenue & Receivables Analytics (`reports:read` + `financial_summaries:read`),
   - **Then** POS Net Revenue (Ex-Tax) = `$100.00`, Invoiced Revenue (Ex-Tax) = `$200.00`, Combined Revenue (Ex-Tax) = `$300.00`, Total Cash Collected = `$185.00` (`$110.00` POS + `$75.00` Invoice Payments), and Open Receivables `As of Today` = `$145.00`.
2. **Corrected Paid Expense & Reversed Payment Integrity**:
   - **Given** Paid expense `EXP-001` (`$500`) was corrected to `EXP-002` (`$50`), unpaid `EXP-003` (`$25`) was voided, and invoice payment `IPAY-001` (`$40`) was reversed,
   - **When** Owner views Expense Analytics and Revenue & Receivables Analytics,
   - **Then** Active Expenses = `$50.00` (excluding `EXP-001` and `EXP-003`), and Invoice Payments Collected excludes `IPAY-001`.
3. **Manager Denied `financial_summaries:read`**:
   - **Given** Manager holds `reports:read` plus operational permissions (`invoices:read`, `invoice_payments:read`, `expenses:read`) but lacks `financial_summaries:read`,
   - **When** Manager requests Revenue & Receivables, Invoice Payments by Method Breakdown (`FM-11` / `FR-017`), or Expense Financial Analytics actions/tabs,
   - **Then** Server denies access (`403 FORBIDDEN`)—never allowing `invoice_payments:read` or `expenses:read` to bypass `financial_summaries:read`—and hides those report tabs and financial summary cards in the UI.

---

### User Story 4 — POS Profitability & Cost-Coverage Analytics (Priority: P2)

As an owner, admin, or manager holding `analytics:profitability`, `inventory:read_valuation`, and `products:read_cost`, I want to view POS COGS, POS Gross Profit, and Gross Margin % across products and categories with explicit disclosure of any uncosted POS sales and returns, while clearly seeing Active Operating Expenses separately without any fabricated Net Profit.

**Why this priority**: Implements approved decision `C2` safely using `sale_items.unit_cost` snapshots without fabricating missing costs or unsupported Net Profit.

**Independent Test**: Seed 2 costed POS sales (`$100` ex-tax revenue, `$60` COGS), 1 uncosted POS sale (`unit_cost IS NULL`, `$40` ex-tax revenue), 1 costed restocked return (`$20` ex-tax, `$12` cost), and a cross-period return on a prior-period uncosted sale (`$10` ex-tax); verify POS Gross Profit = `$32.00` (`$80 - $48`), `uncostedSalesCount = 1`, `uncostedReturnsCount = 1`, `uncostedRevenueAmount = $30.00`, `costed + uncosted = FM-04 ($110.00)` without double-counting, and verify user missing either cost permission is denied.

**Acceptance Scenarios**:

1. **Costed POS Gross Profit & Uncosted Coverage Disclosure**:
   - **Given** Costed POS Net Revenue (ex-tax) = `$80.00`, POS COGS = `$48.00`, 1 current-period uncosted sale (`$40.00`), and 1 cross-period uncosted return (`-$10.00`), resulting in net `uncostedRevenueAmount = $30.00`,
   - **When** Owner views POS Profitability Analytics,
   - **Then** POS Gross Profit = `$32.00` (`40.0%` margin on costed items), Uncosted Coverage Warning displays `$30.00` net uncosted revenue alongside both `uncostedSalesCount = 1` and `uncostedReturnsCount = 1` (`excluded from COGS/margin, never defaulted to zero, no double-counting`), `costed + uncosted = $110.00` (`FM-04`), and no "Net Profit" card is shown.
2. **Dual Cost-Permission Gate**:
   - **Given** User holds `analytics:profitability` and `inventory:read_valuation` WITHOUT `products:read_cost` (or vice versa),
   - **When** User requests Profitability Analytics or RPC,
   - **Then** Server rejects with `403 FORBIDDEN` (and omits profitability tiles on `/[slug]/dashboard`), returning zero `unit_cost`, COGS, or profit values.

---

### User Story 5 — Inventory, Stock Movement & Customer Analytics (Priority: P2)

As an authorized manager, admin, or owner, I want Inventory Analytics (stock health, low-stock/out-of-stock priority, stock-in vs. stock-out movements, and valuation gated by `inventory:read` + `inventory:read_valuation` + `products:read_cost`) and Customer Analytics (active/new/buying customers, purchase frequency, top customers, and walk-in separation) without mutating any inventory or customer data.

**Why this priority**: Completes cross-domain operational reporting across Features 004 and 005.

**Independent Test**: Seed stock movements (`restock`, `sale`, `return`, `damage`, `adjustment`), unvalued products, active/archived customers, and walk-in sales; verify movement trends, valuation omission of unvalued items, and walk-in separation.

**Acceptance Scenarios**:

1. **Stock Movement & Valuation Parity**:
   - **Given** Period has `+50` restock, `-10` sale, `+2` return, `-3` damage, and 1 product lacks `product_costs`,
   - **When** Manager (`reports:read`, `inventory:read`, `inventory:history`, `inventory:read_valuation`, `products:read_cost`) views Inventory Analytics,
   - **Then** Stock-In = `52`, Stock-Out = `13`, Valuation omits the unvalued product and reports `unvaluedProductsCount = 1`, and zero rows are written to `inventory` or `stock_movements`.
2. **Customer Activity & Walk-In Separation**:
   - **Given** 3 active customers (2 with POS orders in period, 1 with 0 orders), 1 archived customer with a period order, and 4 walk-in orders (`customer_id IS NULL`),
   - **When** Manager (`reports:read`, `customers:read`, `sales:read`) views Customer Analytics,
   - **Then** Total Active Customers = `3`, Active Buying Customers = `3` (with the 1 archived buyer explicitly badged `"Archived"` in customer rankings), Walk-in orders appear only in the separate `"Walk-in / Unassigned"` summary, and Top Customers rank named buyers by net POS spend.

---

### User Story 6 — Paginated Reports & Authorized CSV / PDF Exports (Priority: P2)

As an owner or admin holding `reports:export`, I want to filter, sort, paginate, and export reports in CSV (Excel-safe UTF-8 BOM with formula neutralization) or printable/PDF summary format, reconciled 1:1 with on-screen report totals while blocking unauthorized users and cross-tenant requests.

**Why this priority**: Implements approved export capabilities in `C3` with strict tenant isolation, numeric parity, and CSV security.

**Independent Test**: Filter Sales and Expense Reports, paginate table, export CSV and PDF summary, verify totals match on-screen figures identically, verify `=cmd|...` product/customer names are formula-escaped in CSV, and verify Manager (`reports:read` without `reports:export`), Cashier, and cross-tenant users receive `403`/`404`.

**Acceptance Scenarios**:

1. **CSV & PDF Export Reconciliation & Formula Neutralization**:
   - **Given** Customer name is `=SUM(A1:A2)` and Owner filters Sales Report to `[2026-12-01, 2026-12-15]`,
   - **When** Owner exports CSV and downloads PDF Summary Report,
   - **Then** CSV includes UTF-8 BOM (`\uFEFF`), prefixes `'=SUM(A1:A2)` safely, formats dates/currency in `org.timezone` and `org.currency`, exports all filtered rows up to `10,000` rows, and both CSV and PDF summary totals reconcile 1:1 with the on-screen report.
2. **Manager & Cross-Tenant Export Denial**:
   - **Given** Manager holds `reports:read` without `reports:export`, OR Org B Owner requests Org A's export URL,
   - **When** Export endpoint is invoked,
   - **Then** Server denies with `403 FORBIDDEN` (Manager) or `404 NOT FOUND` (cross-tenant), returning zero file bytes.

---

### Edge Cases
- **Empty Organization (New Store)**: Zero sales, invoices, expenses, products, or customers → monetary KPIs display zero amounts formatted in the organization's currency and exponent (e.g. `0` / `0.00` / `0.000` per `get_currency_exponent`), counts display `0`, comparison deltas display `"—"`, charts display actionable empty states, and zero `NaN`/division-by-zero errors occur.
- **0, 3, and 4-Decimal Currencies**: `JPY` (0 decimals), `KWD` (3 decimals), `CLF` (4 decimals) round via `get_currency_exponent(org.currency)` and format via `formatExactCurrency` without `.00` hardcoding.
- **DST Transition Days**: Spring-forward (23h) and fall-back (25h) days in IANA timezones evaluate accurately via `[fromDate::timestamp AT TIME ZONE tz, (toDate + 1)::timestamp AT TIME ZONE tz)`.
- **Zero-Value Promotional Sales & 100%-Discounted Invoices**: `total_amount = 0.0000` handled without division-by-zero in ATV, return ex-tax ratio (`si.total_price > 0` guard), and margin percentage (`costed_pos_net_rev > 0` guard).
- **Pending / Failed / Replacement Refund Lineage**: Only `status = 'completed'` refunds reduce Cash Collected; `status = 'failed'` refunds are excluded; `status = 'pending'` refunds appear only in the separate Point-in-Time Pending Refunds indicator.
- **Cross-Period Returns & Voids**: A sale created in November and returned/voided in December leaves November's historical sales intact when querying November, while December reflects the December return (`FM-02`, reducing December Net Sales `FM-03` and Net Revenue `FM-04`) or December void (`FM-05` by `voided_at`).
- **Archived Products, Categories & Customers**: Historical sales, movements, and expenses referencing archived records remain included in historical period analytics and are clearly badged `"Archived"`.
- **Uncosted Products / Missing `unit_cost`**: Never defaulted to zero; excluded from costed valuation/COGS/margin and surfaced in `unvaluedProductsCount` / `uncostedSalesCount`, `uncostedReturnsCount`, and `uncostedRevenueAmount`.
- **Oversized Date Range or Export Row Limit**: Date spans `> 731` days fail validation (`INVALID_DATE_RANGE`); CSV exports exceeding `10,000` rows return an explicit validation error instructing the user to narrow filters rather than truncating silently.
- **Partial Widget Failure**: If one dashboard query fails, remaining authorized widgets render normally alongside an isolated retry banner on the failed section.

---

## 7. Requirements *(mandatory)*

### 7.1 Functional Requirements (`FR-001`–`FR-036`)

#### A. Business Overview Dashboard (`FR-001`–`FR-008`)
- **FR-001**: System MUST upgrade `/[slug]/dashboard` to render a permission-aware Business Overview Dashboard alongside concise workspace identity/status metadata, replacing the Feature 001 metadata-only view while preserving store active status and verified role display.
- **FR-002**: System MUST provide a unified period filter supporting presets (`today`, `last_7_days`, `this_month` default, `last_30_days`, `this_year`) and custom inclusive `[fromDate, toDate]` calendar ranges evaluated in `organizations.timezone` (max span `731` days).
- **FR-003**: System MUST render period-scoped Business Overview KPI cards, each strictly gated at the server boundary per §7.4:
  - **Combined Revenue (Ex-Tax)** (`FM-10`), displaying **POS Net Revenue (Ex-Tax)** (`FM-04`) and **Invoiced Revenue (Ex-Tax)** (`FM-09`) sub-breakdowns (`financial_summaries:read`).
  - **Total Cash Collected (Net)** (`FM-12`), displaying **POS Net Collections** (`FM-07`) and **Invoice Payments Collected** (`FM-11`) sub-breakdowns (`financial_summaries:read`).
  - **POS Gross & Net Sales (Tax-Inclusive)** (`FM-01`, `FM-02`, `FM-03`), Transaction Count & ATV (`FM-06`), and Voided Sales indicator (`FM-05`) (`reports:read` + `sales:read`).
  - **Active Operating Expenses** (`FM-14`, Paid vs. Unpaid breakdown) (`financial_summaries:read`).
  - **POS Gross Profit & Margin %** (`FM-15`) with explicit `uncostedSalesCount`, `uncostedReturnsCount`, and `uncostedRevenueAmount` disclosure (`analytics:profitability` + `inventory:read_valuation` + `products:read_cost` + `sales:read`).
- **FR-004**: System MUST render clearly badged **Point-in-Time (`As of Today`)** cards independent of the period selector:
  - **Open Receivables & Overdue Receivables** (`FM-13`, `financial_summaries:read`).
  - **Inventory Health Summary** (`totalTrackedProducts`, `inStockCount`, `lowStockCount`, `outOfStockCount` via `inventory:read`, plus `totalValuation` when `inventory:read` + `inventory:read_valuation` + `products:read_cost` are held, reusing `getInventoryOverviewAction`).
  - **Total Active Customers** (`FM-19`, `customers:read`) and **Pending POS Refund Obligations** (`FM-08`, `refunds:read` + `reports:read`).
- **FR-005**: System MUST display previous-period comparison indicators (`delta` and `% change` over the contiguous preceding `N`-day period) on period KPIs, displaying `"—"` when the prior period value is `0`.
- **FR-006**: System MUST render interactive trend visualizations in `organizations.timezone` for authorized users (`reports:read` / `financial_summaries:read`) with accessible HTML table summaries and synchronized `org.currency` tooltips, automatically selecting bucket granularity by range span (`daily` for `<= 31` days, `weekly` for `32–180` days, `monthly` for `> 180` days).
- **FR-007**: System MUST render actionable operational panels on `/[slug]/dashboard` gated independently:
  - **Low-Stock & Out-of-Stock Alerts** (top urgent items ordered `out_of_stock` first, linking to `/[slug]/inventory`), gated by `inventory:read`.
  - **Recent POS Sales** (latest transactions linking to `/[slug]/sales/[saleId]`), gated by `sales:read`.
  - **Overdue Invoices Alert** (top 10 individual overdue invoices ordered by oldest `due_date`, linking to `/[slug]/invoices/[invoiceId]`, exposing individual invoice fields `id`, `invoiceNumber`, `customerName`, `dueDate`, `daysOverdue`, `status`, `currency`, `totalAmount`, `paidAmount`, and `outstandingBalance`—never organization-wide aggregate receivable counts, balances, or aging totals, which require `financial_summaries:read`), gated by `invoices:read`.
- **FR-008**: Dashboard KPIs and operational panels MUST link to existing Feature 003–006 pages and MUST NOT embed transactional mutation forms (checkout, invoice issuance, expense creation, or stock mutation).

#### B. Sales Analytics (`FR-009`–`FR-013`)
- **FR-009**: System MUST provide Sales Analytics under `/[slug]/reports` (gated by `reports:read` + `sales:read`) computing `FM-01`–`FM-08`.
- **FR-010**: System MUST aggregate POS sales trends into continuous `daily`, ISO-`weekly`, or `monthly` buckets in `organizations.timezone` (defaulting by range span per `FR-006` and allowing user selection bounded to `<= 366` daily buckets), zero-filling empty buckets within `[fromDate, toDate]`.
- **FR-011**: System MUST display **Active Sales Tender Breakdown** by payment method (`cash`, `card`, `bank_transfer`, `other`) gated by `reports:read` + `sales:read` + `payments:read`, and **Completed/Pending Refunds** by method gated additionally by `refunds:read`.
- **FR-012**: System MUST display **Top-Selling Products** (ranked by net quantity sold or net revenue, deducting returns) and **Sales by Category** (grouping uncategorized products as `"Uncategorized"` and preserving archived categories).
- **FR-013**: System MUST exclude `'voided'` sales from Gross Sales, Net Sales, Net Revenue, ATV, Top Products, and Category breakdowns while reporting Voided Count & Amount separately (`FM-05`).

#### C. Revenue, Cash Collection & Receivables Analytics (`FR-014`–`FR-017`)
- **FR-014**: Per approved `C1` Option A, System MUST compute and display **POS Net Revenue (Ex-Tax)** (`FM-04`), **Invoiced Revenue (Ex-Tax)** (`FM-09`), and **Combined Revenue (Ex-Tax)** (`FM-10`), strictly separated from **Total Cash Collected (Net)** (`FM-12`) and **Gross Invoiced Value** (`FM-09`).
- **FR-015**: System MUST NEVER count unpaid issued invoices (`issued`, `partially_paid` remaining balance) as Cash Collected and MUST NEVER create duplicate sales from invoices.
- **FR-016**: System MUST reuse Feature 006 `get_invoices_expenses_summary` semantics for period issued invoices (`issue_date`), collected invoice payments (`payment_date`, `status = 'recorded'`), and point-in-time open/overdue receivables (`due_date < org_today`).
- **FR-017**: System MUST provide an **Invoice Payments by Method** breakdown (`cash`, `card`, `bank_transfer`, `other`) for recorded `invoice_payments` in the period, plus an overdue receivables aging breakdown (`1–30`, `31–60`, `61–90`, `90+` days past `due_date`) gated by `reports:read` + `financial_summaries:read`.

#### D. Expense Analytics (`FR-018`–`FR-020`)
- **FR-018**: System MUST provide Expense Analytics (gated by `reports:read` + `financial_summaries:read`) reusing Feature 006 rules: filtering `lifecycle_status = 'active'` and `expense_date BETWEEN fromDate AND toDate`, excluding `'voided'` and `'corrected'` rows to prevent double-counting.
- **FR-019**: System MUST display **Expenses by Category** (preserving archived categories with historical active expenses), **Paid vs. Unpaid Expenses** (`FM-14`), `net_amount` vs. `tax_amount` vs. `total_amount` subtotals, **Expense Trends** over time, and period comparisons.
- **FR-020**: Expense Analytics MUST NOT expose private receipt attachments or alter Feature 006 `/[slug]/expenses` workflows (`FinancialSummaryDashboard` remains intact on `/invoices` and `/expenses`).

#### E. Inventory & Stock Movement Analytics (`FR-021`–`FR-024`)
- **FR-021**: System MUST provide Inventory Analytics (gated by `reports:read` + `inventory:read`) reusing `calculateStockStatus`, excluding `'archived'` products by default with an optional `includeArchived` filter.
- **FR-022**: System MUST provide **Stock Movement Trends** and **Movement Breakdown by Type** (`initial`, `restock`, `adjustment`, `damage`, `loss`, `internal_use`, `sale`, `return`) reporting inbound (`stock-in`) vs. outbound (`stock-out`) units and counts (`FM-18`), gated by `reports:read` + `inventory:read` + `inventory:history`.
- **FR-023**: System MUST provide **Inventory Valuation Summary & Breakdown** (`FM-17`) gated strictly by `reports:read` + `inventory:read` + `inventory:read_valuation` + `products:read_cost` (consistent across dashboard cards, report queries, server actions, and RPC/DB access), omitting unvalued items from monetary totals and displaying `unvaluedProductsCount`.
- **FR-024**: Feature 007 MUST remain strictly read-only on `inventory`, `stock_movements`, and `stock_movement_costs`.

#### F. Customer Analytics (`FR-025`–`FR-027`)
- **FR-025**: System MUST provide Customer Analytics (gated by `reports:read` + `customers:read` + `sales:read`) reporting Total Active Customers (`FM-19`), New Customers in period, Active Buying Customers, and Purchase Frequency.
- **FR-026**: System MUST display **Top Customers** ranked by net POS spend (with separate optional invoiced-billed column when `financial_summaries:read` is held) and isolate anonymous walk-in POS sales (`customer_id IS NULL`) into a `"Walk-in / Unassigned"` summary.
- **FR-027**: Archived customers MUST be excluded from Total Active Customers count while their historical period transactions remain included in period metrics and badged `"Archived"`.

#### G. POS Profitability Analytics (`FR-028`–`FR-029`)
- **FR-028**: Per approved `C2` Option A, System MUST provide **POS Profitability Analytics** (gated by `reports:read` + `analytics:profitability` + `inventory:read_valuation` + `products:read_cost` + `sales:read`) computing Costed POS Net Revenue (ex-tax), POS COGS, POS Gross Profit, and POS Gross Margin % (`FM-15`), broken down by period trend, product, and category.
- **FR-029**: System MUST explicitly disclose `uncostedSalesCount`, `uncostedReturnsCount`, and `uncostedRevenueAmount` whenever `sale_items.unit_cost IS NULL` exists in period sales or period returns (including cross-period returns of previously uncosted items without double-counting), MUST NEVER treat missing cost as zero, MUST exclude Accounting Net Profit (`FM-16`), and MUST display Active Operating Expenses (`FM-14`) separately (for `financial_summaries:read` holders) without implying `POS Gross Profit − Expenses` is business net profit.

#### H. Navigation, Reporting & Exports (`FR-030`–`FR-036`)
- **FR-030**: `TenantNav` MUST add a permission-gated **Reports** link (`/[slug]/reports`, visible strictly when `reports:read` is held) without removing or breaking existing Dashboard, Products, Inventory, Invoices, Expenses, or Employees navigation links.
- **FR-031**: Every tabular report under `/[slug]/reports` MUST support server-side filtering, deterministic sorting with unique `id` tie-breaker, and server-side pagination (default `pageSize = 20`, max `100`).
- **FR-032**: Per approved `C3` Option A, users holding `reports:export` (Owner & Admin only) plus the target report's required domain/cost permissions MUST be able to export:
  - **CSV (RFC 4180, UTF-8 with BOM `\uFEFF`)** for tabular Sales, Revenue/Receivables, Expenses, Inventory/Movements, Customers, and POS Profitability datasets.
  - **Printable / PDF Summary Reports** (reusing `pdf-builder.ts` WinAnsi-safe exact-decimal PDF architecture) for period executive and financial summaries.
- **FR-033**: CSV exports MUST neutralize spreadsheet formula injection (prefixing cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r` with `'`), preserve all active report filters and date ranges, format currency/dates in `org.currency` and `org.timezone`, enforce a synchronous cap of `10,000` rows (failing cleanly with guidance to narrow filters if exceeded), and reconcile 1:1 with on-screen filtered report totals.
- **FR-034**: All Feature 007 exports MUST stream directly from authenticated, permission-checked Route Handlers / actions with `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff` (reusing `pdf-route-handler.ts` / `pdf-builder.ts` WinAnsi-safe exact-decimal PDF primitives), zero public storage persistence, and audit logging to `public.organization_audit_events` (`report.exported`).
- **FR-035**: All Feature 007 data access MUST enforce server-side `resolveTenantContext(slug)` / `auth.uid()` isolation with zero client `organization_id` trust and zero `service_role` usage.
- **FR-036**: Feature 007 MUST remain strictly within read-only web dashboard/analytics/reporting scope (excluding AI Feature 008, mobile UI Features 009–010, and `/api/v1` REST routes which are deferred to mobile preparation).

### 7.2 Non-Functional Requirements (`NFR-001`–`NFR-008`)
- **NFR-001 (Dashboard Latency)**: Server-side overview aggregation RPCs MUST execute in `< 250 ms` at p95 for organizations with up to `50,000` sales, `20,000` invoices, `20,000` expenses, and `10,000` products over a 90-day range.
- **NFR-002 (Report & Export Performance)**: Paginated report queries MUST execute in `< 300 ms` at p95; synchronous CSV/PDF exports up to `10,000` rows MUST complete in `< 5 s` within Vercel serverless memory limits.
- **NFR-003 (Database-Tier Aggregation & No 1000-Row Truncation)**: All KPIs, time-series buckets, and top-N rankings MUST aggregate inside PostgreSQL (`SUM`, `COUNT`, `GROUP BY`, `generate_series`), NEVER fetching unbounded raw transaction rows into Node.js/React to aggregate in memory (avoiding PostgREST `max_rows = 1000` truncation).
- **NFR-004 (Decimal & Rounding Parity)**: All monetary computations MUST execute in PostgreSQL `NUMERIC` using `ROUND(..., get_currency_exponent(org.currency))`; TypeScript formatting MUST use `formatExactCurrency` / `validateAndScaleBigInt` (`print-formatters.ts`) with zero IEEE-754 `.toFixed()` drift.
- **NFR-005 (Tenant- & Permission-Keyed Cache Isolation)**: Any client/request cache (TanStack Query or React `cache()`) MUST include `[organizationId, roleOrPermissionHash, reportKey, fromDate, toDate, filters]` in its cache key and MUST invalidate on organization switch, sign-out, or related mutations (`revalidatePath`), preventing cross-tenant or cross-role cache leakage.
- **NFR-006 (Deterministic UI States & Accessibility)**: Every dashboard widget, chart, and report table MUST implement explicit Loading (skeleton), Empty (actionable guidance), Error (recoverable retry), Unauthorized (server-omitted/denied cleanly), and Success states, keyboard navigation, WCAG 2.1 AA light/dark contrast, and accessible HTML table alternatives for all Recharts charts.
- **NFR-007 (Service & Schema Modularity for Mobile Parity)**: Zod validation schemas and read services MUST reside in reusable server-only modules (`src/lib/analytics/...`, `src/actions/...`) cleanly separated from React UI so future `/api/v1` mobile endpoints (Features 009–010) can reuse identical business logic.
- **NFR-008 (Strict Type Safety)**: Zero `any` in TypeScript (`noImplicitAny`, `strictNullChecks`) with Zod validation on every action/route input and RPC payload mapping.

### 7.3 Security, Multi-Tenancy & RBAC Requirements (`SEC-001`–`SEC-010`)
- **SEC-001 (Zero-Trust Tenant Resolution)**: Every Page, Server Action, Export Route Handler, and RPC MUST derive `organization_id` strictly from server-verified `resolveTenantContext(slug)` / `auth.uid()` + active membership (`status = 'active'`) + active organization (`is_active = true`), never from client payloads, query `organizationId`, or cookies.
- **SEC-002 (RLS & `SECURITY DEFINER` Discipline)**: Direct table queries MUST obey `ENABLE` + `FORCE ROW LEVEL SECURITY`. Feature 007 `SECURITY DEFINER` read RPCs MUST set `OWNER TO postgres`, `SET search_path = pg_catalog, public, pg_temp`, `REVOKE ALL FROM PUBLIC, anon, service_role`, `GRANT EXECUTE TO authenticated`, and enforce `auth.uid()`, active org, active membership, and `public.check_user_permission(...)` before reading any rows.
- **SEC-003 (Unknown Permissions Fail Closed)**: Both `hasPermission` and `public.check_user_permission` MUST return `false` for any unknown or unregistered permission key, including for `owner`.
- **SEC-004 (Dual-Permission Cost, Valuation & Profitability Isolation)**: Any exposure of `product_costs.cost_price`, `sale_items.unit_cost`, `stock_movement_costs.unit_cost`, POS COGS, or POS gross profit/margin MUST require BOTH `inventory:read_valuation` AND `products:read_cost` (in addition to `analytics:profitability` for profitability views and `reports:read`/`reports:export` where applicable). Inventory valuation (`FM-17`) MUST additionally enforce `inventory:read` alongside BOTH `inventory:read_valuation` AND `products:read_cost` uniformly across dashboard cards, report queries, server actions, and direct RPC calls. Holding only one cost permission (or lacking `inventory:read` on inventory valuation) MUST fail closed (`null` / `FORBIDDEN`).
- **SEC-005 (No Aggregate Inference or Serialized Prop Leakage)**: Restricted metrics MUST be withheld (`null` or omitted) inside server actions/RPCs before React Server Component serialization—never merely hidden via CSS or client conditionals—so unauthorized users (e.g., Cashier or Manager lacking `financial_summaries:read`) cannot read restricted totals from network payloads or infer them from derived aggregates.
- **SEC-006 (Export Authorization & Audit Trail)**: Export endpoints MUST verify authentication, active tenant context, `reports:export`, and all underlying report domain/cost permissions on every request, returning `401`/`403`/`404` with zero bytes on failure, and recording `report.exported` in `public.organization_audit_events`.
- **SEC-007 (SQL Injection Prevention)**: All RPC parameters and PostgREST queries MUST use strongly typed parameters (`UUID`, `DATE`, `TEXT`) and Zod-validated sort/filter enums—zero dynamic SQL concatenation.
- **SEC-008 (XSS, PDF & CSV Injection Prevention)**: UI text uses safe React JSX encoding (no `dangerouslySetInnerHTML`); PDF exports reuse `escapePdfLiteral` / WinAnsi sanitization (`pdf-builder.ts`); CSV exports escape `=`, `+`, `-`, `@`, `\t`, `\r` prefixes.
- **SEC-009 (Read-Only Operational Guarantee)**: Feature 007 MUST NOT execute any `INSERT`, `UPDATE`, or `DELETE` against operational tables (`sales`, `sale_items`, `payments`, `sale_returns`, `refunds`, `invoices`, `invoice_items`, `invoice_payments`, `expenses`, `inventory`, `stock_movements`, `customers`, `products`).
- **SEC-010 (No Service-Role Bypass)**: `service_role` keys MUST NEVER be used in Feature 007 execution paths.

### 7.4 Authoritative Permission Matrix & Visibility Rules (`C3` Approved)

#### A. Registered Permission Keys (49 Existing + 4 New Feature 007 Keys = 53 Total)
All new keys strictly satisfy `CHECK (id ~ '^[a-z_]+:[a-z_]+$')`:

| Permission Key | Origin | Description | Owner | Admin | Manager | Cashier |
|---|---|---|:---:|:---:|:---:|:---:|
| `dashboard:read` | **New (F007)** | Access `/[slug]/dashboard` workspace home (widgets independently gated) | ✓ | ✓ | ✓ | ✓ |
| `reports:read` | **New (F007)** | Access `/[slug]/reports` and domain analytics queries | ✓ | ✓ | ✓ | — |
| `analytics:profitability` | **New (F007)** | Access POS COGS & Gross Profit (also requires `inventory:read_valuation` + `products:read_cost`) | ✓ | ✓ | ✓ | — |
| `reports:export` | **New (F007)** | Export authorized reports as CSV or PDF | ✓ | ✓ | — | — |
| `financial_summaries:read` | Existing (F006) | View Combined Revenue, Cash Collected, Invoice Payments by Method (`FM-11`), Receivables & Expense Summaries | ✓ | ✓ | — | — |
| `inventory:read_valuation` + `products:read_cost` | Existing (F003/F004) | Dual cost gate for unit costs, costed POS COGS/margin, and inventory valuation *(valuation also requires `inventory:read`)* | ✓ | ✓ | ✓ | — |

> **New Feature 007 Permission Grants vs. Retained Existing Domain Permissions**:
> - **New Feature 007 Grants**: Cashier is granted **only** `dashboard:read` (strictly denied `reports:read`, `analytics:profitability`, and `reports:export`). Owner, Admin, and Manager receive `dashboard:read`, `reports:read`, and `analytics:profitability`; only Owner and Admin receive `reports:export`.
> - **Retained Domain Permissions (Unchanged)**: Existing Feature 002–006 domain permissions in `src/lib/auth/permissions.ts` remain unmodified. Cashier retains only Cashier's existing operational domain set (`products:read`, `categories:read`, `inventory:read`, `customers:read`, `customers:create`, `customers:update`, `sales:read`, `sales:create`, `returns:read`, `payments:read`) and holds zero financial-summary, cost, valuation, invoice, expense, or refund-payout permissions. Similarly, Manager retains `invoice_payments:read` solely for per-invoice payment detail views (`getInvoiceDetailAction`) and remains denied `financial_summaries:read` for Feature 006/007 aggregated financial summaries and breakdowns. Every dashboard widget, report query, server action, export handler, and RPC independently enforces its required domain permissions server-side.

#### B. Dashboard Card & Reports Authorization Matrix (`SEC-001`–`SEC-006`)

| Surface / Capability | Required Server Permission(s) | Owner | Admin | Manager | Cashier |
|---|---|:---:|:---:|:---:|:---:|
| `/[slug]/dashboard` Route Access & Store Identity | `dashboard:read` | ✓ | ✓ | ✓ | ✓ |
| Combined Revenue (`FM-10`), Invoiced Revenue (`FM-09`), Cash Collected (`FM-12`), Invoice Payments Collected (`FM-11`), Open/Overdue Receivables (`FM-13`), Active Expenses (`FM-14`) | `dashboard:read` AND `financial_summaries:read` | ✓ | ✓ | — | — |
| POS Gross/Net Sales (`FM-01`–`FM-06`), Sales Trend Chart | `dashboard:read` AND `reports:read` AND `sales:read` | ✓ | ✓ | ✓ | — |
| POS Gross Profit & COGS (`FM-15`) | `dashboard:read` AND `analytics:profitability` AND `inventory:read_valuation` AND `products:read_cost` AND `sales:read` | ✓ | ✓ | ✓ | — |
| Inventory Valuation Tile (`FM-17`) | `dashboard:read` AND `inventory:read` AND `inventory:read_valuation` AND `products:read_cost` | ✓ | ✓ | ✓ | — |
| Inventory Stock Counts & Low-Stock Alert List (`FM-17`) | `dashboard:read` AND `inventory:read` | ✓ | ✓ | ✓ | ✓ |
| Total Active Customers Count (`FM-19`) | `dashboard:read` AND `customers:read` | ✓ | ✓ | ✓ | ✓ |
| Recent POS Sales Table (per-sale `totalAmount`, zero unit costs/profit or aggregate store totals) | `dashboard:read` AND `sales:read` | ✓ | ✓ | ✓ | ✓ |
| Overdue Invoices Alert List | `dashboard:read` AND `invoices:read` | ✓ | ✓ | ✓ | — |
| Pending POS Refund Obligations (`FM-08`) | `dashboard:read` AND `reports:read` AND `refunds:read` | ✓ | ✓ | ✓ | — |
| `/[slug]/reports` Navigation & Page Access | `reports:read` | ✓ | ✓ | ✓ | — |
| Sales Report Tab | `reports:read` AND `sales:read` *(+ `payments:read` for tenders; + `refunds:read` for refunds)* | ✓ | ✓ | ✓ | — |
| Revenue, Receivables & Expense Financial Reports *(incl. Invoice Payments by Method `FM-11` / `FR-017`)* | `reports:read` AND `financial_summaries:read` | ✓ | ✓ | — | — |
| Inventory & Stock Movement Report | `reports:read` AND `inventory:read` *(+ `inventory:history` for movements; + `inventory:read_valuation` AND `products:read_cost` for valuation)* | ✓ | ✓ | ✓ | — |
| Customer Analytics Report | `reports:read` AND `customers:read` AND `sales:read` *(+ `financial_summaries:read` for invoice billing col)* | ✓ | ✓ | ✓ | — |
| POS Profitability Report | `reports:read` AND `analytics:profitability` AND `inventory:read_valuation` AND `products:read_cost` AND `sales:read` | ✓ | ✓ | ✓ | — |
| CSV & PDF Report Exports | `reports:export` AND target report's exact required permissions | ✓ | ✓ | — | — |

---

## 8. Dependencies, Indexing & Performance Considerations

1. **Verified Existing Indexes**:
   - `sales`: `idx_sales_org_created (organization_id, created_at DESC)`, `idx_sales_org_status`, `idx_sales_org_customer`, `idx_sales_org_created_by`.
   - `sale_items`: `idx_sale_items_sale_id`, `idx_sale_items_product_id (organization_id, product_id)`.
   - `payments`: `idx_payments_sale_id`.
   - `sale_returns`: `idx_sale_returns_sale_id (organization_id, sale_id)`.
   - `refunds`: `idx_refunds_sale_id`, `idx_refunds_status (organization_id, status)`.
   - `invoices`: `idx_invoices_org_status_due`, `idx_invoices_org_issue_date`, `idx_invoices_org_customer`.
   - `invoice_payments`: `idx_invoice_payments_date (organization_id, payment_date DESC) WHERE status = 'recorded'`.
   - `expenses`: `idx_expenses_org_lifecycle_date (organization_id, lifecycle_status, expense_date DESC)`, `idx_expenses_org_category`, `idx_expenses_org_payment_status`.
   - `stock_movements`: `idx_stock_movements_org_created`, `idx_stock_movements_org_type`.
   - `inventory`: `idx_inventory_org_product`, `idx_inventory_reorder_alert`.
2. **Targeted Read Indexes for Implementation Planning (No Materialized Views)**:
   - `sale_returns (organization_id, created_at DESC)` — supports date-range return queries without scanning all org sales.
   - `payments (organization_id, created_at DESC)` — supports period tender aggregation.
   - `refunds (organization_id, status, updated_at DESC)` — supports period completed-refund aggregation.
   - `customers (organization_id, created_at DESC)` — supports period new-customer counts.
   - **No Materialized Views or Cron Jobs**: At target SME scale (`<= 50k` sales), indexed PostgreSQL aggregation RPCs achieve `< 250 ms` p95 with zero stale-data sync risk.

---

## 9. Scope Boundaries (Explicitly Out of Scope)

Feature 007 MUST NOT include:
1. AI natural-language queries, automated insight generation, or LLM summaries (belongs to **Feature 008 — AI Business Assistant**).
2. Flutter mobile dashboard UI (belongs to **Features 009–010**).
3. Versioned `/api/v1` REST API endpoints (deferred to mobile preparation Features 009–010 per `C3`, while sharing server-side Zod/service architecture).
4. New POS checkout, return, void, invoice lifecycle, expense lifecycle, or inventory mutation workflows (belong to **Features 004–006**).
5. Accounting Net Profit / P&L, General Ledger, Chart of Accounts, Journal Entries, Trial Balance, Balance Sheet, Depreciation, or Statutory Tax Filing (per `C2`).
6. Bank integrations, payment gateway webhooks, multi-currency FX conversion, or ML forecasting.

---

## 10. Key Entities (Read-Only Analytical DTOs)

Feature 007 introduces **zero new transactional tables** (only RBAC permission seeds, read-only aggregation RPCs, and targeted read indexes defined in the Feature 007 implementation plan):
- **BusinessOverviewSummary**: Period metadata (`fromDate`, `toDate`, `prevFromDate`, `prevToDate`, `asOfDate`, `currency`, `timezone`), permission-gated Period KPIs + comparison deltas (`FM-01`–`FM-15`, including `uncostedSalesCount`, `uncostedReturnsCount`, and `uncostedRevenueAmount` when `FM-15` is authorized), Point-in-Time Snapshot KPIs (`FM-13`, `FM-17`, `FM-19`, `FM-08`), trend series, and actionable alert/recent lists.
- **SalesAnalyticsReport**: Period KPIs (`FM-01`–`FM-08`), continuous time-series buckets, tender & refund breakdowns, top products, category breakdown, and paginated sales/returns rows.
- **RevenueReceivablesReport**: `FM-04`, `FM-09`, `FM-10`, `FM-11`, `FM-12`, `FM-13`, invoice payment method breakdown, overdue aging buckets, and paginated receivables rows.
- **ExpenseAnalyticsReport**: `FM-14` totals (`net`, `tax`, `total`, `paid`, `unpaid`), category breakdown, trend buckets, and paginated active expenses.
- **InventoryAnalyticsReport**: Stock status counts, low/out-of-stock priority list, movement breakdown & trend (`FM-18`), and valuation breakdown gated by `inventory:read` + `inventory:read_valuation` + `products:read_cost` (`FM-17`).
- **CustomerAnalyticsReport**: `FM-19` active/new/buying counts, walk-in summary, and top customer leaderboard.
- **PosProfitabilityReport**: `FM-15` costed POS net revenue (ex-tax), POS COGS, POS gross profit, margin %, `uncostedSalesCount`, `uncostedReturnsCount`, `uncostedRevenueAmount`, and product/category margin breakdown (explicitly excluding `FM-16` Net Profit).

---

## 11. Success Criteria *(mandatory)*

### Measurable Outcomes
- **SC-001**: Authorized users load `/[slug]/dashboard` with all permitted KPIs, trend chart, alerts, and recent activity in `<= 2.0 s` end-to-end (p95 aggregation RPC `< 250 ms`) at `50,000` sales and `10,000` products.
- **SC-002**: 100% of dashboard KPIs, report aggregations, and CSV/PDF exports reconcile to the exact minor currency unit (`ROUND(..., exponent)`) against PostgreSQL records across `0`, `2`, `3`, and `4`-decimal currencies.
- **SC-003**: 0% cross-tenant leakage and 0% unauthorized financial, cost, valuation, or profitability leakage across all security integration and E2E tests (including direct RPC calls, RSC prop inspection, and export endpoints).
- **SC-004**: 100% of date-boundary and DST transition tests evaluate `[fromDate, toDate]` accurately in `organizations.timezone`.
- **SC-005**: 100% of existing Feature 004–006 tests (including Feature 006 `FinancialSummaryDashboard` and `getInvoicesExpensesSummaryAction`) continue to pass without regression.

---

## 12. Acceptance Criteria & Requirement Traceability Matrix

| AC ID | Maps To (Goals / Stories / FRs / SEC) | Verification Path | Criterion Summary |
|---|---|---|---|
| **AC-001** | `PG-001`, `US1`, `FR-001`–`FR-008`, `NFR-006` | Integration + E2E | `/[slug]/dashboard` displays Period KPIs (`This Month` default) + comparison deltas (`"—"` when prior = 0) + date-independent `As of Today` cards, trend chart, alerts, and recent sales matching DB values. |
| **AC-002** | `PG-002`, `US2`, `FR-009`–`FR-013`, `FM-01`–`FM-08` | Unit + Integration | Sales Analytics deducts returns (`FM-02`), excludes `voided` sales (`FM-05`), separates active tender mix from gross tenders − completed refunds (`FM-07`–`FM-08`), and preserves archived categories. |
| **AC-003** | `PG-003`, `US3`, `FR-014`–`FR-017`, `FM-04`, `FM-09`–`FM-13` | Integration | Revenue & Receivables computes ex-tax POS (`FM-04`), ex-tax Invoiced (`FM-09`, `total_amount - tax_amount`), Combined Ex-Tax Revenue (`FM-10`), Cash Collected (`FM-12`), and Invoice Payments by Method (`FM-11`) strictly gated by `reports:read` + `financial_summaries:read`; unpaid invoices never appear in Cash Collected. |
| **AC-004** | `PG-005`, `US3`, `FR-018`–`FR-020`, `FM-14` | Integration | Expense Analytics reuses Feature 006 rules: counts replacement `'active'` expense once, excludes `'voided'` and `'corrected'`, preserves archived categories, and leaves `/invoices` & `/expenses` summaries intact. |
| **AC-005** | `PG-002`, `US4`, `FR-028`–`FR-029`, `SEC-004`, `FM-15`, `FM-16` | Integration + Security | POS Profitability computes Costed POS Gross Profit (`FM-15`), excludes `unit_cost IS NULL` without defaulting to zero, discloses `uncostedSalesCount`, `uncostedReturnsCount`, and `uncostedRevenueAmount` (`costed + uncosted = FM-04`, including cross-period uncosted returns without double-counting), excludes Accounting Net Profit (`FM-16`), and enforces dual cost gate + `analytics:profitability` + `sales:read`. |
| **AC-006** | `PG-002`, `US5`, `FR-021`–`FR-024`, `FM-17`, `FM-18`, `SEC-009` | Integration | Inventory Analytics reconciles stock counts, inbound/outbound movements, and valuation gated by `inventory:read` + `inventory:read_valuation` + `products:read_cost` (omitting unvalued items); zero inventory/movement writes occur (`SEC-009`). |
| **AC-007** | `PG-002`, `US5`, `FR-025`–`FR-027`, `FM-19` | Integration | Customer Analytics excludes archived customers from Active Count, separates walk-in sales (`customer_id IS NULL`) from Top Customers, and preserves historical period activity. |
| **AC-008** | `PG-003`, `NFR-004`, §5 | Unit + Integration | Organization-timezone midnight boundaries (negative UTC offsets and DST transitions) and `JPY` (0) / `KWD` (3) / `USD` (2) rounding match PostgreSQL `NUMERIC`. |
| **AC-009** | `PG-004`, `FR-035`, `SEC-001`–`SEC-005`, `SEC-010`, §7.4 | Integration + E2E + Static | Cross-tenant requests return `404`/`403`; tampered client `organization_id` is ignored via `resolveTenantContext(slug)`/`auth.uid()` and zero `service_role` usage occurs (`FR-035`, `SEC-010`); unknown permissions return `false` even for Owner; Manager denied `financial_summaries:read` (including `FM-11` / `FR-017` invoice-payment method breakdowns, even with `invoice_payments:read`) & `reports:export`; Cashier retains only pre-existing domain permissions alongside `dashboard:read`, sees per-sale rows (`totalAmount` via `sales:read`, zero costs/profit) in Recent POS Sales, and receives zero aggregate store revenue, sales KPI, cash collected, trend series, expense, receivable, profit, cost, valuation, or invoice data in UI or serialized RSC/RPC payloads. |
| **AC-010** | `PG-002`, `US6`, `FR-030`–`FR-034`, `SEC-006`, `SEC-008` | Unit + Integration + E2E | `/[slug]/reports` paginates deterministically; CSV (UTF-8 BOM, leading `=,+,-,@,\t,\r` text cells escaped with `'`, `<= 10k` rows) and PDF Summary exports reconcile 1:1 with on-screen filtered totals, enforce fail-closed `report.exported` auditing, and deny unauthorized callers (`403`). |
| **AC-011** | `NFR-001`–`NFR-003`, `NFR-005`, `NFR-006` | Integration + E2E | Empty-store state renders zero amounts formatted in the organization's currency and exponent (e.g. `0` / `0.00` / `0.000` per `get_currency_exponent`) alongside empty states; `50k`-row dataset aggregates in PostgreSQL `< 250 ms` p95 without 1000-row truncation; caches isolate by tenant+permissions and clear on org switch/sign-out/mutations; charts provide accessible table fallbacks in light/dark mode. |
| **AC-012** | `PG-003`, `PG-004`, `NFR-008`, `SEC-007` | Unit + Integration + Static | Every action/route/export boundary validates inputs and allowlisted sort enums via Zod (`NFR-008`); TypeScript compiles strict mode with zero `any`; PostgreSQL RPCs use strongly typed parameters and static `CASE` ordering (zero dynamic SQL concatenation) and reject SQL-injection payloads cleanly (`SEC-007`). |
| **AC-013** | `PG-005`, `FR-036`, `NFR-007` | Static + Integration Audit | Static SQL/application inspection and automated test audit verify: (1) all Feature 007 analytics/read RPCs, server actions, and query/export paths perform zero `INSERT`, `UPDATE`, `DELETE`, or other transactional DML (`public.log_report_export` inserting `'report.exported'` into `public.organization_audit_events` is the sole authorized audit-log write exception), and zero AI Feature 008, Flutter mobile, or `/api/v1` REST route files exist (`FR-036`); and (2) `src/lib/validations/analytics.ts`, `src/types/analytics.ts`, and analytics/export services under `src/lib/analytics/` import cleanly in automated tests without React, JSX, or client UI dependencies for planned Feature 009–010 `/api/v1` parity (`NFR-007`). |

---

## 13. Assumptions

1. Feature 001–006 database schemas, migrations (`20261031000001` through `20261218000037`), and completed behaviors remain authoritative and unmodified.
2. Organizations operate in a single ISO 4217 currency (`public.organizations.currency`) supported by `public.get_currency_exponent`.
3. Every organization configures an IANA timezone in `public.organizations.timezone` (falling back safely to `'UTC'`).
4. Recharts and TanStack Query (from the Blueprint technology stack) will be installed during implementation planning if used for interactive chart rendering and client query state, without replacing server-side authorization or PostgreSQL `NUMERIC` aggregation.
