import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import pg from "pg";
import { randomUUID } from "crypto";
import { getOrgLocalDateString } from "@/lib/invoices/financial-calc";
import { shiftCalendarDate } from "@/lib/expenses/summary-helpers";
import {
  cleanupIsolatedPhase9Data,
  resolveLocalTestEnvironment,
  type LocalTestEnvironment,
} from "../../helpers/local-test-env";

interface SummaryRpcResult {
  currency: string;
  timezone: string;
  from_date: string;
  to_date: string;
  as_of_date: string;
  period_invoices: {
    issued_count: number;
    issued_total: string;
    paid_count: number;
    paid_total: string;
    partially_paid_count: number;
    partially_paid_total: string;
    collected_payments_count: number;
    collected_payments_total: string;
  };
  current_receivables: {
    open_invoice_count: number;
    open_balance_total: string;
    overdue_invoice_count: number;
    overdue_balance_total: string;
  };
  period_expenses: {
    active_count: number;
    active_total: string;
    paid_count: number;
    paid_total: string;
    unpaid_count: number;
    unpaid_total: string;
    by_category: Array<{
      category_id: string;
      category_name: string;
      category_status: "active" | "archived";
      expense_count: number;
      total_amount: string;
      paid_amount: string;
      unpaid_amount: string;
    }>;
  };
}

