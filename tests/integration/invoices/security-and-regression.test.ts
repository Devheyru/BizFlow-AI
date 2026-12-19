import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { NextRequest } from "next/server";
import pg from "pg";
import { randomUUID } from "crypto";
import { handleInvoicePdfGet } from "@/lib/invoices/pdf-route-handler";
import type { TenantContext } from "@/types/auth";
import {
  cleanupIsolatedPhase9Data,
  resolveLocalTestEnvironment,
  type LocalTestEnvironment,
} from "../../helpers/local-test-env";

function makeContextForPdf(orgId: string, orgSlug: string, userId: string, permissions: string[]): TenantContext {
  return {
    user: { id: userId, email: `${userId}@example.com` } as TenantContext["user"],
    organization: {
      id: orgId,
      name: "Security Test Org",
      slug: orgSlug,
      currency: "USD",
      timezone: "UTC",
      is_active: true,
    } as TenantContext["organization"],
    membership: {
      id: randomUUID(),
      organization_id: orgId,
      user_id: userId,
      role: "owner",
      status: "active",
    } as TenantContext["membership"],
    role: "owner",
    permissions: new Set(permissions),
    activeOrganizations: [],
  } as unknown as TenantContext;
}

describe("T068: Security, RLS Direct-DML, RBAC, Storage, PDF & Feature 001–005 Isolation Integration Tests", () => {
  let localEnv: LocalTestEnvironment;
  let adminClient!: SupabaseClient;
  let anonClient!: SupabaseClient;
  let pgClient!: pg.Client;

  const ts = Date.now();
  const password = "Password123!Phase9T068";

  const ownerAEmail = `p9_t068_ownera_${ts}@example.com`;
  const managerAEmail = `p9_t068_mgr_${ts}@example.com`;
  const cashierAEmail = `p9_t068_cash_${ts}@example.com`;
  const ownerBEmail = `p9_t068_ownerb_${ts}@example.com`;

  let ownerAId = "";
  let managerAId = "";
  let cashierAId = "";
  let ownerBId = "";

  let ownerAClient: SupabaseClient;
  let managerAClient: SupabaseClient;
  let cashierAClient: SupabaseClient;
  let ownerBClient: SupabaseClient;

  const createdOrgIds: string[] = [];
  const uploadedPaths: string[] = [];
  let orgAId = "";
  let orgBId = "";
  const orgASlug = `t068-a-${ts}`;
  const orgBSlug = `t068-b-${ts}`;

  let customerAId = "";
  let productAId = "";
  let categoryAId = "";
  let invoiceAId = "";
  let draftAId = "";
  let paymentAId = "";
  let expenseAId = "";
  let attachmentAId = "";
  let attachmentAPath = "";

  async function signInAs(email: string): Promise<SupabaseClient> {
    const client = createClient(localEnv.supabaseUrl, localEnv.anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error || !data.session) {
      throw new Error(`Sign-in failed for ${email}: ${error?.message}`);
    }
    return client;
  }

  beforeAll(async () => {
    localEnv = resolveLocalTestEnvironment();
    adminClient = createClient(localEnv.supabaseUrl, localEnv.serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    anonClient = createClient(localEnv.supabaseUrl, localEnv.anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    pgClient = new pg.Client({ connectionString: localEnv.dbUrl });
    await pgClient.connect();

    const [uA, uM, uC, uB] = await Promise.all([
      adminClient.auth.admin.createUser({ email: ownerAEmail, password, email_confirm: true }),
      adminClient.auth.admin.createUser({ email: managerAEmail, password, email_confirm: true }),
      adminClient.auth.admin.createUser({ email: cashierAEmail, password, email_confirm: true }),
      adminClient.auth.admin.createUser({ email: ownerBEmail, password, email_confirm: true }),
    ]);

    ownerAId = uA.data.user!.id;
    managerAId = uM.data.user!.id;
    cashierAId = uC.data.user!.id;
    ownerBId = uB.data.user!.id;

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'T068', 'OwnerA'), ($2, 'T068', 'MgrA'), ($3, 'T068', 'CashA'), ($4, 'T068', 'OwnerB')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerAId, managerAId, cashierAId, ownerBId]
    );

    const orgARow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('T068 Alpha Co', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [orgASlug, ownerAId]
    );
    orgAId = orgARow.rows[0]!.id;

    const orgBRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('T068 Beta Co', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [orgBSlug, ownerBId]
    );
    orgBId = orgBRow.rows[0]!.id;
    createdOrgIds.push(orgAId, orgBId);

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES
         ($1, $3, 'owner', 'active'),
         ($1, $4, 'manager', 'active'),
         ($1, $5, 'cashier', 'active'),
         ($2, $6, 'owner', 'active');`,
      [orgAId, orgBId, ownerAId, managerAId, cashierAId, ownerBId]
    );

    for (const [oId, creatorId] of [[orgAId, ownerAId], [orgBId, ownerBId]] as const) {
      await pgClient.query(
        `INSERT INTO public.organization_tax_settings (organization_id, tax_name, default_tax_rate, is_tax_inclusive, updated_by)
         VALUES ($1, 'VAT', 10.0000, false, $2) ON CONFLICT (organization_id) DO NOTHING;`,
        [oId, creatorId]
      );
    }

    const custRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, email, status)
       VALUES ($1, 'T068 Secure Client', 'client@t068.example.com', 'active') RETURNING id;`,
      [orgAId]
    );
    customerAId = custRow.rows[0]!.id;

    const prodRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.products (organization_id, name, sku, selling_price, unit_of_measure, status, created_by, updated_by)
       VALUES ($1, 'Encrypted Hardware Module', $2, 120.0000, 'unit', 'active', $3, $3) RETURNING id;`,
      [orgAId, `SKU-SEC-${ts}`, ownerAId]
    );
    productAId = prodRow.rows[0]!.id;

    const costUpd = await pgClient.query(
      `UPDATE public.product_costs SET cost_price = 55.1234 WHERE organization_id = $1 AND product_id = $2;`,
      [orgAId, productAId]
    );
    if ((costUpd.rowCount ?? 0) === 0) {
      await pgClient.query(
        `INSERT INTO public.product_costs (organization_id, product_id, cost_price) VALUES ($1, $2, 55.1234);`,
        [orgAId, productAId]
      );
    }
    await pgClient.query(
      `UPDATE public.inventory SET quantity = 40 WHERE organization_id = $1 AND product_id = $2;`,
      [orgAId, productAId]
    );

    // Pre-existing POS sale + payment to assert zero mutation across Feature 006 activity
    const saleRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.sales (
         organization_id, sale_number, customer_id, created_by, subtotal, total_amount,
         currency, status, payment_status, idempotency_key, idempotency_hash
       ) VALUES (
         $1, $2, $3, $4, 120.0000, 120.0000, 'USD', 'completed', 'paid', $5, 't068_pos_baseline'
       ) RETURNING id;`,
      [orgAId, `SALE-T068-${ts}`, customerAId, ownerAId, randomUUID()]
    );
    await pgClient.query(
      `INSERT INTO public.payments (organization_id, sale_id, payment_method, amount, reference_no)
       VALUES ($1, $2, 'cash', 120.0000, NULL);`,
      [orgAId, saleRow.rows[0]!.id]
    );

    [ownerAClient, managerAClient, cashierAClient, ownerBClient] = await Promise.all([
      signInAs(ownerAEmail),
      signInAs(managerAEmail),
      signInAs(cashierAEmail),
      signInAs(ownerBEmail),
    ]);

    // Seed invoice, draft, payment, category, expense, and registered private attachment in Org A
    await ownerAClient.rpc("seed_default_expense_categories", { p_org_id: orgAId });
    const { data: catRows } = await ownerAClient
      .from("expense_categories")
      .select("id")
      .eq("organization_id", orgAId)
      .limit(1);
    categoryAId = catRows![0]!.id;

    const draft1 = await ownerAClient.rpc("create_invoice", {
      p_org_id: orgAId,
      p_customer_id: customerAId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-20",
      p_items: [
        {
          sort_order: 0,
          product_id: productAId,
          description: "Encrypted Hardware Module",
          quantity: 1,
          unit_price: 120,
          line_discount_amount: 0,
          is_taxable: true,
        },
      ],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: false,
      p_notes: "Baseline Security Invoice",
      p_payment_instructions: null,
      p_idempotency_key: randomUUID(),
    });
    invoiceAId = (draft1.data as { invoice_id: string }).invoice_id;
    await ownerAClient.rpc("issue_invoice", {
      p_org_id: orgAId,
      p_invoice_id: invoiceAId,
      p_idempotency_key: randomUUID(),
    });

    const draft2 = await ownerAClient.rpc("create_invoice", {
      p_org_id: orgAId,
      p_customer_id: customerAId,
      p_issue_date: "2026-12-02",
      p_due_date: "2026-12-22",
      p_items: [
        {
          sort_order: 0,
          product_id: null,
          description: "Private Draft",
          quantity: 1,
          unit_price: 75,
          line_discount_amount: 0,
          is_taxable: false,
        },
      ],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: true,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: randomUUID(),
    });
    draftAId = (draft2.data as { invoice_id: string }).invoice_id;

    const payRes = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: invoiceAId,
      p_payment_method: "cash",
      p_amount: 50,
      p_payment_date: "2026-12-02",
      p_reference_no: null,
      p_notes: null,
      p_idempotency_key: randomUUID(),
    });
    paymentAId = (payRes.data as { payment_id: string }).payment_id;

    const expRes = await ownerAClient.rpc("create_expense", {
      p_org_id: orgAId,
      p_title: "Security Expense",
      p_category_id: categoryAId,
      p_net_amount: 80,
      p_tax_amount: 0,
      p_expense_date: "2026-12-05",
      p_payee_name: "SafeVendor",
      p_description: null,
      p_payment_status: "paid",
      p_payment_date: "2026-12-05",
      p_payment_method: "cash",
      p_reference_no: null,
      p_idempotency_key: randomUUID(),
    });
    expenseAId = (expRes.data as { expense_id: string }).expense_id;

    const pdfBytes = Buffer.from("%PDF-1.4\n%T068 Receipt\n", "utf8");
    attachmentAPath = `${orgAId}/${expenseAId}/${randomUUID()}-sec.pdf`;
    uploadedPaths.push(attachmentAPath);

    const intentRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
      p_org_id: orgAId,
      p_expense_id: expenseAId,
      p_storage_path: attachmentAPath,
      p_file_name: "sec.pdf",
      p_mime_type: "application/pdf",
      p_file_size: pdfBytes.length,
    });
    const intentId = (intentRes.data as { intent_id: string }).intent_id;
    await ownerAClient.storage.from("expense-attachments").upload(attachmentAPath, pdfBytes, { contentType: "application/pdf" });
    const regRes = await ownerAClient.rpc("register_expense_attachment_with_intent", {
      p_org_id: orgAId,
      p_intent_id: intentId,
      p_expense_id: expenseAId,
      p_storage_path: attachmentAPath,
      p_file_name: "sec.pdf",
      p_mime_type: "application/pdf",
      p_file_size: pdfBytes.length,
    });
    attachmentAId = (regRes.data as { attachment_id: string }).attachment_id;
  });

  afterAll(async () => {
    try {
      await cleanupIsolatedPhase9Data({
        pgClient: pgClient ?? null,
        adminClient: adminClient ?? null,
        orgIds: createdOrgIds,
        nonOwnerUserIds: [managerAId, cashierAId],
        uploadedPaths,
      });
    } finally {
      await pgClient?.end().catch(() => null);
    }
  });

  it("blocks direct PostgREST INSERT, UPDATE, and DELETE with 42501 across all 7 Feature 006 tables even for Owner", async () => {
    const seqIns = await ownerAClient.from("financial_sequences").insert({
      organization_id: orgAId,
      sequence_type: "invoice",
      date_key: "2026-12-01",
      last_number: 99,
    });
    expect(seqIns.error?.code).toBe("42501");
    const seqUpd = await ownerAClient.from("financial_sequences").update({ last_number: 999 }).eq("organization_id", orgAId);
    expect(seqUpd.error?.code).toBe("42501");
    const seqDel = await ownerAClient.from("financial_sequences").delete().eq("organization_id", orgAId);
    expect(seqDel.error?.code).toBe("42501");

    const invIns = await ownerAClient.from("invoices").insert({
      organization_id: orgAId,
      customer_id: customerAId,
      customer_name_snapshot: "Spoof",
      issue_date: "2026-12-01",
      due_date: "2026-12-10",
      currency: "USD",
      tax_name: "VAT",
      tax_rate: 0,
      created_by: ownerAId,
    });
    expect(invIns.error?.code).toBe("42501");
    const invUpd = await ownerAClient.from("invoices").update({ notes: "Tamper" }).eq("id", invoiceAId);
    expect(invUpd.error?.code).toBe("42501");
    const invDel = await ownerAClient.from("invoices").delete().eq("id", invoiceAId);
    expect(invDel.error?.code).toBe("42501");

    const itemIns = await ownerAClient.from("invoice_items").insert({
      invoice_id: invoiceAId,
      organization_id: orgAId,
      sort_order: 99,
      description: "Tamper Line",
      quantity: 1,
      unit_price: 1,
    });
    expect(itemIns.error?.code).toBe("42501");
    const itemUpd = await ownerAClient.from("invoice_items").update({ unit_price: 1 }).eq("invoice_id", invoiceAId);
    expect(itemUpd.error?.code).toBe("42501");
    const itemDel = await ownerAClient.from("invoice_items").delete().eq("invoice_id", invoiceAId);
    expect(itemDel.error?.code).toBe("42501");

    const payIns = await ownerAClient.from("invoice_payments").insert({
      organization_id: orgAId,
      invoice_id: invoiceAId,
      payment_number: "IPAY-SPOOF-9999",
      payment_method: "cash",
      amount: 10,
      balance_after_payment: 0,
      payment_date: "2026-12-02",
      created_by: ownerAId,
    });
    expect(payIns.error?.code).toBe("42501");
    const payUpd = await ownerAClient.from("invoice_payments").update({ amount: 999 }).eq("id", paymentAId);
    expect(payUpd.error?.code).toBe("42501");
    const payDel = await ownerAClient.from("invoice_payments").delete().eq("id", paymentAId);
    expect(payDel.error?.code).toBe("42501");

    const catIns = await ownerAClient.from("expense_categories").insert({
      organization_id: orgAId,
      name: "DirectSpoofCat",
      created_by: ownerAId,
    });
    expect(catIns.error?.code).toBe("42501");
    const catUpd = await ownerAClient.from("expense_categories").update({ name: "Renamed" }).eq("id", categoryAId);
    expect(catUpd.error?.code).toBe("42501");
    const catDel = await ownerAClient.from("expense_categories").delete().eq("id", categoryAId);
    expect(catDel.error?.code).toBe("42501");

    const expIns = await ownerAClient.from("expenses").insert({
      organization_id: orgAId,
      expense_number: "EXP-SPOOF-9999",
      title: "Spoof",
      category_id: categoryAId,
      net_amount: 10,
      tax_amount: 0,
      total_amount: 10,
      expense_date: "2026-12-05",
      created_by: ownerAId,
    });
    expect(expIns.error?.code).toBe("42501");
    const expUpd = await ownerAClient.from("expenses").update({ title: "Tamper" }).eq("id", expenseAId);
    expect(expUpd.error?.code).toBe("42501");
    const expDel = await ownerAClient.from("expenses").delete().eq("id", expenseAId);
    expect(expDel.error?.code).toBe("42501");

    const attIns = await ownerAClient.from("expense_attachments").insert({
      organization_id: orgAId,
      expense_id: expenseAId,
      storage_path: `${orgAId}/${expenseAId}/spoof.pdf`,
      file_name: "spoof.pdf",
      mime_type: "application/pdf",
      file_size: 10,
      uploaded_by: ownerAId,
    });
    expect(attIns.error?.code).toBe("42501");
    const attUpd = await ownerAClient.from("expense_attachments").update({ file_name: "tamper.pdf" }).eq("id", attachmentAId);
    expect(attUpd.error?.code).toBe("42501");
    const attDel = await ownerAClient.from("expense_attachments").delete().eq("id", attachmentAId);
    expect(attDel.error?.code).toBe("42501");
  });

  it("enforces granular RBAC across Cashier (0/16) and Manager (4 denied perms) plus cross-tenant Org B zero-byte PDF/Storage/RPC isolation", async () => {
    // 1. Cashier fails closed across Feature 006 RPCs & table reads & Storage
    const [cashCreateInv, cashIssue, cashCancel, cashPay, cashRev, cashDetail, cashExp, cashSummary, cashSeed] =
      await Promise.all([
        cashierAClient.rpc("create_invoice", {
          p_org_id: orgAId,
          p_customer_id: customerAId,
          p_issue_date: "2026-12-01",
          p_due_date: "2026-12-10",
          p_items: [],
          p_invoice_discount_amount: 0,
          p_is_tax_exempt: true,
          p_notes: null,
          p_payment_instructions: null,
          p_idempotency_key: randomUUID(),
        }),
        cashierAClient.rpc("issue_invoice", { p_org_id: orgAId, p_invoice_id: draftAId, p_idempotency_key: randomUUID() }),
        cashierAClient.rpc("cancel_invoice", { p_org_id: orgAId, p_invoice_id: invoiceAId, p_reason: "Denied", p_idempotency_key: randomUUID() }),
        cashierAClient.rpc("record_invoice_payment", { p_org_id: orgAId, p_invoice_id: invoiceAId, p_payment_method: "cash", p_amount: 10, p_payment_date: "2026-12-02", p_reference_no: null, p_notes: null, p_idempotency_key: randomUUID() }),
        cashierAClient.rpc("reverse_invoice_payment", { p_org_id: orgAId, p_payment_id: paymentAId, p_reason: "Denied", p_idempotency_key: randomUUID() }),
        cashierAClient.rpc("get_invoice_detail", { p_org_id: orgAId, p_invoice_id: invoiceAId }),
        cashierAClient.rpc("create_expense", { p_org_id: orgAId, p_title: "Denied", p_category_id: categoryAId, p_net_amount: 10, p_tax_amount: 0, p_expense_date: "2026-12-05", p_payee_name: null, p_description: null, p_payment_status: "unpaid", p_payment_date: null, p_payment_method: null, p_reference_no: null, p_idempotency_key: randomUUID() }),
        cashierAClient.rpc("get_invoices_expenses_summary", { p_org_id: orgAId, p_from_date: "2026-12-01", p_to_date: "2026-12-31" }),
        cashierAClient.rpc("seed_default_expense_categories", { p_org_id: orgAId }),
      ]);
    for (const r of [cashCreateInv, cashIssue, cashCancel, cashPay, cashRev, cashDetail, cashExp, cashSummary, cashSeed]) {
      expect(r.error?.code).toBe("42501");
    }

    const cashierSign = await cashierAClient.storage.from("expense-attachments").createSignedUrl(attachmentAPath, 60);
    expect(cashierSign.error).not.toBeNull();

    // 2. Manager (denied reverse, void/correct, category manage, summary read) fails closed with 42501
    const [mgrRev, mgrCorrect, mgrCat, mgrSum] = await Promise.all([
      managerAClient.rpc("reverse_invoice_payment", { p_org_id: orgAId, p_payment_id: paymentAId, p_reason: "Mgr Denied", p_idempotency_key: randomUUID() }),
      managerAClient.rpc("correct_paid_expense", { p_org_id: orgAId, p_expense_id: expenseAId, p_reason: "Mgr Denied", p_title: "X", p_category_id: categoryAId, p_net_amount: 50, p_tax_amount: 0, p_expense_date: "2026-12-05", p_payee_name: null, p_description: null, p_payment_date: "2026-12-05", p_payment_method: "cash", p_reference_no: null, p_idempotency_key: randomUUID() }),
      managerAClient.rpc("create_expense_category", { p_org_id: orgAId, p_name: "Mgr Denied Cat", p_description: null }),
      managerAClient.rpc("get_invoices_expenses_summary", { p_org_id: orgAId, p_from_date: "2026-12-01", p_to_date: "2026-12-31" }),
    ]);
    for (const r of [mgrRev, mgrCorrect, mgrCat, mgrSum]) {
      expect(r.error?.code).toBe("42501");
    }

    // 3. Cross-tenant Owner B & unauthenticated anon isolation across tables, RPCs, private Storage & live PDF handler
    const { data: bucketInfo } = await adminClient.storage.getBucket("expense-attachments");
    expect(bucketInfo?.public).toBe(false);

    const [anonInv, orgBInv, orgBExp, orgBSign, orgBDetail] = await Promise.all([
      anonClient.from("invoices").select("id"),
      ownerBClient.from("invoices").select("id").eq("organization_id", orgAId),
      ownerBClient.from("expenses").select("id").eq("organization_id", orgAId),
      ownerBClient.storage.from("expense-attachments").createSignedUrl(attachmentAPath, 60),
      ownerBClient.rpc("get_invoice_detail", { p_org_id: orgAId, p_invoice_id: invoiceAId }),
    ]);
    expect(anonInv.data ?? []).toEqual([]);
    expect(orgBInv.data ?? []).toEqual([]);
    expect(orgBExp.data ?? []).toEqual([]);
    expect(orgBSign.error).not.toBeNull();
    expect(orgBDetail.error).not.toBeNull();

    // Live PDF handler security tests backed by actual authenticated Supabase sessions
    const crossPdfReq = new NextRequest(`http://localhost:3000/${orgBSlug}/invoices/${invoiceAId}/pdf`);
    const crossPdfRes = await handleInvoicePdfGet(
      crossPdfReq,
      { slug: orgBSlug, invoiceId: invoiceAId },
      {
        resolveTenantContext: async () => ({
          ok: true,
          context: makeContextForPdf(orgBId, orgBSlug, ownerBId, ["invoices:read", "invoice_payments:read"]),
        }),
        hasPermission: () => true,
        createClient: (async () => ownerBClient) as unknown as NonNullable<Parameters<typeof handleInvoicePdfGet>[2]>["createClient"],
      }
    );
    expect(crossPdfRes.status).toBe(404);
    expect(crossPdfRes.headers.get("cache-control")).toBe("private, no-store");
    expect(await crossPdfRes.text()).not.toContain("%PDF");

    // Draft gate & issued PDF without product_costs (55.1234) exposure
    const unflaggedDraftRes = await handleInvoicePdfGet(
      new NextRequest(`http://localhost:3000/${orgASlug}/invoices/${draftAId}/pdf`),
      { slug: orgASlug, invoiceId: draftAId },
      {
        resolveTenantContext: async () => ({
          ok: true,
          context: makeContextForPdf(orgAId, orgASlug, ownerAId, ["invoices:read", "invoice_payments:read"]),
        }),
        hasPermission: () => true,
        createClient: (async () => ownerAClient) as unknown as NonNullable<Parameters<typeof handleInvoicePdfGet>[2]>["createClient"],
      }
    );
    expect(unflaggedDraftRes.status).toBe(422);
    expect(await unflaggedDraftRes.text()).not.toContain("%PDF");

    const issuedPdfRes = await handleInvoicePdfGet(
      new NextRequest(`http://localhost:3000/${orgASlug}/invoices/${invoiceAId}/pdf`),
      { slug: orgASlug, invoiceId: invoiceAId },
      {
        resolveTenantContext: async () => ({
          ok: true,
          context: makeContextForPdf(orgAId, orgASlug, ownerAId, ["invoices:read", "invoice_payments:read"]),
        }),
        hasPermission: () => true,
        createClient: (async () => ownerAClient) as unknown as NonNullable<Parameters<typeof handleInvoicePdfGet>[2]>["createClient"],
      }
    );
    expect(issuedPdfRes.status).toBe(200);
    expect(issuedPdfRes.headers.get("content-type")).toBe("application/pdf");
    expect(issuedPdfRes.headers.get("cache-control")).toBe("private, no-store");
    const pdfRaw = Buffer.from(await issuedPdfRes.arrayBuffer()).toString("latin1");
    expect(pdfRaw.startsWith("%PDF-1.4")).toBe(true);
    expect(pdfRaw).not.toContain("55.1234");
    expect(pdfRaw).not.toContain("product_costs");
  });

  it("leaves Feature 001–005 sales, payments, returns, refunds, inventory, and stock_movements completely untouched", async () => {
    const { rows: stateRows } = await pgClient.query<{
      sales_cnt: string;
      payments_cnt: string;
      returns_cnt: string;
      refunds_cnt: string;
      inv_qty: string;
      movements_cnt: string;
      cost_val: string;
    }>(
      `SELECT
        (SELECT count(*)::text FROM public.sales WHERE organization_id = $1) AS sales_cnt,
        (SELECT count(*)::text FROM public.payments WHERE organization_id = $1) AS payments_cnt,
        (SELECT count(*)::text FROM public.sale_returns WHERE organization_id = $1) AS returns_cnt,
        (SELECT count(*)::text FROM public.refunds WHERE organization_id = $1) AS refunds_cnt,
        (SELECT quantity::text FROM public.inventory WHERE organization_id = $1 AND product_id = $2) AS inv_qty,
        (SELECT count(*)::text FROM public.stock_movements WHERE organization_id = $1) AS movements_cnt,
        (SELECT cost_price::text FROM public.product_costs WHERE organization_id = $1 AND product_id = $2) AS cost_val;`,
      [orgAId, productAId]
    );
    const s = stateRows[0]!;
    expect(Number(s.sales_cnt)).toBe(1);
    expect(Number(s.payments_cnt)).toBe(1);
    expect(Number(s.returns_cnt)).toBe(0);
    expect(Number(s.refunds_cnt)).toBe(0);
    expect(Number(s.inv_qty)).toBe(40);
    expect(Number(s.movements_cnt)).toBe(0);
    expect(Number(s.cost_val)).toBe(55.1234);
  });
});
