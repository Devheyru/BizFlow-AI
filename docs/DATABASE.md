# BizFlow AI — Database Architecture & Migration Reference

This document summarizes the actual PostgreSQL 17 schema, storage buckets, migrations (`01`–`43`), invariants, and stored procedures across Features `001`–`007`.

---

## 1. Migration Inventory (`43` Sequential Migrations)

All `43` migrations in [supabase/migrations/](../supabase/migrations/) are applied in both the repository and linked remote Supabase production database (`BizFlow-AI`, ref `lzamaipzrabnscpolnba`, verified `2026-12-24`).

| Feature | Range | Migration Files & Purpose |
|---|---|---|
| **001 — Auth & Organizations** | `01`–`08` | `20261031000001_auth_organization_schema.sql`, `000002_auth_triggers.sql`, `000003_security_helpers.sql`, `000004_rls_policies.sql`, `000005_security_hardening.sql`, `000006_security_remediation.sql`, `000007_create_organization_rpc.sql`, `000008_recovery_grants.sql` |
| **002 — Employees & RBAC** | `09` | `20261103000009_employee_management_rbac.sql` (`organization_invitations`, `permissions`, `role_permissions`, `check_user_permission`, member/invitation RPCs) |
| **003 — Products & Categories** | `10`–`16` | `20261106000010_products_categories_schema.sql`, `000011`–`000015` (HTTPS `image_url` validation hardening), `20261108000016_harden_update_product.sql` |
| **004 — Inventory & Stock** | `17`–`20` | `20261111000017_inventory_stock_management.sql`, `000018_enforce_inventory_uom_precision_invariants.sql`, `20261112000019_get_products_with_movement_history.sql`, `20261115000020_revoke_inventory_service_role_privileges.sql` |
| **005 — Customers & Sales** | `21`–`25` | `20261117000021_customers_sales_schema.sql`, `20261122000022_harden_void_sale_rpc.sql`, `20261123000023_harden_execute_sale_return_rpc.sql`, `20261124000024_harden_refund_lifecycle_rpcs.sql`, `20261124000025_harden_execute_sale_zero_value.sql` |
| **006 — Invoices & Expenses** | `26`–`32` | `20261128000026_invoices_expenses_schema.sql`, `20261208000027_harden_expense_attachment_lifecycle.sql`, `000028_close_attachment_delete_bypasses.sql`, `000029_durable_expense_upload_intents.sql`, `20261209000030_enforce_expense_upload_intents_at_storage_insert.sql`, `20261210000031_harden_expense_upload_size_acl_and_tus.sql`, `000032_atomic_cleanup_and_disable_tus.sql` |
| **003/004/001 Perf & Search** | `33`–`37` | `20261218000033_optimize_products_inventory_rls.sql` (`get_permitted_organization_ids`), `000034_optimize_tenant_context_rpc.sql` (`get_tenant_context_payload`), `000035_optimize_product_trgm_and_cost_indexes.sql`, `000036_remove_heavy_gin_indexes.sql`, `000037_optimize_catalog_search_indexes.sql` (`idx_products_name_trgm` `fastupdate=off`, `idx_products_org_active_name_id`) |
| **007 — Dashboard & Analytics** | `38`–`43` | `20261219000038_dashboard_analytics_schema.sql`, `20261220000039_optimize_analytics_rpcs_and_indexes.sql`, `000040_remediate_analytics_performance.sql`, `000041_optimize_prof_and_parallel_dashboard.sql`, `000042_tune_parallel_workers.sql`, `000043_drop_redundant_payments_index.sql` |

---

## 2. Database Schema Overview (`32` Public Tables)

### Custom Enums
- `public.app_role`: `'owner'`, `'admin'`, `'manager'`, `'cashier'`
- `public.membership_status`: `'active'`, `'suspended'`, `'revoked'`

### Table Catalog by Domain

