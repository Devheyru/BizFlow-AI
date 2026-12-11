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

test.describe("Phase 7 (US5): Expenses Categories, Recording, Attachments, Paid Correction & Voiding E2E", () => {
  let pgClient: PgClient;
  const ts = Date.now();
  const testPassword = "Password123!Phase7E2E";

  const ownerEmail = `p7_e2e_owner_${ts}@example.com`;
  const cashierEmail = `p7_e2e_cashier_${ts}@example.com`;
  let ownerUserId: string;
  let cashierUserId: string;
  let orgId: string;
  const orgSlug = `exp-p7-e2e-${ts}`;

  test.beforeAll(async () => {
    pgClient = new PgClient({ connectionString: dbUrl });
    await pgClient.connect();

    const [ownerRes, cashierRes] = await Promise.all([
      adminClient.auth.admin.createUser({
        email: ownerEmail,
        password: testPassword,
        email_confirm: true,
        user_metadata: { first_name: "P7", last_name: "Owner" },
      }),
      adminClient.auth.admin.createUser({
        email: cashierEmail,
        password: testPassword,
        email_confirm: true,
        user_metadata: { first_name: "P7", last_name: "Cashier" },
      }),
    ]);

    ownerUserId = ownerRes.data.user!.id;
    cashierUserId = cashierRes.data.user!.id;

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'P7', 'Owner'), ($2, 'P7', 'Cashier')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerUserId, cashierUserId]
    );

    const orgRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Phase 7 E2E Org', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [orgSlug, ownerUserId]
    );
    orgId = orgRes.rows[0]!.id;

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'cashier', 'active');`,
      [orgId, ownerUserId, cashierUserId]
    );
  });

  test.afterAll(async () => {
    try {
      if (orgId) {
        const { rows: attRows } = await pgClient.query<{ storage_path: string }>(
          `SELECT storage_path FROM public.expense_attachments WHERE organization_id = $1
           UNION
           SELECT storage_path FROM public.expense_attachment_upload_intents WHERE organization_id = $1;`,
          [orgId]
        );
        if (attRows.length > 0) {
          await adminClient.storage
            .from("expense-attachments")
            .remove(attRows.map((r) => r.storage_path));
        }

        await pgClient.query(`DELETE FROM public.expense_attachment_upload_intents WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.expense_attachments WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.expenses WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.expense_categories WHERE organization_id = $1;`, [orgId]);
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
        [ownerUserId, cashierUserId]
          .filter(Boolean)
          .map((id) => adminClient.auth.admin.deleteUser(id).catch(() => null))
      );
    } finally {
      await pgClient.end();
    }
  });

  test("manages categories, records unpaid/paid expenses, uploads attachment, settles & corrects paid expense, voids unpaid expense, filters list, and blocks Cashier", async ({
    page,
    browser,
  }) => {
    test.setTimeout(120_000);

    await page.goto("/sign-in");
    await page.fill('input[type="email"]', ownerEmail);
    await page.fill('input[type="password"]', testPassword);
    await page.click('button[type="submit"]');
    await page.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

    // 1. Navigate to /expenses -> default categories automatically seeded
    await page.goto(`/${orgSlug}/expenses`);
    await expect(page.getByRole("heading", { name: /^Expenses$/i })).toBeVisible();

    // Open Categories modal -> confirm default category exists + create a custom category
    await page.getByRole("button", { name: /Manage Categories/i }).click();
    const catDialog = page.getByRole("dialog", { name: /Expense Categories/i });
    await expect(catDialog).toBeVisible();
    await expect(catDialog.getByText("Rent & Utilities").first()).toBeVisible();

    await catDialog.getByLabel(/Category Name/i).fill("Cloud Hosting");
    await catDialog.getByRole("button", { name: /Create Category/i }).click();
    await expect(catDialog.getByText("Cloud Hosting").first()).toBeVisible({ timeout: 10_000 });
    await catDialog.getByRole("button", { name: /^Close$/i }).click();
    await expect(catDialog).toBeHidden();

    // 2. Record first UNPAID expense ("Server Rack Lease", Net 100 + Tax 10 = $110.00)
    await page.getByRole("button", { name: /Record Expense/i }).click();
    const formDialog = page.getByRole("dialog", { name: /Record Business Expense/i });
    await expect(formDialog).toBeVisible();
    await formDialog.getByLabel(/^Title/i).fill("Server Rack Lease");
    await formDialog.getByLabel(/Vendor \/ Payee Name/i).fill("DataCenter Inc");
    await formDialog.getByLabel(/Net Amount/i).fill("100");
    await formDialog.getByLabel(/Additive Tax Amount/i).fill("10");
    await expect(formDialog.getByText("$110.00")).toBeVisible();
    await formDialog.getByRole("button", { name: /^Record Expense$/i }).click();
    await expect(formDialog).toBeHidden({ timeout: 10_000 });

    // Detail drawer opens automatically for newly created expense -> upload receipt attachment
    const detailDialog = page.locator('[aria-labelledby="expense-detail-title"]');
    await expect(detailDialog).toBeVisible({ timeout: 10_000 });
    await expect(detailDialog.getByText(/Server Rack Lease/).first()).toBeVisible();
    await expect(detailDialog.getByText("$110.00").first()).toBeVisible();

    const fileInput = detailDialog.getByLabel(/Upload receipt file/i);
    await fileInput.setInputFiles({
      name: "server-receipt.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.4\n%Sample receipt\n", "utf8"),
    });
    await expect(detailDialog.getByText("server-receipt.pdf")).toBeVisible({ timeout: 10_000 });

    // Attach and remove a second temporary attachment through the 2-phase delete flow
    await fileInput.setInputFiles({
      name: "temp-remove.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.4\n%Temp attachment\n", "utf8"),
    });
    await expect(detailDialog.getByText("temp-remove.pdf")).toBeVisible({ timeout: 10_000 });
    await detailDialog.getByRole("button", { name: "Remove temp-remove.pdf" }).click();
    await detailDialog.getByRole("button", { name: /^Confirm Remove$/i }).click();
    await expect(detailDialog.getByText("temp-remove.pdf")).toHaveCount(0, { timeout: 10_000 });

    // 3. Mark Paid from detail modal
    await detailDialog.getByRole("button", { name: /Mark Paid/i }).click();
    const paidDialog = page.getByRole("dialog", { name: /Mark Expense Paid/i });
    await expect(paidDialog).toBeVisible();
    await paidDialog.getByLabel(/Payment Method/i).selectOption("bank_transfer");
    await paidDialog.getByLabel(/Reference Number/i).fill(`WT-E2E-${ts}`);
    await paidDialog.getByRole("button", { name: /Confirm Paid/i }).click();
    await expect(paidDialog).toBeHidden({ timeout: 10_000 });
    await expect(detailDialog.getByText("Paid", { exact: true }).first()).toBeVisible({
      timeout: 10_000,
    });

    // 4. Correct Paid Expense via linked replacement ($125 + $12.50 = $137.50)
    await detailDialog.getByRole("button", { name: /Correct Paid Expense/i }).click();
    const correctDialog = page.getByRole("dialog", { name: /Correct Paid Expense/i });
    await expect(correctDialog).toBeVisible();
    await correctDialog.getByLabel(/Correction Reason/i).fill("Vendor added cooling surcharge");
    await correctDialog.getByLabel(/Corrected Net/i).fill("125");
    await correctDialog.getByLabel(/Corrected Tax/i).fill("12.50");
    await correctDialog
      .getByRole("button", { name: /Confirm Paid Correction/i })
      .click();
    await expect(correctDialog).toBeHidden({ timeout: 10_000 });

    await expect(detailDialog.getByText("$137.50").first()).toBeVisible({ timeout: 10_000 });
    await expect(detailDialog.getByRole("button", { name: /View Superseded Expense/i })).toBeVisible();

    // Read-only receipt check after navigating to superseded (corrected) original expense
    await detailDialog.getByRole("button", { name: /View Superseded Expense/i }).click();
    await expect(detailDialog.getByText("Corrected", { exact: true }).first()).toBeVisible({
      timeout: 10_000,
    });
    await expect(detailDialog.getByText(/Attachments are read-only/i)).toBeVisible();
    await expect(detailDialog.getByText("server-receipt.pdf")).toBeVisible();
    await detailDialog.getByRole("button", { name: /^Close$/i }).click();
    await expect(detailDialog).toBeHidden();

    // 5. Record second UNPAID expense and Void it cleanly
    await page.getByRole("button", { name: /Record Expense/i }).click();
    const formDialog2 = page.getByRole("dialog", { name: /Record Business Expense/i });
    await expect(formDialog2).toBeVisible();
    await formDialog2.getByLabel(/^Title/i).fill("Mistaken Office Coffee");
    await formDialog2.getByLabel(/Net Amount/i).fill("25");
    await formDialog2.getByRole("button", { name: /^Record Expense$/i }).click();
    await expect(formDialog2).toBeHidden({ timeout: 10_000 });

    // Close newly opened detail drawer
    await expect(detailDialog).toBeVisible({ timeout: 10_000 });
    await detailDialog.getByRole("button", { name: /^Close$/i }).click();
    await expect(detailDialog).toBeHidden();

    // Void the Mistaken Office Coffee row cleanly
    await page
      .locator("tr", { hasText: "Mistaken Office Coffee" })
      .getByRole("button", { name: /^Void EXP-/i })
      .click();
    const voidDialog = page.getByRole("dialog", { name: /Void Expense/i });
    await expect(voidDialog).toBeVisible();
    await voidDialog.getByLabel(/Void Reason/i).fill("Duplicate personal receipt");
    await voidDialog.getByRole("button", { name: /Confirm Void/i }).click();
    await expect(voidDialog).toBeHidden({ timeout: 10_000 });
    await expect(
      page.locator("tr", { hasText: "Mistaken Office Coffee" }).getByText("Voided", { exact: true })
    ).toBeVisible({ timeout: 10_000 });

    // 6. Lifecycle filter ("Corrected") narrows list cleanly
    await page.getByRole("tab", { name: /^Corrected$/i }).click();
    await expect(page).toHaveURL(/lifecycleStatus=corrected/);
    await expect(page.locator("table").getByText("Server Rack Lease").first()).toBeVisible();
    await expect(page.locator("table").getByText("Mistaken Office Coffee")).toHaveCount(0);

    // 7. Cashier is denied access (404)
    const cashierContext = await browser.newContext();
    const cashierPage = await cashierContext.newPage();
    try {
      await cashierPage.goto("/sign-in");
      await cashierPage.fill('input[type="email"]', cashierEmail);
      await cashierPage.fill('input[type="password"]', testPassword);
      await cashierPage.click('button[type="submit"]');
      await cashierPage.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

      const resp = await cashierPage.goto(`/${orgSlug}/expenses`);
      expect(resp?.status()).toBe(404);
    } finally {
      await cashierContext.close();
    }
  });
});
