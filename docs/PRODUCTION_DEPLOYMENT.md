# BizFlow AI — Production Deployment Guide

> **Target Architecture**: Next.js 15 App Router on Vercel + Managed PostgreSQL 17 & GoTrue Auth/Storage on Supabase Cloud + Resend Transactional Email.

---

## 1. Deployment Architecture

```text
[ Client Web Browser ]
         │
         ▼
[ Vercel Edge & Node.js Runtime ]
  ├── Middleware (src/middleware.ts) — Session refresh, verification gate, binary route exemptions
  ├── React Server Components — resolveTenantContext() / getTenantContext()
  ├── Server Actions (src/actions/*) — Zod validation, hasPermission(), revalidatePath()
  └── Route Handlers (Node.js) — /api/auth/callback, /invoices/[id]/pdf, /reports/export/(csv|pdf)
         │
         ├──► [ Supabase Managed Platform ]
         │     ├── GoTrue Auth — PKCE exchange, JWTs, email confirmation, recovery AMR
         │     ├── Storage — Private buckets: product-images & expense-attachments
         │     └── PostgreSQL 17 — 32 public tables (43 migrations), FORCE RLS, SECURITY DEFINER RPCs
         │
         └──► [ Resend (SMTP & REST API) ]
               ├── Supabase Auth SMTP — verification & password recovery emails
               └── Server Action REST API — Feature 002 workforce invitation emails
```

---

## 2. Environment Variables Specification

Runtime environment variables are validated by Zod in [`src/lib/env.ts`](../src/lib/env.ts) (see [`.env.example`](../.env.example)).

| Variable | Scope | Purpose | Notes |
| :--- | :--- | :--- | :--- |
| `NEXT_PUBLIC_SUPABASE_URL` | Public | Managed Supabase API URL (`https://<ref>.supabase.co`) | Required |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Public | Supabase anonymous key safe for browser clients | Required |
| `NEXT_PUBLIC_APP_URL` | Public | Canonical HTTPS app URL (critical for auth & invitation links) | Required in production |
| `RECOVERY_GRANT_SECRET` | **Server-Only** | Dedicated 32-byte secret (`openssl rand -hex 32`) for HMAC-SHA256 recovery grants | Required for password recovery; never expose |
| `RESEND_API_KEY` | **Server-Only** | Resend REST API key (`re_...`) for employee invitations | Required in production for invites |
| `EMAIL_FROM` | **Server-Only** | Verified sender address (`BizFlow AI <noreply@yourdomain.com>`) | Must match verified Resend domain |
| `SUPABASE_SERVICE_ROLE_KEY` | **Server-Only** | Privileged admin key used only for local test harnesses & maintenance scripts | Optional for runtime web app; **never** expose or use in analytics routes |

> [!CAUTION]
> Generate a unique 64-character hex `RECOVERY_GRANT_SECRET` (`openssl rand -hex 32`) per environment. Never reuse `.env.local` secrets in Vercel Production/Preview, and never use `SUPABASE_SERVICE_ROLE_KEY` as a fallback.

---

## 3. Supabase Production Setup & Migrations (`43` Total)

All `43` sequential SQL migrations live in [`supabase/migrations/`](../supabase/migrations/) covering Features `001`–`007`:

| Range | Feature / Scope | Highlight Objects |
| :-: | :--- | :--- |
| `01`–`08` | **F001: Auth & Organizations** | `profiles`, `organizations`, `organization_memberships`, `organization_audit_events`, `recovery_grants`, RLS & triggers (`05_security_hardening`, `06_security_remediation`, `07_create_organization_rpc`, `08_recovery_grants`) |
| `09` | **F002: Employees & RBAC** | `organization_invitations`, `permissions`, `role_permissions`, `check_user_permission`, member/invitation RPCs |
| `10`–`16` | **F003: Products & Categories** | `product_categories`, `products`, `product_costs`, private `product-images` bucket, HTTPS `image_url` hardening, OCC updates |
| `17`–`20` | **F004: Inventory & Stock** | `inventory`, `stock_movements`, `stock_movement_costs`, `zero_delta_stocktakes`, `_execute_inventory_mutation_core`, UOM precision |
| `21`–`25` | **F005: Customers & Sales** | `customers`, `organization_tax_settings`, `sale_sequences`, `sales`, `sale_items`, `payments`, `sale_returns`, `sale_return_items`, `refunds` |
| `26`–`32` | **F006: Invoices & Expenses** | `financial_sequences`, `invoices`, `invoice_items`, `invoice_payments`, `expense_categories`, `expenses`, `expense_attachments`, `expense_attachment_upload_intents`, private `expense-attachments` bucket, TUS disabled |
| `33`–`37` | **Catalog & Context Perf** | `get_permitted_organization_ids` InitPlan RLS, `get_tenant_context_payload`, GIN `fastupdate=off` & covering indexes |
| `38`–`43` | **F007: Dashboard & Analytics** | 4 permissions (`53` total), parallel card-group & report RPCs, `log_report_export`, performance tuning, redundant `idx_payments_org_created` removal |