```mermaid
erDiagram
    AUTH_USERS ||--|| PROFILES : "1:1"
    ORGANIZATIONS ||--|{ ORGANIZATION_MEMBERSHIPS : "members"
    ORGANIZATIONS ||--o{ ORGANIZATION_INVITATIONS : "invites"
    ORGANIZATIONS ||--o{ ORGANIZATION_AUDIT_EVENTS : "audit"
    ORGANIZATIONS ||--o{ PRODUCT_CATEGORIES : "categories"
    ORGANIZATIONS ||--o{ PRODUCTS : "catalog"
    PRODUCTS ||--o| PRODUCT_COSTS : "cost_price (restricted)"
    PRODUCTS ||--|| INVENTORY : "stock balance"
    INVENTORY ||--o{ STOCK_MOVEMENTS : "immutable ledger"
    STOCK_MOVEMENTS ||--o| STOCK_MOVEMENT_COSTS : "cost snapshot"
    ORGANIZATIONS ||--o{ CUSTOMERS : "CRM"
    ORGANIZATIONS ||--o| ORGANIZATION_TAX_SETTINGS : "tax"
    ORGANIZATIONS ||--o{ SALES : "POS sales"
    SALES ||--|{ SALE_ITEMS : "lines + unit_cost"
    SALES ||--o{ PAYMENTS : "POS tenders"
    SALES ||--o{ SALE_RETURNS : "returns"
    SALES ||--o{ REFUNDS : "reimbursements"
    ORGANIZATIONS ||--o{ INVOICES : "billing"
    INVOICES ||--|{ INVOICE_ITEMS : "lines (no cost)"
    INVOICES ||--o{ INVOICE_PAYMENTS : "collections"
    ORGANIZATIONS ||--o{ EXPENSE_CATEGORIES : "exp categories"
    ORGANIZATIONS ||--o{ EXPENSES : "expenses + corrections"
    EXPENSES ||--o{ EXPENSE_ATTACHMENTS : "private files"
```

| Domain | Tables (`32` Total) | Key Tenant & Ledger Rules |
|---|---|---|
| **Identity, Tenant & RBAC (`01`, `08`, `09`)** | `profiles`, `organizations`, `organization_memberships`, `organization_audit_events`, `recovery_grants`, `organization_invitations`, `permissions` (`53` rows), `role_permissions` | `organizations` enforces ISO country/currency/IANA timezone and `(created_by, client_mutation_id)` idempotency. `trg_check_owner_invariant` forbids demoting/revoking the last active owner (`P0008`). |
| **Catalog & Costs (`10`)** | `product_categories`, `products`, `product_costs` | Composite `(organization_id, id)` FK from `products` to `product_categories`; `product_costs` physically isolates `cost_price` behind `products:read_cost` RLS; `products.version` enforces OCC (`P0010`). |
| **Inventory & Movements (`17`)** | `inventory`, `stock_movements`, `stock_movement_costs`, `zero_delta_stocktakes` | `inventory.quantity >= 0` enforced; `_provision_product_inventory_anchor` auto-provisions `inventory` on product creation; `stock_movements` accepts `'initial'`, `'restock'`, `'adjustment'`, `'damage'`, `'loss'`, `'internal_use'`, `'sale'`, `'return'` (`sale`/`return` reserved for Feature 005); `stock_movement_costs` requires dual cost+valuation RLS. |
| **Customers & POS Sales (`21`)** | `customers`, `organization_tax_settings`, `sale_sequences`, `sales`, `sale_items`, `payments`, `sale_returns`, `sale_return_items`, `refunds` | Partial unique active customer phone/email indexes; `payments` requires unique `(organization_id, payment_method, reference_no)` when `reference_no IS NOT NULL`; `sale_items.unit_cost` snapshots historical cost cleanly without affecting Cashier queries (`products:read_cost` / profitability gated); `refunds` tracks `pending`/`completed`/`failed` obligations. |
| **Invoices & Expenses (`26`, `29`)** | `financial_sequences`, `invoices`, `invoice_items`, `invoice_payments`, `expense_categories`, `expenses`, `expense_attachments`, `expense_attachment_upload_intents` | `invoices` enforces `due_date >= issue_date` and `paid_amount + outstanding_balance = total_amount`; `invoice_items` has zero cost columns; `invoice_payments` enforces `status IN ('recorded','reversed')` and immutable balance snapshots; `expenses` supports `lifecycle_status IN ('active','voided','corrected')` with self-referential chain (`supersedes_expense_id` / `corrected_by_expense_id`). |

---

## 3. Private Storage Buckets

| Bucket ID | Public | Size Limit | Allowed MIME Types | Governance |
|---|:---:|---|---|---|
| `product-images` (`10`) | `false` | 5 MB (`5242880`) | JPEG, PNG, WebP, GIF | Tenant path `{org_id}/{product_id}/{filename}`, 1-hour signed URLs, cleaned by `scripts/purge-orphaned-images.ts` |
| `expense-attachments` (`26`, `29`–`32`) | `false` | 5 MB (`5242880`) | JPEG, PNG, WebP, GIF, PDF | Durable upload-intent triggers (`trg_enforce_expense_storage_insert_intent`, `trg_block_expense_storage_update`, `trg_mark_expense_storage_uploaded`), TUS blocked, cleaned by `scripts/purge-abandoned-expense-uploads.ts` |

