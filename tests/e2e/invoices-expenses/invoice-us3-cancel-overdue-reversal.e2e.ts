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

test.describe("Phase 5 (US3): Invoice Overdue Filter, Payment Reversal & Cancellation E2E", () => {
  let pgClient: PgClient;
  const ts = Date.now();
  const testPassword = "Password123!Phase5E2E";

  const ownerEmail = `p5_e2e_owner_${ts}@example.com`;
  const cashierEmail = `p5_e2e_cashier_${ts}@example.com`;
  let ownerUserId: string;
  let cashierUserId: string;
  let orgId: string;
  const orgSlug = `inv-p5-e2e-${ts}`;
  let overdueInvoiceId: string;
  let overdueInvoiceNumber: string;
  let paidPartialInvoiceId: string;
  let futureInvoiceNumber: string;

  test.beforeAll(async () => {
    pgClient = new PgClient({ connectionString: dbUrl });
    await pgClient.connect();

    const [ownerRes, cashierRes] = await Promise.all([
      adminClient.auth.admin.createUser({
        email: ownerEmail,
        password: testPassword,
        email_confirm: true,
        user_metadata: { first_name: "P5", last_name: "Owner" },
      }),
      adminClient.auth.admin.createUser({
        email: cashierEmail,
        password: testPassword,
        email_confirm: true,
        user_metadata: { first_name: "P5", last_name: "Cashier" },
      }),
    ]);

    ownerUserId = ownerRes.data.user!.id;
    cashierUserId = cashierRes.data.user!.id;

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'P5', 'Owner'), ($2, 'P5', 'Cashier')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerUserId, cashierUserId]
    );

    const orgRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Phase 5 E2E Org', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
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
       VALUES ($1, 'VAT', 0.0000, false, $2)
       ON CONFLICT (organization_id) DO NOTHING;`,
      [orgId, ownerUserId]
    );

    const custRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, email, status)
       VALUES ($1, 'US3 Lifecycle Client', 'us3client@example.com', 'active') RETURNING id;`,
      [orgId]
    );
    const customerId = custRes.rows[0]!.id;

    const ownerClient = createClient(
      supabaseUrl,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0",
      { auth: { autoRefreshToken: false, persistSession: false } }
    );
    await ownerClient.auth.signInWithPassword({ email: ownerEmail, password: testPassword });

    const datesRes = await pgClient.query<{
      today: string;
      yesterday: string;
      next_week: string;
    }>(`
      SELECT
        (now() AT TIME ZONE 'UTC')::DATE::TEXT AS today,
        ((now() AT TIME ZONE 'UTC')::DATE - 2)::TEXT AS yesterday,
        ((now() AT TIME ZONE 'UTC')::DATE + 10)::TEXT AS next_week;
    `);
    const { today, yesterday, next_week } = datesRes.rows[0]!;

    // 1) Overdue invoice (due 2 days ago)
    const d1 = await ownerClient.rpc("create_invoice", {
      p_org_id: orgId,
      p_customer_id: customerId,
      p_issue_date: yesterday,
      p_due_date: yesterday,
      p_items: [
        {
          sort_order: 0,
          product_id: null,
          description: "Past Due Retainer",
          quantity: 1,
          unit_price: 150,
          line_discount_amount: 0,
          is_taxable: false,
        },
      ],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: true,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: "60606060-6060-4060-8060-000000000001",
    });
    if (d1.error) throw new Error(d1.error.message);
    overdueInvoiceId = String((d1.data as Record<string, unknown>).invoice_id);

    const i1 = await ownerClient.rpc("issue_invoice", {
      p_org_id: orgId,
      p_invoice_id: overdueInvoiceId,
      p_idempotency_key: "60606060-6060-4060-8060-000000000002",
    });
    if (i1.error) throw new Error(i1.error.message);
    overdueInvoiceNumber = String((i1.data as Record<string, unknown>).invoice_number);

    // 2) Current future-due invoice ($200) with $75 recorded payment -> partially_paid (NOT overdue)
    const d2 = await ownerClient.rpc("create_invoice", {
      p_org_id: orgId,
      p_customer_id: customerId,
      p_issue_date: today,
      p_due_date: next_week,
      p_items: [
        {
          sort_order: 0,
          product_id: null,
          description: "Active Deposit Invoice",
          quantity: 1,
          unit_price: 200,
          line_discount_amount: 0,
          is_taxable: false,
        },
      ],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: true,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: "60606060-6060-4060-8060-000000000003",
    });
    if (d2.error) throw new Error(d2.error.message);
    paidPartialInvoiceId = String((d2.data as Record<string, unknown>).invoice_id);

    const i2 = await ownerClient.rpc("issue_invoice", {
      p_org_id: orgId,
      p_invoice_id: paidPartialInvoiceId,
      p_idempotency_key: "60606060-6060-4060-8060-000000000004",
    });
    if (i2.error) throw new Error(i2.error.message);
    futureInvoiceNumber = String((i2.data as Record<string, unknown>).invoice_number);

    const p2 = await ownerClient.rpc("record_invoice_payment", {
      p_org_id: orgId,
      p_invoice_id: paidPartialInvoiceId,
      p_payment_method: "bank_transfer",
      p_amount: 75,
      p_payment_date: today,
      p_reference_no: `WT-US3-${ts}`,
      p_notes: "Initial deposit",
      p_idempotency_key: "60606060-6060-4060-8060-000000000005",
    });
    if (p2.error) throw new Error(p2.error.message);
  });

  test.afterAll(async () => {
    try {
      if (orgId) {
        await pgClient.query(`DELETE FROM public.invoice_payments WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.invoice_items WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.invoices WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.financial_sequences WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.customers WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.organization_tax_settings WHERE organization_id = $1;`, [orgId]);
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
        [ownerUserId, cashierUserId]
          .filter(Boolean)
          .map((id) => adminClient.auth.admin.deleteUser(id).catch(() => null))
      );
    } finally {
      await pgClient.end();
    }
  });

  test("filters overdue tab cleanly, blocks cancelling invoice with active payment, reverses payment immutably, cancels invoice, and blocks Cashier", async ({
    page,
    browser,
  }) => {
    test.setTimeout(90_000);

    await page.goto("/sign-in");
    await page.fill('input[type="email"]', ownerEmail);
    await page.fill('input[type="password"]', testPassword);
    await page.click('button[type="submit"]');
    await page.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

    // 1. Invoices List -> Overdue tab filters strictly to derived overdue invoice
    await page.goto(`/${orgSlug}/invoices`);
    await expect(page.getByText(overdueInvoiceNumber).first()).toBeVisible();
    await expect(page.getByText(futureInvoiceNumber).first()).toBeVisible();

    await page.getByRole("tab", { name: "Overdue", exact: true }).click();
    await expect(page).toHaveURL(/overdueOnly=true/);
    await expect(page.getByText(overdueInvoiceNumber).first()).toBeVisible();
    await expect(page.getByText(futureInvoiceNumber)).toHaveCount(0);

    // Clear back via All tab
    await page.getByRole("tab", { name: "All", exact: true }).click();
    await expect(page.getByText(futureInvoiceNumber).first()).toBeVisible();

    // 2. Active payment blocks cancellation in UI modal
    await page.goto(`/${orgSlug}/invoices/${paidPartialInvoiceId}`);
    await expect(page.getByText("Partially Paid").first()).toBeVisible();

    await page.getByRole("button", { name: /Cancel Invoice/i }).click();
    const blockedDialog = page.getByRole("dialog");
    await expect(blockedDialog).toBeVisible();
    await expect(blockedDialog.getByRole("alert")).toContainText(
      "Cannot Cancel Invoice with Active Payments"
    );
    await expect(
      blockedDialog.getByRole("button", { name: /Confirm Cancellation/i })
    ).toBeDisabled();
    await blockedDialog.getByRole("button", { name: /^Close$/i }).click();
    await expect(blockedDialog).toBeHidden();

    // 3. Reverse the $75 payment via ReversePaymentDialog
    await page.getByRole("button", { name: /Reverse payment IPAY-/i }).click();
    const revDialog = page.getByRole("dialog");
    await expect(revDialog).toBeVisible();
    await expect(revDialog).toContainText("Internal Billing-Ledger Correction Only");

    await revDialog
      .locator("#reverse-payment-reason-input")
      .fill("Client requested order cancellation prior to fulfillment");
    await revDialog.getByRole("button", { name: /Confirm Reversal/i }).click();
    await expect(revDialog).toBeHidden({ timeout: 10000 });

    await expect(
      page.getByText(/reversed \(internal billing-ledger correction only\)/i)
    ).toBeVisible();
    await expect(page.getByText("Issued").first()).toBeVisible();
    await expect(page.getByText("Reversed", { exact: true }).first()).toBeVisible();
    await expect(
      page.getByText("Client requested order cancellation prior to fulfillment").first()
    ).toBeVisible();

    // 4. Cancel invoice now succeeds cleanly once active payments = 0
    await page.getByRole("button", { name: /Cancel Invoice/i }).click();
    const cancelDialog = page.getByRole("dialog");
    await expect(cancelDialog).toBeVisible();
    await cancelDialog
      .locator("#cancel-invoice-reason-input")
      .fill("Agreement cancelled after payment reversal");
    await cancelDialog.getByRole("button", { name: /Confirm Cancellation/i }).click();
    await expect(cancelDialog).toBeHidden({ timeout: 10000 });

    await expect(page.getByText("Cancelled").first()).toBeVisible();
    await expect(
      page.getByText(/Cancellation reason:\s*Agreement cancelled after payment reversal/i)
    ).toBeVisible();
    await expect(page.getByText(futureInvoiceNumber).first()).toBeVisible();
    await expect(page.getByRole("button", { name: /Record Payment/i })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Cancel Invoice/i })).toHaveCount(0);

    // 5. Unauthorized Cashier receives 404 on /invoices/[id]
    const cashierContext = await browser.newContext();
    const cashierPage = await cashierContext.newPage();
    try {
      await cashierPage.goto("/sign-in");
      await cashierPage.fill('input[type="email"]', cashierEmail);
      await cashierPage.fill('input[type="password"]', testPassword);
      await cashierPage.click('button[type="submit"]');
      await cashierPage.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

      const resp = await cashierPage.goto(`/${orgSlug}/invoices/${paidPartialInvoiceId}`);
      expect(resp?.status()).toBe(404);
    } finally {
      await cashierContext.close();
    }
  });
});