See [docs/DATABASE.md](./DATABASE.md) for full table and file inventory.

### Applying & Verifying Remote Migrations

```powershell
# Authenticate and link to the production project
npx supabase login
npx supabase link --project-ref <your-production-project-ref>

# Inspect local vs remote migration status before applying anything
npx supabase migration list --remote

# Push unapplied migrations cleanly (requires explicit release approval)
npx supabase db push

# Verify remote state read-only
npx supabase migration list --remote
npx supabase db query --remote --read-only "SELECT count(*)::int AS migrations, max(version) AS latest FROM supabase_migrations.schema_migrations;"
```

- **Storage Bucket Verification**: Confirm both `product-images` and `expense-attachments` exist with `public = false` and `5242880` byte limits. Do not enable TUS resumable uploads on `expense-attachments`.
- **Scheduled Maintenance Scripts**: `scripts/purge-orphaned-images.ts` (dry-run by default; `--execute`) and `scripts/purge-abandoned-expense-uploads.ts` safely clean abandoned private storage uploads without bypassing upload-intent triggers.

---

## 4. Custom Email Configuration (Resend)

1. Verify your domain (SPF, DKIM, DMARC) in [Resend](https://resend.com).
2. **Supabase Auth SMTP**: Under Supabase Dashboard **Project Settings → Authentication → SMTP Settings**, configure `smtp.resend.com` (port `465`/`587`, username `resend`, password `<RESEND_API_KEY>`, verified sender email) to avoid Supabase's built-in 30 emails/hour rate limit.
3. **Vercel Invitation Mailer**: Set `RESEND_API_KEY` and `EMAIL_FROM` in Vercel Environment Variables for Feature 002 invitations (`src/lib/email/invitation-mailer.ts`). Missing/invalid production config returns `EMAIL_DELIVERY_FAILED` safely after DB commit.

---

## 5. Vercel & Supabase Auth Configuration

1. Import the GitHub repository in Vercel (`Framework: Next.js`, `Build Command: npm run build`, Node.js `20.x` or `22.x`).
2. Configure all required environment variables from §2 across Production and Preview environments.
3. In Supabase Dashboard **Authentication → URL Configuration**:
   - **Site URL**: `https://<your-production-domain>`
   - **Redirect URLs**:
     ```text
     https://<your-production-domain>/api/auth/callback
     https://<your-production-domain>/api/auth/callback?next=/reset-password
     ```
   - **Email Provider Policies**: Confirm email `ON`, Secure email change `ON`, Enable Signups `ON`.

---

## 6. Post-Deployment Smoke Verification Checklist

- [ ] **Auth & Onboarding (`F001`)**: Register user, verify email via PKCE callback, create organization, confirm `/[slug]/dashboard` renders cleanly.
- [ ] **Password Recovery (`F001`)**: Complete `/forgot-password` -> `/reset-password` and confirm immediate link replay shows `"Invalid or Expired Link"`.
- [ ] **Workforce & RBAC (`F002`)**: Invite an employee (verify Resend delivery), accept invitation, verify Cashier cannot access `/employees` or `/reports`.
- [ ] **Catalog & Inventory (`F003`–`F004`)**: Create product with private image & cost; verify Cashier sees selling price but zero cost/valuation.
- [ ] **POS Sales & Returns (`F005`)**: Complete checkout, verify stock deduction in movement history, and execute return/void.
- [ ] **Invoices, PDFs & Expenses (`F006`)**: Issue invoice, record partial payment, download invoice PDF (`/invoices/[id]/pdf`), create expense with attachment.
- [ ] **Dashboard, Reports & Exports (`F007`)**: Load `/[slug]/dashboard` and `/[slug]/reports` as Owner/Manager/Cashier; test CSV/PDF export and confirm `organization_audit_events` logs `report.exported`; verify unauthorized/unauthenticated `/reports/export/csv` returns JSON `401`/`403` without HTML redirect.
- [ ] **Cross-Tenant Anti-Enumeration**: Access `/unauthorized-slug/dashboard` and verify HTTP `404`.

---

## 7. Rollback & Troubleshooting

- **Application Rollback**: Use **Vercel Dashboard → Deployments → Instant Rollback** to revert to the previous green build with zero downtime.
- **Database Recovery**: Migrations are forward-only; never edit already-applied migrations (`01`–`43`). For data recovery, use Supabase automated daily backups / Point-in-Time Recovery (Pro).
- **Common Issues**:
  - *Email links redirect to `localhost:3000`*: Verify `NEXT_PUBLIC_APP_URL` in Vercel and Supabase **Site URL** / **Redirect URLs**.
  - *Invitations commit DB row with `EMAIL_DELIVERY_FAILED` warning*: Check `RESEND_API_KEY` and verified domain match in `EMAIL_FROM`.
  - *Export route redirects to `/sign-in` instead of returning JSON `401`*: Confirm `src/middleware.ts` includes the binary route exemption regex for `/invoices/.../pdf` and `/reports/export/(csv|pdf)`.
