# Feature 006: Invoices & Expenses — Technical Reference

**Status:** **P0 Implemented** (`68/72` tasks complete in [specs/006-invoices-expenses/tasks.md](../../specs/006-invoices-expenses/tasks.md); optional P1 `FR-014` Duplicate-as-Draft tasks `T018`, `T039`, `T040`, `T070` pending/deferred). *(Feature 006 was reported as production-verified before Feature 007; however, this status has not been independently re-verified from the current workspace, and no repository-backed frontend deployment record or manual acceptance sign-off artifact is available.)*  
**Governing Documents:**
- [BizFlow AI Constitution v1.1.0](../../.specify/memory/constitution.md)
- [Feature 006 Specification](../../specs/006-invoices-expenses/spec.md)
- [Feature 006 Data Model](../../specs/006-invoices-expenses/data-model.md)

---

## 1. Business Capabilities & Implemented Workflows

- **Standalone Customer Invoicing**: Full draft -> edit -> delete -> issue -> pay/partial-pay -> cancel workflow (`invoices`, `invoice_items`, `financial_sequences`) using tenant-scoped `INV-YYYYMMDD-XXXX` sequence numbers, customer snapshots, overdue filtering (`due_date < org_today`), and immutable payment balance snapshots (`invoice_payments`).
- **Payment Reversals & Printable PDFs**: Internal payment reversal (`reverse_invoice_payment`) restores outstanding balances cleanly without altering completed POS sales; server-rendered WinAnsi PDF downloads (`/[slug]/invoices/[invoiceId]/pdf`) and printable receipts include zero product cost leakage.
- **Operating Expense Management**: Categorized expenses (`expense_categories`, `expenses`) supporting `unpaid`/`paid` creation, `mark_expense_paid`, voiding (`void_expense`), linked paid-expense replacement corrections (`correct_paid_expense`), and private supporting receipt attachments.
- **Durable Storage Upload Intents**: `expense-attachments` private bucket enforces `expense_attachment_upload_intents` via `storage.objects` triggers (migrations `29`–`32`), disables TUS resumable uploads, locks deletions in two phases (`begin`/`finalize`/`abort`), and pairs with `scripts/purge-abandoned-expense-uploads.ts`.
- **Financial Summary Dashboard (`FinancialSummaryDashboard`)**: Operational receivables & categorized expense summary (`get_invoices_expenses_summary`) gated strictly to `financial_summaries:read` (Owner and Admin only). Reused and extended without duplication by Feature 007.

---

## 2. Strict Domain Separation

- Standalone invoices never create POS `sales`, never touch `public.inventory` or `stock_movements`, and contain zero `unit_cost` columns.
- `invoice_payments` is completely isolated from Feature 005 POS `payments` and `refunds`.
- Recording an expense never generates `restock` inventory movements or alters `product_costs`.

---

## 3. Routes, Server Actions, Database & Permissions

- **Routes**: `src/app/[slug]/invoices/page.tsx`, `invoices/new/page.tsx`, `invoices/[invoiceId]/page.tsx`, `invoices/[invoiceId]/edit/page.tsx`, `invoices/[invoiceId]/pdf/route.ts`, `expenses/page.tsx`.
- **Server Actions**:
  - `src/actions/invoice-actions.ts`: `getInvoicesAction`, `getInvoiceDetailAction`, `getCustomerInvoicesAction`, `createInvoiceAction`, `updateInvoiceAction`, `deleteDraftInvoiceAction`, `issueInvoiceAction`, `recordInvoicePaymentAction`, `cancelInvoiceAction`, `reverseInvoicePaymentAction`
  - `src/actions/expense-actions.ts`: `getExpenseCategoriesAction`, `createExpenseCategoryAction`, `updateExpenseCategoryAction`, `archiveExpenseCategoryAction`, `getExpensesAction`, `getExpenseDetailAction`, `createExpenseAction`, `updateExpenseAction`, `markExpensePaidAction`, `voidExpenseAction`, `correctPaidExpenseAction`, `uploadExpenseAttachmentAction`, `recoverExpenseAttachmentUploadAction`, `deleteExpenseAttachmentAction`, `getExpenseAttachmentDownloadUrlAction`
  - `src/actions/financial-summary-actions.ts`: `getInvoicesExpensesSummaryAction`
- **Database Migrations**: `20261128000026` through `20261210000032` (+ analytics indexes in `39`–`40`).
- **Tables**: `financial_sequences`, `invoices`, `invoice_items`, `invoice_payments`, `expense_categories`, `expenses`, `expense_attachments`, `expense_attachment_upload_intents`.
- **Permissions (`16`)**: `invoices:{read,create,update,issue,cancel}`, `invoice_payments:{read,create,reverse}`, `expenses:{read,create,update,pay,void}`, `expense_categories:{read,manage}`, `financial_summaries:read` (Owner/Admin only).

---

## 4. Known Deferred Scope & Verification

- **Optional P1 Deferred**: `FR-014` (`Duplicate as Draft`, `public.duplicate_invoice`, `T018`/`T039`/`T040`/`T070`) is intentionally unimplemented and non-blocking for P0 completion.
- Verified across unit suites (`tests/unit/invoices/*`, `tests/unit/expenses/*`, `tests/unit/actions/financial-summary-actions.test.ts`, `tests/unit/pages/*`), integration suites (`tests/integration/expenses/*`, invoice integration suites), and Playwright E2E specs (`tests/e2e/invoices-expenses/*`).
