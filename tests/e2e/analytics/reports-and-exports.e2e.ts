import { expect, test } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import pg from "pg";
import fs from "fs/promises";
import { randomUUID } from "crypto";
import { getOrgLocalDateString } from "@/lib/invoices/financial-calc";
import { cleanupIsolatedPhase9Data, resolveLocalTestEnvironment } from "../../helpers/local-test-env";

test.describe("T048 (US2-US6): Reports Workspace, Contrast, Empty-Store Currency & Export Security E2E", () => {
  const env = resolveLocalTestEnvironment();
  const adminClient = createClient(env.supabaseUrl, env.serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  let pgClient!: pg.Client;

  const ts = Date.now();
  const password = "Password123!F007RepE2E";
  const ownerEmail = `f007_re2e_owner_${ts}@example.com`;
  const managerEmail = `f007_re2e_mgr_${ts}@example.com`;
  const cashierEmail = `f007_re2e_cash_${ts}@example.com`;
  const outsiderEmail = `f007_re2e_out_${ts}@example.com`;

  let ownerId = "";
  let managerId = "";
  let cashierId = "";
  let outsiderId = "";
  let orgId = "";
  let emptyJpyOrgId = "";
  let outsiderOrgId = "";

  const orgSlug = `f007-re2e-${ts}`;
  const emptyJpySlug = `f007-re2e-empty-${ts}`;
  const outsiderSlug = `f007-re2e-out-${ts}`;

  test.beforeAll(async () => {
    pgClient = new pg.Client({ connectionString: env.dbUrl });
    await pgClient.connect();

    const [oRes, mRes, cRes, xRes] = await Promise.all([
      adminClient.auth.admin.createUser({ email: ownerEmail, password, email_confirm: true }),
      adminClient.auth.admin.createUser({ email: managerEmail, password, email_confirm: true }),
      adminClient.auth.admin.createUser({ email: cashierEmail, password, email_confirm: true }),
      adminClient.auth.admin.createUser({ email: outsiderEmail, password, email_confirm: true }),
    ]);
    ownerId = oRes.data.user!.id;
    managerId = mRes.data.user!.id;
    cashierId = cRes.data.user!.id;
    outsiderId = xRes.data.user!.id;

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'Rep', 'Owner'), ($2, 'Rep', 'Mgr'), ($3, 'Rep', 'Cash'), ($4, 'Rep', 'Out')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerId, managerId, cashierId, outsiderId]
    );

    const o1 = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Reports Primary Shop', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [orgSlug, ownerId]
    );
    orgId = o1.rows[0]!.id;

    const oEmpty = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Empty Tokyo Shop', $1, 'JPY', 'Asia/Tokyo', 'retail', 'JP', true, $2) RETURNING id;`,
      [emptyJpySlug, ownerId]
    );
    emptyJpyOrgId = oEmpty.rows[0]!.id;

    const oOut = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Outsider Reports Shop', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [outsiderSlug, outsiderId]
    );
    outsiderOrgId = oOut.rows[0]!.id;

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES
         ($1, $4, 'owner', 'active'),
         ($1, $5, 'manager', 'active'),
         ($1, $6, 'cashier', 'active'),
         ($2, $4, 'owner', 'active'),
         ($3, $7, 'owner', 'active');`,
      [orgId, emptyJpyOrgId, outsiderOrgId, ownerId, managerId, cashierId, outsiderId]
    );

    // Seed Primary Shop with formula-injection customer `=SUM(A1:A2)`, costed product, sale, invoice & expense
    const prodId = randomUUID();
    const custId = randomUUID();
    const mvId = randomUUID();
    const saleId = randomUUID();
    const expCatId = randomUUID();

    await pgClient.query(
      `INSERT INTO public.products (id, organization_id, name, sku, selling_price, unit_of_measure, status, created_by, updated_by)
       VALUES ($1, $2, 'Filter Roast', 'FIL-1', 40.0000, 'pack', 'active', $3, $3);`,
      [prodId, orgId, ownerId]
    );
    const invId = (
      await pgClient.query<{ id: string }>(
        `UPDATE public.inventory SET quantity = 8.0000, reorder_point = 3.0000 WHERE organization_id = $1 AND product_id = $2 RETURNING id;`,
        [orgId, prodId]
      )
    ).rows[0]!.id;
    await pgClient.query(
      `INSERT INTO public.product_costs (organization_id, product_id, cost_price) VALUES ($1, $2, 15.0000);`,
      [orgId, prodId]
    );
    await pgClient.query(
      `INSERT INTO public.stock_movements (id, organization_id, product_id, inventory_id, movement_type, quantity_before, quantity_delta, quantity_after, reason, created_by)
       VALUES ($1, $2, $3, $4, 'sale', 10.0000, -2.0000, 8.0000, 'Sale checkout', $5);`,
      [mvId, orgId, prodId, invId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.customers (id, organization_id, name, status) VALUES ($1, $2, '=SUM(A1:A2)', 'active');`,
      [custId, orgId]
    );
    await pgClient.query(
      `INSERT INTO public.sales (id, organization_id, sale_number, customer_id, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash)
       VALUES ($1, $2, 'RE2E-S1', $3, $4, 80.0000, 8.0000, 88.0000, 'USD', 'completed', 'paid', gen_random_uuid(), 're2es1');`,
      [saleId, orgId, custId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.sale_items (organization_id, sale_id, product_id, quantity, unit_price, unit_cost, taxable_amount, allocated_tax_amount, total_price, movement_id)
       VALUES ($1, $2, $3, 2.0000, 40.0000, 15.0000, 80.0000, 8.0000, 88.0000, $4);`,
      [orgId, saleId, prodId, mvId]
    );
    await pgClient.query(
      `INSERT INTO public.payments (organization_id, sale_id, payment_method, amount) VALUES ($1, $2, 'cash', 88.0000);`,
      [orgId, saleId]
    );

    const today = getOrgLocalDateString("UTC");
    await pgClient.query(
      `INSERT INTO public.invoices (organization_id, invoice_number, customer_id, customer_name_snapshot, issue_date, due_date, status, currency, subtotal, taxable_amount, tax_amount, total_amount, paid_amount, outstanding_balance, issued_at, issued_by, draft_idempotency_key, draft_idempotency_hash, created_by)
       VALUES ($1, 'INV-RE2E-1', $2, '=SUM(A1:A2)', $3, $3, 'issued', 'USD', 120.0000, 120.0000, 0.0000, 120.0000, 0.0000, 120.0000, now(), $4, gen_random_uuid(), 'ire2e1', $4);`,
      [orgId, custId, today, ownerId]
    );

    await pgClient.query(
      `INSERT INTO public.expense_categories (id, organization_id, name, status, created_by) VALUES ($1, $2, 'Utilities', 'active', $3);`,
      [expCatId, orgId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.expenses (organization_id, expense_number, category_id, title, net_amount, tax_amount, total_amount, currency, expense_date, lifecycle_status, payment_status, payment_date, payment_method, paid_at, paid_by, idempotency_key, idempotency_hash, created_by)
       VALUES ($1, 'EXP-RE2E-1', $2, 'Power', 30.0000, 0.0000, 30.0000, 'USD', $3, 'active', 'paid', $3, 'cash', now(), $4, gen_random_uuid(), 'ere2e1', $4);`,
      [orgId, expCatId, today, ownerId]
    );
  });

  test.afterAll(async () => {
    try {
      const ids = [orgId, emptyJpyOrgId, outsiderOrgId].filter(Boolean);
      await pgClient.query(`DELETE FROM public.refunds WHERE organization_id = ANY($1::uuid[]);`, [ids]);
      await pgClient.query(`DELETE FROM public.sale_return_items WHERE organization_id = ANY($1::uuid[]);`, [ids]);
      await pgClient.query(`DELETE FROM public.sale_returns WHERE organization_id = ANY($1::uuid[]);`, [ids]);
      await pgClient.query(`DELETE FROM public.payments WHERE organization_id = ANY($1::uuid[]);`, [ids]);
      await pgClient.query(`DELETE FROM public.sale_items WHERE organization_id = ANY($1::uuid[]);`, [ids]);
      await pgClient.query(`DELETE FROM public.sales WHERE organization_id = ANY($1::uuid[]);`, [ids]);
      await pgClient.query(`DELETE FROM public.stock_movements WHERE organization_id = ANY($1::uuid[]);`, [ids]);
      await cleanupIsolatedPhase9Data({
        pgClient,
        adminClient,
        orgIds: ids,
        nonOwnerUserIds: [managerId, cashierId],
      });
      if (outsiderId) {
        await adminClient.auth.admin.deleteUser(outsiderId).catch(() => null);
      }
    } finally {
      await pgClient.end();
    }
  });

  test("Owner workflows, all 6 tabs, contrast, empty JPY currency formatting, CSV/PDF exports + audit failure UI, Manager/Cashier/401/403 isolation", async ({
    browser,
    request,
  }) => {
    test.setTimeout(150_000);

    // 1. Unauthenticated export check -> 401 JSON (never /sign-in redirect!)
    const today = getOrgLocalDateString("UTC");
    const monthStart = `${today.slice(0, 7)}-01`;
    const unauthExport = await request.get(
      `/${orgSlug}/reports/export/csv?reportKey=sales&fromDate=${monthStart}&toDate=${today}`,
      { maxRedirects: 0 }
    );
    expect(unauthExport.status()).toBe(401);
    expect(await unauthExport.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });

    // 2. Owner browser workflows
    const ownerCtx = await browser.newContext({ acceptDownloads: true });
    const ownerPage = await ownerCtx.newPage();
    await ownerPage.goto("/sign-in");
    await ownerPage.fill('input[type="email"]', ownerEmail);
    await ownerPage.fill('input[type="password"]', password);
    await ownerPage.click('button[type="submit"]');
    await ownerPage.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

    await ownerPage.getByRole("link", { name: /^Reports$/i }).first().click();
    await ownerPage.waitForURL(new RegExp(`/${orgSlug}/reports`));

    // Verify all 6 tabs render cleanly for Owner
    await expect(ownerPage.getByTestId("sales-kpi-net")).toContainText("$88.00");
    await ownerPage.getByTestId("sales-trend-chart").getByRole("button", { name: /Table/i }).click();
    await expect(ownerPage.getByTestId("sales-trend-chart").locator("table")).toBeVisible();

    await ownerPage.getByTestId("report-tab-btn-revenue").click();
    await expect(ownerPage.getByTestId("rev-kpi-accrual")).toContainText("$200.00");
    await ownerPage.getByTestId("report-tab-btn-expenses").click();
    await expect(ownerPage.getByTestId("exp-kpi-active-total")).toContainText("$30.00");
    await ownerPage.getByTestId("report-tab-btn-profitability").click();
    await expect(ownerPage.getByTestId("prof-kpi-gross-profit")).toContainText("$50.00");
    await ownerPage.getByTestId("report-tab-btn-inventory").click();
    await expect(ownerPage.getByTestId("inv-kpi-valuation")).toContainText("$120.00");
    await ownerPage.getByTestId("report-tab-btn-customers").click();
    await expect(ownerPage.getByTestId("cust-leaderboard-table")).toContainText("=SUM(A1:A2)");

    // Dark/light mode contrast check on heading
    const lightText = await ownerPage.locator("h1").evaluate((el) => getComputedStyle(el).color);
    await ownerPage.evaluate(() => document.documentElement.classList.add("dark"));
    const darkBg = await ownerPage.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(lightText).not.toBe(darkBg);
    await ownerPage.evaluate(() => document.documentElement.classList.remove("dark"));

    // CSV download with BOM & '=SUM(A1:A2) formula neutralization + report.exported DB verification
    await ownerPage.getByTestId("report-tab-btn-sales").click();
    const [csvDownload] = await Promise.all([
      ownerPage.waitForEvent("download"),
      ownerPage.getByTestId("export-csv-btn").click(),
    ]);
    const csvPath = await csvDownload.path();
    const csvBuf = await fs.readFile(csvPath!);
    expect(csvBuf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
    expect(csvBuf.toString("utf8")).toContain("'=SUM(A1:A2)");

    // PDF Summary download (%PDF-1.4)
    const [pdfDownload] = await Promise.all([
      ownerPage.waitForEvent("download"),
      ownerPage.getByTestId("export-pdf-btn").click(),
    ]);
    const pdfPath = await pdfDownload.path();
    const pdfBuf = await fs.readFile(pdfPath!);
    expect(pdfBuf.toString("latin1").startsWith("%PDF-1.4\n")).toBe(true);

    const auditCount = await pgClient.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.organization_audit_events WHERE organization_id = $1 AND event_type = 'report.exported';`,
      [orgId]
    );
    expect(Number(auditCount.rows[0]?.cnt)).toBeGreaterThanOrEqual(2);

    // Fail-closed audit failure UI/no-download regression via route intercept
    let downloadedOnFail = false;
    ownerPage.once("download", () => {
      downloadedOnFail = true;
    });
    await ownerPage.route(`**/${orgSlug}/reports/export/**`, (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "EXPORT_AUDIT_FAILED",
            message: "Unable to complete export audit logging. Please try again.",
          },
        }),
      })
    );
    await ownerPage.getByTestId("export-csv-btn").click();
    await expect(ownerPage.getByTestId("reports-export-error")).toContainText(
      "Unable to complete export audit logging"
    );
    expect(downloadedOnFail).toBe(false);
    await ownerPage.unroute(`**/${orgSlug}/reports/export/**`);

    // Empty-store currency-neutral zero rendering (JPY ¥0 without decimals or NaN)
    await ownerPage.goto(`/${emptyJpySlug}/reports`);
    await expect(ownerPage.getByTestId("sales-kpi-net")).toContainText("¥0");
    await ownerCtx.close();

    // 3. Manager: sees 4 tabs, zero Revenue/Expenses tabs, zero Export buttons, 403 on direct export route
    const mgrCtx = await browser.newContext();
    const mgrPage = await mgrCtx.newPage();
    await mgrPage.goto("/sign-in");
    await mgrPage.fill('input[type="email"]', managerEmail);
    await mgrPage.fill('input[type="password"]', password);
    await mgrPage.click('button[type="submit"]');
    await mgrPage.waitForURL(new RegExp(`/${orgSlug}/dashboard`));
    await mgrPage.goto(`/${orgSlug}/reports`);

    await expect(mgrPage.getByTestId("report-tab-btn-sales")).toBeVisible();
    await expect(mgrPage.getByTestId("report-tab-btn-profitability")).toBeVisible();
    await expect(mgrPage.getByTestId("report-tab-btn-revenue")).toHaveCount(0);
    await expect(mgrPage.getByTestId("report-tab-btn-expenses")).toHaveCount(0);
    await expect(mgrPage.getByTestId("export-csv-btn")).toHaveCount(0);
    await expect(mgrPage.getByTestId("export-pdf-btn")).toHaveCount(0);

    const mgrExportRes = await mgrPage.request.get(
      `/${orgSlug}/reports/export/csv?reportKey=sales&fromDate=${monthStart}&toDate=${today}`
    );
    expect(mgrExportRes.status()).toBe(403);
    await mgrCtx.close();

    // 4. Cashier: Reports nav link hidden, direct /reports shows Access Denied, export returns 403
    const cashCtx = await browser.newContext();
    const cashPage = await cashCtx.newPage();
    await cashPage.goto("/sign-in");
    await cashPage.fill('input[type="email"]', cashierEmail);
    await cashPage.fill('input[type="password"]', password);
    await cashPage.click('button[type="submit"]');
    await cashPage.waitForURL(new RegExp(`/${orgSlug}/dashboard`));
    await expect(cashPage.getByRole("link", { name: /^Reports$/i })).toHaveCount(0);
    await cashPage.goto(`/${orgSlug}/reports`);
    await expect(cashPage.getByTestId("reports-access-denied")).toBeVisible();
    const cashExportRes = await cashPage.request.get(
      `/${orgSlug}/reports/export/pdf?reportKey=sales&fromDate=${monthStart}&toDate=${today}`
    );
    expect(cashExportRes.status()).toBe(403);
    await cashCtx.close();

    // 5. Outsider cross-tenant export attempt -> 404 JSON
    const outCtx = await browser.newContext();
    const outPage = await outCtx.newPage();
    await outPage.goto("/sign-in");
    await outPage.fill('input[type="email"]', outsiderEmail);
    await outPage.fill('input[type="password"]', password);
    await outPage.click('button[type="submit"]');
    await outPage.waitForURL(new RegExp(`/${outsiderSlug}/dashboard`));
    const crossExportRes = await outPage.request.get(
      `/${orgSlug}/reports/export/csv?reportKey=sales&fromDate=${monthStart}&toDate=${today}`
    );
    expect(crossExportRes.status()).toBe(404);
    await outCtx.close();
  });
});
