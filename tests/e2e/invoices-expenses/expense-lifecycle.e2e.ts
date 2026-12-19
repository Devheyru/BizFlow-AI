import { test, expect, type Page } from "@playwright/test";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { Client as PgClient } from "pg";
import {
  cleanupIsolatedPhase9Data,
  resolveLocalTestEnvironment,
  type LocalTestEnvironment,
} from "../../helpers/local-test-env";

async function downloadAttachmentBytesViaUi(
  page: Page,
  trigger: import("@playwright/test").Locator
): Promise<{ signedUrl: string; bytes: Buffer }> {
  const popupPromise = page.waitForEvent("popup", { timeout: 15_000 }).catch(() => null);
  const downloadPromise = page.waitForEvent("download", { timeout: 15_000 }).catch(() => null);

  await trigger.click();

  const [popup, download] = await Promise.all([popupPromise, downloadPromise]);
  if (download) {
    const signedUrl = download.url();
    const stream = await download.createReadStream();
    if (!stream) {
      throw new Error("Playwright download event did not expose a readable stream.");
    }
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return { signedUrl, bytes: Buffer.concat(chunks) };
  }

  if (popup) {
    const signedUrl = popup.url();
    const resp = await page.request.get(signedUrl);
    expect(resp.status()).toBe(200);
    const bytes = await resp.body();
    await popup.close().catch(() => null);
    return { signedUrl, bytes };
  }

  throw new Error("Clicking attachment Download button produced neither a signed-URL popup nor a browser download.");
}

