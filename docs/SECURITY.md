# BizFlow AI — Security Architecture & Controls

This document details the security controls enforced across the implemented platform (Features `001`–`007`).

---

## 1. Multi-Tenancy & Database Isolation

1. **Row-Level Security & `FORCE RLS`**: All `28` organization/tenant tables, together with `profiles`, `permissions`, and `role_permissions` (`31` tables total), have both `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`, ensuring RLS applies even to table owners in non-privileged sessions. `public.recovery_grants` has `ENABLE ROW LEVEL SECURITY` with deny-all client policies but does not have `FORCE ROW LEVEL SECURITY`. Consequently, all `32` public tables are RLS-enabled, while `31` of `32` use `FORCE ROW LEVEL SECURITY`.
2. **Zero Client Trust**: Every Server Action, RSC page, and Route Handler derives the caller from `supabase.auth.getUser()` and resolves `organization_id` strictly from `resolveTenantContext(slug)`. Client-supplied tenant IDs, headers, cookies, or permission arrays are ignored for authorization.
3. **Provenance Guard**: `assertResolvedTenantContext()` verifies a private `Symbol` + `WeakSet` registration so forged or shallow-copied `TenantContext` objects throw `INVALID_TENANT_CONTEXT`.
4. **Anti-Enumeration**: Invalid/unauthorized workspace slugs return HTTP `404`; invalid sign-in and password reset requests return generic responses.
5. **No `service_role` in Application/Analytics Runtime**: `SUPABASE_SERVICE_ROLE_KEY` is never exposed to browsers, never used in analytics/reporting paths (`queries.ts`, `analytics-actions.ts`, export handlers), and never used as a recovery fallback.

---

## 2. Granular RBAC & Fail-Closed Authorization

- **Catalog**: `53` colon-delimited `<resource>:<action>` permissions defined in `public.permissions` and mirrored in [`src/lib/auth/permissions.ts`](../src/lib/auth/permissions.ts):
  - Feature 002 (`7`): `employees:*`
  - Feature 003 (`9`): `products:*`, `categories:*`
  - Feature 004 (`5`): `inventory:*`
  - Feature 005 (`12`): `customers:*`, `sales:*`, `returns:*`, `payments:read`, `refunds:read`, `tax_settings:update`
  - Feature 006 (`16`): `invoices:*`, `invoice_payments:*`, `expenses:*`, `expense_categories:*`, `financial_summaries:read`
  - Feature 007 (`4`): `dashboard:read`, `reports:read`, `analytics:profitability`, `reports:export`
- **Role Distribution**:
  - `owner`: Dynamic access to all `53` registered permissions (unknown keys still return `false`).
  - `admin`: All `53` registered permissions.
  - `manager`: `39` permissions (denied `employees:invite/update_role/suspend/remove/invitations_*`, `products:archive`, `categories:archive`, `tax_settings:update`, `invoice_payments:reverse`, `expenses:void`, `expense_categories:manage`, `financial_summaries:read`, `reports:export`).
  - `cashier`: `11` permissions (`products:read`, `categories:read`, `inventory:read`, `customers:read/create/update`, `sales:read/create`, `returns:read`, `payments:read`, `dashboard:read`).
- **Database Permission Functions**:
  - `public.check_user_permission(p_org_id, p_user_id, p_permission)` and `public.get_permitted_organization_ids(p_permission)` verify `auth.uid()`, active organization (`is_active = true`), active membership (`status = 'active'`), and explicit existence in `public.permissions` (unknown keys fail closed).
  - Feature 007 RPCs execute as `SECURITY DEFINER`, owned by `postgres`, with `SET search_path = pg_catalog, public, pg_temp`, `REVOKE ALL FROM PUBLIC, anon, service_role`, and `GRANT EXECUTE TO authenticated`.

---

## 3. Sensitive Data & Cost Confidentiality

