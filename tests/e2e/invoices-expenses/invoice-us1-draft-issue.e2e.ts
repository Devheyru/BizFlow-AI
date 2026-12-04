import { test, expect } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import { Client as PgClient } from "pg";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "http://127.0.0.1:54321";
const serviceRoleKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";
const dbUrl =
  process.env.DATABASE_URL ||
  process.env.SUPABASE_DB_URL ||
  "postgresql://postgres:postgres@127.0.0.1:54322/postgres";

const adminClient = createClient(supabaseUrl, serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

test.describe("Phase 3 (US1): Draft, Edit, Delete & Issue Customer Invoices E2E", () => {
  let pgClient: PgClient;
  const ts = Date.now();
  const testPassword = "Password123!InvoiceE2E";

  const ownerEmail = `inv_owner_${ts}@example.com`;
  const cashierEmail = `inv_cashier_${ts}@example.com`;
  let ownerUserId: string;
  let cashierUserId: string;
  let orgId: string;
  const orgSlug = `inv-e2e-${ts}`;

  let customerId: string;
  const customerName = `Acme Client ${ts}`;
  const productName = `Cloud Widget ${ts}`;
  const productSku = `SKU-INV-${ts}`;

  test.beforeAll(async () => {
    pgClient = new PgClient({ connectionString: dbUrl });
    await pgClient.connect();

    const [ownerRes, cashierRes] = await Promise.all([
      adminClient.auth.admin.createUser({
        email: ownerEmail,
        password: testPassword,
        email_confirm: true,
        user_metadata: { first_name: "Invoice", last_name: "Owner" },
      }),
      adminClient.auth.admin.createUser({
        email: cashierEmail,
        password: testPassword,
        email_confirm: true,
        user_metadata: { first_name: "Invoice", last_name: "Cashier" },
      }),
    ]);

    ownerUserId = ownerRes.data.user!.id;
    cashierUserId = cashierRes.data.user!.id;

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'Invoice', 'Owner'), ($2, 'Invoice', 'Cashier')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerUserId, cashierUserId]
    );

    const orgRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, created_by)
       VALUES ('Invoice E2E Org', $1, 'USD', 'UTC', 'retail', 'US', $2) RETURNING id;`,
      [orgSlug, ownerUserId]
    );
    orgId = orgRes.rows[0]!.id;

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'cashier', 'active');`,
      [orgId, ownerUserId, cashierUserId]
    );

    await pgClient.query(
      `INSERT INTO public.organization_tax_settings (organization_id, tax_name, default_tax_rate, is_tax_inclusive, updated_by)
       VALUES ($1, 'VAT', 10.0000, false, $2)
       ON CONFLICT (organization_id) DO UPDATE SET default_tax_rate = 10.0000, updated_by = EXCLUDED.updated_by;`,
      [orgId, ownerUserId]
    );

    const custRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, phone, email, status)
       VALUES ($1, $2, '+14155550199', $3, 'active') RETURNING id;`,
      [orgId, customerName, `acme_client_${ts}@example.com`]
    );
    customerId = custRes.rows[0]!.id;

    await pgClient.query(
      `INSERT INTO public.products (organization_id, name, sku, selling_price, unit_of_measure, status, created_by, updated_by)
       VALUES ($1, $2, $3, 100.0000, 'piece', 'active', $4, $4);`,
      [orgId, productName, productSku, ownerUserId]
    );
  });

  test.afterAll(async () => {
    try {
      if (orgId) {
        await pgClient.query(`DELETE FROM public.invoice_items WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.invoices WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.financial_sequences WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.customers WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.inventory WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.products WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.organization_tax_settings WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.organization_audit_events WHERE organization_id = $1;`, [orgId]);
        await pgClient.query("BEGIN;");
        try {
          await pgClient.query("ALTER TABLE public.organization_memberships DISABLE TRIGGER trg_check_owner_invariant;");
          await pgClient.query(`DELETE FROM public.organizations WHERE id = $1;`, [orgId]);
          await pgClient.query("ALTER TABLE public.organization_memberships ENABLE TRIGGER trg_check_owner_invariant;");
          await pgClient.query("COMMIT;");
        } catch (err) {
          await pgClient.query("ROLLBACK;").catch(() => null);
          throw err;
        }
      }
      await Promise.all(
        [ownerUserId, cashierUserId]
          .filter(Boolean)
          .map((id) => adminClient.auth.admin.deleteUser(id).catch(() => null))
      );
    } finally {
      await pgClient.end();
    }
  });

  test("drafts, edits, issues sequentially, deletes draft, populates Customer Invoices tab, and blocks Cashier", async ({
    page,
    browser,
  }) => {
    test.setTimeout(90_000);
    // 1. Owner signs in
    await page.goto("/sign-in");
    await page.fill('input[type="email"]', ownerEmail);
    await page.fill('input[type="password"]', testPassword);
    await page.click('button[type="submit"]');
    await page.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

    // 2. Navigate to Invoices list & click New Invoice
    await page.goto(`/${orgSlug}/invoices`);
    await expect(page.getByRole("heading", { name: "Invoices", exact: true })).toBeVisible();
    await page.getByRole("link", { name: /New Invoice/i }).first().click();
    await page.waitForURL(new RegExp(`/${orgSlug}/invoices/new`));

    // 3. Select customer via CustomerPicker
    const customerSearchInput = page.getByPlaceholder(/Search customer/i);
    await customerSearchInput.fill(customerName);
    const customerOption = page.getByRole("button", { name: new RegExp(customerName) });
    await expect(customerOption).toBeVisible({ timeout: 10000 });
    await customerOption.click();

    // 4. Prefill line 1 from active catalog product & verify unit price + description
    const productSelect = page.locator("#line-product-0");
    await expect(productSelect).toBeVisible();
    await productSelect.selectOption({ index: 1 });
    await expect(page.locator("#line-description-0")).toHaveValue(productName);
    await expect(page.locator("#line-price-0")).toHaveValue("100");

    // Add second custom line item & Save as Draft
    await page.getByRole("button", { name: /^Add Line$/i }).click();
    await page.locator("#line-description-1").fill("Onboarding Fee");
    await page.locator("#line-price-1").fill("50");

    await page.getByRole("button", { name: /Save as Draft/i }).click();
    await page.waitForURL(new RegExp(`/${orgSlug}/invoices/[0-9a-f-]+$`));

    const firstInvoiceUrl = page.url();
    await expect(page.getByRole("heading", { name: "Draft Invoice" })).toBeVisible();
    await expect(page.getByRole("table").getByText(productName)).toBeVisible();
    await expect(page.getByRole("table").getByText("Onboarding Fee")).toBeVisible();

    // 5. Edit draft -> update notes and issue from Detail view
    await page.getByRole("link", { name: /Edit Draft/i }).click();
    await page.waitForURL(new RegExp(`${firstInvoiceUrl}/edit$`));
    await page.locator("#invoice-notes").fill("Updated net-14 billing terms");
    await page.getByRole("button", { name: /Save Draft Changes/i }).click();
    await page.waitForURL(firstInvoiceUrl);
    await expect(page.getByText("Updated net-14 billing terms")).toBeVisible();

    // Issue invoice
    await page.getByRole("button", { name: /Issue Invoice/i }).click();
    const issueDialog = page.getByRole("dialog");
    await expect(issueDialog).toBeVisible();
    await issueDialog.getByRole("button", { name: /Confirm Issue/i }).click();

    await expect(page.getByRole("heading", { name: /INV-\d{8}-0001/ })).toBeVisible({
      timeout: 10000,
    });
    await expect(page.getByRole("link", { name: /Edit Draft/i })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Delete Draft/i })).toHaveCount(0);

    // 6. Create second draft & delete it cleanly
    await page.goto(`/${orgSlug}/invoices/new?customerId=${customerId}`);
    await page.locator("#line-description-0").fill("Disposable Draft Line");
    await page.locator("#line-price-0").fill("25");
    await page.getByRole("button", { name: /Save as Draft/i }).click();
    await page.waitForURL(new RegExp(`/${orgSlug}/invoices/[0-9a-f-]+$`));

    await page.getByRole("button", { name: /Delete Draft/i }).click();
    const deleteDialog = page.getByRole("dialog");
    await deleteDialog.getByRole("button", { name: /Confirm Delete/i }).click();
    await page.waitForURL(new RegExp(`/${orgSlug}/invoices$`));

    // 7. Create a third draft (still draft) and check Customer Detail Invoices tab
    await page.goto(`/${orgSlug}/invoices/new?customerId=${customerId}`);
    await page.locator("#line-description-0").fill("Unbilled Pending Draft");
    await page.locator("#line-price-0").fill("999");
    await page.getByRole("button", { name: /Save as Draft/i }).click();
    await page.waitForURL(new RegExp(`/${orgSlug}/invoices/[0-9a-f-]+$`));

    await page.goto(`/${orgSlug}/customers/${customerId}`);
    await page.getByRole("button", { name: /^Invoices/i }).click();
    // Billed Total must exclude the $999 draft and include only INV-...-0001 ($150 + 10% VAT on $150 = $165.00)
    await expect(page.getByText("1 draft · 0 cancelled excluded")).toBeVisible();
    await expect(page.getByText("$165.00").first()).toBeVisible();

    // 8. Verify Cashier (no invoices:read) is blocked from /invoices routes
    const cashierContext = await browser.newContext();
    const cashierPage = await cashierContext.newPage();
    try {
      await cashierPage.goto("/sign-in");
      await cashierPage.fill('input[type="email"]', cashierEmail);
      await cashierPage.fill('input[type="password"]', testPassword);
      await cashierPage.click('button[type="submit"]');
      await cashierPage.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

      const resp = await cashierPage.goto(`/${orgSlug}/invoices`);
      expect(resp?.status()).toBe(404);
    } finally {
      await cashierContext.close();
    }
  });
});