---

## 4. Notable Performance Indexes (Migrations `35`–`43`)

- **Catalog Search (`35`–`37`)**: `idx_products_name_trgm` (`GIN (name gin_trgm_ops) WITH (fastupdate = off)`) and `idx_products_org_active_name_id` (`(organization_id, name ASC, id ASC) WHERE status IN ('active', 'inactive')`); heavy redundant composite GIN indexes dropped in `36`.
- **Analytics & Covering Indexes (`38`–`43`)**:
  - `idx_sale_returns_org_created`, `idx_refunds_org_status_updated`, `idx_customers_org_created` (`38`)
  - `idx_payments_org_created_cover` (`(organization_id, created_at DESC) INCLUDE (sale_id, payment_method, amount)`) (`39`; superseded non-covering `idx_payments_org_created` dropped in `43`)
  - `idx_product_costs_org_product` (`(organization_id, product_id) INCLUDE (cost_price)`) (`35`), `idx_products_org_id_cat` (`(organization_id, id) INCLUDE (category_id, name, sku, status)`) (`40`), `idx_sales_org_nonvoid_created_amt` (`(organization_id, created_at DESC) INCLUDE (id, total_amount, tax_amount, subtotal, order_discount_amount, customer_id, status) WHERE status <> 'voided'`) (`40`)
  - Additional covering indexes on `expenses`, `invoices`, `invoice_payments`, `stock_movements`, and `sale_items` (`39`–`40`).

---

## 5. Key PostgreSQL Functions & RPCs

- **Auth & Tenant Context**: `create_organization_with_owner`, `get_tenant_context_payload`, `create_recovery_grant`, `verify_recovery_grant`, `consume_recovery_grant`, `is_email_verified`, `get_user_organization_ids`, `is_org_member`
- **RBAC & Employees**: `check_user_permission`, `get_permitted_organization_ids`, `get_organization_employees`, `create_organization_invitation`, `validate_invitation_token`, `accept_organization_invitation`, `decline_organization_invitation`, `revoke_organization_invitation`, `resend_organization_invitation`, `update_organization_member_role`, `update_organization_member_status`
- **Catalog & Inventory**: `create_product_category`, `update_product_category`, `archive_product_category`, `restore_product_category`, `create_product`, `update_product`, `toggle_product_status`, `archive_product`, `restore_product`, `_execute_inventory_mutation_core` (internal only), `execute_stock_movement`, `update_inventory_thresholds`, `get_products_with_movement_history`
- **Customers & Sales**: `create_customer`, `update_customer`, `archive_customer`, `update_tax_settings`, `get_currency_exponent`, `execute_sale`, `void_sale`, `execute_sale_return`, `confirm_refund_reimbursement`, `issue_replacement_refund`, `record_refund_failure`, `get_sale_detail`
- **Invoices & Expenses**: `create_invoice`, `update_invoice`, `delete_draft_invoice`, `issue_invoice`, `cancel_invoice`, `get_invoice_detail`, `record_invoice_payment`, `reverse_invoice_payment`, `seed_default_expense_categories`, `create_expense_category`, `update_expense_category`, `archive_expense_category`, `create_expense`, `update_expense`, `mark_expense_paid`, `void_expense`, `correct_paid_expense`, `get_invoices_expenses_summary`, plus attachment upload-intent & deletion lifecycle RPCs (`create_expense_attachment_upload_intent`, `confirm_expense_attachment_uploaded`, `register_expense_attachment_with_intent`, `begin_expense_attachment_delete`, `finalize_expense_attachment_delete`, `abort_expense_attachment_delete`, cleanup RPCs)
- **Dashboard & Analytics (`F007`)**: `get_dashboard_overview`, `get_dashboard_pos_sales_card_group`, `get_dashboard_pos_prof_card_group`, `get_dashboard_financial_card_group`, `get_dashboard_operations_card_group`, `get_sales_analytics_report`, `get_revenue_receivables_report`, `get_expense_analytics_report`, `get_pos_profitability_report`, `get_inventory_analytics_report`, `get_customer_analytics_report`, `get_report_export_rows`, `log_report_export` (`public.organization_audit_events` `'report.exported'` write only).