- **Product Acquisition Costs (`public.product_costs`)**: Physically separated from `public.products`. RLS `SELECT` requires `products:read_cost`. Cashiers receive `null`/omitted cost and margin fields in SQL, Server Actions, RSC serialization, thermal receipts, and invoice PDFs.
- **Inventory Cost Snapshots (`public.stock_movement_costs`)**: Dual permission gate requires **both** `inventory:read_valuation` AND `products:read_cost`.
- **POS Line Costs (`public.sale_items.unit_cost`)**: Column-level `REVOKE`/`GRANT` rules + Feature 007 profitability triple/quad gate (`analytics:profitability` + `inventory:read_valuation` + `products:read_cost` + `sales:read`). Missing `unit_cost` (`NULL`) is never converted to `0`.
- **Defensive Server Stripping (`SEC-005`)**: `sanitizeOverviewByPermissions()` in `src/lib/analytics/queries.ts` strips unauthorized aggregates, valuation objects, trend series, and financial summaries prior to React RSC/JSON serialization.
- **Manager Financial Summary Boundary**: Managers hold `invoices:read` (permitting top-10 individual overdue invoice alerts on Dashboard) while being strictly denied `financial_summaries:read` (denying organization-wide receivable aggregates, aging reports, Revenue/Expense tabs, and invoice payment method breakdowns).

---

## 4. Authentication, Recovery & Invitations

- **Dedicated Recovery Secret**: `RECOVERY_GRANT_SECRET` (min 32 chars; recommended `openssl rand -hex 32`) signs recovery grants via HMAC-SHA256 in `"server-only"` [`src/lib/auth/recovery.ts`](../src/lib/auth/recovery.ts).
- **Single-Use Atomic Nonce Consumption**: `public.consume_recovery_grant()` acquires row-level locks on `public.recovery_grants` so concurrent replay attempts with the same link fail with `UNAUTHORIZED_RECOVERY`.
- **Last-Owner Invariant (`P0008`)**: `trg_check_owner_invariant` prevents deleting, revoking, suspending, or demoting the final active `owner` of an organization.
- **Invitations (`F002`)**: Cryptographically hashed 7-day tokens (`organization_invitations`), anti-privilege-escalation tier checks, terminal `revoked` membership guard (`P0025`), and HTTP-only `bizflow_invitation_token` cookie continuity.

---

## 5. Mutation Integrity, Storage & Export Protections

- **Deny-All Direct DML**: Client `INSERT`/`UPDATE`/`DELETE` via PostgREST are denied (`false`) on ledger/financial/catalog/inventory/membership tables; all mutations pass through Zod-validated Server Actions and idempotent `SECURITY DEFINER` RPCs using canonical SHA-256 payload hashes + transaction-scoped advisory locks.
- **SQL Injection & XSS Prevention**: Zero dynamic SQL (`EXECUTE format`) in Feature 007 RPCs (static `CASE` sort expressions only). UI renders through React JSX with `rel="noopener noreferrer"` and zero unsafe `dangerouslySetInnerHTML`.
- **Private Storage Lifecycle**:
  - `product-images`: Private bucket, 5 MB limit, MIME allowlist, HTTPS-only `image_url` regex (rejecting storage path spoofing via migrations `11`–`15`).
  - `expense-attachments`: Private bucket, 5 MB limit, durable upload intents (`expense_attachment_upload_intents`) enforced by `BEFORE INSERT`/`BEFORE UPDATE` triggers on `storage.objects`, TUS uploads blocked (migrations `29`–`32`), two-phase deletion locks.
- **Fail-Closed Export Auditing (`F007`)**:
  - [`handleReportExportGet()`](../src/lib/analytics/export-route-handler.ts) builds the payload, invokes `public.log_report_export()` (`organization_audit_events` `'report.exported'`), and **aborts with `500 EXPORT_AUDIT_FAILED` and zero bytes returned** if auditing fails.
  - All export responses include `Cache-Control: no-store, max-age=0`.
  - [`buildAnalyticsCsvBuffer()`](../src/lib/analytics/csv-builder.ts) prefixes UTF-8 BOM `\uFEFF` and neutralizes untrusted text cells whose raw or trimmed value begins with `=`, `+`, `-`, `@`, `\t`, or `\r` with `'`, while preserving validated negative numeric monetary values cleanly.
- **Architecture & Security Audit Suite**: Verified by [`tests/integration/analytics/architecture-and-security-audit.test.ts`](../tests/integration/analytics/architecture-and-security-audit.test.ts) (read-only DML verification across Feature 007 SQL/TS paths, UI-decoupling checks for analytics modules, zero `service_role`, static ordering, and live catalog assertions).