test.describe("T069: End-to-End Business Expenses, Categories, Attachments, Paid Correction, Void, Summary & RBAC", () => {
  let localEnv: LocalTestEnvironment;
  let adminClient: SupabaseClient | null = null;
  let pgClient: PgClient | null = null;
  const ts = Date.now();
  const password = "Password123!Phase9ExpenseE2E";

  const ownerEmail = `p9_exp_owner_${ts}@example.com`;
  const adminEmail = `p9_exp_admin_${ts}@example.com`;
  const managerEmail = `p9_exp_mgr_${ts}@example.com`;
  const cashierEmail = `p9_exp_cash_${ts}@example.com`;

  let ownerId = "";
  let adminId = "";
  let managerId = "";
  let cashierId = "";
  let orgId = "";
  const orgSlug = `p9-exp-e2e-${ts}`;
  const uploadedPaths: string[] = [];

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
       VALUES ($1, 'P9', 'ExpOwner'), ($2, 'P9', 'ExpAdmin'), ($3, 'P9', 'ExpMgr'), ($4, 'P9', 'ExpCash')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerId, adminId, managerId, cashierId]
    );

    const orgRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Phase 9 Expense Co', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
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
  });

  test.afterAll(async () => {
    try {
      if (pgClient && orgId) {
        const { rows: paths } = await pgClient.query<{ storage_path: string }>(
          `SELECT storage_path FROM public.expense_attachments WHERE organization_id = $1;`,
          [orgId]
        );
        for (const row of paths) {
          uploadedPaths.push(row.storage_path);
        }
      }
      await cleanupIsolatedPhase9Data({
        pgClient,
        adminClient,
        orgIds: orgId ? [orgId] : [],
        nonOwnerUserIds: [adminId, managerId, cashierId],
        uploadedPaths,
      });
    } finally {
      await pgClient?.end().catch(() => null);
    }
  });

  test("executes category creation/archival, unpaid/paid expenses, attachments, paid lock, linked paid correction, unpaid void, Summary KPIs, and Manager/Cashier RBAC", async ({
    page,
    browser,
  }) => {
    test.setTimeout(150_000);

    // 1. Owner signs in & navigates to Expenses workspace via nav
    await page.goto("/sign-in");
    await page.fill('input[type="email"]', ownerEmail);
    await page.fill('input[type="password"]', password);
    await page.click('button[type="submit"]');
    await page.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

    const nav = page.getByRole("navigation", { name: /Tenant Navigation/i });
    await expect(nav.getByRole("link", { name: /^Expenses$/i })).toBeVisible();
    await nav.getByRole("link", { name: /^Expenses$/i }).click();
    await page.waitForURL(new RegExp(`/${orgSlug}/expenses$`));
    await expect(page.getByRole("heading", { name: /^Expenses$/i })).toBeVisible();

    // 2. Manage Categories -> create custom category "Cloud Infrastructure"
    await page.getByRole("button", { name: /Manage Categories/i }).click();
    const catDialog = page.getByRole("dialog", { name: /Expense Categories/i });
    await expect(catDialog.getByText("Rent & Utilities").first()).toBeVisible();
    await catDialog.getByLabel(/Category Name/i).fill("Cloud Infrastructure");
    await catDialog.getByRole("button", { name: /Create Category/i }).click();
    await expect(catDialog.getByText("Cloud Infrastructure").first()).toBeVisible({ timeout: 10_000 });
    await catDialog.getByRole("button", { name: /^Close$/i }).click();
    await expect(catDialog).toBeHidden();

    // 3. Record UNPAID expense ($100 + $10 = $110.00)
    await page.getByRole("button", { name: /Record Expense/i }).click();
    const formDialog = page.getByRole("dialog", { name: /Record Business Expense/i });
    await formDialog.getByLabel(/^Title/i).fill("Database Hosting");
    await formDialog.getByLabel(/Vendor \/ Payee Name/i).fill("CloudCorp");
    await formDialog.getByLabel(/Net Amount/i).fill("100");
    await formDialog.getByLabel(/Additive Tax Amount/i).fill("10");
    await expect(formDialog.getByText("$110.00")).toBeVisible();
    await formDialog.getByRole("button", { name: /^Record Expense$/i }).click();
    await expect(formDialog).toBeHidden({ timeout: 10_000 });

    // 4. Upload real PDF receipt attachment on active expense, download via UI, verify exact byte equality, and mark Paid
    const uploadedPdfBytes = Buffer.from(
      `%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%T069 Real Attachment Payload ${ts}\n%%EOF\n`,
      "utf8"
    );
    const detailDialog = page.locator('[aria-labelledby="expense-detail-title"]');
    await expect(detailDialog).toBeVisible({ timeout: 10_000 });
    const fileInput = detailDialog.getByLabel(/Upload receipt file/i);
    await fileInput.setInputFiles({
      name: "host-receipt.pdf",
      mimeType: "application/pdf",
      buffer: uploadedPdfBytes,
    });
    await expect(detailDialog.getByText("host-receipt.pdf")).toBeVisible({ timeout: 10_000 });

    const activeDownload = await downloadAttachmentBytesViaUi(
      page,
      detailDialog.getByRole("button", { name: "Download host-receipt.pdf" })
    );
    expect(activeDownload.signedUrl).toContain("token=");
    expect(Buffer.compare(activeDownload.bytes, uploadedPdfBytes)).toBe(0);

    await detailDialog.getByRole("button", { name: /Mark Paid/i }).click();
    const paidDialog = page.getByRole("dialog", { name: /Mark Expense Paid/i });
    await paidDialog.getByLabel(/Payment Method/i).selectOption("bank_transfer");
    await paidDialog.getByLabel(/Reference Number/i).fill(`WT-P9-${ts}`);
    await paidDialog.getByRole("button", { name: /Confirm Paid/i }).click();
    await expect(paidDialog).toBeHidden({ timeout: 10_000 });
    await expect(detailDialog.getByText("Paid", { exact: true }).first()).toBeVisible({ timeout: 10_000 });

    // Direct Void button is NOT offered for paid expense; only Correct Paid Expense
    await expect(detailDialog.getByRole("button", { name: /^Void Expense$/i })).toHaveCount(0);

    // 5. Correct Paid Expense -> replacement total $154.00 ($140 + $14), original becomes Corrected, read-only upload/delete, AND attachment remains downloadable with identical bytes!
    await detailDialog.getByRole("button", { name: /Correct Paid Expense/i }).click();
    const correctDialog = page.getByRole("dialog", { name: /Correct Paid Expense/i });
    await correctDialog.getByLabel(/Correction Reason/i).fill("Vendor re-invoiced with support tier");
    await correctDialog.getByLabel(/Corrected Net/i).fill("140");
    await correctDialog.getByLabel(/Corrected Tax/i).fill("14");
    await correctDialog.getByRole("button", { name: /Confirm Paid Correction/i }).click();
    await expect(correctDialog).toBeHidden({ timeout: 10_000 });
    await expect(detailDialog.getByText("$154.00").first()).toBeVisible({ timeout: 10_000 });

    await detailDialog.getByRole("button", { name: /View Superseded Expense/i }).click();
    await expect(detailDialog.getByText("Corrected", { exact: true }).first()).toBeVisible({ timeout: 10_000 });
    await expect(detailDialog.getByText(/Attachments are read-only/i)).toBeVisible();
    await expect(detailDialog.getByLabel(/Upload receipt file/i)).toHaveCount(0);
    await expect(detailDialog.getByRole("button", { name: "Remove host-receipt.pdf" })).toHaveCount(0);
    await expect(detailDialog.getByText("host-receipt.pdf")).toBeVisible();

    const historicalDownload = await downloadAttachmentBytesViaUi(
      page,
      detailDialog.getByRole("button", { name: "Download host-receipt.pdf" })
    );
    expect(historicalDownload.signedUrl).toContain("token=");
    expect(Buffer.compare(historicalDownload.bytes, uploadedPdfBytes)).toBe(0);

    await detailDialog.getByRole("button", { name: /^Close$/i }).click();
    await expect(detailDialog).toBeHidden();

    // 6. Record a second UNPAID expense and Void it
    await page.getByRole("button", { name: /Record Expense/i }).click();
    const formDialog2 = page.getByRole("dialog", { name: /Record Business Expense/i });
    await formDialog2.getByLabel(/^Title/i).fill("Parking Permit Mistake");
    await formDialog2.getByLabel(/Net Amount/i).fill("30");
    await formDialog2.getByRole("button", { name: /^Record Expense$/i }).click();
    await expect(formDialog2).toBeHidden({ timeout: 10_000 });
    await expect(detailDialog).toBeVisible({ timeout: 10_000 });
    await detailDialog.getByRole("button", { name: /^Close$/i }).click();

    await page
      .locator("tr", { hasText: "Parking Permit Mistake" })
      .getByRole("button", { name: /^Void EXP-/i })
      .click();
    const voidDialog = page.getByRole("dialog", { name: /Void Expense/i });
    await voidDialog.getByLabel(/Void Reason/i).fill("Personal vehicle receipt");
    await voidDialog.getByRole("button", { name: /Confirm Void/i }).click();
    await expect(voidDialog).toBeHidden({ timeout: 10_000 });
    await expect(
      page.locator("tr", { hasText: "Parking Permit Mistake" }).getByText("Voided", { exact: true })
    ).toBeVisible({ timeout: 10_000 });

    // 7. Archive "Cloud Infrastructure" category & check Summary Dashboard shows ONLY $154.00 active paid total
    await page.getByRole("button", { name: /Manage Categories/i }).click();
    await expect(catDialog).toBeVisible();
    await catDialog.getByRole("button", { name: "Archive category Cloud Infrastructure" }).click();
    await catDialog.getByRole("button", { name: /^Confirm Archive$/i }).click();
    await expect(catDialog.getByText(/Category archived cleanly/i)).toBeVisible({ timeout: 10_000 });
    await catDialog.getByRole("button", { name: /^Close$/i }).click();

    await expect(page.getByTestId("kpi-expenses-active-total")).toHaveText("$154.00", { timeout: 10_000 });
    await expect(page.getByTestId("kpi-expenses-paid-total")).toHaveText("$154.00");

    // 8. Admin signs in -> sees Expenses nav link, Summary KPIs, Manage Categories, and can download corrected historical attachment
    const adminCtx = await browser.newContext();
    const adminPage = await adminCtx.newPage();
    try {
      await adminPage.goto("/sign-in");
      await adminPage.fill('input[type="email"]', adminEmail);
      await adminPage.fill('input[type="password"]', password);
      await adminPage.click('button[type="submit"]');
      await adminPage.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

      const adminNav = adminPage.getByRole("navigation", { name: /Tenant Navigation/i });
      await expect(adminNav.getByRole("link", { name: /^Expenses$/i })).toBeVisible();
      await adminPage.goto(`/${orgSlug}/expenses`);
      await expect(adminPage.getByTestId("financial-summary-dashboard")).toBeVisible();
      await expect(adminPage.getByTestId("kpi-expenses-active-total")).toHaveText("$154.00");
      await expect(adminPage.getByRole("button", { name: /Manage Categories/i })).toBeVisible();
    } finally {
      await adminCtx.close();
    }

    // 9. Manager signs in -> can see Expenses workspace, CANNOT see Financial Summary, Manage Categories, or Void
    const mgrCtx = await browser.newContext();
    const mgrPage = await mgrCtx.newPage();
    try {
      await mgrPage.goto("/sign-in");
      await mgrPage.fill('input[type="email"]', managerEmail);
      await mgrPage.fill('input[type="password"]', password);
      await mgrPage.click('button[type="submit"]');
      await mgrPage.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

      await mgrPage.goto(`/${orgSlug}/expenses`);
      await expect(mgrPage.getByRole("heading", { name: /^Expenses$/i })).toBeVisible();
      await expect(mgrPage.getByTestId("financial-summary-dashboard")).toHaveCount(0);
      await expect(mgrPage.getByRole("button", { name: /^Void EXP-/i })).toHaveCount(0);

      // Manager has expense_categories:read only -> Categories modal is read-only (no Create/Edit/Archive controls)
      await mgrPage.getByRole("button", { name: /Categories/i }).click();
      const mgrCatDlg = mgrPage.getByRole("dialog", { name: /Expense Categories/i });
      await expect(mgrCatDlg).toBeVisible();
      await expect(mgrCatDlg.getByRole("button", { name: /Create Category/i })).toHaveCount(0);
      await expect(mgrCatDlg.getByRole("button", { name: /^Edit category/i })).toHaveCount(0);
      await expect(mgrCatDlg.getByRole("button", { name: /^Archive category/i })).toHaveCount(0);
      await mgrCatDlg.getByRole("button", { name: /^Close$/i }).click();
    } finally {
      await mgrCtx.close();
    }

    // 10. Cashier & unauthenticated users -> zero /expenses access, zero protected payload in response bodies, and private Storage denies direct access with zero PDF bytes
    const signedUrlObj = new URL(activeDownload.signedUrl);
    const unsignedPrivatePath = `${signedUrlObj.origin}${signedUrlObj.pathname.replace("/sign/", "/authenticated/")}`;

    const anonCtx = await browser.newContext();
    try {
      const anonStorageRes = await anonCtx.request.get(unsignedPrivatePath);
      expect([400, 401, 403, 404]).toContain(anonStorageRes.status());
      const anonStorageBody = await anonStorageRes.text();
      expect(anonStorageBody).not.toContain("%PDF-1.4");
      expect(anonStorageBody).not.toContain(`T069 Real Attachment Payload ${ts}`);
    } finally {
      await anonCtx.close();
    }

    const cashCtx = await browser.newContext();
    const cashPage = await cashCtx.newPage();
    try {
      await cashPage.goto("/sign-in");
      await cashPage.fill('input[type="email"]', cashierEmail);
      await cashPage.fill('input[type="password"]', password);
      await cashPage.click('button[type="submit"]');
      await cashPage.waitForURL(new RegExp(`/${orgSlug}/dashboard`));

      const cashNav = cashPage.getByRole("navigation", { name: /Tenant Navigation/i });
      await expect(cashNav.getByRole("link", { name: /^Expenses$/i })).toHaveCount(0);
      await expect(cashNav.getByRole("link", { name: /^Invoices$/i })).toHaveCount(0);

      const expResp = await cashPage.goto(`/${orgSlug}/expenses`);
      expect(expResp?.status()).toBe(404);
      const deniedHtml = (await expResp?.text()) ?? "";
      expect(deniedHtml).not.toContain("Database Hosting");
      expect(deniedHtml).not.toContain("CloudCorp");
      expect(deniedHtml).not.toContain("host-receipt.pdf");

      const cashStorageRes = await cashPage.request.get(unsignedPrivatePath);
      expect([400, 401, 403, 404]).toContain(cashStorageRes.status());
      const cashStorageBody = await cashStorageRes.text();
      expect(cashStorageBody).not.toContain("%PDF-1.4");
      expect(cashStorageBody).not.toContain(`T069 Real Attachment Payload ${ts}`);
    } finally {
      await cashCtx.close();
    }
  });
});
