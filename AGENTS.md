<!-- SPECKIT START -->
# BizFlow AI Agent Guidance

All AI agents and development assistants MUST adhere to the [BizFlow AI Constitution](.specify/memory/constitution.md) (`v1.1.0`).

## Current Platform Reality

- **Implemented Web MVP**: Features `001`–`007` are implemented (`006` P0 complete; optional P1 `FR-014` `duplicate_invoice` pending).
- **Database Migrations**: `43` sequential PostgreSQL migrations in [supabase/migrations/](supabase/migrations/) (`20261031000001` through `20261220000043`).
- **Planned / Deferred**: Feature `008` (AI Business Assistant), `/api/v1` REST API endpoints, and Features `009`–`014` (Flutter Mobile Companion) are not yet implemented.
- **Authoritative Status & Architecture Docs**: See [docs/PROJECT_STATUS.md](docs/PROJECT_STATUS.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/SECURITY.md](docs/SECURITY.md), and [docs/DATABASE.md](docs/DATABASE.md).

## Non-Negotiable Core Rules

1. **Multi-Tenancy & RLS**: Every tenant table MUST have `organization_id` and `ENABLE`/`FORCE ROW LEVEL SECURITY`. Never trust client-supplied `organization_id`, cookies, or role claims. Always resolve tenant context server-side via [`resolveTenantContext()`](src/lib/auth/context.ts) / `getTenantContext()`.
2. **Financial & Inventory Invariance**: Multi-record operations MUST execute atomically inside PostgreSQL `SECURITY DEFINER` RPCs. Every inventory change MUST go through `public._execute_inventory_mutation_core` and produce an immutable `stock_movements` row. Never issue direct balance DML. Completed POS sales, issued invoices, and financial ledgers are immutable (use void/return/reversal/correction workflows). Never perform financial arithmetic in JS floating-point `Number` — use PostgreSQL `NUMERIC(14,4)` and `BigInt` fixed-point helpers.
3. **Type Safety & Validation**: Strict TypeScript (`noImplicitAny`, `strictNullChecks`, `noUncheckedIndexedAccess`) with zero `any`. Validate all inputs at runtime boundaries with Zod (`src/lib/validations/*`).
4. **Server Authorization & Secrets**: Enforce granular `<resource>:<action>` RBAC permissions server-side via `hasPermission()` (`src/lib/auth/permissions.ts`) and database `check_user_permission()` / `get_permitted_organization_ids()`. Unknown permissions MUST fail closed (even for `owner`). Never expose `SUPABASE_SERVICE_ROLE_KEY` or `RECOVERY_GRANT_SECRET`, and never bypass RLS with `service_role` in application or analytics code.
5. **Analytics & Export Invariants**: Preserve Feature 007 decisions (`C1`–`C3`): ex-tax accrual revenue vs. cash collected, costed POS gross profit only (never default missing `unit_cost` to `0`, disclose uncosted counts/revenue, never claim Accounting Net Profit), dual cost gates (`inventory:read_valuation` + `products:read_cost`), `financial_summaries:read` Owner/Admin-only boundary, and fail-closed `log_report_export` before returning CSV/PDF bytes.
6. **AI Guardrails**: AI suggestions are untrusted. AI models MUST NEVER autonomously execute financial, inventory, or permission-mutating operations without explicit human authorization and server validation.

## Development & Verification Commands

- **Typecheck & Lint**: `npm run typecheck`, `npm run lint`
- **Build**: `npm run build` (must precede `npm run test:e2e`)
- **Unit Tests (Offline JSDOM)**: `npm run test:unit`
- **Integration & Full Tests (Requires local Docker Supabase `127.0.0.1:54321`/`54322`)**: `npm run test:integration`, `npm test`, `npm run test:e2e`
- **Shell (Windows PowerShell)**: Prefer `;` and `$LASTEXITCODE` checks over Bash `&&` / `||` when running scripts in PowerShell 5.1.
- **Database Migration Discipline**: Never edit historical migrations (`01`–`43`). Schema or RPC changes require a new forward migration.
- **Git & Documentation**: Do not commit, push, merge, or deploy without explicit user authorization. Update affected documentation in `docs/`, `README.md`, and `specs/` whenever architecture, schema, or feature status changes.
<!-- SPECKIT END -->
