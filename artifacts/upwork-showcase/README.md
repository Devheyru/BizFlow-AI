# BizFlow AI — Upwork Project Catalog Visual Showcase

**Demo Organization:** Horizon Retail & Supplies (`horizon-retail`)  
**Environment:** Isolated local Next.js production server (`http://localhost:3000`) + Local Supabase (`127.0.0.1:54321` / PostgreSQL `127.0.0.1:54322`)  
**Scope:** Real implemented application UI only — zero fabricated screens, zero production data, zero repository source edits.

---

## Asset Directory Layout

```text
artifacts/upwork-showcase/
├── README.md
├── demo-data-inventory.md
├── screenshots/
│   ├── 01-dashboard.png        (3200x2000 Dark Mode, <1 MB)
│   ├── 02-products.png         (3200x2000 Dark Mode, <1 MB)
│   ├── 03-inventory.png        (3200x2000 Dark Mode, <1 MB)
│   ├── 04-pos-sales.png        (3200x2000 Dark Mode, <1 MB)
│   ├── 05-sales-history.png    (3200x2000 Dark Mode, <1 MB)
│   ├── 06-sale-detail.png      (3200x2000 Dark Mode, <1 MB)
│   ├── 07-customers.png        (3200x2000 Dark Mode, <1 MB)
│   └── 08-employees.png        (3200x2000 Dark Mode, <1 MB)
└── video/
    └── bizflow-ai-demo-90s.mp4 (1920x1080 Dark Mode, 30 FPS, H.264, 68.00s, ~2.14 MiB)
```

---

## Screenshots Index (Recommended Upwork Gallery Order)

1. **[01-dashboard.png](file:///c:/Users/Heyru/Desktop/projects/BizFlow-AI/artifacts/upwork-showcase/screenshots/01-dashboard.png)** — **Multi-Tenant Business Workspace (`/[slug]/dashboard`)**  
   Highlights organization metadata, country/currency/timezone formatting (`USD`, `Africa/Addis_Ababa`), active RBAC role badge (`Owner`), and primary module navigation.
2. **[04-pos-sales.png](file:///c:/Users/Heyru/Desktop/projects/BizFlow-AI/artifacts/upwork-showcase/screenshots/04-pos-sales.png)** — **Live Point of Sale Checkout (`/[slug]/pos`)**  
   Demonstrates fast item lookup, live cart calculation, attached wholesale customer (`Blue Nile Cafe Group`), order-level discount (`$5.00`), and automated `Standard VAT (15%)` computation.
3. **[03-inventory.png](file:///c:/Users/Heyru/Desktop/projects/BizFlow-AI/artifacts/upwork-showcase/screenshots/03-inventory.png)** — **Inventory Levels & Replenishment Control (`/[slug]/inventory`)**  
   Shows real-time stock status badges (`In Stock`, `Low Stock`, `Out of Stock`), reorder points, category associations, and live asset cost valuation.
4. **[02-products.png](file:///c:/Users/Heyru/Desktop/projects/BizFlow-AI/artifacts/upwork-showcase/screenshots/02-products.png)** — **Product Catalog Management (`/[slug]/products`)**  
   Displays categorized retail SKUs, unit pricing, barcode metadata, and active catalog filters across 5 product categories.
5. **[05-sales-history.png](file:///c:/Users/Heyru/Desktop/projects/BizFlow-AI/artifacts/upwork-showcase/screenshots/05-sales-history.png)** — **Sales Ledger & Transaction Filtering (`/[slug]/sales`)**  
   Presents searchable completed and partially returned orders with cashier attribution, payment badges, and totals.
6. **[06-sale-detail.png](file:///c:/Users/Heyru/Desktop/projects/BizFlow-AI/artifacts/upwork-showcase/screenshots/06-sale-detail.png)** — **Itemized Sale Detail & Margin Visibility (`/[slug]/sales/[id]`)**  
   Breaks down `SAL-20261201-0001` line items, unit prices, unit costs, tax breakdown, and payment method settlement.
7. **[07-customers.png](file:///c:/Users/Heyru/Desktop/projects/BizFlow-AI/artifacts/upwork-showcase/screenshots/07-customers.png)** — **Customer Directory (`/[slug]/customers`)**  
   Lists B2B and retail shopper accounts with contact metadata, notes, and profile drill-down links.
8. **[08-employees.png](file:///c:/Users/Heyru/Desktop/projects/BizFlow-AI/artifacts/upwork-showcase/screenshots/08-employees.png)** — **Workforce RBAC & Team Invitations (`/[slug]/employees`)**  
   Illustrates active `Owner`, `Manager`, and `Cashier` role assignments and role-protection governance.

---

## 68-Second Product Walkthrough Video (Mute-Friendly, Dark Mode)

- **File:** [bizflow-ai-demo-90s.mp4](file:///c:/Users/Heyru/Desktop/projects/BizFlow-AI/artifacts/upwork-showcase/video/bizflow-ai-demo-90s.mp4)
- **Specs:** `1920x1080` (`16:9`, Dark Mode), `30 FPS`, H.264 (`libx264`, `yuv420p`), `68.00s` duration (inside Upwork's `60–90s` window), `2,242,202` bytes
- **Mute-Friendly Design:** Step-by-step lower-third text captions explain every action clearly without relying on audio narration.
- **Walkthrough Flow:**
  1. Branded title card (`0:00 – 0:04.0`)
  2. **Account Sign-Up (`/sign-up`):** Registering `Maya Tadesse` (`maya.tadesse@demo.bizflow.local`) with live 5-point password strength validation and verification pending state
  3. **Create Organization (`/onboarding/create-organization`):** Setting up `Summit Coffee & Supply` (`Specialty Coffee & Retail`, `USD`, `Africa/Addis_Ababa`, `VAT-SCS-4410`) and landing on the new `Owner` workspace dashboard
  4. **Invite Employee (`/[slug]/employees`):** Sending a 7-day `Manager` invitation to `dawit.member@summitroasters.example` and viewing it in `Pending Invitations`
  5. **Switch Organizations (`OrganizationSwitcher`):** Opening the store selector dropdown in the header and switching multi-tenant workspaces to `Horizon Retail & Supplies`
  6. **Product Catalog (`/[slug]/products`):** Reviewing 15 retail SKUs, barcodes, pricing, unit costs, margins, and filtering by `Specialty Coffee & Tea`
  7. **Inventory & Valuation (`/[slug]/inventory` → `/[slug]/inventory/valuation`):** Checking `In Stock` / `Low Stock` / `Out of Stock` statuses, reorder thresholds, and `$6,674.10` USD asset valuation
  8. Closing summary card (`1:04.0 – 1:08.0`)

---

## Implemented vs. Unimplemented Scope Disclosure

- **Implemented & Demonstrated (Features 001–005):** Multi-tenant authentication and organizations, RBAC team directory & invitations, product categories and catalog, inventory tracking with atomic `stock_movements` audit ledger and cost valuation, POS checkout with multi-tender payments and sale returns, customer CRM profiles, and organization tax settings.
- **Excluded (UI Not Yet Implemented):** Invoices UI, Expenses UI, Suppliers management, and standalone Financial Reports UI do not yet exist in `src/app/` (Feature 006 Invoices & Expenses currently includes database schema/RPCs and Phase 2 TypeScript domain/validation helpers only).
- **Platform Note:** `ETB` is not present in `public.get_currency_exponent`, so the local demo organization uses `USD` alongside the supported `Africa/Addis_Ababa` timezone. During Playwright screenshot runs, React logged a non-fatal hydration warning (`Minified React error #418`) without visual or functional impact.
