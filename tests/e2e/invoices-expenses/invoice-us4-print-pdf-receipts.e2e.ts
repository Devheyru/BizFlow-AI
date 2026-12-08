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

test.describe("Phase 6 (US4): Printable Invoice, Authenticated PDF Download & Immutable Payment Receipts E2E", () => {
  let pgClient: PgClient;
  const ts = Date.now();
  const testPassword = "Password123!Phase6E2E";

  const ownerAEmail = `p6_e2e_owner_a_${ts}@example.com`;
  const cashierAEmail = `p6_e2e_cashier_a_${ts}@example.com`;
  const ownerBEmail = `p6_e2e_owner_b_${ts}@example.com`;

  let ownerAId: string;
  let cashierAId: string;
  let ownerBId: string;
  let orgAId: string;
  let orgBId: string;
  const orgASlug = `inv-p6-e2e-a-${ts}`;
  const orgBSlug = `inv-p6-e2e-b-${ts}`;

  let paidInvoiceId: string;
  let paidInvoiceNumber: string;
  let draftInvoiceId: string;
  let payment1Number: string;
  let payment2Number: string;

  test.beforeAll(async () => {
    pgClient = new PgClient({ connectionString: dbUrl });
    await pgClient.connect();

    const [ownerARes, cashierARes, ownerBRes] = await Promise.all([
      adminClient.auth.admin.createUser({
        email: ownerAEmail,
        password: testPassword,
        email_confirm: true,
        user_metadata: { first_name: "P6", last_name: "OwnerA" },
      }),
      adminClient.auth.admin.createUser({
        email: cashierAEmail,
        password: testPassword,
        email_confirm: true,
        user_metadata: { first_name: "P6", last_name: "CashierA" },
      }),
      adminClient.auth.admin.createUser({
        email: ownerBEmail,
        password: testPassword,
        email_confirm: true,
        user_metadata: { first_name: "P6", last_name: "OwnerB" },
      }),
    ]);

    ownerAId = ownerARes.data.user!.id;
    cashierAId = cashierARes.data.user!.id;
    ownerBId = ownerBRes.data.user!.id;

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'P6', 'OwnerA'), ($2, 'P6', 'CashierA'), ($3, 'P6', 'OwnerB')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerAId, cashierAId, ownerBId]
    );

    const orgARow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, address, phone, email, tax_id, is_active, created_by)
       VALUES ('Phase 6 E2E Supply', $1, 'USD', 'UTC', 'retail', 'US', '123 Commerce Ave', '+15558889999', 'billing@p6e2e.example.com', 'E2E-TAX-77', true, $2) RETURNING id;`,
      [orgASlug, ownerAId]
    );
    orgAId = orgARow.rows[0]!.id;

    const orgBRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Phase 6 E2E Org B', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [orgBSlug, ownerBId]
    );
    orgBId = orgBRow.rows[0]!.id;

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'cashier', 'active'), ($4, $5, 'owner', 'active');`,
      [orgAId, ownerAId, cashierAId, orgBId, ownerBId]
    );

    await pgClient.query(
      `INSERT INTO public.organization_tax_settings (organization_id, tax_name, default_tax_rate, is_tax_inclusive, updated_by)
       VALUES ($1, 'VAT', 0.0000, false, $2)
       ON CONFLICT (organization_id) DO NOTHING;`,
      [orgAId, ownerAId]
    );

    const custRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, email, phone, status)
       VALUES ($1, 'Harbor Freight Co', 'harbor@example.com', '+15552223333', 'active') RETURNING id;`,
      [orgAId]
    );
    const customerId = custRow.rows[0]!.id;

    const prodRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.products (organization_id, name, sku, unit_of_measure, selling_price, status, created_by, updated_by)
       VALUES ($1, 'Hydraulic Pump', $2, 'unit', 200.0000, 'active', $3, $3) RETURNING id;`,
      [orgAId, `P6-PUMP-${ts}`, ownerAId]
    );
    const productId = prodRow.rows[0]!.id;

    await pgClient.query(
      `INSERT INTO public.product_costs (organization_id, product_id, cost_price)
       VALUES ($1, $2, 77.8800);`,
      [orgAId, productId]
    );

    const ownerClient = createClient(
      supabaseUrl,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0",
      { auth: { autoRefreshToken: false, persistSession: false } }
    );
    await ownerClient.auth.signInWithPassword({ email: ownerAEmail, password: testPassword });

    // 1. Seed $200 issued invoice with Payment 1 ($75 -> balanceAfterPayment = 125) and Payment 2 ($125 -> 0)
    const createRes = await ownerClient.rpc("create_invoice", {
      p_org_id: orgAId,
      p_customer_id: customerId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-18",
      p_items: [
        {
          sort_order: 0,
          product_id: productId,
          description: "Hydraulic Pump",
          quantity: 1,
          unit_price: 200,
          line_discount_amount: 0,
          is_taxable: false,
        },
      ],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: true,
      p_notes: "Handle with care",
      p_payment_instructions: "Pay via Wire or Card",
      p_idempotency_key: "6a6a6a6a-6a6a-4a6a-8a6a-000000000001",
    });
    paidInvoiceId = (createRes.data as { invoice_id: string }).invoice_id;

    const issueRes = await ownerClient.rpc("issue_invoice", {
      p_org_id: orgAId,
      p_invoice_id: paidInvoiceId,
      p_idempotency_key: "6b6b6b6b-6b6b-4b6b-8b6b-000000000001",
    });
    paidInvoiceNumber = (issueRes.data as { invoice_number: string }).invoice_number;

    const pay1 = await ownerClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: paidInvoiceId,
      p_amount: 75,
      p_payment_method: "card",
      p_payment_date: "2026-12-02",
      p_reference_no: "E2E-CARD-01",
      p_notes: "Deposit",
      p_idempotency_key: "6c6c6c6c-6c6c-4c6c-8c6c-000000000001",
    });
    payment1Number = (pay1.data as { payment_number: string }).payment_number;

    const pay2 = await ownerClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: paidInvoiceId,
      p_amount: 125,
      p_payment_method: "cash",
      p_payment_date: "2026-12-03",
      p_reference_no: null,
      p_notes: "Remainder",
      p_idempotency_key: "6d6d6d6d-6d6d-4d6d-8d6d-000000000001",
    });
    payment2Number = (pay2.data as { payment_number: string }).payment_number;

    // 2. Seed draft invoice to test ?preview=draft gating
    const draftRes = await ownerClient.rpc("create_invoice", {
      p_org_id: orgAId,
      p_customer_id: customerId,
      p_issue_date: "2026-12-05",
      p_due_date: "2026-12-25",
      p_items: [
        {
          sort_order: 0,
          product_id: productId,
          description: "Draft Pump Quote",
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
      p_idempotency_key: "6e6e6e6e-6e6e-4e6e-8e6e-000000000001",
    });
    draftInvoiceId = (draftRes.data as { invoice_id: string }).invoice_id;
  });

  test.afterAll(async () => {
    try {
      const orgIds = [orgAId, orgBId].filter(Boolean);
      if (pgClient && orgIds.length > 0) {
        await pgClient.query(
          `DELETE FROM public.invoice_payments WHERE organization_id = ANY($1::uuid[]);`,
          [orgIds]
        );
        await pgClient.query(
          `DELETE FROM public.invoice_items WHERE organization_id = ANY($1::uuid[]);`,
          [orgIds]
        );
        await pgClient.query(
          `DELETE FROM public.invoices WHERE organization_id = ANY($1::uuid[]);`,
          [orgIds]
        );
        await pgClient.query(
          `DELETE FROM public.financial_sequences WHERE organization_id = ANY($1::uuid[]);`,
          [orgIds]
        );
        await pgClient.query(
          `DELETE FROM public.product_costs WHERE organization_id = ANY($1::uuid[]);`,
          [orgIds]
        );
        await pgClient.query(
          `DELETE FROM public.products WHERE organization_id = ANY($1::uuid[]);`,
          [orgIds]
        );
        await pgClient.query(
          `DELETE FROM public.customers WHERE organization_id = ANY($1::uuid[]);`,
          [orgIds]
        );
        await pgClient.query(
          `DELETE FROM public.organization_tax_settings WHERE organization_id = ANY($1::uuid[]);`,
          [orgIds]
        );
        await pgClient.query(
          `DELETE FROM public.organization_audit_events WHERE organization_id = ANY($1::uuid[]);`,
          [orgIds]
        );
        await pgClient.query("BEGIN;");
        try {
          await pgClient.query(
            "ALTER TABLE public.organization_memberships DISABLE TRIGGER trg_check_owner_invariant;"
          );
          await pgClient.query(`DELETE FROM public.organizations WHERE id = ANY($1::uuid[]);`, [
            orgIds,
          ]);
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
        [ownerAId, cashierAId, ownerBId]
          .filter(Boolean)
          .map((uid) => adminClient.auth.admin.deleteUser(uid).catch(() => null))
      );
    } finally {
      await pgClient?.end();
    }
  });

  async function signInInBrowser(
    page: import("@playwright/test").Page,
    email: string
  ) {
    await page.goto("/sign-in");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(testPassword);
    await page.getByRole("button", { name: "Sign In", exact: true }).click();
    await page.waitForURL((url) => !url.pathname.includes("/sign-in"), {
      timeout: 20000,
    });
  }

  test("Owner previews printable invoice, downloads verified PDF (zero cost leakage), views immutable Payment 1 balance_after_payment after Payment 2, and verifies draft preview gate", async ({
    page,
  }) => {
    await signInInBrowser(page, ownerAEmail);
    await page.goto(`/${orgASlug}/invoices/${paidInvoiceId}`, {
      waitUntil: "networkidle",
    });

    await expect(page.getByText(paidInvoiceNumber)).toBeVisible();

    // 1. Open Print Invoice modal & verify DOM contents without cost leakage
    await page.getByRole("button", { name: "Print Invoice" }).click();
    const printArea = page.locator("#invoice-print-area");
    await expect(printArea).toBeVisible();
    await expect(printArea.getByText("Phase 6 E2E Supply")).toBeVisible();
    await expect(printArea.getByText("Tax ID: E2E-TAX-77")).toBeVisible();
    await expect(printArea.getByText("Harbor Freight Co")).toBeVisible();
    await expect(printArea.getByText("Hydraulic Pump")).toBeVisible();
    await expect(printArea.getByText("Handle with care")).toBeVisible();
    await expect(printArea.getByText("Pay via Wire or Card")).toBeVisible();
    expect(await printArea.textContent()).not.toContain("77.88");

    await page.getByRole("button", { name: "Close invoice print preview" }).click();
    await expect(printArea).toHaveCount(0);

    // 2. Verify Download PDF link href & authenticated PDF GET endpoint
    const downloadLink = page.getByRole("link", { name: "Download PDF" });
    await expect(downloadLink).toHaveAttribute(
      "href",
      `/${orgASlug}/invoices/${paidInvoiceId}/pdf`
    );

    const pdfResponse = await page.request.get(
      `/${orgASlug}/invoices/${paidInvoiceId}/pdf`
    );
    expect(pdfResponse.status()).toBe(200);
    expect(pdfResponse.headers()["content-type"]).toBe("application/pdf");
    expect(pdfResponse.headers()["cache-control"]).toBe("private, no-store");
    expect(pdfResponse.headers()["content-disposition"]).toContain(
      `${paidInvoiceNumber}.pdf`
    );
    const pdfRaw = (await pdfResponse.body()).toString("latin1");
    expect(pdfRaw.startsWith("%PDF-1.4")).toBe(true);
    expect(pdfRaw.endsWith("%%EOF\n")).toBe(true);
    expect(pdfRaw).toContain(paidInvoiceNumber);
    expect(pdfRaw).toContain("E2E-TAX-77");
    expect(pdfRaw).not.toContain("77.88");

    // 3. Draft PDF export without ?preview=draft fails closed (422 JSON, zero PDF bytes); ?preview=draft succeeds with DRAFT watermark
    const unflaggedDraftRes = await page.request.get(
      `/${orgASlug}/invoices/${draftInvoiceId}/pdf`
    );
    expect(unflaggedDraftRes.status()).toBe(422);
    expect(await unflaggedDraftRes.text()).not.toContain("%PDF");

    const previewDraftRes = await page.request.get(
      `/${orgASlug}/invoices/${draftInvoiceId}/pdf?preview=draft`
    );
    expect(previewDraftRes.status()).toBe(200);
    const draftPdfRaw = (await previewDraftRes.body()).toString("latin1");
    expect(draftPdfRaw).toContain("(DRAFT) Tj");

    // 4. Open Payment 1 Print Receipt (must show $125.00 balance_after_payment even though invoice live balance is $0.00!)
    await page
      .getByRole("button", { name: `Print receipt ${payment1Number}` })
      .click();
    const receiptArea1 = page.locator("#payment-receipt-print-area");
    await expect(receiptArea1).toBeVisible();
    await expect(receiptArea1.getByText(payment1Number)).toBeVisible();
    await expect(receiptArea1.getByText("E2E-CARD-01")).toBeVisible();
    await expect(receiptArea1.getByTestId("receipt-amount-paid")).toHaveText("$75.00");
    await expect(
      receiptArea1.getByTestId("receipt-balance-after-payment")
    ).toHaveText("$125.00");

    await page.getByRole("button", { name: "Close payment receipt" }).click();

    // Verify Payment 2 receipt shows $125.00 paid & $0.00 balance after payment
    await page
      .getByRole("button", { name: `Print receipt ${payment2Number}` })
      .click();
    const receiptArea2 = page.locator("#payment-receipt-print-area");
    await expect(receiptArea2.getByTestId("receipt-amount-paid")).toHaveText("$125.00");
    await expect(
      receiptArea2.getByTestId("receipt-balance-after-payment")
    ).toHaveText("$0.00");
  });

  test("Fail-closed PDF security: unauthenticated (401), Cashier (403), and cross-tenant Owner B (404) receive zero PDF bytes", async ({
    browser,
  }) => {
    // 1. Unauthenticated context
    const anonContext = await browser.newContext();
    const anonRes = await anonContext.request.get(
      `http://localhost:3000/${orgASlug}/invoices/${paidInvoiceId}/pdf`
    );
    expect(anonRes.status()).toBe(401);
    expect(await anonRes.text()).not.toContain("%PDF");
    await anonContext.close();

    // 2. Cashier (same org, lacks invoices:read)
    const cashierContext = await browser.newContext();
    const cashierPage = await cashierContext.newPage();
    await signInInBrowser(cashierPage, cashierAEmail);
    const cashierRes = await cashierPage.request.get(
      `/${orgASlug}/invoices/${paidInvoiceId}/pdf`
    );
    expect(cashierRes.status()).toBe(403);
    expect(await cashierRes.text()).not.toContain("%PDF");
    await cashierContext.close();

    // 3. Cross-tenant Owner B
    const ownerBContext = await browser.newContext();
    const ownerBPage = await ownerBContext.newPage();
    await signInInBrowser(ownerBPage, ownerBEmail);
    const crossOrgRes = await ownerBPage.request.get(
      `/${orgASlug}/invoices/${paidInvoiceId}/pdf`
    );
    expect([403, 404]).toContain(crossOrgRes.status());
    expect(await crossOrgRes.text()).not.toContain("%PDF");
    await ownerBContext.close();
  });
});
