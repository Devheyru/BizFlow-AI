# Specification Quality Checklist: Dashboard & Analytics (Feature 007)

**Purpose**: Validate specification and planning readiness (Planning Complete — Implementation Not Started)  
**Created**: 2026-12-19  
**Updated**: 2026-12-19 (Planning Complete — Implementation Not Started; Traceability & Currency Remediation Applied)  
**Feature**: [spec.md](../spec.md)

## Content Quality

- [x] Focused on user value, business definitions, and security invariants rather than code-level implementation
- [x] All mandatory sections completed (Overview, Personas, Clarification Record, Financial Definitions, Date/Timezone Rules, User Scenarios, Functional/Non-Functional/Security Requirements, Dependencies, Scope Boundaries, Key Entities, Success Criteria, Acceptance Criteria & Traceability, Assumptions)
- [x] Written clearly for business and engineering stakeholders

## Requirement Completeness

- [x] No `[NEEDS CLARIFICATION]` markers remain (Clarifications `C1: A`, `C2: A`, `C3: A` approved by Project Owner on 2026-12-19 and fully integrated)
- [x] Requirements are testable and unambiguous (`FR-001`–`FR-036`, `NFR-001`–`NFR-008`, `SEC-001`–`SEC-010`, `FM-01`–`FM-19`)
- [x] Success criteria are measurable (`SC-001`–`SC-005`)
- [x] Success criteria are verifiable without prescribing implementation details
- [x] All acceptance scenarios are defined in Given/When/Then format across US1–US6
- [x] Edge cases are identified (empty org, 0/3/4-decimal currencies, DST transitions, zero-value sales/invoices, pending/failed refunds, cross-period returns/voids, uncosted items, archived records, range/export limits, partial failures)
- [x] Scope is clearly bounded (§9 explicitly excludes Feature 008 AI, Features 009–010 Flutter mobile & `/api/v1` REST routes, Net Profit/GL/tax filing, bank/payment gateways, ML forecasting)
- [x] Dependencies and assumptions identified (§4.1, §4.2, §8, §13)

## Feature Readiness

- [x] All functional, non-functional, and security requirements have clear acceptance criteria and traceability (`AC-001`–`AC-013`)
- [x] User scenarios cover primary flows (Overview, Sales, Revenue/Expenses, POS Profitability, Inventory/Customers, Reports/CSV+PDF Exports)
- [x] Existing Feature 001–006 foundations preserved and Feature 006 summary reuse explicitly specified

## Independent Audit Verification Summary

- [x] **Financial Correctness Audit (Documentation Review)**: Verified all 19 metrics (`FM-01`–`FM-19`) against PostgreSQL migrations (`20261111000017`, `20261117000021`, `20261122000022`, `20261123000023`, `20261124000024`, `20261124000025`, `20261128000026`). Corrected ex-tax invoice revenue formula to `total_amount - tax_amount`, separated active tender mix from `gross_tenders - completed_refunds` so voided sales net cleanly to `0`, verified restocked vs. damaged return COGS handling (`restock_to_inventory`), and verified uncosted coverage reconciliation (`costed_pos_net_rev + uncosted_revenue = FM-04` with explicit `uncostedSalesCount` and `uncostedReturnsCount` cross-period return disclosure without double-counting).
- [x] **Security & RBAC Audit (Documentation Review)**: Verified 49 existing `SYSTEM_PERMISSIONS` + 4 new keys (`dashboard:read`, `reports:read`, `analytics:profitability`, `reports:export`) matching `^[a-z_]+:[a-z_]+$`, Cashier strict restriction (distinguishing new `dashboard:read` grant from retained Feature 002–005 domain permissions in `src/lib/auth/permissions.ts` and aggregate KPI denial vs. per-sale `Recent POS Sales` rows under `sales:read`), Manager denial on `financial_summaries:read` (including aggregated `FM-11`/`FR-017` invoice-payment breakdowns vs. per-invoice `invoice_payments:read` in `src/actions/invoice-actions.ts`) & `reports:export`, unified Inventory Valuation gate (`inventory:read` + `inventory:read_valuation` + `products:read_cost` matching `public.inventory` / `public.product_costs` RLS in `20261218000033` and `src/actions/inventory-actions.ts`), dual cost gating on profitability, zero-trust tenant resolution, and no `service_role` bypass.
- [x] **Specification & Planning Artifact Consistency Audit**: Reconciled `FM-17`/`FR-004`/`FR-023`/`SEC-004`/`§7.4`, `FM-11`/`FR-017`/`§7.4`/`US3`, `FM-15`/`US4`/`FR-003`/`FR-029`/`§10`/`AC-005`, `§2`/`US1`/`§7.4`/`AC-009` Cashier semantics, `AC-010`/`FR-033` CSV escapes, currency-neutral empty-state expectations (`AC-011`), and full traceability (`AC-001`–`AC-013`). Executed Spec Kit scripts (`setup-plan.ps1`, `setup-tasks.ps1`, `check-prerequisites.ps1 -Json` -> exit `0`) and automated PowerShell cross-artifact ID/placeholder checks; no standalone Spec Kit CLI analysis script exists in `.specify/scripts/powershell/` (runtime unit, integration, and E2E test suites are **not yet executed** because implementation has not started).
- [x] **Strict Exclusion Audit**: Confirmed zero modifications to application source code, database migrations, schemas, tests, or application configurations, and confirmed implementation, `/speckit-implement`, and Git commits have not been executed.
