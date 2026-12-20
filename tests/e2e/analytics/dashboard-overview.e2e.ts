import { expect, test } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import pg from "pg";
import { randomUUID } from "crypto";
import { getOrgLocalDateString } from "@/lib/invoices/financial-calc";
import { shiftCalendarDate } from "@/lib/expenses/summary-helpers";
import { cleanupIsolatedPhase9Data, resolveLocalTestEnvironment } from "../../helpers/local-test-env";

test.describe("T023 (US1): Business Overview Dashboard Role-Scoped E2E", () => {
  const env = resolveLocalTestEnvironment();
  const adminClient = createClient(env.supabaseUrl, env.serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  let pgClient!: pg.Client;

  const ts = Date.now();
  const password = "Password123!F007E2E1";
  const ownerEmail = `f007_e2e1_owner_${ts}@example.com`;
  const managerEmail = `f007_e2e1_mgr_${ts}@example.com`;
  const cashierEmail = `f007_e2e1_cash_${ts}@example.com`;

  let ownerId = "";
  let managerId = "";
  let cashierId = "";
  let orgId = "";
  let orgBId = "";
  const orgSlug = `f007-e2e1-${ts}`;
  const orgBSlug = `f007-e2e1b-${ts}`;

  test.beforeAll(async () => {
    pgClient = new pg.Client({ connectionString: env.dbUrl });
    await pgClient.connect();

    const [oRes, mRes, cRes] = await Promise.all([
      adminClient.auth.admin.createUser({ email: ownerEmail, password, email_confirm: true }),
      adminClient.auth.admin.createUser({ email: managerEmail, password, email_confirm: true }),
      adminClient.auth.admin.createUser({ email: cashierEmail, password, email_confirm: true }),
    ]);
    ownerId = oRes.data.user!.id;
    managerId = mRes.data.user!.id;
    cashierId = cRes.data.user!.id;

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'E2E', 'Owner'), ($2, 'E2E', 'Manager'), ($3, 'E2E', 'Cashier')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerId, managerId, cashierId]
    );

    const o1 = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Alpha Analytics Shop', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [orgSlug, ownerId]
    );
    orgId = o1.rows[0]!.id;

    const o2 = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Beta Isolated Shop', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [orgBSlug, ownerId]
    );
    orgBId = o2.rows[0]!.id;

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'manager', 'active'), ($1, $4, 'cashier', 'active'),
              ($5, $2, 'owner', 'active');`,
      [orgId, ownerId, managerId, cashierId, orgBId]
    );

    const today = getOrgLocalDateString("UTC");
    const prodId = randomUUID();
    const custId = randomUUID();
    const mvId = randomUUID();
    const saleId = randomUUID();

    await pgClient.query(
      `INSERT INTO public.products (id, organization_id, name, sku, selling_price, unit_of_measure, status, created_by, updated_by)
       VALUES ($1, $2, 'Latte Mix', 'LAT-01', 25.0000, 'pack', 'active', $3, $3);`,
      [prodId, orgId, ownerId]
    );
    const invId = (
      await pgClient.query<{ id: string }>(
        `UPDATE public.inventory SET quantity = 2.0000, reorder_point = 5.0000, reorder_quantity = 10.0000 WHERE organization_id = $1 AND product_id = $2 RETURNING id;`,
        [orgId, prodId]
      )
    ).rows[0]!.id;
    await pgClient.query(
      `INSERT INTO public.product_costs (organization_id, product_id, cost_price)
       VALUES ($1, $2, 10.0000);`,
      [orgId, prodId]
    );
    await pgClient.query(
      `INSERT INTO public.stock_movements (id, organization_id, product_id, inventory_id, movement_type, quantity_before, quantity_delta, quantity_after, reason, created_by)
       VALUES ($1, $2, $3, $4, 'sale', 4.0000, -2.0000, 2.0000, 'Sale checkout', $5);`,
      [mvId, orgId, prodId, invId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.customers (id, organization_id, name, status)
       VALUES ($1, $2, 'Bob Customer', 'active');`,
      [custId, orgId]
    );
    await pgClient.query(
      `INSERT INTO public.sales (id, organization_id, sale_number, customer_id, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash)
       VALUES ($1, $2, 'SAL-E2E-1', $3, $4, 50.0000, 5.0000, 55.0000, 'USD', 'completed', 'paid', gen_random_uuid(), 'e2eh1');`,
      [saleId, orgId, custId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.sale_items (organization_id, sale_id, product_id, quantity, unit_price, unit_cost, taxable_amount, allocated_tax_amount, total_price, movement_id)
       VALUES ($1, $2, $3, 2.0000, 25.0000, 10.0000, 50.0000, 5.0000, 55.0000, $4);`,
      [orgId, saleId, prodId, mvId]
    );
    await pgClient.query(
      `INSERT INTO public.payments (organization_id, sale_id, payment_method, amount)
       VALUES ($1, $2, 'cash', 55.0000);`,
      [orgId, saleId]
    );

    const overdueIssue = `${today.slice(0, 7)}-01`;
    const overdueDue = shiftCalendarDate(today, -1);
    await pgClient.query(
      `INSERT INTO public.invoices (organization_id, invoice_number, customer_id, customer_name_snapshot, issue_date, due_date, status, currency, subtotal, taxable_amount, tax_amount, total_amount, paid_amount, outstanding_balance, issued_at, issued_by, draft_idempotency_key, draft_idempotency_hash, created_by)
       VALUES ($1, 'INV-E2E-1', $2, 'Bob Customer', $3, $4, 'issued', 'USD', 100.0000, 100.0000, 0.0000, 100.0000, 0.0000, 100.0000, now(), $5, gen_random_uuid(), 'de1', $5);`,
      [orgId, custId, overdueDue < overdueIssue ? overdueDue : overdueIssue, overdueDue, ownerId]
    );
  });

  test.afterAll(async () => {
    try {
      await pgClient.query(`DELETE FROM public.refunds WHERE organization_id = ANY($1::uuid[]);`, [[orgId, orgBId]]);
      await pgClient.query(`DELETE FROM public.sale_return_items WHERE organization_id = ANY($1::uuid[]);`, [[orgId, orgBId]]);
      await pgClient.query(`DELETE FROM public.sale_returns WHERE organization_id = ANY($1::uuid[]);`, [[orgId, orgBId]]);
      await pgClient.query(`DELETE FROM public.payments WHERE organization_id = ANY($1::uuid[]);`, [[orgId, orgBId]]);
      await pgClient.query(`DELETE FROM public.sale_items WHERE organization_id = ANY($1::uuid[]);`, [[orgId, orgBId]]);
      await pgClient.query(`DELETE FROM public.sales WHERE organization_id = ANY($1::uuid[]);`, [[orgId, orgBId]]);
      await pgClient.query(`DELETE FROM public.stock_movements WHERE organization_id = ANY($1::uuid[]);`, [[orgId, orgBId]]);
      await cleanupIsolatedPhase9Data({
        pgClient,
        adminClient,
        orgIds: [orgId, orgBId].filter(Boolean),
        nonOwnerUserIds: [managerId, cashierId],
      });
    } finally {
      await pgClient.end();
    }
  });

  test("Owner sees full dashboard + Reports nav + org switch purge; Manager & Cashier receive strictly scoped panels", async ({
    browser,
  }) => {
    test.setTimeout(120_000);

    // 1. Owner session
    const ownerCtx = await browser.newContext();
    const ownerPage = await ownerCtx.newPage();
    await ownerPage.goto("/sign-in");
    await ownerPage.fill('input[type="email"]', ownerEmail);
    await ownerPage.fill('input[type="password"]', password);
    await ownerPage.click('button[type="submit"]');
    await ownerPage.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

    await expect(ownerPage.getByTestId("kpi-combined-revenue")).toContainText("$150.00");
    await expect(ownerPage.getByTestId("kpi-total-cash-collected")).toContainText("$55.00");
    await expect(ownerPage.getByTestId("kpi-pos-net-sales")).toContainText("$55.00");
    await expect(ownerPage.getByTestId("kpi-pos-gross-profit")).toContainText("$30.00");
    await expect(ownerPage.getByTestId("kpi-receivables-snapshot")).toContainText("$100.00");
    await expect(ownerPage.getByTestId("kpi-inventory-valuation")).toContainText("$20.00");
    await expect(ownerPage.getByRole("link", { name: /^Reports$/i }).first()).toBeVisible();

    // Accessible chart table toggle
    await ownerPage.getByTestId("dashboard-trend-chart").getByRole("button", { name: /Table/i }).click();
    await expect(ownerPage.getByTestId("dashboard-trend-chart").locator("table")).toBeVisible();

    // Create a new customer -> triggers cache invalidation & updates Active Customers count
    await ownerPage.goto(`/${orgSlug}/customers`);
    await ownerPage.getByRole("button", { name: /Add Customer/i }).first().click();
    await ownerPage.getByLabel(/Name/i).first().fill("Charlie Fresh");
    await ownerPage.getByRole("button", { name: /Create Customer/i }).click();
    await ownerPage.goto(`/${orgSlug}/dashboard`);
    await expect(ownerPage.getByTestId("kpi-customers-snapshot")).toContainText("2");

    // Org switch to Beta Isolated Shop purges Alpha cache and shows zero balances cleanly
    await ownerPage.goto(`/${orgBSlug}/dashboard`);
    await expect(ownerPage.getByTestId("kpi-combined-revenue")).toContainText("$0.00");
    await ownerCtx.close();

    // 2. Manager session: sees Sales/Profit/Valuation/Overdue Invoice alerts & Reports link, ZERO aggregate revenue/receivables
    const mgrCtx = await browser.newContext();
    const mgrPage = await mgrCtx.newPage();
    await mgrPage.goto("/sign-in");
    await mgrPage.fill('input[type="email"]', managerEmail);
    await mgrPage.fill('input[type="password"]', password);
    await mgrPage.click('button[type="submit"]');
    await mgrPage.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

    await expect(mgrPage.getByTestId("kpi-pos-net-sales")).toBeVisible();
    await expect(mgrPage.getByTestId("kpi-pos-gross-profit")).toBeVisible();
    await expect(mgrPage.getByTestId("panel-overdue-invoices")).toContainText("INV-E2E-1");
    await expect(mgrPage.getByTestId("kpi-combined-revenue")).toHaveCount(0);
    await expect(mgrPage.getByTestId("kpi-receivables-snapshot")).toHaveCount(0);
    await expect(mgrPage.getByRole("link", { name: /^Reports$/i })).toBeVisible();
    await mgrCtx.close();

    // 3. Cashier session: sees Recent POS Sales & Low-Stock only, ZERO Reports link/KPIs/trend/invoices
    const cashCtx = await browser.newContext();
    const cashPage = await cashCtx.newPage();
    await cashPage.goto("/sign-in");
    await cashPage.fill('input[type="email"]', cashierEmail);
    await cashPage.fill('input[type="password"]', password);
    await cashPage.click('button[type="submit"]');
    await cashPage.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

    await expect(cashPage.getByTestId("panel-recent-sales")).toContainText("$55.00");
    await expect(cashPage.getByTestId("panel-low-stock-alerts")).toContainText("Latte Mix");
    await expect(cashPage.getByTestId("kpi-combined-revenue")).toHaveCount(0);
    await expect(cashPage.getByTestId("kpi-pos-net-sales")).toHaveCount(0);
    await expect(cashPage.getByTestId("kpi-pos-gross-profit")).toHaveCount(0);
    await expect(cashPage.getByTestId("kpi-inventory-valuation")).toHaveCount(0);
    await expect(cashPage.getByTestId("dashboard-trend-chart")).toHaveCount(0);
    await expect(cashPage.getByTestId("panel-overdue-invoices")).toHaveCount(0);
    await expect(cashPage.getByRole("link", { name: /^Reports$/i })).toHaveCount(0);
    await cashCtx.close();
  });
});
