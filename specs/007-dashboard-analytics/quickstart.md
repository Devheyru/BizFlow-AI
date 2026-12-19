# Verification & Developer Quickstart: Feature 007 — Dashboard & Analytics

**Branch**: `007-dashboard-analytics` | **Date**: 2026-12-19 | **Plan**: [plan.md](./plan.md)

---

## 1. Prerequisites During Implementation Phase
1. Confirm branch `007-dashboard-analytics` and latest schema migrations (`20261031000001`–`20261218000037` applied, plus new Feature 007 migration when created during `/speckit-implement`).
2. Install required frontend visualization & client query state libraries (declared in Master Stack & `spec.md §13 #4`, not yet present in `package.json`):
   ```powershell
   npm install recharts @tanstack/react-query
   ```
   *(Verify compatibility with `react@^19.0.0` in `package.json` during install; no additional PDF/CSV dependencies are needed because Feature 007 reuses `pdf-builder.ts` primitives and a zero-dependency RFC 4180 CSV serializer.)*

---

## 2. Database & Security Verification Checks
After creating the Feature 007 migration during implementation:
1. Apply migration locally via Supabase CLI (`supabase db reset` or `supabase migration up`).
2. Verify all 4 new permissions exist (`53` total in `public.permissions`) and `role_permissions` matches `C3`:
   - `dashboard:read` → `owner`, `admin`, `manager`, `cashier`
   - `reports:read` → `owner`, `admin`, `manager`
   - `analytics:profitability` → `owner`, `admin`, `manager`
   - `reports:export` → `owner`, `admin`
3. Verify zero direct DML policies/grants changed on operational tables and all Feature 007 RPCs have `OWNER TO postgres`, `SET search_path = pg_catalog, public, pg_temp`, and `REVOKE ALL ... FROM PUBLIC, anon, service_role`.

---

## 3. Automated Test Verification Suite
Run from repository root after implementation phases:

```powershell
# 1. Static analysis & strict TypeScript (zero `any`)
npm run typecheck
npm run lint

# 2. Unit tests (metrics validation, CSV BOM/formula neutralization, PDF summary builder, Zod schemas, currency/timezone parity)
npm run test:unit

# 3. Database & server-action integration tests (PostgreSQL RPC precision, DST/tz boundaries, RBAC & dual-cost gates, tenant isolation, Feature 004–006 regressions)
npm run test:integration

# 4. End-to-end Playwright suite (Dashboard role views, Reports tabs, CSV/PDF exports, tenant isolation, Feature 004–006 non-regression)
npm run build
npm run test:e2e
```

---

## 4. Manual Financial Reconciliation Checklist
Before marking Feature 007 complete:
1. **Revenue vs. Cash Parity**: Confirm `POS Net Revenue (ex-tax) + Invoiced Revenue (ex-tax) = Combined Revenue`, unpaid issued invoices appear in `Open Receivables` only (zero impact on `Total Cash Collected`), and `FM-11`/`FM-13`/`FM-14`/gross `issuedTotal` match Feature 006 `get_invoices_expenses_summary` identically.
2. **Profitability & Uncosted Returns**: Verify uncosted sales + cross-period uncosted returns surface in `uncostedSalesCount`, `uncostedReturnsCount`, and `uncostedRevenue` with `costed_pos_net_rev + uncosted_revenue = FM-04`, zero-cost fabrication prevention, and zero Accounting Net Profit display.
3. **Export Parity & Security**: Export a filtered Sales Report and Profitability Report (with `=SUM(A1:A2)` test record) as Owner; confirm CSV BOM + `'=SUM(...)` neutralization + exact numeric match with UI totals, confirm `report.exported` audit row created, confirm fail-closed abort (`500 EXPORT_AUDIT_FAILED`, zero bytes returned) when `log_report_export` fails, and verify Manager receives `403` and unauthenticated caller receives `401` JSON.
