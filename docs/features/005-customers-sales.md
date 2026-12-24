# Feature 005: Customers & Sales Management — Technical Reference

**Status:** Implemented & Verified (`99/99` tasks in [specs/005-customers-sales/tasks.md](../../specs/005-customers-sales/tasks.md))  
**Governing Documents:**
- [BizFlow AI Constitution v1.1.0](../../.specify/memory/constitution.md)
- [Feature 005 Specification (Rev 2.6)](../../specs/005-customers-sales/spec.md)
- [Feature 005 Data Model](../../specs/005-customers-sales/data-model.md)

---

## 1. Business Capabilities & Implemented Workflows

- **Customer CRM**: Active/archived customer profiles (`customers`) with unique E.164 phone and case-insensitive email constraints among active customers, fast lookup during POS checkout, and purchase history views.
- **Organization Tax Settings**: Per-tenant tax name, rate (`0`–`100%`), and inclusive vs. exclusive tax mode stored in `organization_tax_settings` (`/settings/tax`).
- **Atomic POS Checkout (`execute_sale`)**: Supports walk-in (`customer_id IS NULL`) or registered customer checkouts, multiple line items, line-level and subtotal-bounded order discounts, tax snapshots, split multi-tender payments (`cash`, `card`, `bank_transfer`, `other`), cash change calculation, zero-value promotional sales, and atomic inventory deduction via `_execute_inventory_mutation_core` (`'sale'`).
- **Sales History, Returns, Voids & Refunds**: Paginated sales ledger (`/sales`, `/sales/[saleId]`), line-item returns (`execute_sale_return`) with operator-controlled `restock_to_inventory`, full-sale voids (`void_sale`), and separate `refunds` obligation lifecycle (`pending` -> `completed` via `confirm_refund_reimbursement`, plus `record_refund_failure` and `issue_replacement_refund`).
- **Thermal Receipt Printing**: Printable 80mm and 58mm receipts (`src/components/sales/receipt-print.tsx`) with zero confidential cost leakage.

---

## 2. Domain Separation & Financial Rules

- Completed `sales` and `sale_items` are immutable and strictly separate from Feature 006 `invoices` / `invoice_payments`.
- `sale_items.unit_cost` snapshots acquisition cost at checkout time and is restricted via column-level/RPC controls; Cashiers never see unit costs or gross margins.
- Non-cash tenders require unique `(organization_id, payment_method, reference_no)` values.

---

## 3. Routes, Server Actions, Database & Permissions

- **Routes**: `src/app/[slug]/pos/page.tsx`, `sales/page.tsx`, `sales/[saleId]/page.tsx`, `customers/page.tsx`, `customers/[customerId]/page.tsx`, `settings/tax/page.tsx`.
- **Server Actions**:
  - `src/actions/customer-actions.ts`: `createCustomerAction`, `updateCustomerAction`, `archiveCustomerAction`, `searchCustomersAction`, `getCustomerDetailAction`, `getCustomerPurchaseHistoryAction`
  - `src/actions/sales-actions.ts`: `executeSaleAction`, `getSalesListAction`, `getSaleDetailAction`, `getReturnHistoryAction`, `voidSaleAction`, `executeSaleReturnAction`, `confirmRefundAction`, `recordRefundFailureAction`, `issueReplacementRefundAction`
  - `src/actions/tax-settings-actions.ts`: `updateTaxSettingsAction`, `getTaxSettingsAction`
- **Database Migrations**: `20261117000021` through `20261124000025` (+ payments covering index in `39`, non-void sales covering index in `40`, redundant index removal in `43`).
- **Tables**: `customers`, `organization_tax_settings`, `sale_sequences`, `sales`, `sale_items`, `payments`, `sale_returns`, `sale_return_items`, `refunds`.
- **Permissions (`12`)**: `customers:{read,create,update,archive}`, `sales:{read,create,void}`, `returns:{read,create}`, `payments:read`, `refunds:read`, `tax_settings:update`.

---

## 4. Verification & Known Notes

- Verified across unit suites (`tests/unit/sales/*`, `tests/unit/actions/{customer,sales,return,void-sale,refund-lifecycle,sales-history,tax-settings}-actions.test.ts`), PostgreSQL concurrency/RLS/RPC integration suites, and Playwright E2E specs (`tests/e2e/customers/*`, `tests/e2e/sales-history-and-receipt.spec.ts`, POS E2E specs).
- One pre-existing E2E thermal receipt pagination flake (`sales-history-and-receipt.spec.ts` #4) was observed once under full-suite execution on `2026-12-20` while passing `4/4` on isolated rerun and full Run 2.
