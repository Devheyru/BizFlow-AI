import { test, expect } from "@playwright/test";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { Client as PgClient } from "pg";
import {
  cleanupIsolatedPhase9Data,
  resolveLocalTestEnvironment,
  type LocalTestEnvironment,
} from "../../helpers/local-test-env";

test.describe("T069: End-to-End Invoice Billing, Payments, Reversal, PDF, Summary & Multi-Role RBAC", () => {
  let localEnv: LocalTestEnvironment;
  let adminClient: SupabaseClient | null = null;
  let pgClient: PgClient | null = null;
  const ts = Date.now();
  const password = "Password123!Phase9InvoiceE2E";

  const ownerEmail = `p9_inv_owner_${ts}@example.com`;
  const adminEmail = `p9_inv_admin_${ts}@example.com`;
  const managerEmail = `p9_inv_mgr_${ts}@example.com`;
  const cashierEmail = `p9_inv_cash_${ts}@example.com`;

  let ownerId = "";
  let adminId = "";
  let managerId = "";
  let cashierId = "";
  let orgId = "";
  const orgSlug = `p9-inv-e2e-${ts}`;

  let customerId = "";
  const customerName = `Global Freight Client ${ts}`;
  const productName = `Hydraulic Sensor ${ts}`;

  test.beforeAll(async () => {
    localEnv = resolveLocalTestEnvironment();
    adminClient = createClient(localEnv.supabaseUrl, localEnv.serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    pgClient = new PgClient({ connectionString: localEnv.dbUrl });
    await pgClient.connect();

    const [uO, uA, uM, uC] = await Promise.all([
      adminClient.auth.admin.createUser({ email: ownerEmail, password, email_confirm: true }),
      adminClient.auth.admin.createUser({ email: adminEmail, password, email_confirm: true }),
      adminClient.auth.admin.createUser({ email: managerEmail, password, email_confirm: true }),
      adminClient.auth.admin.createUser({ email: cashierEmail, password, email_confirm: true }),
    ]);

    ownerId = uO.data.user!.id;
    adminId = uA.data.user!.id;
    managerId = uM.data.user!.id;
    cashierId = uC.data.user!.id;

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'P9', 'Owner'), ($2, 'P9', 'Admin'), ($3, 'P9', 'Manager'), ($4, 'P9', 'Cashier')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerId, adminId, managerId, cashierId]
    );

    const orgRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Phase 9 Billing Co', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [orgSlug, ownerId]
    );
    orgId = orgRes.rows[0]!.id;

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES
         ($1, $2, 'owner', 'active'),
         ($1, $3, 'admin', 'active'),
         ($1, $4, 'manager', 'active'),
         ($1, $5, 'cashier', 'active');`,
      [orgId, ownerId, adminId, managerId, cashierId]
    );

    await pgClient.query(
      `INSERT INTO public.organization_tax_settings (organization_id, tax_name, default_tax_rate, is_tax_inclusive, updated_by)
       VALUES ($1, 'VAT', 10.0000, false, $2)
       ON CONFLICT (organization_id) DO UPDATE SET default_tax_rate = 10.0000, updated_by = EXCLUDED.updated_by;`,
      [orgId, ownerId]
    );

    const custRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, phone, email, status)
       VALUES ($1, $2, '+14155550177', $3, 'active') RETURNING id;`,
      [orgId, customerName, `global_freight_${ts}@example.com`]
    );
    customerId = custRes.rows[0]!.id;

    const prodRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.products (organization_id, name, sku, selling_price, unit_of_measure, status, created_by, updated_by)
       VALUES ($1, $2, $3, 100.0000, 'unit', 'active', $4, $4) RETURNING id;`,
      [orgId, productName, `SKU-P9-${ts}`, ownerId]
    );
    const prodId = prodRes.rows[0]!.id;

    const costUpd = await pgClient.query(
      `UPDATE public.product_costs SET cost_price = 43.8700 WHERE organization_id = $1 AND product_id = $2;`,
      [orgId, prodId]
    );
    if ((costUpd.rowCount ?? 0) === 0) {
      await pgClient.query(
        `INSERT INTO public.product_costs (organization_id, product_id, cost_price) VALUES ($1, $2, 43.8700);`,
        [orgId, prodId]
      );
    }
  });

  test.afterAll(async () => {
    try {
      await cleanupIsolatedPhase9Data({
        pgClient,
        adminClient,
        orgIds: orgId ? [orgId] : [],
        nonOwnerUserIds: [adminId, managerId, cashierId],
      });
    } finally {
      await pgClient?.end().catch(() => null);
    }
  });

  test("executes complete multi-line draft, issue, partial/final payment, historical receipt, reversal, cancellation, PDF, Customer tab, Summary KPIs, and Manager/Cashier RBAC", async ({
    page,
    browser,
  }) => {
    test.setTimeout(150_000);

    // 1. Owner signs in -> verifies Invoices nav link & opens New Invoice
    await page.goto("/sign-in");
    await page.fill('input[type="email"]', ownerEmail);
    await page.fill('input[type="password"]', password);
    await page.click('button[type="submit"]');
    await page.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

    const nav = page.getByRole("navigation", { name: /Tenant Navigation/i });
    await expect(nav.getByRole("link", { name: /^Invoices$/i })).toBeVisible();
    await nav.getByRole("link", { name: /^Invoices$/i }).click();
    await page.waitForURL(new RegExp(`/${orgSlug}/invoices$`));

    await page.getByRole("link", { name: /New Invoice/i }).first().click();
    await page.waitForURL(new RegExp(`/${orgSlug}/invoices/new$`));

    await page.getByPlaceholder(/Search customer/i).fill(customerName);
    const customerOpt = page.getByRole("button", { name: new RegExp(customerName) });
    await expect(customerOpt).toBeVisible({ timeout: 10_000 });
    await customerOpt.click();

    await page.locator("#line-product-0").selectOption({ index: 1 });
    await expect(page.locator("#line-description-0")).toHaveValue(productName);

    await page.getByRole("button", { name: /^Add Line$/i }).click();
    await page.locator("#line-description-1").fill("Calibration Fee");
    await page.locator("#line-price-1").fill("50");

    await page.getByRole("button", { name: /Save as Draft/i }).click();
    await page.waitForURL(new RegExp(`/${orgSlug}/invoices/[0-9a-f-]+$`));
    const invoice1Url = page.url();
    const invoice1Id = invoice1Url.split("/").pop()!;

    // Edit draft & issue ($150 + 10% VAT = $165.00)
    await page.getByRole("link", { name: /Edit Draft/i }).click();
    await page.waitForURL(new RegExp(`${invoice1Url}/edit$`));
    await page.locator("#invoice-notes").fill("Priority air dispatch");
    await page.getByRole("button", { name: /Save Draft Changes/i }).click();
    await page.waitForURL(invoice1Url);
    await expect(page.getByText("Priority air dispatch")).toBeVisible();

    await page.getByRole("button", { name: /Issue Invoice/i }).click();
    const issueDialog = page.getByRole("dialog");
    await issueDialog.getByRole("button", { name: /Confirm Issue/i }).click();
    await expect(page.getByRole("heading", { name: /INV-\d{8}-0001/ })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText("$165.00").first()).toBeVisible();

    // 2. Partial payment ($100) + Overpayment attempt ($90 > $65) + Final payment ($65)
    await page.getByRole("button", { name: /Record Payment/i }).click();
    const payDlg = page.getByRole("dialog");
    await payDlg.locator("#payment-method-select").selectOption("card");
    await payDlg.locator("#payment-amount-input").fill("100");
    await payDlg.locator("#payment-reference-input").fill(`CARD-${String(ts).slice(-6)}`);
    await payDlg.getByRole("button", { name: /^Record Payment$/i }).click();
    await expect(payDlg).toBeHidden({ timeout: 10_000 });
    await expect(page.getByText("Partially Paid").first()).toBeVisible();

    await page.getByRole("button", { name: /Record Payment/i }).click();
    await expect(payDlg).toBeVisible();
    await payDlg.locator("#payment-method-select").selectOption("cash");
    await payDlg.locator("#payment-amount-input").fill("90");
    await payDlg.getByRole("button", { name: /^Record Payment$/i }).click();
    await expect(payDlg.getByRole("alert")).toBeVisible({ timeout: 10_000 });

    await payDlg.locator("#payment-amount-input").fill("65");
    await payDlg.getByRole("button", { name: /^Record Payment$/i }).click();
    await expect(payDlg).toBeHidden({ timeout: 10_000 });
    await expect(page.getByText("Paid", { exact: true }).first()).toBeVisible();

    // 3. Receipt snapshot for Payment 1 preserves $65.00 balance_after_payment after settlement to $0.00
    await page.getByRole("button", { name: /Print receipt IPAY-\d{8}-0001/i }).click();
    const receiptArea = page.locator("#payment-receipt-print-area");
    await expect(receiptArea).toBeVisible();
    await expect(receiptArea.getByTestId("receipt-amount-paid")).toHaveText("$100.00");
    await expect(receiptArea.getByTestId("receipt-balance-after-payment")).toHaveText("$65.00");
    await page.getByRole("button", { name: "Close payment receipt" }).click();

    // 4. Print Modal & Authenticated PDF Download check (zero cost 43.87 exposure)
    await page.getByRole("button", { name: "Print Invoice" }).click();
    const printArea = page.locator("#invoice-print-area");
    await expect(printArea).toBeVisible();
    expect(await printArea.textContent()).not.toContain("43.87");
    await page.getByRole("button", { name: "Close invoice print preview" }).click();

    const pdfRes = await page.request.get(`/${orgSlug}/invoices/${invoice1Id}/pdf`);
    expect(pdfRes.status()).toBe(200);
    expect(pdfRes.headers()["content-type"]).toBe("application/pdf");
    expect(pdfRes.headers()["cache-control"]).toBe("private, no-store");
    const pdfRaw = (await pdfRes.body()).toString("latin1");
    expect(pdfRaw.startsWith("%PDF-1.4")).toBe(true);
    expect(pdfRaw.endsWith("%%EOF\n")).toBe(true);
    expect(pdfRaw).toContain("Phase 9 Billing Co");
    expect(pdfRaw).toContain(customerName);
    expect(pdfRaw).toContain(productName);
    expect(pdfRaw).toContain("Calibration Fee");
    expect(pdfRaw).toContain("$150.00");
    expect(pdfRaw).toContain("$15.00");
    expect(pdfRaw).toContain("$165.00");
    expect(pdfRaw).toContain("$65.00");
    expect(pdfRaw).toContain(`CARD-${String(ts).slice(-6)}`);
    expect(pdfRaw).toMatch(/IPAY-\d{8}-0001/);
    expect(pdfRaw).toMatch(/IPAY-\d{8}-0002/);
    expect(pdfRaw).not.toContain("43.87");
    expect(pdfRaw).not.toContain("product_costs");
    expect(pdfRaw).not.toContain("unit_cost");

    // 4b. Admin signs in while invoice still has active payments -> verifies 16/16 access (Summary KPIs, PDF, Reverse CTA)
    const adminCtx = await browser.newContext();
    const adminPage = await adminCtx.newPage();
    try {
      await adminPage.goto("/sign-in");
      await adminPage.fill('input[type="email"]', adminEmail);
      await adminPage.fill('input[type="password"]', password);
      await adminPage.click('button[type="submit"]');
      await adminPage.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

      const adminNav = adminPage.getByRole("navigation", { name: /Tenant Navigation/i });
      await expect(adminNav.getByRole("link", { name: /^Invoices$/i })).toBeVisible();
      await expect(adminNav.getByRole("link", { name: /^Expenses$/i })).toBeVisible();

      await adminPage.goto(`/${orgSlug}/invoices`);
      await expect(adminPage.getByTestId("financial-summary-dashboard")).toBeVisible();
      await expect(adminPage.getByTestId("kpi-period-issued-total")).toHaveText("$165.00");

      await adminPage.goto(invoice1Url);
      await expect(adminPage.getByRole("button", { name: /Reverse payment IPAY-\d{8}-0001/i })).toBeVisible();
      const adminPdfRes = await adminPage.request.get(`/${orgSlug}/invoices/${invoice1Id}/pdf`);
      expect(adminPdfRes.status()).toBe(200);
      expect((await adminPdfRes.body()).toString("latin1")).toContain("$165.00");
    } finally {
      await adminCtx.close();
    }

    // 5. Customer Detail Invoices tab & Invoices Summary KPIs reflect $165 billed / $165 collected
    await page.goto(`/${orgSlug}/customers/${customerId}`);
    await page.getByRole("button", { name: /^Invoices/i }).click();
    await expect(page.getByText("$165.00").first()).toBeVisible();

    await page.goto(`/${orgSlug}/invoices`);
    await expect(page.getByTestId("financial-summary-dashboard")).toBeVisible();
    await expect(page.getByTestId("kpi-period-issued-total")).toHaveText("$165.00");
    await expect(page.getByTestId("kpi-period-collected-total")).toHaveText("$165.00");

    // 6. Reverse Payment 2 ($65) -> Invoice becomes Partially Paid & active payment blocks cancel -> reverse Payment 1 -> Cancel succeeds
    await page.goto(invoice1Url);
    await page.getByRole("button", { name: /Reverse payment IPAY-\d{8}-0002/i }).click();
    const revDlg = page.getByRole("dialog");
    await revDlg.locator("#reverse-payment-reason-input").fill("Settlement check returned");
    await revDlg.getByRole("button", { name: /Confirm Reversal/i }).click();
    await expect(revDlg).toBeHidden({ timeout: 10_000 });
    await expect(page.getByText("Partially Paid").first()).toBeVisible();

    await page.getByRole("button", { name: /Cancel Invoice/i }).click();
    const cancelBlocked = page.getByRole("dialog");
    await expect(cancelBlocked.getByRole("alert")).toContainText("Cannot Cancel Invoice with Active Payments");
    await cancelBlocked.getByRole("button", { name: /^Close$/i }).click();

    await page.getByRole("button", { name: /Reverse payment IPAY-\d{8}-0001/i }).click();
    await revDlg.locator("#reverse-payment-reason-input").fill("Reversed full invoice order");
    await revDlg.getByRole("button", { name: /Confirm Reversal/i }).click();
    await expect(revDlg).toBeHidden({ timeout: 10_000 });

    await page.getByRole("button", { name: /Cancel Invoice/i }).click();
    const cancelOk = page.getByRole("dialog");
    await cancelOk.locator("#cancel-invoice-reason-input").fill("Order cancelled by buyer");
    await cancelOk.getByRole("button", { name: /Confirm Cancellation/i }).click();
    await expect(cancelOk).toBeHidden({ timeout: 10_000 });
    await expect(page.getByText("Cancelled").first()).toBeVisible();

    // 7. Create a second invoice (still draft) to prove unflagged draft PDF 422 gate and Manager view
    await page.goto(`/${orgSlug}/invoices/new?customerId=${customerId}`);
    await page.locator("#line-description-0").fill("Manager View Draft");
    await page.locator("#line-price-0").fill("80");
    await page.getByRole("button", { name: /Save as Draft/i }).click();
    await page.waitForURL(new RegExp(`/${orgSlug}/invoices/[0-9a-f-]+$`));
    const draftId = page.url().split("/").pop()!;

    const unflaggedDraftPdf = await page.request.get(`/${orgSlug}/invoices/${draftId}/pdf`);
    expect(unflaggedDraftPdf.status()).toBe(422);
    expect(await unflaggedDraftPdf.text()).not.toContain("%PDF");

    // 8. Manager signs in -> sees /invoices, does NOT see Summary Dashboard or Reverse action
    const mgrCtx = await browser.newContext();
    const mgrPage = await mgrCtx.newPage();
    try {
      await mgrPage.goto("/sign-in");
      await mgrPage.fill('input[type="email"]', managerEmail);
      await mgrPage.fill('input[type="password"]', password);
      await mgrPage.click('button[type="submit"]');
      await mgrPage.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

      await mgrPage.goto(`/${orgSlug}/invoices`);
      await expect(mgrPage.getByRole("heading", { name: /^Invoices$/i })).toBeVisible();
      await expect(mgrPage.getByTestId("financial-summary-dashboard")).toHaveCount(0);
      await mgrPage.goto(invoice1Url);
      await expect(mgrPage.getByRole("button", { name: /Reverse payment/i })).toHaveCount(0);
    } finally {
      await mgrCtx.close();
    }

    // 9. Cashier signs in -> zero /invoices access (404 page & 403/404 PDF endpoint without %PDF bytes)
    const cashCtx = await browser.newContext();
    const cashPage = await cashCtx.newPage();
    try {
      await cashPage.goto("/sign-in");
      await cashPage.fill('input[type="email"]', cashierEmail);
      await cashPage.fill('input[type="password"]', password);
      await cashPage.click('button[type="submit"]');
      await cashPage.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

      const cashNav = cashPage.getByRole("navigation", { name: /Tenant Navigation/i });
      await expect(cashNav.getByRole("link", { name: /^Invoices$/i })).toHaveCount(0);
      await expect(cashNav.getByRole("link", { name: /^Expenses$/i })).toHaveCount(0);
      const navResp = await cashPage.goto(`/${orgSlug}/invoices`);
      expect(navResp?.status()).toBe(404);
      const deniedHtml = (await navResp?.text()) ?? "";
      expect(deniedHtml).not.toContain(customerName);
      expect(deniedHtml).not.toContain("43.87");

      const pdfDeny = await cashPage.request.get(`/${orgSlug}/invoices/${invoice1Id}/pdf`);
      expect([401, 403, 404]).toContain(pdfDeny.status());
      const deniedPdfText = await pdfDeny.text();
      expect(deniedPdfText).not.toContain("%PDF");
      expect(deniedPdfText).not.toContain(customerName);
      expect(deniedPdfText).not.toContain("43.87");

      // Unauthenticated request fails closed without %PDF or protected data
      const anonReq = await browser.newContext();
      try {
        const anonPdfRes = await anonReq.request.get(`/${orgSlug}/invoices/${invoice1Id}/pdf`, {
          maxRedirects: 0,
        });
        expect([302, 303, 307, 308, 401, 403, 404]).toContain(anonPdfRes.status());
        const anonBody = await anonPdfRes.text();
        expect(anonBody).not.toContain("%PDF");
        expect(anonBody).not.toContain(customerName);
      } finally {
        await anonReq.close();
      }
    } finally {
      await cashCtx.close();
    }
  });
});
