import { test, expect } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import { Client as PgClient } from "pg";
import { randomUUID } from "crypto";
import { getOrgLocalDateString } from "@/lib/invoices/financial-calc";
import { shiftCalendarDate } from "@/lib/expenses/summary-helpers";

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

test.describe("Phase 8 (US6): Financial Summary Dashboard & Permission-Gated Navigation E2E", () => {
  let pgClient: PgClient;
  const ts = Date.now();
  const testPassword = "Password123!Phase8E2E";

  const ownerEmail = `p8_e2e_owner_${ts}@example.com`;
  const managerEmail = `p8_e2e_manager_${ts}@example.com`;
  const cashierEmail = `p8_e2e_cashier_${ts}@example.com`;

  let ownerUserId: string;
  let managerUserId: string;
  let cashierUserId: string;
  let orgId: string;
  const orgSlug = `p8-e2e-${ts}`;

  let orgToday: string;
  let thisMonthStart: string;
  let twoMonthsAgoStart: string;
  let twoMonthsAgoEnd: string;

  test.beforeAll(async () => {
    pgClient = new PgClient({ connectionString: dbUrl });
    await pgClient.connect();

    const [ownerRes, managerRes, cashierRes] = await Promise.all([
      adminClient.auth.admin.createUser({
        email: ownerEmail,
        password: testPassword,
        email_confirm: true,
        user_metadata: { first_name: "P8", last_name: "Owner" },
      }),
      adminClient.auth.admin.createUser({
        email: managerEmail,
        password: testPassword,
        email_confirm: true,
        user_metadata: { first_name: "P8", last_name: "Manager" },
      }),
      adminClient.auth.admin.createUser({
        email: cashierEmail,
        password: testPassword,
        email_confirm: true,
        user_metadata: { first_name: "P8", last_name: "Cashier" },
      }),
    ]);

    ownerUserId = ownerRes.data.user!.id;
    managerUserId = managerRes.data.user!.id;
    cashierUserId = cashierRes.data.user!.id;

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'P8', 'Owner'), ($2, 'P8', 'Manager'), ($3, 'P8', 'Cashier')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerUserId, managerUserId, cashierUserId]
    );

    const orgRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Phase 8 E2E Org', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [orgSlug, ownerUserId]
    );
    orgId = orgRes.rows[0]!.id;

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES
         ($1, $2, 'owner', 'active'),
         ($1, $3, 'manager', 'active'),
         ($1, $4, 'cashier', 'active');`,
      [orgId, ownerUserId, managerUserId, cashierUserId]
    );

    orgToday = getOrgLocalDateString("UTC");
    thisMonthStart = `${orgToday.slice(0, 7)}-01`;
    twoMonthsAgoEnd = shiftCalendarDate(thisMonthStart, -1);
    twoMonthsAgoStart = `${twoMonthsAgoEnd.slice(0, 7)}-01`;

    // Sign in via anon client as owner to invoke standard RPCs cleanly
    const anonKey =
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
    const ownerRpc = createClient(supabaseUrl, anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    await ownerRpc.auth.signInWithPassword({ email: ownerEmail, password: testPassword });

    const custRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, status)
       VALUES ($1, 'E2E Summary Client', 'active') RETURNING id;`,
      [orgId]
    );
    const customerId = custRes.rows[0]!.id;

    await ownerRpc.rpc("seed_default_expense_categories", { p_org_id: orgId });
    const { data: createdArchCat, error: archCatErr } = await ownerRpc.rpc(
      "create_expense_category",
      {
        p_org_id: orgId,
        p_name: "Archived Travel",
        p_description: "Legacy historical travel",
      }
    );
    if (archCatErr) throw archCatErr;
    const archivedCatId = (createdArchCat as { category_id: string }).category_id;

    const invIssueDate = shiftCalendarDate(orgToday, -5);
    const invDueDate = shiftCalendarDate(orgToday, -2);

    // Seed an issued overdue partial invoice ($200 total, $50 paid -> $150 open overdue)
    const { data: invDraft, error: invDraftErr } = await ownerRpc.rpc("create_invoice", {
      p_org_id: orgId,
      p_customer_id: customerId,
      p_issue_date: invIssueDate,
      p_due_date: invDueDate,
      p_items: [
        { description: "Retainer", quantity: 1, unit_price: 200, line_discount_amount: 0, is_taxable: false },
      ],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: true,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: randomUUID(),
    });
    if (invDraftErr) throw invDraftErr;
    const invId = (invDraft as { invoice_id: string }).invoice_id;
    const { error: issueErr } = await ownerRpc.rpc("issue_invoice", {
      p_org_id: orgId,
      p_invoice_id: invId,
      p_idempotency_key: randomUUID(),
    });
    if (issueErr) throw issueErr;
    const { error: payErr } = await ownerRpc.rpc("record_invoice_payment", {
      p_org_id: orgId,
      p_invoice_id: invId,
      p_payment_method: "cash",
      p_amount: 50,
      p_payment_date: orgToday,
      p_reference_no: null,
      p_notes: null,
      p_idempotency_key: randomUUID(),
    });
    if (payErr) throw payErr;

    // Seed an active expense in Archived Travel ($40 unpaid today), then archive the category
    const { error: expErr } = await ownerRpc.rpc("create_expense", {
      p_org_id: orgId,
      p_category_id: archivedCatId,
      p_title: "Legacy Flight",
      p_payee_name: "AirCo",
      p_net_amount: 40,
      p_tax_amount: 0,
      p_expense_date: orgToday,
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: randomUUID(),
    });
    if (expErr) throw expErr;
    const { error: archErr } = await ownerRpc.rpc("archive_expense_category", {
      p_org_id: orgId,
      p_category_id: archivedCatId,
    });
    if (archErr) throw archErr;
  });

  test.afterAll(async () => {
    try {
      if (orgId) {
        await pgClient.query(`DELETE FROM public.invoice_payments WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.invoice_items WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.invoices WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.expenses WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.expense_categories WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.customers WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.financial_sequences WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.organization_audit_events WHERE organization_id = $1;`, [orgId]);

        await pgClient.query("BEGIN;");
        try {
          await pgClient.query(
            "ALTER TABLE public.organization_memberships DISABLE TRIGGER trg_check_owner_invariant;"
          );
          await pgClient.query(`DELETE FROM public.organizations WHERE id = $1;`, [orgId]);
          await pgClient.query(
            "ALTER TABLE public.organization_memberships ENABLE TRIGGER trg_check_owner_invariant;"
          );
          await pgClient.query("COMMIT;");
        } catch (err) {
          await pgClient.query("ROLLBACK;").catch(() => null);
          throw err;
        }
      }
      await Promise.all(
        [ownerUserId, managerUserId, cashierUserId]
          .filter(Boolean)
          .map((uid) => adminClient.auth.admin.deleteUser(uid).catch(() => null))
      );
    } finally {
      await pgClient.end();
    }
  });

  test("Owner sees Invoices/Expenses nav links & live summaries with date refinement; Manager sees nav links without summary; Cashier sees neither", async ({
    page,
    browser,
  }) => {
    test.setTimeout(120_000);

    // 1. Owner Login
    await page.goto("/sign-in");
    await page.fill('input[type="email"]', ownerEmail);
    await page.fill('input[type="password"]', testPassword);
    await page.click('button[type="submit"]');
    await page.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

    const nav = page.getByRole("navigation", { name: /Tenant Navigation/i });
    await expect(nav.getByRole("link", { name: /^Invoices$/i })).toBeVisible();
    await expect(nav.getByRole("link", { name: /^Expenses$/i })).toBeVisible();

    // Navigate to Invoices via nav link
    await nav.getByRole("link", { name: /^Invoices$/i }).click();
    await page.waitForURL(new RegExp(`/${orgSlug}/invoices`));

    await expect(page.getByTestId("financial-summary-dashboard")).toBeVisible();
    await expect(page.getByTestId("kpi-period-issued-total")).toHaveText("$200.00");
    await expect(page.getByTestId("kpi-period-collected-total")).toHaveText("$50.00");
    await expect(page.getByTestId("kpi-open-receivables-total")).toHaveText("$150.00");
    await expect(page.getByTestId("kpi-overdue-receivables-total")).toHaveText("$150.00");

    // Refine summary range to historical month with 0 activity -> Period changes to $0.00, As of Today stays $150.00!
    await page.getByLabel("Summary From").fill(twoMonthsAgoStart);
    await page.getByLabel("Summary To").fill(twoMonthsAgoEnd);
    await page.getByRole("button", { name: /Apply Period/i }).click();

    await expect(page.getByTestId("kpi-period-issued-total")).toHaveText("$0.00", { timeout: 10_000 });
    await expect(page.getByTestId("kpi-open-receivables-total")).toHaveText("$150.00");
    await expect(page.getByTestId("kpi-overdue-receivables-total")).toHaveText("$150.00");

    // Navigate to Expenses via nav link and verify active expenses & archived category badge
    await nav.getByRole("link", { name: /^Expenses$/i }).click();
    await page.waitForURL(new RegExp(`/${orgSlug}/expenses`));

    await expect(page.getByTestId("kpi-expenses-active-total")).toHaveText("$40.00");
    await expect(page.getByTestId("kpi-expenses-unpaid-total")).toHaveText("$40.00");
    const catTable = page.getByTestId("summary-expense-categories");
    await expect(catTable).toContainText("Archived Travel");
    await expect(catTable).toContainText("Archived");

    // 2. Manager session: sees Invoices & Expenses nav links, can open routes, ZERO summary panel
    const managerCtx = await browser.newContext();
    const managerPage = await managerCtx.newPage();
    try {
      await managerPage.goto("/sign-in");
      await managerPage.fill('input[type="email"]', managerEmail);
      await managerPage.fill('input[type="password"]', testPassword);
      await managerPage.click('button[type="submit"]');
      await managerPage.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

      const mgrNav = managerPage.getByRole("navigation", { name: /Tenant Navigation/i });
      await expect(mgrNav.getByRole("link", { name: /^Invoices$/i })).toBeVisible();
      await expect(mgrNav.getByRole("link", { name: /^Expenses$/i })).toBeVisible();

      await mgrNav.getByRole("link", { name: /^Invoices$/i }).click();
      await managerPage.waitForURL(new RegExp(`/${orgSlug}/invoices`));
      await expect(managerPage.getByRole("heading", { name: /^Invoices$/i })).toBeVisible();
      await expect(managerPage.getByTestId("financial-summary-dashboard")).toHaveCount(0);

      await mgrNav.getByRole("link", { name: /^Expenses$/i }).click();
      await managerPage.waitForURL(new RegExp(`/${orgSlug}/expenses`));
      await expect(managerPage.getByRole("heading", { name: /^Expenses$/i })).toBeVisible();
      await expect(managerPage.getByTestId("financial-summary-dashboard")).toHaveCount(0);
    } finally {
      await managerCtx.close();
    }

    // 3. Cashier session: sees NEITHER Invoices NOR Expenses nav links
    const cashierCtx = await browser.newContext();
    const cashierPage = await cashierCtx.newPage();
    try {
      await cashierPage.goto("/sign-in");
      await cashierPage.fill('input[type="email"]', cashierEmail);
      await cashierPage.fill('input[type="password"]', testPassword);
      await cashierPage.click('button[type="submit"]');
      await cashierPage.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

      const cashNav = cashierPage.getByRole("navigation", { name: /Tenant Navigation/i });
      await expect(cashNav.getByRole("link", { name: /^Invoices$/i })).toHaveCount(0);
      await expect(cashNav.getByRole("link", { name: /^Expenses$/i })).toHaveCount(0);
    } finally {
      await cashierCtx.close();
    }
  });
});
