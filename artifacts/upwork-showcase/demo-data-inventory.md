# Horizon Retail & Supplies — Temporary Demo Data Inventory

> [!NOTE]
> **Historical Local Demo Record (`2026-12-01`)**: Documents the temporary local showcase dataset used for Features `001`–`005` media capture (distinct from subsequent production demo seeding recorded in [docs/PROJECT_STATUS.md](../../docs/PROJECT_STATUS.md)).

All records below live **exclusively** in the local Supabase instance (`127.0.0.1:54321` / PostgreSQL `127.0.0.1:54322`) and were created solely via authorized Auth Admin user provisioning and domain PostgreSQL RPCs (no production data, no manual SQL balance hacks, and zero modifications to application migrations).

---

## 1. Demo Tenant Summary

| Field | Value |
| --- | --- |
| **Organization ID** | `5654f157-e089-445f-9db4-22eb037167c2` |
| **Business Name** | Horizon Retail & Supplies |
| **Slug** | `horizon-retail` |
| **Business Type** | Retail & General Trading |
| **Country / Timezone** | `ET` / `Africa/Addis_Ababa` |
| **Operating Currency** | `USD` *(used because `ETB` is not registered in `public.get_currency_exponent`)* |
| **Tax ID / Governance** | `VAT-HRS-9042` — `Standard VAT`, `15.0000%`, Tax-Exclusive (`is_tax_inclusive = false`) |
| **Contact** | `+1-555-234-8910` / `contact@horizonretail.example` |
| **Address** | `Bole Medhanialem District, Plaza 4, Suite 201` |

---

## 2. Demo Accounts (Fictional Local Credentials Only)

| Role | Display Name | Email | User UUID |
| --- | --- | --- | --- |
| **Owner** | Amanuel Desta | `owner.horizon@demo.bizflow.local` | `0c1e1be9-35e5-4d62-b635-9b3e1a989771` |
| **Manager** | Selamawit Tadesse | `manager.horizon@demo.bizflow.local` | `05bb47e4-21ba-4e6d-92f0-78dad89e25fa` |
| **Cashier** | Yonas Mekonnen | `cashier.horizon@demo.bizflow.local` | `ce648afe-5ea2-47e1-9f20-32e982ed15b9` |

- **Pending Invitation:** `liya.solomon@horizonretail.example` (`cashier`, `pending`)

---

## 3. Seeded Catalog, Inventory, Customers & Transactions

| Entity | Count / Breakdown |
| --- | --- |
| **Product Categories** | `5` (`Specialty Coffee & Tea`, `Electronics & POS Gear`, `Office & Stationery`, `Home & Drinkware`, `Packaging & Supplies`) |
| **Products** | `15` active retail SKUs (`HRS-COF-101` through `HRS-PKG-502`), all priced with replacement `product_costs` |
| **Inventory Statuses** *(post-video)* | `11` In Stock, `3` Low Stock, `1` Out of Stock (`15` total SKUs tracked) |
| **Total Asset Valuation** *(post-video)* | **`$6,674.10`** USD (`$6,697.35` in screenshot `03-inventory.png` prior to Dark Mode POS demo sale `SAL-20261201-0011` which consumed `$23.25` in item cost) |
| **Stock Movements** | `47` audited rows (`15 initial`, `5 restock`, `1 damage`, `25 sale`, `1 return`) |
| **Customers** | `10` fictional profiles (individual shoppers and commercial accounts such as `Blue Nile Cafe Group`, `Summit Coworking Hub`, `Rift Valley Roasters`, and `Unity Medical Clinic`) |
| **Sales** | `11` total transactions totaling **`$2,427.08`** USD (`SAL-20261201-0001` through `SAL-20261201-0009` pre-seeded, plus `$50.60` live POS demo checkouts `SAL-20261201-0010` and `SAL-20261201-0011`) |
| **Sale Returns** | `1` partial return (`RET-20261201-0001` on `SAL-20261201-0009` for `$39.10` USD refund) |

---

## 4. Video Walkthrough Secondary Tenant (Local Only)

During the walkthrough video recording, a fictional secondary organization was created live via `/sign-up` and `/onboarding/create-organization` to demonstrate onboarding, employee invitations, and multi-tenant organization switching:

- **User:** `Maya Tadesse` (`maya.tadesse@demo.bizflow.local`)
- **Organization:** `Summit Coffee & Supply` (`slug: summit-coffee-supply`, `Specialty Coffee & Retail`, `USD`, `Africa/Addis_Ababa`, `VAT-SCS-4410`)
- **Pending Invitation:** `dawit.member@summitroasters.example` (`manager`, `pending`)
- Maya's temporary membership on `Horizon Retail & Supplies` was removed cleanly right after recording finished so `Horizon Retail & Supplies` keeps its 3 seeded employees cleanly.

---

## 5. Safe Reset & Teardown Guide

Because this demo tenant is strictly confined to your local Supabase database and isolated by `organization_id`, you can remove all showcase data cleanly at any time without affecting migrations or application code:

### Option A — Full Local Supabase Database Reset (Recommended)
Resets the entire local database to clean schema + seed state:
```bash
npx supabase db reset
```

### Option B — Delete Only the Demo Organization & Users (Local PostgreSQL + Auth)
Delete child records or remove the demo organization (`5654f157-e089-445f-9db4-22eb037167c2`) and the three demo users (`0c1e1be9-35e5-4d62-b635-9b3e1a989771`, `05bb47e4-21ba-4e6d-92f0-78dad89e25fa`, `ce648afe-5ea2-47e1-9f20-32e982ed15b9`) via `npx supabase db reset` or Supabase Studio at `http://127.0.0.1:54323`.