describe("T067: Expense Lifecycle, Paid Corrections, Attachments & Summary Integration Tests", () => {
  let localEnv: LocalTestEnvironment;
  let adminClient!: SupabaseClient;
  let pgClient!: pg.Client;

  const ts = Date.now();
  const password = "Password123!Phase9T067";
  const ownerEmail = `p9_t067_owner_${ts}@example.com`;
  let ownerId = "";
  let ownerClient: SupabaseClient;

  const createdOrgIds: string[] = [];
  const uploadedPaths: string[] = [];
  let orgUsdId = "";
  let orgJpyId = "";
  let orgKwdId = "";
  let customerUsdId = "";
  let customerJpyId = "";
  let customerKwdId = "";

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
    pgClient = new pg.Client({ connectionString: localEnv.dbUrl });
    await pgClient.connect();

    const userRes = await adminClient.auth.admin.createUser({
      email: ownerEmail,
      password,
      email_confirm: true,
      user_metadata: { first_name: "T067", last_name: "Owner" },
    });
    if (userRes.error || !userRes.data.user) {
      throw new Error(`Failed creating T067 owner: ${userRes.error?.message}`);
    }
    ownerId = userRes.data.user.id;

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'T067', 'Owner') ON CONFLICT (id) DO NOTHING;`,
      [ownerId]
    );

    const orgUsdRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('T067 USD Co', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [`t067-usd-${ts}`, ownerId]
    );
    orgUsdId = orgUsdRow.rows[0]!.id;

    const orgJpyRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('T067 JPY Co', $1, 'JPY', 'Asia/Tokyo', 'retail', 'JP', true, $2) RETURNING id;`,
      [`t067-jpy-${ts}`, ownerId]
    );
    orgJpyId = orgJpyRow.rows[0]!.id;

    const orgKwdRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('T067 KWD Co', $1, 'KWD', 'Asia/Kuwait', 'retail', 'KW', true, $2) RETURNING id;`,
      [`t067-kwd-${ts}`, ownerId]
    );
    orgKwdId = orgKwdRow.rows[0]!.id;

    createdOrgIds.push(orgUsdId, orgJpyId, orgKwdId);

    for (const oId of createdOrgIds) {
      await pgClient.query(
        `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
         VALUES ($1, $2, 'owner', 'active');`,
        [oId, ownerId]
      );
      await pgClient.query(
        `INSERT INTO public.organization_tax_settings (organization_id, tax_name, default_tax_rate, is_tax_inclusive, updated_by)
         VALUES ($1, 'VAT', 0.0000, false, $2) ON CONFLICT (organization_id) DO NOTHING;`,
        [oId, ownerId]
      );
    }

    const custUsd = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, status) VALUES ($1, 'USD Client', 'active') RETURNING id;`,
      [orgUsdId]
    );
    customerUsdId = custUsd.rows[0]!.id;

    const custJpy = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, status) VALUES ($1, 'JPY Client', 'active') RETURNING id;`,
      [orgJpyId]
    );
    customerJpyId = custJpy.rows[0]!.id;

    const custKwd = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, status) VALUES ($1, 'KWD Client', 'active') RETURNING id;`,
      [orgKwdId]
    );
    customerKwdId = custKwd.rows[0]!.id;

    ownerClient = await signInAs(ownerEmail);
  });

  afterAll(async () => {
    try {
      await cleanupIsolatedPhase9Data({
        pgClient: pgClient ?? null,
        adminClient: adminClient ?? null,
        orgIds: createdOrgIds,
        uploadedPaths,
      });
    } finally {
      await pgClient?.end().catch(() => null);
    }
  });

  it("enforces F-05 expense settlement, P0084 paid lock, P0087 paid void block, linked paid correction chain & reference reuse, and P0080 archived category rules", async () => {
    await ownerClient.rpc("seed_default_expense_categories", { p_org_id: orgUsdId });
    const archCatCreate = await ownerClient.rpc("create_expense_category", {
      p_org_id: orgUsdId,
      p_name: `Courier Services ${ts}`,
      p_description: "Temp courier category",
    });
    expect(archCatCreate.error).toBeNull();
    const courierCatId = (archCatCreate.data as { category_id: string }).category_id;

    const { data: cats } = await ownerClient
      .from("expense_categories")
      .select("id, name")
      .eq("organization_id", orgUsdId)
      .eq("status", "active");
    const opsCatId = cats!.find((c) => c.name === "Rent & Utilities")?.id ?? cats![0]!.id;

    // 1. Unpaid creation enforces F-05 (nulls any spurious settlement values)
    const unpaidCreate = await ownerClient.rpc("create_expense", {
      p_org_id: orgUsdId,
      p_title: "Courier Express Delivery",
      p_category_id: courierCatId,
      p_net_amount: 100,
      p_tax_amount: 15,
      p_expense_date: "2026-12-05",
      p_payee_name: "FastShip",
      p_description: "Priority parcel",
      p_payment_status: "unpaid",
      p_payment_date: "2026-12-05",
      p_payment_method: "bank_transfer",
      p_reference_no: "IGNORED-UNPAID-REF",
      p_idempotency_key: randomUUID(),
    });
    expect(unpaidCreate.error).toBeNull();
    const exp1Id = (unpaidCreate.data as { expense_id: string }).expense_id;

    const { rows: f05Rows } = await pgClient.query<{
      total_amount: string;
      payment_status: string;
      payment_date: string | null;
      payment_method: string | null;
      reference_no: string | null;
      paid_at: string | null;
      paid_by: string | null;
    }>(
      `SELECT total_amount::text, payment_status, payment_date::text, payment_method, reference_no, paid_at::text, paid_by::text
       FROM public.expenses WHERE id = $1;`,
      [exp1Id]
    );
    expect(Number(f05Rows[0]!.total_amount)).toBe(115);
    expect(f05Rows[0]!.payment_status).toBe("unpaid");
    expect(f05Rows[0]!.payment_date).toBeNull();
    expect(f05Rows[0]!.payment_method).toBeNull();
    expect(f05Rows[0]!.reference_no).toBeNull();
    expect(f05Rows[0]!.paid_at).toBeNull();
    expect(f05Rows[0]!.paid_by).toBeNull();

    // 2. Archive courierCatId -> rejects new expense (P0080), preserves exp1Id in existing row
    const archRes = await ownerClient.rpc("archive_expense_category", {
      p_org_id: orgUsdId,
      p_category_id: courierCatId,
    });
    expect(archRes.error).toBeNull();

    const createWithArchCat = await ownerClient.rpc("create_expense", {
      p_org_id: orgUsdId,
      p_title: "New Expense in Archived Cat",
      p_category_id: courierCatId,
      p_net_amount: 50,
      p_tax_amount: 0,
      p_expense_date: "2026-12-05",
      p_payee_name: null,
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: randomUUID(),
    });
    expect(createWithArchCat.error?.code).toBe("P0080");

    // 3. Mark exp1Id paid with unique reference, then verify P0084 amount/date lock & P0087 void block
    const payRef = `EXP-WT-${ts}`;
    const markPaid = await ownerClient.rpc("mark_expense_paid", {
      p_org_id: orgUsdId,
      p_expense_id: exp1Id,
      p_payment_date: "2026-12-06",
      p_payment_method: "bank_transfer",
      p_reference_no: payRef,
      p_idempotency_key: randomUUID(),
    });
    expect(markPaid.error).toBeNull();

    const paidAmountEditFail = await ownerClient.rpc("update_expense", {
      p_org_id: orgUsdId,
      p_expense_id: exp1Id,
      p_title: "Courier Express Delivery",
      p_category_id: opsCatId,
      p_net_amount: 120, // mutated amount
      p_tax_amount: 15,
      p_expense_date: "2026-12-05",
      p_payee_name: "FastShip",
      p_description: null,
    });
    expect(paidAmountEditFail.error?.code).toBe("P0084");

    const paidDateEditFail = await ownerClient.rpc("update_expense", {
      p_org_id: orgUsdId,
      p_expense_id: exp1Id,
      p_title: "Courier Express Delivery",
      p_category_id: opsCatId,
      p_net_amount: 100,
      p_tax_amount: 15,
      p_expense_date: "2026-12-07", // mutated expense_date
      p_payee_name: "FastShip",
      p_description: null,
    });
    expect(paidDateEditFail.error?.code).toBe("P0084");

    const paidMetaEditOk = await ownerClient.rpc("update_expense", {
      p_org_id: orgUsdId,
      p_expense_id: exp1Id,
      p_title: "Courier Express Priority",
      p_category_id: opsCatId,
      p_net_amount: 100,
      p_tax_amount: 15,
      p_expense_date: "2026-12-05",
      p_payee_name: "FastShip Logistics",
      p_description: "Updated memo only",
    });
    expect(paidMetaEditOk.error).toBeNull();

    const paidVoidBlocked = await ownerClient.rpc("void_expense", {
      p_org_id: orgUsdId,
      p_expense_id: exp1Id,
      p_reason: "Cannot void paid expense",
      p_idempotency_key: randomUUID(),
    });
    expect(paidVoidBlocked.error?.code).toBe("P0087");

    // 4. Paid Correction (F-01) reusing exact payRef -> links original <-> replacement & enables subsequent chain correction
    const corr1Key = randomUUID();
    const corr1 = await ownerClient.rpc("correct_paid_expense", {
      p_org_id: orgUsdId,
      p_expense_id: exp1Id,
      p_reason: "Corrected customs surcharge",
      p_title: "Courier Express (Corr #1)",
      p_category_id: opsCatId,
      p_net_amount: 140,
      p_tax_amount: 14,
      p_expense_date: "2026-12-06",
      p_payee_name: "FastShip Logistics",
      p_description: "Replacement #1",
      p_payment_date: "2026-12-06",
      p_payment_method: "bank_transfer",
      p_reference_no: payRef, // reused active ref safely after original flips 'corrected'
      p_idempotency_key: corr1Key,
    });
    expect(corr1.error).toBeNull();
    const rep1Id = (corr1.data as { replacement_expense_id: string }).replacement_expense_id;

    // Replay corr1 idempotently (even though exp1Id is now 'corrected')
    const corr1Replay = await ownerClient.rpc("correct_paid_expense", {
      p_org_id: orgUsdId,
      p_expense_id: exp1Id,
      p_reason: "Corrected customs surcharge",
      p_title: "Courier Express (Corr #1)",
      p_category_id: opsCatId,
      p_net_amount: 140,
      p_tax_amount: 14,
      p_expense_date: "2026-12-06",
      p_payee_name: "FastShip Logistics",
      p_description: "Replacement #1",
      p_payment_date: "2026-12-06",
      p_payment_method: "bank_transfer",
      p_reference_no: payRef,
      p_idempotency_key: corr1Key,
    });
    expect(corr1Replay.error).toBeNull();
    expect((corr1Replay.data as { is_replay: boolean }).is_replay).toBe(true);

    // Multi-hop correction chain: correct rep1Id -> rep2Id
    const corr2 = await ownerClient.rpc("correct_paid_expense", {
      p_org_id: orgUsdId,
      p_expense_id: rep1Id,
      p_reason: "Second adjustment to final invoice",
      p_title: "Courier Express (Corr #2)",
      p_category_id: opsCatId,
      p_net_amount: 150,
      p_tax_amount: 15,
      p_expense_date: "2026-12-06",
      p_payee_name: "FastShip Logistics",
      p_description: "Replacement #2",
      p_payment_date: "2026-12-06",
      p_payment_method: "bank_transfer",
      p_reference_no: payRef,
      p_idempotency_key: randomUUID(),
    });
    expect(corr2.error).toBeNull();
    const rep2Id = (corr2.data as { replacement_expense_id: string }).replacement_expense_id;

    const { rows: chainRows } = await pgClient.query<{
      id: string;
      lifecycle_status: string;
      supersedes_expense_id: string | null;
      corrected_by_expense_id: string | null;
      total_amount: string;
    }>(
      `SELECT id, lifecycle_status, supersedes_expense_id, corrected_by_expense_id, total_amount::text
       FROM public.expenses WHERE id = ANY($1::uuid[]);`,
      [[exp1Id, rep1Id, rep2Id]]
    );
    const eOrig = chainRows.find((r) => r.id === exp1Id)!;
    const eRep1 = chainRows.find((r) => r.id === rep1Id)!;
    const eRep2 = chainRows.find((r) => r.id === rep2Id)!;
    expect(eOrig.lifecycle_status).toBe("corrected");
    expect(eOrig.corrected_by_expense_id).toBe(rep1Id);
    expect(eRep1.lifecycle_status).toBe("corrected");
    expect(eRep1.supersedes_expense_id).toBe(exp1Id);
    expect(eRep1.corrected_by_expense_id).toBe(rep2Id);
    expect(eRep2.lifecycle_status).toBe("active");
    expect(eRep2.supersedes_expense_id).toBe(rep1Id);
    expect(Number(eRep2.total_amount)).toBe(165);

    // Only rep2Id counts as active in DB totals (zero double counting)
    const { rows: activeSum } = await pgClient.query<{ sum_total: string }>(
      `SELECT COALESCE(SUM(total_amount), 0)::text AS sum_total
       FROM public.expenses WHERE organization_id = $1 AND id = ANY($2::uuid[]) AND lifecycle_status = 'active';`,
      [orgUsdId, [exp1Id, rep1Id, rep2Id]]
    );
    expect(Number(activeSum[0]!.sum_total)).toBe(165);
  });

  it("enforces active-only expense attachment uploads/deletes and durable upload intent + two-phase deletion lifecycle", async () => {
    const { data: cats } = await ownerClient
      .from("expense_categories")
      .select("id")
      .eq("organization_id", orgUsdId)
      .eq("status", "active")
      .limit(1);
    const catId = cats![0]!.id;

    const expRes = await ownerClient.rpc("create_expense", {
      p_org_id: orgUsdId,
      p_title: "Attachment Lifecycle Expense",
      p_category_id: catId,
      p_net_amount: 85,
      p_tax_amount: 0,
      p_expense_date: "2026-12-08",
      p_payee_name: "Paper Supply",
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: randomUUID(),
    });
    const expId = (expRes.data as { expense_id: string }).expense_id;

    const pdfBytes = Buffer.from("%PDF-1.4\n%T067 Attachment\n", "utf8");
    const path1 = `${orgUsdId}/${expId}/${randomUUID()}-keep.pdf`;
    const path2 = `${orgUsdId}/${expId}/${randomUUID()}-delete.pdf`;
    uploadedPaths.push(path1, path2);

    // 1. Direct Storage upload without intent fails closed
    const bypassUpload = await ownerClient.storage
      .from("expense-attachments")
      .upload(`${orgUsdId}/${expId}/${randomUUID()}-bypass.pdf`, pdfBytes, { contentType: "application/pdf" });
    expect(bypassUpload.error).not.toBeNull();

    // 2. Intent-backed upload + registration for path1 and path2
    async function uploadAndRegister(storagePath: string, fileName: string) {
      const intent = await ownerClient.rpc("create_expense_attachment_upload_intent", {
        p_org_id: orgUsdId,
        p_expense_id: expId,
        p_storage_path: storagePath,
        p_file_name: fileName,
        p_mime_type: "application/pdf",
        p_file_size: pdfBytes.length,
      });
      expect(intent.error).toBeNull();
      const intentId = (intent.data as { intent_id: string }).intent_id;

      const up = await ownerClient.storage
        .from("expense-attachments")
        .upload(storagePath, pdfBytes, { contentType: "application/pdf", upsert: false });
      expect(up.error).toBeNull();

      const reg = await ownerClient.rpc("register_expense_attachment_with_intent", {
        p_org_id: orgUsdId,
        p_intent_id: intentId,
        p_expense_id: expId,
        p_storage_path: storagePath,
        p_file_name: fileName,
        p_mime_type: "application/pdf",
        p_file_size: pdfBytes.length,
      });
      expect(reg.error).toBeNull();
      return (reg.data as { attachment_id: string }).attachment_id;
    }

    const att1Id = await uploadAndRegister(path1, "keep.pdf");
    const att2Id = await uploadAndRegister(path2, "delete.pdf");

    // 3. Direct Storage remove without begin_expense_attachment_delete leaves object intact
    const directDelBlocked = await ownerClient.storage.from("expense-attachments").remove([path2]);
    expect(directDelBlocked.data).toEqual([]);

    // 4. Proper 2-phase delete removes path2 from Storage & metadata cleanly
    const beg = await ownerClient.rpc("begin_expense_attachment_delete", {
      p_org_id: orgUsdId,
      p_attachment_id: att2Id,
    });
    expect(beg.error).toBeNull();
    const rm = await ownerClient.storage.from("expense-attachments").remove([path2]);
    expect(rm.error).toBeNull();
    expect(rm.data).toHaveLength(1);
    const fin = await ownerClient.rpc("finalize_expense_attachment_delete", {
      p_org_id: orgUsdId,
      p_attachment_id: att2Id,
    });
    expect(fin.error).toBeNull();

    // 5. Void parent expense -> path1 stays readable via signed URL, but new upload intent & deletion are blocked
    const voidRes = await ownerClient.rpc("void_expense", {
      p_org_id: orgUsdId,
      p_expense_id: expId,
      p_reason: "Void after keeping receipt",
      p_idempotency_key: randomUUID(),
    });
    expect(voidRes.error).toBeNull();

    const signedReadAfterVoid = await ownerClient.storage
      .from("expense-attachments")
      .createSignedUrl(path1, 60);
    expect(signedReadAfterVoid.error).toBeNull();

    const uploadBlockedAfterVoid = await ownerClient.rpc("create_expense_attachment_upload_intent", {
      p_org_id: orgUsdId,
      p_expense_id: expId,
      p_storage_path: `${orgUsdId}/${expId}/${randomUUID()}-aftervoid.pdf`,
      p_file_name: "aftervoid.pdf",
      p_mime_type: "application/pdf",
      p_file_size: pdfBytes.length,
    });
    expect(uploadBlockedAfterVoid.error?.code).toBe("P0083");

    const delBlockedAfterVoid = await ownerClient.rpc("begin_expense_attachment_delete", {
      p_org_id: orgUsdId,
      p_attachment_id: att1Id,
    });
    expect(delBlockedAfterVoid.error?.code).toBe("P0083");
  });

  it("reconciles get_invoices_expenses_summary period activity vs As-of-Today receivables, archived categories, and JPY/KWD decimals directly with PostgreSQL", async () => {
    // 1) USD summary reconciliation in dedicated window [today-10, today]
    const usdToday = getOrgLocalDateString("UTC");
    const periodFrom = shiftCalendarDate(usdToday, -10);
    const periodTo = usdToday;
    const inPeriodDay = shiftCalendarDate(usdToday, -3);
    const oldDay = shiftCalendarDate(usdToday, -35);

    const { rows: cleanUsdCat } = await pgClient.query<{ id: string }>(
      `INSERT INTO public.expense_categories (organization_id, name, is_system_default, status, created_by)
       VALUES ($1, $2, false, 'active', $3) RETURNING id;`,
      [orgUsdId, `Archived Reporting ${ts}`, ownerId]
    );
    const repArchCatId = cleanUsdCat[0]!.id;

    // Out-of-period overdue invoice ($300, unpaid -> NOT in period_invoices, YES in current_receivables!)
    const oldDraft = await ownerClient.rpc("create_invoice", {
      p_org_id: orgUsdId,
      p_customer_id: customerUsdId,
      p_issue_date: oldDay,
      p_due_date: shiftCalendarDate(usdToday, -2),
      p_items: [{ sort_order: 0, product_id: null, description: "Prior Period", quantity: 1, unit_price: 300, line_discount_amount: 0, is_taxable: false }],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: true,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: randomUUID(),
    });
    const oldInvId = (oldDraft.data as { invoice_id: string }).invoice_id;
    await ownerClient.rpc("issue_invoice", { p_org_id: orgUsdId, p_invoice_id: oldInvId, p_idempotency_key: randomUUID() });

    // In-period invoice ($400, $150 recorded payment, future due -> IN period_invoices & current open non-overdue)
    const curDraft = await ownerClient.rpc("create_invoice", {
      p_org_id: orgUsdId,
      p_customer_id: customerUsdId,
      p_issue_date: inPeriodDay,
      p_due_date: shiftCalendarDate(usdToday, 10),
      p_items: [{ sort_order: 0, product_id: null, description: "Current Period", quantity: 1, unit_price: 400, line_discount_amount: 0, is_taxable: false }],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: true,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: randomUUID(),
    });
    const curInvId = (curDraft.data as { invoice_id: string }).invoice_id;
    await ownerClient.rpc("issue_invoice", { p_org_id: orgUsdId, p_invoice_id: curInvId, p_idempotency_key: randomUUID() });
    await ownerClient.rpc("record_invoice_payment", {
      p_org_id: orgUsdId,
      p_invoice_id: curInvId,
      p_payment_method: "cash",
      p_amount: 150,
      p_payment_date: inPeriodDay,
      p_reference_no: null,
      p_notes: null,
      p_idempotency_key: randomUUID(),
    });

    // Active expense in repArchCatId ($90 unpaid), then archive repArchCatId -> category_status='archived' remains in breakdown
    await ownerClient.rpc("create_expense", {
      p_org_id: orgUsdId,
      p_title: "Historical Archived Cat Expense",
      p_category_id: repArchCatId,
      p_net_amount: 90,
      p_tax_amount: 0,
      p_expense_date: inPeriodDay,
      p_payee_name: "Archive Co",
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: randomUUID(),
    });
    await ownerClient.rpc("archive_expense_category", { p_org_id: orgUsdId, p_category_id: repArchCatId });

    const usdSumRes = await ownerClient.rpc("get_invoices_expenses_summary", {
      p_org_id: orgUsdId,
      p_from_date: periodFrom,
      p_to_date: periodTo,
    });
    expect(usdSumRes.error).toBeNull();
    const usdSummary = usdSumRes.data as SummaryRpcResult;
    expect(usdSummary.period_invoices.issued_count).toBe(1);
    expect(Number(usdSummary.period_invoices.issued_total)).toBe(400);
    expect(Number(usdSummary.period_invoices.collected_payments_total)).toBe(150);

    // Current receivables reflect BOTH in-period ($250 open) AND prior-period ($300 open overdue)
    const { rows: rawRec } = await pgClient.query<{ open_total: string; open_cnt: string }>(
      `SELECT COALESCE(SUM(outstanding_balance), 0)::text AS open_total, count(*)::text AS open_cnt
       FROM public.invoices WHERE organization_id = $1 AND status IN ('issued', 'partially_paid');`,
      [orgUsdId]
    );
    expect(Number(usdSummary.current_receivables.open_balance_total)).toBe(Number(rawRec[0]!.open_total));
    expect(usdSummary.current_receivables.open_invoice_count).toBe(Number(rawRec[0]!.open_cnt));
    expect(Number(usdSummary.current_receivables.overdue_balance_total)).toBeGreaterThanOrEqual(300);

    const archBreakdown = usdSummary.period_expenses.by_category.find((c) => c.category_id === repArchCatId);
    expect(archBreakdown).toBeDefined();
    expect(archBreakdown!.category_status).toBe("archived");
    expect(Number(archBreakdown!.total_amount)).toBe(90);

    // Invalid date range rejected with P0071
    const badRange = await ownerClient.rpc("get_invoices_expenses_summary", {
      p_org_id: orgUsdId,
      p_from_date: periodTo,
      p_to_date: periodFrom,
    });
    expect(badRange.error?.code).toBe("P0071");

    // 2) JPY (0 dp) & KWD (3 dp) exact currency precision summary check
    const tokyoToday = getOrgLocalDateString("Asia/Tokyo");
    const kuwaitToday = getOrgLocalDateString("Asia/Kuwait");

    await ownerClient.rpc("seed_default_expense_categories", { p_org_id: orgJpyId });
    await ownerClient.rpc("seed_default_expense_categories", { p_org_id: orgKwdId });

    const { data: jpyCats } = await ownerClient.from("expense_categories").select("id").eq("organization_id", orgJpyId).limit(1);
    const { data: kwdCats } = await ownerClient.from("expense_categories").select("id").eq("organization_id", orgKwdId).limit(1);

    await ownerClient.rpc("create_expense", {
      p_org_id: orgJpyId,
      p_title: "JPY Transit",
      p_category_id: jpyCats![0]!.id,
      p_net_amount: 1250,
      p_tax_amount: 125,
      p_expense_date: tokyoToday,
      p_payee_name: null,
      p_description: null,
      p_payment_status: "paid",
      p_payment_date: tokyoToday,
      p_payment_method: "cash",
      p_reference_no: null,
      p_idempotency_key: randomUUID(),
    });

    const jpyInvDraft = await ownerClient.rpc("create_invoice", {
      p_org_id: orgJpyId,
      p_customer_id: customerJpyId,
      p_issue_date: tokyoToday,
      p_due_date: tokyoToday,
      p_items: [{ sort_order: 0, product_id: null, description: "Tokyo Fee", quantity: 1, unit_price: 5000, line_discount_amount: 0, is_taxable: false }],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: true,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: randomUUID(),
    });
    await ownerClient.rpc("issue_invoice", { p_org_id: orgJpyId, p_invoice_id: (jpyInvDraft.data as { invoice_id: string }).invoice_id, p_idempotency_key: randomUUID() });

    await ownerClient.rpc("create_expense", {
      p_org_id: orgKwdId,
      p_title: "KWD Fuel",
      p_category_id: kwdCats![0]!.id,
      p_net_amount: 12.345,
      p_tax_amount: 0.655,
      p_expense_date: kuwaitToday,
      p_payee_name: null,
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: randomUUID(),
    });

    const kwdInvDraft = await ownerClient.rpc("create_invoice", {
      p_org_id: orgKwdId,
      p_customer_id: customerKwdId,
      p_issue_date: kuwaitToday,
      p_due_date: kuwaitToday,
      p_items: [{ sort_order: 0, product_id: null, description: "Kuwait Consulting", quantity: 1, unit_price: 25.125, line_discount_amount: 0, is_taxable: false }],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: true,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: randomUUID(),
    });
    await ownerClient.rpc("issue_invoice", { p_org_id: orgKwdId, p_invoice_id: (kwdInvDraft.data as { invoice_id: string }).invoice_id, p_idempotency_key: randomUUID() });

    const [jpySum, kwdSum] = await Promise.all([
      ownerClient.rpc("get_invoices_expenses_summary", { p_org_id: orgJpyId, p_from_date: tokyoToday, p_to_date: tokyoToday }),
      ownerClient.rpc("get_invoices_expenses_summary", { p_org_id: orgKwdId, p_from_date: kuwaitToday, p_to_date: kuwaitToday }),
    ]);
    expect(jpySum.error).toBeNull();
    expect(kwdSum.error).toBeNull();
    const jpyData = jpySum.data as SummaryRpcResult;
    const kwdData = kwdSum.data as SummaryRpcResult;
    expect(jpyData.currency).toBe("JPY");
    expect(Number(jpyData.period_invoices.issued_total)).toBe(5000);
    expect(Number(jpyData.period_expenses.active_total)).toBe(1375);
    expect(kwdData.currency).toBe("KWD");
    expect(Number(kwdData.period_invoices.issued_total)).toBe(25.125);
    expect(Number(kwdData.period_expenses.active_total)).toBe(13);
  });
});
