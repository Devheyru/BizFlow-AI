import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import pg from "pg";
import { purgeAbandonedExpenseUploads } from "../../../scripts/purge-abandoned-expense-uploads";

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || "http://127.0.0.1:54321";
const ANON_KEY =
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";
const SERVICE_ROLE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";
const DB_URL =
  process.env.DATABASE_URL ||
  process.env.SUPABASE_DB_URL ||
  "postgresql://postgres:postgres@127.0.0.1:54322/postgres";

describe("Phase 7 (US5) Live PostgreSQL Expenses, Categories, Corrections & Private Storage Integration", () => {
  const ts = Date.now();
  const password = "Password123!Phase7US5";

  let pgClient: pg.Client;
  const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const createdOrgIds: string[] = [];
  const createdUserIds: string[] = [];
  const uploadedPaths: string[] = [];

  let ownerAClient: SupabaseClient;
  let cashierAClient: SupabaseClient;
  let ownerBClient: SupabaseClient;

  let ownerAId: string;
  let cashierAId: string;
  let ownerBId: string;

  let orgAId: string;
  let orgBId: string;

  async function signInAs(email: string): Promise<SupabaseClient> {
    const client = createClient(SUPABASE_URL, ANON_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error || !data.session) {
      throw new Error(`Sign-in failed for ${email}: ${error?.message}`);
    }
    return client;
  }

  beforeAll(async () => {
    pgClient = new pg.Client({ connectionString: DB_URL });
    await pgClient.connect();

    const ownerAEmail = `p7_owner_a_${ts}@example.com`;
    const cashierAEmail = `p7_cashier_a_${ts}@example.com`;
    const ownerBEmail = `p7_owner_b_${ts}@example.com`;

    const [uA, uC, uB] = await Promise.all([
      adminClient.auth.admin.createUser({
        email: ownerAEmail,
        password,
        email_confirm: true,
        user_metadata: { first_name: "P7", last_name: "OwnerA" },
      }),
      adminClient.auth.admin.createUser({
        email: cashierAEmail,
        password,
        email_confirm: true,
        user_metadata: { first_name: "P7", last_name: "CashierA" },
      }),
      adminClient.auth.admin.createUser({
        email: ownerBEmail,
        password,
        email_confirm: true,
        user_metadata: { first_name: "P7", last_name: "OwnerB" },
      }),
    ]);

    ownerAId = uA.data.user!.id;
    cashierAId = uC.data.user!.id;
    ownerBId = uB.data.user!.id;
    createdUserIds.push(ownerAId, cashierAId, ownerBId);

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'P7', 'OwnerA'), ($2, 'P7', 'CashierA'), ($3, 'P7', 'OwnerB')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerAId, cashierAId, ownerBId]
    );

    const orgARes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Phase 7 Org A', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [`p7-org-a-${ts}`, ownerAId]
    );
    orgAId = orgARes.rows[0]!.id;

    const orgBRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Phase 7 Org B', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [`p7-org-b-${ts}`, ownerBId]
    );
    orgBId = orgBRes.rows[0]!.id;
    createdOrgIds.push(orgAId, orgBId);

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'),
              ($1, $3, 'cashier', 'active'),
              ($4, $5, 'owner', 'active');`,
      [orgAId, ownerAId, cashierAId, orgBId, ownerBId]
    );

    [ownerAClient, cashierAClient, ownerBClient] = await Promise.all([
      signInAs(ownerAEmail),
      signInAs(cashierAEmail),
      signInAs(ownerBEmail),
    ]);
  }, 60_000);

  afterAll(async () => {
    try {
      if (uploadedPaths.length > 0) {
        await adminClient.storage.from("expense-attachments").remove(uploadedPaths);
      }
      if (createdOrgIds.length > 0) {
        await pgClient.query(`DELETE FROM public.expense_attachment_upload_intents WHERE organization_id = ANY($1::uuid[]);`, [createdOrgIds]);
        await pgClient.query(`DELETE FROM public.expense_attachments WHERE organization_id = ANY($1::uuid[]);`, [createdOrgIds]);
        await pgClient.query(`DELETE FROM public.expenses WHERE organization_id = ANY($1::uuid[]);`, [createdOrgIds]);
        await pgClient.query(`DELETE FROM public.expense_categories WHERE organization_id = ANY($1::uuid[]);`, [createdOrgIds]);
        await pgClient.query(`DELETE FROM public.financial_sequences WHERE organization_id = ANY($1::uuid[]);`, [createdOrgIds]);
        await pgClient.query(`DELETE FROM public.organization_audit_events WHERE organization_id = ANY($1::uuid[]);`, [createdOrgIds]);
        await pgClient.query("BEGIN;");
        try {
          await pgClient.query(
            "ALTER TABLE public.organization_memberships DISABLE TRIGGER trg_check_owner_invariant;"
          );
          await pgClient.query(`DELETE FROM public.organizations WHERE id = ANY($1::uuid[]);`, [createdOrgIds]);
          await pgClient.query(
            "ALTER TABLE public.organization_memberships ENABLE TRIGGER trg_check_owner_invariant;"
          );
          await pgClient.query("COMMIT;");
        } catch (err) {
          await pgClient.query("ROLLBACK;").catch(() => null);
          throw err;
        }
      }
      for (const uid of createdUserIds) {
        await pgClient.query(`DELETE FROM public.profiles WHERE id = $1;`, [uid]);
        await adminClient.auth.admin.deleteUser(uid);
      }
    } finally {
      await pgClient.end();
    }
  });

  it("seeds default categories idempotently, supports CRUD/archival, and blocks duplicate active names", async () => {
    const seed1 = await ownerAClient.rpc("seed_default_expense_categories", { p_org_id: orgAId });
    expect(seed1.error).toBeNull();
    expect((seed1.data as { inserted_count: number }).inserted_count).toBe(8);

    // Second seed is an idempotent no-op
    const seed2 = await ownerAClient.rpc("seed_default_expense_categories", { p_org_id: orgAId });
    expect(seed2.error).toBeNull();
    expect((seed2.data as { inserted_count: number }).inserted_count).toBe(0);

    // Custom category CRUD + case-insensitive duplicate block
    const custom = await ownerAClient.rpc("create_expense_category", {
      p_org_id: orgAId,
      p_name: "Courier & Freight",
      p_description: "Parcel shipping",
    });
    expect(custom.error).toBeNull();
    const catId = (custom.data as { category_id: string }).category_id;

    const dup = await ownerAClient.rpc("create_expense_category", {
      p_org_id: orgAId,
      p_name: "  courier & freight  ",
      p_description: null,
    });
    expect(dup.error).not.toBeNull();
    expect(["23505", "P0079"]).toContain(dup.error?.code);

    // Archive is idempotent
    const arch1 = await ownerAClient.rpc("archive_expense_category", {
      p_org_id: orgAId,
      p_category_id: catId,
    });
    expect(arch1.error).toBeNull();
    expect((arch1.data as { status: string; is_noop: boolean }).is_noop).toBe(false);

    const arch2 = await ownerAClient.rpc("archive_expense_category", {
      p_org_id: orgAId,
      p_category_id: catId,
    });
    expect(arch2.error).toBeNull();
    expect((arch2.data as { status: string; is_noop: boolean }).is_noop).toBe(true);

    // Archived category cannot be assigned to new expenses (P0080)
    const expOnArchived = await ownerAClient.rpc("create_expense", {
      p_org_id: orgAId,
      p_title: "Bad archived category",
      p_category_id: catId,
      p_net_amount: 50,
      p_tax_amount: 5,
      p_expense_date: "2026-12-08",
      p_payee_name: null,
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: "70707070-7070-4070-8070-000000000001",
    });
    expect(expOnArchived.error).not.toBeNull();
    expect(expOnArchived.error?.code).toBe("P0080");
  });

  it("enforces unpaid edit, paid financial lock (P0084), unpaid void vs paid block (P0087), and atomic paid correction", async () => {
    const { data: catRows } = await ownerAClient
      .from("expense_categories")
      .select("id")
      .eq("organization_id", orgAId)
      .eq("status", "active")
      .limit(1);
    const activeCatId = catRows![0]!.id;

    // 1. Create unpaid expense with idempotency replay
    const createKey = "70707070-7070-4070-8070-000000000002";
    const exp1 = await ownerAClient.rpc("create_expense", {
      p_org_id: orgAId,
      p_title: "Warehouse Electricity",
      p_category_id: activeCatId,
      p_net_amount: 200,
      p_tax_amount: 20,
      p_expense_date: "2026-12-08",
      p_payee_name: "PowerGrid",
      p_description: "December meter",
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: createKey,
    });
    expect(exp1.error).toBeNull();
    const exp1Id = (exp1.data as { expense_id: string }).expense_id;
    expect(Number((exp1.data as { total_amount: string }).total_amount)).toBe(220);

    const exp1Replay = await ownerAClient.rpc("create_expense", {
      p_org_id: orgAId,
      p_title: "Warehouse Electricity",
      p_category_id: activeCatId,
      p_net_amount: 200,
      p_tax_amount: 20,
      p_expense_date: "2026-12-08",
      p_payee_name: "PowerGrid",
      p_description: "December meter",
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: createKey,
    });
    expect(exp1Replay.error).toBeNull();
    expect((exp1Replay.data as { is_replay: boolean }).is_replay).toBe(true);

    // 2. Edit unpaid succeeds for amounts & date
    const updUnpaid = await ownerAClient.rpc("update_expense", {
      p_org_id: orgAId,
      p_expense_id: exp1Id,
      p_title: "Warehouse Electricity Updated",
      p_category_id: activeCatId,
      p_net_amount: 250,
      p_tax_amount: 25,
      p_expense_date: "2026-12-07",
      p_payee_name: "PowerGrid Corp",
      p_description: "Adjusted meter reading",
    });
    expect(updUnpaid.error).toBeNull();
    expect(Number((updUnpaid.data as { total_amount: string }).total_amount)).toBe(275);

    // 3. Mark paid & verify idempotency + P0084 financial lock
    const payRes = await ownerAClient.rpc("mark_expense_paid", {
      p_org_id: orgAId,
      p_expense_id: exp1Id,
      p_payment_date: "2026-12-08",
      p_payment_method: "bank_transfer",
      p_reference_no: "WT-P7-001",
      p_idempotency_key: "70707070-7070-4070-8070-000000000003",
    });
    expect(payRes.error).toBeNull();

    // Paid expense metadata-only edit (same amounts & date) succeeds
    const updPaidMeta = await ownerAClient.rpc("update_expense", {
      p_org_id: orgAId,
      p_expense_id: exp1Id,
      p_title: "Warehouse Electricity Note Fixed",
      p_category_id: activeCatId,
      p_net_amount: 250,
      p_tax_amount: 25,
      p_expense_date: "2026-12-07",
      p_payee_name: "PowerGrid Corp",
      p_description: "Added invoice reference note",
    });
    expect(updPaidMeta.error).toBeNull();

    // Paid expense changing netAmount/taxAmount/expenseDate MUST fail with P0084
    const updPaidDateFail = await ownerAClient.rpc("update_expense", {
      p_org_id: orgAId,
      p_expense_id: exp1Id,
      p_title: "Warehouse Electricity Note Fixed",
      p_category_id: activeCatId,
      p_net_amount: 250,
      p_tax_amount: 25,
      p_expense_date: "2026-12-08", // changed expense_date!
      p_payee_name: "PowerGrid Corp",
      p_description: "Changed date",
    });
    expect(updPaidDateFail.error).not.toBeNull();
    expect(updPaidDateFail.error?.code).toBe("P0084");

    // 4. Paid expense direct void MUST fail with P0087
    const voidPaidFail = await ownerAClient.rpc("void_expense", {
      p_org_id: orgAId,
      p_expense_id: exp1Id,
      p_reason: "Trying to void paid expense directly",
      p_idempotency_key: "70707070-7070-4070-8070-000000000004",
    });
    expect(voidPaidFail.error).not.toBeNull();
    expect(voidPaidFail.error?.code).toBe("P0087");

    // 5. Correct paid expense atomically creates linked replacement & marks original 'corrected'
    const correctRes = await ownerAClient.rpc("correct_paid_expense", {
      p_org_id: orgAId,
      p_expense_id: exp1Id,
      p_reason: "Incorrect tax calculation on utility statement",
      p_title: "Warehouse Electricity (Corrected)",
      p_category_id: activeCatId,
      p_net_amount: 260,
      p_tax_amount: 26,
      p_expense_date: "2026-12-08",
      p_payee_name: "PowerGrid Corp",
      p_description: "Corrected statement",
      p_payment_date: "2026-12-08",
      p_payment_method: "bank_transfer",
      p_reference_no: "WT-P7-001",
      p_idempotency_key: "70707070-7070-4070-8070-000000000005",
    });
    expect(correctRes.error).toBeNull();
    const repId = (correctRes.data as { replacement_expense_id: string }).replacement_expense_id;

    const { rows: linkedRows } = await pgClient.query<{
      id: string;
      lifecycle_status: string;
      supersedes_expense_id: string | null;
      corrected_by_expense_id: string | null;
      total_amount: string;
    }>(
      `SELECT id, lifecycle_status, supersedes_expense_id, corrected_by_expense_id, total_amount
       FROM public.expenses WHERE id = ANY($1::uuid[]);`,
      [[exp1Id, repId]]
    );
    const origRow = linkedRows.find((r) => r.id === exp1Id)!;
    const repRow = linkedRows.find((r) => r.id === repId)!;
    expect(origRow.lifecycle_status).toBe("corrected");
    expect(origRow.corrected_by_expense_id).toBe(repId);
    expect(repRow.lifecycle_status).toBe("active");
    expect(repRow.supersedes_expense_id).toBe(exp1Id);
    expect(Number(repRow.total_amount)).toBe(286);

    // 6. Unpaid voiding works cleanly
    const expUnpaid = await ownerAClient.rpc("create_expense", {
      p_org_id: orgAId,
      p_title: "Duplicate Entry",
      p_category_id: activeCatId,
      p_net_amount: 50,
      p_tax_amount: 0,
      p_expense_date: "2026-12-08",
      p_payee_name: null,
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: "70707070-7070-4070-8070-000000000006",
    });
    const expUnpaidId = (expUnpaid.data as { expense_id: string }).expense_id;

    const voidOk = await ownerAClient.rpc("void_expense", {
      p_org_id: orgAId,
      p_expense_id: expUnpaidId,
      p_reason: "Entered twice in error",
      p_idempotency_key: "70707070-7070-4070-8070-000000000007",
    });
    expect(voidOk.error).toBeNull();
    expect((voidOk.data as { lifecycle_status: string }).lifecycle_status).toBe("voided");

    // 7. Zero POS / Inventory / Cost mutations caused by expenses
    const { rows: salesCount } = await pgClient.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM public.sales WHERE organization_id = $1;`,
      [orgAId]
    );
    const { rows: moveCount } = await pgClient.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM public.stock_movements WHERE organization_id = $1;`,
      [orgAId]
    );
    expect(Number(salesCount[0]!.cnt)).toBe(0);
    expect(Number(moveCount[0]!.cnt)).toBe(0);
  });

  it("enforces private expense-attachments bucket, signed URL download, voided lock, RBAC, and cross-tenant isolation", async () => {
    // Verify bucket is private
    const { data: bucket } = await adminClient.storage.getBucket("expense-attachments");
    expect(bucket).not.toBeNull();
    expect(bucket!.public).toBe(false);

    const { data: catRows } = await ownerAClient
      .from("expense_categories")
      .select("id")
      .eq("organization_id", orgAId)
      .eq("status", "active")
      .limit(1);
    const catId = catRows![0]!.id;

    const expRes = await ownerAClient.rpc("create_expense", {
      p_org_id: orgAId,
      p_title: "Receipt Storage Test",
      p_category_id: catId,
      p_net_amount: 80,
      p_tax_amount: 0,
      p_expense_date: "2026-12-08",
      p_payee_name: "Stationers",
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: "70707070-7070-4070-8070-000000000008",
    });
    const expId = (expRes.data as { expense_id: string }).expense_id;

    const storagePath = `${orgAId}/${expId}/80808080-8080-4080-8080-000000000001-receipt.pdf`;
    uploadedPaths.push(storagePath);

    const pdfBytes = Buffer.from("%PDF-1.4\n%Test receipt\n", "utf8");
    const intentRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
      p_org_id: orgAId,
      p_expense_id: expId,
      p_storage_path: storagePath,
      p_file_name: "receipt.pdf",
      p_mime_type: "application/pdf",
      p_file_size: pdfBytes.length,
    });
    expect(intentRes.error).toBeNull();
    const intentId = (intentRes.data as { intent_id: string }).intent_id;

    const upRes = await ownerAClient.storage
      .from("expense-attachments")
      .upload(storagePath, pdfBytes, { contentType: "application/pdf", upsert: false });
    expect(upRes.error).toBeNull();

    const regRes = await ownerAClient.rpc("register_expense_attachment_with_intent", {
      p_org_id: orgAId,
      p_intent_id: intentId,
      p_expense_id: expId,
      p_storage_path: storagePath,
      p_file_name: "receipt.pdf",
      p_mime_type: "application/pdf",
      p_file_size: pdfBytes.length,
    });
    expect(regRes.error).toBeNull();
    const attId = (regRes.data as { attachment_id: string }).attachment_id;

    // Signed URL works for Org A owner
    const signed = await ownerAClient.storage
      .from("expense-attachments")
      .createSignedUrl(storagePath, 60);
    expect(signed.error).toBeNull();
    expect(signed.data?.signedUrl).toContain("token=");

    // Cashier in Org A and Owner B in Org B are BOTH blocked from reading / downloading / signing / mutating
    const { data: cashierExp } = await cashierAClient
      .from("expenses")
      .select("id")
      .eq("id", expId);
    expect(cashierExp).toEqual([]);

    const { data: orgBExp } = await ownerBClient
      .from("expenses")
      .select("id")
      .eq("id", expId);
    expect(orgBExp).toEqual([]);

    const cashierSign = await cashierAClient.storage
      .from("expense-attachments")
      .createSignedUrl(storagePath, 60);
    expect(cashierSign.error).not.toBeNull();

    const orgBUp = await ownerBClient.storage
      .from("expense-attachments")
      .upload(`${orgAId}/${expId}/80808080-8080-4080-8080-000000000099-evil.pdf`, pdfBytes, {
        contentType: "application/pdf",
      });
    expect(orgBUp.error).not.toBeNull();

    // Void expense -> existing attachment remains readable via SELECT, but upload & delete MUST fail!
    const voidRes = await ownerAClient.rpc("void_expense", {
      p_org_id: orgAId,
      p_expense_id: expId,
      p_reason: "Void after receipt attach",
      p_idempotency_key: "70707070-7070-4070-8070-000000000009",
    });
    expect(voidRes.error).toBeNull();

    const signedAfterVoid = await ownerAClient.storage
      .from("expense-attachments")
      .createSignedUrl(storagePath, 60);
    expect(signedAfterVoid.error).toBeNull();

    const delAfterVoid = await ownerAClient.rpc("delete_expense_attachment", {
      p_org_id: orgAId,
      p_attachment_id: attId,
    });
    expect(delAfterVoid.error).not.toBeNull();
    expect(delAfterVoid.error?.code).toBe("42501");
  });

  it("enforces two-phase deletion invariants, upload compensation after concurrent void, and void/correction concurrency without Storage orphans", async () => {
    const { data: catRows } = await ownerAClient
      .from("expense_categories")
      .select("id")
      .eq("organization_id", orgAId)
      .eq("status", "active")
      .limit(1);
    const catId = catRows![0]!.id;
    const pdfBytes = Buffer.from("%PDF-1.4\n%Remediation P7\n", "utf8");

    async function createActiveExpense(suffix: string, paid = false): Promise<string> {
      const res = await ownerAClient.rpc("create_expense", {
        p_org_id: orgAId,
        p_title: `Lifecycle Attachment Test ${suffix}`,
        p_category_id: catId,
        p_net_amount: 45,
        p_tax_amount: 5,
        p_expense_date: "2026-12-08",
        p_payee_name: "Test Vendor",
        p_description: null,
        p_payment_status: paid ? "paid" : "unpaid",
        p_payment_date: paid ? "2026-12-08" : null,
        p_payment_method: paid ? "cash" : null,
        p_reference_no: null,
        p_idempotency_key: `70707070-7070-4070-8070-${suffix.padStart(12, "0")}`,
      });
      expect(res.error).toBeNull();
      return (res.data as { expense_id: string }).expense_id;
    }

    async function uploadAndRegister(expId: string, tag: string): Promise<{ attId: string; intentId: string; path: string }> {
      const path = `${orgAId}/${expId}/90909090-9090-4090-8090-${tag.padStart(12, "0")}-doc.pdf`;
      uploadedPaths.push(path);
      const intentRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_expense_id: expId,
        p_storage_path: path,
        p_file_name: `doc-${tag}.pdf`,
        p_mime_type: "application/pdf",
        p_file_size: pdfBytes.length,
      });
      expect(intentRes.error).toBeNull();
      const intentId = (intentRes.data as { intent_id: string }).intent_id;

      const up = await ownerAClient.storage
        .from("expense-attachments")
        .upload(path, pdfBytes, { contentType: "application/pdf", upsert: false });
      expect(up.error).toBeNull();
      const reg = await ownerAClient.rpc("register_expense_attachment_with_intent", {
        p_org_id: orgAId,
        p_intent_id: intentId,
        p_expense_id: expId,
        p_storage_path: path,
        p_file_name: `doc-${tag}.pdf`,
        p_mime_type: "application/pdf",
        p_file_size: pdfBytes.length,
      });
      expect(reg.error).toBeNull();
      return {
        attId: (reg.data as { attachment_id: string }).attachment_id,
        intentId,
        path,
      };
    }

    // 1. Unregistered upload compensation authorizes cleanup via intent state machine even after parent concurrently becomes voided
    {
      const expId = await createActiveExpense("101");
      const orphanPath = `${orgAId}/${expId}/90909090-9090-4090-8090-000000000101-orphan.pdf`;
      uploadedPaths.push(orphanPath);

      const intentRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_expense_id: expId,
        p_storage_path: orphanPath,
        p_file_name: "orphan.pdf",
        p_mime_type: "application/pdf",
        p_file_size: pdfBytes.length,
      });
      expect(intentRes.error).toBeNull();
      const orphanIntentId = (intentRes.data as { intent_id: string }).intent_id;

      const up = await ownerAClient.storage
        .from("expense-attachments")
        .upload(orphanPath, pdfBytes, { contentType: "application/pdf" });
      expect(up.error).toBeNull();

      const voidFirst = await ownerAClient.rpc("void_expense", {
        p_org_id: orgAId,
        p_expense_id: expId,
        p_reason: "Voided concurrently during upload",
        p_idempotency_key: "70707070-7070-4070-8070-000000000102",
      });
      expect(voidFirst.error).toBeNull();

      const regFail = await ownerAClient.rpc("register_expense_attachment_with_intent", {
        p_org_id: orgAId,
        p_intent_id: orphanIntentId,
        p_expense_id: expId,
        p_storage_path: orphanPath,
        p_file_name: "orphan.pdf",
        p_mime_type: "application/pdf",
        p_file_size: pdfBytes.length,
      });
      expect(regFail.error?.code).toBe("P0083");

      // Storage DELETE blocked BEFORE intent is cleanup_authorized
      const premDelete = await ownerAClient.storage.from("expense-attachments").remove([orphanPath]);
      expect(premDelete.error).toBeNull();
      expect(premDelete.data).toEqual([]);

      // Authorize cleanup via intent resolver -> Storage DELETE succeeds -> complete cleanup
      const authCleanup = await ownerAClient.rpc("resolve_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_intent_id: orphanIntentId,
        p_resolution_mode: "authorize_cleanup_uploaded",
      });
      expect(authCleanup.error).toBeNull();
      expect((authCleanup.data as { cleanup_authorized: boolean }).cleanup_authorized).toBe(true);

      const compRm = await ownerAClient.storage.from("expense-attachments").remove([orphanPath]);
      expect(compRm.error).toBeNull();
      expect(compRm.data?.length).toBe(1);

      const compDone = await ownerAClient.rpc("complete_expense_attachment_upload_cleanup", {
        p_org_id: orgAId,
        p_intent_id: orphanIntentId,
      });
      expect(compDone.error).toBeNull();
    }

    // 2. Two-phase delete invariants + abort/recovery + DB retry
    {
      const expId = await createActiveExpense("201");
      const { attId, path } = await uploadAndRegister(expId, "201");

      const beg = await ownerAClient.rpc("begin_expense_attachment_delete", {
        p_org_id: orgAId,
        p_attachment_id: attId,
      });
      expect(beg.error).toBeNull();

      // DB MUST refuse to finalize while Storage object still exists!
      const finEarly = await ownerAClient.rpc("finalize_expense_attachment_delete", {
        p_org_id: orgAId,
        p_attachment_id: attId,
      });
      expect(finEarly.error?.code).toBe("P0085");

      // Abort resets deletion_requested_at = NULL while Storage object exists -> still downloadable
      const abr = await ownerAClient.rpc("abort_expense_attachment_delete", {
        p_org_id: orgAId,
        p_attachment_id: attId,
      });
      expect(abr.error).toBeNull();

      const { rows: afterAbort } = await pgClient.query<{ deletion_requested_at: string | null }>(
        `SELECT deletion_requested_at FROM public.expense_attachments WHERE id = $1;`,
        [attId]
      );
      expect(afterAbort[0]!.deletion_requested_at).toBeNull();

      const signed = await ownerAClient.storage.from("expense-attachments").createSignedUrl(path, 60);
      expect(signed.error).toBeNull();

      // Now execute real 2-phase delete: begin -> storage.remove -> finalize
      const beg2 = await ownerAClient.rpc("begin_expense_attachment_delete", {
        p_org_id: orgAId,
        p_attachment_id: attId,
      });
      expect(beg2.error).toBeNull();

      const rmOk = await ownerAClient.storage.from("expense-attachments").remove([path]);
      expect(rmOk.error).toBeNull();
      expect(rmOk.data?.length).toBe(1);

      // Abort MUST fail once Storage object is removed (cannot clear deletion_requested_at falsely)
      const abortTooLate = await ownerAClient.rpc("abort_expense_attachment_delete", {
        p_org_id: orgAId,
        p_attachment_id: attId,
      });
      expect(abortTooLate.error?.code).toBe("P0085");

      // Idempotent begin retry + finalize succeeds and deletes metadata + logs audit
      const begRetry = await ownerAClient.rpc("begin_expense_attachment_delete", {
        p_org_id: orgAId,
        p_attachment_id: attId,
      });
      expect(begRetry.error).toBeNull();

      const finOk = await ownerAClient.rpc("finalize_expense_attachment_delete", {
        p_org_id: orgAId,
        p_attachment_id: attId,
      });
      expect(finOk.error).toBeNull();

      const { rows: dbRows } = await pgClient.query<{ id: string }>(
        `SELECT id FROM public.expense_attachments WHERE id = $1;`,
        [attId]
      );
      expect(dbRows).toHaveLength(0);
    }

    // 3. Concurrent void BEFORE storage.remove -> Storage RLS blocks delete, abort restores read-only attachment, ZERO orphans
    {
      const expId = await createActiveExpense("301");
      const { attId, path } = await uploadAndRegister(expId, "301");

      const beg = await ownerAClient.rpc("begin_expense_attachment_delete", {
        p_org_id: orgAId,
        p_attachment_id: attId,
      });
      expect(beg.error).toBeNull();

      // Parent concurrently transitions to voided
      const voidRes = await ownerAClient.rpc("void_expense", {
        p_org_id: orgAId,
        p_expense_id: expId,
        p_reason: "Concurrent void before storage remove",
        p_idempotency_key: "70707070-7070-4070-8070-000000000302",
      });
      expect(voidRes.error).toBeNull();

      // Storage RLS refuses deleting registered attachment on voided expense -> 0 deleted
      const rmBlocked = await ownerAClient.storage.from("expense-attachments").remove([path]);
      expect(rmBlocked.error).toBeNull();
      expect(rmBlocked.data).toEqual([]);

      // Finalize detects object still exists on voided parent -> raises P0083 EXPENSE_VOIDED
      const finBlocked = await ownerAClient.rpc("finalize_expense_attachment_delete", {
        p_org_id: orgAId,
        p_attachment_id: attId,
      });
      expect(finBlocked.error?.code).toBe("P0083");

      // Abort cleanly resets deletion_requested_at = NULL -> intact read-only attachment preserved!
      const abortRestored = await ownerAClient.rpc("abort_expense_attachment_delete", {
        p_org_id: orgAId,
        p_attachment_id: attId,
      });
      expect(abortRestored.error).toBeNull();

      const { rows: attCheck } = await pgClient.query<{ deletion_requested_at: string | null }>(
        `SELECT deletion_requested_at FROM public.expense_attachments WHERE id = $1;`,
        [attId]
      );
      expect(attCheck).toHaveLength(1);
      expect(attCheck[0]!.deletion_requested_at).toBeNull();

      const signed = await ownerAClient.storage.from("expense-attachments").createSignedUrl(path, 60);
      expect(signed.error).toBeNull();
    }

    // 4. Concurrent paid correction BEFORE storage.remove -> preserves original corrected attachment read-only, ZERO orphans
    {
      const paidExpId = await createActiveExpense("401", true);
      const { attId, path } = await uploadAndRegister(paidExpId, "401");

      const beg = await ownerAClient.rpc("begin_expense_attachment_delete", {
        p_org_id: orgAId,
        p_attachment_id: attId,
      });
      expect(beg.error).toBeNull();

      const corrRes = await ownerAClient.rpc("correct_paid_expense", {
        p_org_id: orgAId,
        p_expense_id: paidExpId,
        p_reason: "Concurrent paid correction before storage remove",
        p_title: "Replacement Paid Expense",
        p_category_id: catId,
        p_net_amount: 55,
        p_tax_amount: 5,
        p_expense_date: "2026-12-08",
        p_payee_name: "Test Vendor",
        p_description: null,
        p_payment_date: "2026-12-08",
        p_payment_method: "cash",
        p_reference_no: null,
        p_idempotency_key: "70707070-7070-4070-8070-000000000402",
      });
      expect(corrRes.error).toBeNull();

      const rmBlocked = await ownerAClient.storage.from("expense-attachments").remove([path]);
      expect(rmBlocked.error).toBeNull();
      expect(rmBlocked.data).toEqual([]);

      const finBlocked = await ownerAClient.rpc("finalize_expense_attachment_delete", {
        p_org_id: orgAId,
        p_attachment_id: attId,
      });
      expect(finBlocked.error?.code).toBe("P0088");

      const abortRestored = await ownerAClient.rpc("abort_expense_attachment_delete", {
        p_org_id: orgAId,
        p_attachment_id: attId,
      });
      expect(abortRestored.error).toBeNull();

      const signed = await ownerAClient.storage.from("expense-attachments").createSignedUrl(path, 60);
      expect(signed.error).toBeNull();
    }

    // 5. Concurrent void AFTER storage.remove already removed file -> finalize cleans up dangling metadata
    {
      const expId = await createActiveExpense("501");
      const { attId, path } = await uploadAndRegister(expId, "501");

      const beg = await ownerAClient.rpc("begin_expense_attachment_delete", {
        p_org_id: orgAId,
        p_attachment_id: attId,
      });
      expect(beg.error).toBeNull();

      // Storage deleted legally while parent was still active
      const rmOk = await ownerAClient.storage.from("expense-attachments").remove([path]);
      expect(rmOk.error).toBeNull();
      expect(rmOk.data?.length).toBe(1);

      // Parent concurrently voided before finalize
      const voidRes = await ownerAClient.rpc("void_expense", {
        p_org_id: orgAId,
        p_expense_id: expId,
        p_reason: "Voided right after storage remove",
        p_idempotency_key: "70707070-7070-4070-8070-000000000502",
      });
      expect(voidRes.error).toBeNull();

      // Finalize sees deletion_requested_at IS NOT NULL and storage object is gone -> removes dangling metadata
      const finOk = await ownerAClient.rpc("finalize_expense_attachment_delete", {
        p_org_id: orgAId,
        p_attachment_id: attId,
      });
      expect(finOk.error).toBeNull();

      const { rows: dbRows } = await pgClient.query<{ id: string }>(
        `SELECT id FROM public.expense_attachments WHERE id = $1;`,
        [attId]
      );
      expect(dbRows).toHaveLength(0);
    }
  });

  it("closes all two-phase bypasses: blocks direct Storage delete without deletion_requested_at, revokes legacy RPC, enforces expenses:create compensation & resolver privacy (F006-P7-02)", async () => {
    const { data: catRows } = await ownerAClient
      .from("expense_categories")
      .select("id")
      .eq("organization_id", orgAId)
      .eq("status", "active")
      .limit(1);
    const catId = catRows![0]!.id;
    const pdfBytes = Buffer.from("%PDF-1.4\n%Bypass Closure P7-02\n", "utf8");

    const expRes = await ownerAClient.rpc("create_expense", {
      p_org_id: orgAId,
      p_title: "Security Hardening Check",
      p_category_id: catId,
      p_net_amount: 60,
      p_tax_amount: 6,
      p_expense_date: "2026-12-08",
      p_payee_name: "Security Vendor",
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: "70707070-7070-4070-8070-000000000601",
    });
    expect(expRes.error).toBeNull();
    const expId = (expRes.data as { expense_id: string }).expense_id;

    const regPath = `${orgAId}/${expId}/90909090-9090-4090-8090-000000000601-guarded.pdf`;
    uploadedPaths.push(regPath);
    const intentRegRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
      p_org_id: orgAId,
      p_expense_id: expId,
      p_storage_path: regPath,
      p_file_name: "guarded.pdf",
      p_mime_type: "application/pdf",
      p_file_size: pdfBytes.length,
    });
    expect(intentRegRes.error).toBeNull();
    const regIntentId = (intentRegRes.data as { intent_id: string }).intent_id;

    const up = await ownerAClient.storage
      .from("expense-attachments")
      .upload(regPath, pdfBytes, { contentType: "application/pdf" });
    expect(up.error).toBeNull();

    const reg = await ownerAClient.rpc("register_expense_attachment_with_intent", {
      p_org_id: orgAId,
      p_intent_id: regIntentId,
      p_expense_id: expId,
      p_storage_path: regPath,
      p_file_name: "guarded.pdf",
      p_mime_type: "application/pdf",
      p_file_size: pdfBytes.length,
    });
    expect(reg.error).toBeNull();
    const attId = (reg.data as { attachment_id: string }).attachment_id;

    // 1. Direct Storage DELETE against registered active attachment WITHOUT deletion_requested_at is DENIED
    const directStorageDelete = await ownerAClient.storage
      .from("expense-attachments")
      .remove([regPath]);
    expect(directStorageDelete.error).toBeNull();
    expect(directStorageDelete.data).toEqual([]);

    const { rows: objStillThere } = await pgClient.query<{ id: string }>(
      `SELECT id FROM storage.objects WHERE bucket_id = 'expense-attachments' AND name = $1;`,
      [regPath]
    );
    expect(objStillThere).toHaveLength(1);

    // 2. ALL legacy bypass RPCs & direct table DML are revoked from authenticated & service_role
    const { rows: privRows } = await pgClient.query<{ proname: string; auth_exec: boolean; svc_exec: boolean }>(
      `SELECT p.proname,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc_exec
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN ('delete_expense_attachment', 'register_expense_attachment', 'resolve_expense_attachment_upload');`
    );
    expect(privRows).toHaveLength(3);
    for (const row of privRows) {
      expect(row.auth_exec).toBe(false);
      expect(row.svc_exec).toBe(false);
    }

    const legacyDelCall = await ownerAClient.rpc("delete_expense_attachment", {
      p_org_id: orgAId,
      p_attachment_id: attId,
    });
    expect(legacyDelCall.error?.code).toBe("42501");

    const legacyRegCall = await ownerAClient.rpc("register_expense_attachment", {
      p_org_id: orgAId,
      p_expense_id: expId,
      p_storage_path: regPath,
      p_file_name: "guarded.pdf",
      p_mime_type: "application/pdf",
      p_file_size: pdfBytes.length,
    });
    expect(legacyRegCall.error?.code).toBe("42501");

    const legacyResCall = await ownerAClient.rpc("resolve_expense_attachment_upload", {
      p_org_id: orgAId,
      p_expense_id: expId,
      p_storage_path: regPath,
    });
    expect(legacyResCall.error?.code).toBe("42501");

    // 3. Committed registration resolves as registered: true for uploader and rejects non-uploader/Cashier & cross-tenant
    const resolveOk = await ownerAClient.rpc("resolve_expense_attachment_upload_intent", {
      p_org_id: orgAId,
      p_intent_id: regIntentId,
      p_resolution_mode: "authorize_cleanup_uploaded",
    });
    expect(resolveOk.error).toBeNull();
    expect((resolveOk.data as { registered: boolean; attachment_id: string }).registered).toBe(true);
    expect((resolveOk.data as { attachment_id: string }).attachment_id).toBe(attId);

    const cashierResolve = await cashierAClient.rpc("resolve_expense_attachment_upload_intent", {
      p_org_id: orgAId,
      p_intent_id: regIntentId,
      p_resolution_mode: "inspect",
    });
    expect(cashierResolve.error?.code).toBe("42501");

    const orgBResolve = await ownerBClient.rpc("resolve_expense_attachment_upload_intent", {
      p_org_id: orgAId,
      p_intent_id: regIntentId,
      p_resolution_mode: "inspect",
    });
    expect(orgBResolve.error?.code).toBe("P0002");

    // 4. Direct upload WITHOUT intent is denied, and unregistered upload without cleanup_authorized cannot be deleted
    const noIntentPath = `${orgAId}/${expId}/90909090-9090-4090-8090-000000000600-nointent.pdf`;
    const deniedDirectUp = await ownerAClient.storage
      .from("expense-attachments")
      .upload(noIntentPath, pdfBytes, { contentType: "application/pdf" });
    expect(deniedDirectUp.error).not.toBeNull();

    const unregPath = `${orgAId}/${expId}/90909090-9090-4090-8090-000000000602-unreg.pdf`;
    const cashierObjPath = `${orgAId}/${expId}/90909090-9090-4090-8090-000000000604-cashier-uploaded.pdf`;
    uploadedPaths.push(unregPath, cashierObjPath);

    const unregIntentRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
      p_org_id: orgAId,
      p_expense_id: expId,
      p_storage_path: unregPath,
      p_file_name: "unreg.pdf",
      p_mime_type: "application/pdf",
      p_file_size: pdfBytes.length,
    });
    expect(unregIntentRes.error).toBeNull();
    const upUnreg = await ownerAClient.storage
      .from("expense-attachments")
      .upload(unregPath, pdfBytes, { contentType: "application/pdf" });
    expect(upUnreg.error).toBeNull();

    const cashierSetupIntentRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
      p_org_id: orgAId,
      p_expense_id: expId,
      p_storage_path: cashierObjPath,
      p_file_name: "cashier-uploaded.pdf",
      p_mime_type: "application/pdf",
      p_file_size: pdfBytes.length,
    });
    expect(cashierSetupIntentRes.error).toBeNull();
    const cashierSetupIntentId = (cashierSetupIntentRes.data as { intent_id: string }).intent_id;
    const upCashierObj = await ownerAClient.storage
      .from("expense-attachments")
      .upload(cashierObjPath, pdfBytes, { contentType: "application/pdf" });
    expect(upCashierObj.error).toBeNull();

    const ownerDeleteWithoutIntent = await ownerAClient.storage
      .from("expense-attachments")
      .remove([unregPath]);
    expect(ownerDeleteWithoutIntent.data).toEqual([]);

    const crossOrgDelete = await ownerBClient.storage
      .from("expense-attachments")
      .remove([unregPath]);
    expect(crossOrgDelete.data).toEqual([]);

    // 5. Rolled-back PostgreSQL RLS test for an expenses:create-only caller (no expenses:update, no expenses:read)
    await pgClient.query("BEGIN;");
    try {
      await pgClient.query(
        `DELETE FROM public.expense_attachment_upload_intents WHERE id = $1::uuid;`,
        [cashierSetupIntentId]
      );
      await pgClient.query(
        `INSERT INTO public.role_permissions (role, permission_id)
         VALUES ('cashier', 'expenses:create')
         ON CONFLICT (role, permission_id) DO NOTHING;`
      );
      await pgClient.query(`SET LOCAL ROLE authenticated;`);
      await pgClient.query(
        `SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true);`,
        [cashierAId]
      );

      // Direct table SELECT/DML on expense_attachment_upload_intents is completely denied (42501)
      await pgClient.query(`SAVEPOINT sp_intent_select;`);
      let intentSelectCode: string | null = null;
      try {
        await pgClient.query(
          `SELECT id FROM public.expense_attachment_upload_intents WHERE expense_id = $1::uuid;`,
          [expId]
        );
      } catch (err: unknown) {
        intentSelectCode = (err as { code?: string }).code ?? null;
      } finally {
        await pgClient.query(`ROLLBACK TO SAVEPOINT sp_intent_select;`);
      }
      expect(intentSelectCode).toBe("42501");

      await pgClient.query(`SAVEPOINT sp_intent_dml;`);
      let intentDmlCode: string | null = null;
      try {
        await pgClient.query(
          `INSERT INTO public.expense_attachment_upload_intents
             (organization_id, expense_id, uploaded_by, storage_path, file_name, mime_type, file_size)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, 'evil.pdf', 'application/pdf', 10);`,
          [orgAId, expId, cashierAId, `${orgAId}/${expId}/evil.pdf`]
        );
      } catch (err: unknown) {
        intentDmlCode = (err as { code?: string }).code ?? null;
      } finally {
        await pgClient.query(`ROLLBACK TO SAVEPOINT sp_intent_dml;`);
      }
      expect(intentDmlCode).toBe("42501");

      // Cannot delete un-authorized unregistered path
      const { rows: blockedWithoutAuth } = await pgClient.query<{ allowed: boolean }>(
        `SELECT public.can_delete_expense_storage_object($1) AS allowed;`,
        [unregPath]
      );
      expect(blockedWithoutAuth[0]!.allowed).toBe(false);

      // Intent with NO Storage object goes straight to cleaned_up (cleanup_authorized=false)
      const createPath = `${orgAId}/${expId}/90909090-9090-4090-8090-000000000603-cashier-noobj.pdf`;
      const { rows: cIntentNoObj } = await pgClient.query<{ res: { intent_id: string } }>(
        `SELECT public.create_expense_attachment_upload_intent($1::uuid, $2::uuid, $3::text, 'cashier.pdf', 'application/pdf', 24) AS res;`,
        [orgAId, expId, createPath]
      );
      const { rows: resNoObj } = await pgClient.query<{ res: { status: string; cleanup_authorized: boolean } }>(
        `SELECT public.resolve_expense_attachment_upload_intent($1::uuid, $2::uuid, 'authorize_cleanup_uploaded') AS res;`,
        [orgAId, cIntentNoObj[0]!.res.intent_id]
      );
      expect(resNoObj[0]!.res.status).toBe("cleaned_up");
      expect(resNoObj[0]!.res.cleanup_authorized).toBe(false);

      // Intent WITH a Storage object stays blocked while pending_upload, then unlocks ONLY when cleanup_authorized
      const { rows: cIntentWithObj } = await pgClient.query<{ res: { intent_id: string } }>(
        `SELECT public.create_expense_attachment_upload_intent($1::uuid, $2::uuid, $3::text, 'cashier.pdf', 'application/pdf', 24) AS res;`,
        [orgAId, expId, cashierObjPath]
      );
      const cashierIntentId = cIntentWithObj[0]!.res.intent_id;

      const { rows: blockedPending } = await pgClient.query<{ allowed: boolean }>(
        `SELECT public.can_delete_expense_storage_object($1) AS allowed;`,
        [cashierObjPath]
      );
      expect(blockedPending[0]!.allowed).toBe(false);

      const { rows: resWithObj } = await pgClient.query<{ res: { status: string; cleanup_authorized: boolean } }>(
        `SELECT public.resolve_expense_attachment_upload_intent($1::uuid, $2::uuid, 'authorize_cleanup_uploaded') AS res;`,
        [orgAId, cashierIntentId]
      );
      expect(resWithObj[0]!.res.status).toBe("cleanup_authorized");
      expect(resWithObj[0]!.res.cleanup_authorized).toBe(true);

      const { rows: canCleanAuth } = await pgClient.query<{ allowed: boolean }>(
        `SELECT public.can_delete_expense_storage_object($1) AS allowed;`,
        [cashierObjPath]
      );
      expect(canCleanAuth[0]!.allowed).toBe(true);

      // Cannot delete registered attachment without expenses:update
      const { rows: cannotDelReg } = await pgClient.query<{ allowed: boolean }>(
        `SELECT public.can_delete_expense_storage_object($1) AS allowed;`,
        [regPath]
      );
      expect(cannotDelReg[0]!.allowed).toBe(false);

      // Cannot resolve another user's intent (42501)
      await pgClient.query(`SAVEPOINT sp_probe;`);
      let probeErrCode: string | null = null;
      try {
        await pgClient.query(
          `SELECT public.resolve_expense_attachment_upload_intent($1::uuid, $2::uuid, 'inspect');`,
          [orgAId, regIntentId]
        );
      } catch (err: unknown) {
        probeErrCode = (err as { code?: string }).code ?? null;
      } finally {
        await pgClient.query(`ROLLBACK TO SAVEPOINT sp_probe;`);
      }
      expect(probeErrCode).toBe("42501");
    } finally {
      await pgClient.query("ROLLBACK;").catch(() => null);
    }

    // 6. Verify begin sets deletion_requested_at -> direct Storage delete NOW allowed only under active + expenses:update -> finalize succeeds
    const begOk = await ownerAClient.rpc("begin_expense_attachment_delete", {
      p_org_id: orgAId,
      p_attachment_id: attId,
    });
    expect(begOk.error).toBeNull();

    const rmWithMarker = await ownerAClient.storage
      .from("expense-attachments")
      .remove([regPath]);
    expect(rmWithMarker.error).toBeNull();
    expect(rmWithMarker.data?.length).toBe(1);

    const finOk = await ownerAClient.rpc("finalize_expense_attachment_delete", {
      p_org_id: orgAId,
      p_attachment_id: attId,
    });
    expect(finOk.error).toBeNull();
  });

  it("enforces deterministic multi-session concurrency barriers, replay/conflict idempotency, and TTL recovery state machine", async () => {
    const { data: catRows } = await ownerAClient
      .from("expense_categories")
      .select("id")
      .eq("organization_id", orgAId)
      .eq("status", "active")
      .limit(1);
    const catId = catRows![0]!.id;
    const pdfBytes = Buffer.from("%PDF-1.4\n%Concurrency Proof\n", "utf8");

    const expRes = await ownerAClient.rpc("create_expense", {
      p_org_id: orgAId,
      p_title: "Multi-Session Concurrency Expense",
      p_category_id: catId,
      p_net_amount: 120,
      p_tax_amount: 12,
      p_expense_date: "2026-12-08",
      p_payee_name: "Concurrency Vendor",
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: "70707070-7070-4070-8070-000000000801",
    });
    expect(expRes.error).toBeNull();
    const expId = (expRes.data as { expense_id: string }).expense_id;

    async function openAuthenticatedSession(userId: string): Promise<{ client: pg.Client; pid: number }> {
      const client = new pg.Client({ connectionString: DB_URL });
      await client.connect();
      await client.query("BEGIN;");
      await client.query("SET LOCAL ROLE authenticated;");
      await client.query(
        `SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true);`,
        [userId]
      );
      const { rows } = await client.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid;`);
      return { client, pid: rows[0]!.pid };
    }

    async function waitForLockWait(pid: number): Promise<void> {
      for (let i = 0; i < 100; i++) {
        const { rows } = await pgClient.query<{ wait_event_type: string | null; state: string }>(
          `SELECT wait_event_type, state FROM pg_stat_activity WHERE pid = $1;`,
          [pid]
        );
        if (rows[0]?.state === "active" && rows[0]?.wait_event_type === "Lock") {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`Timed out waiting for PostgreSQL backend pid ${pid} to enter Lock wait.`);
    }

    // 1. Barrier Proof A: Registration uncommitted -> Cleanup blocks on Lock -> Commit -> Cleanup observes registered:true & never authorizes cleanup
    {
      const pathA = `${orgAId}/${expId}/b0b0b0b0-b0b0-4b0b-8b0b-000000000801-race-commit.pdf`;
      uploadedPaths.push(pathA);
      const intentRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_expense_id: expId,
        p_storage_path: pathA,
        p_file_name: "race-commit.pdf",
        p_mime_type: "application/pdf",
        p_file_size: pdfBytes.length,
      });
      expect(intentRes.error).toBeNull();
      const intentId = (intentRes.data as { intent_id: string }).intent_id;

      const up = await ownerAClient.storage.from("expense-attachments").upload(pathA, pdfBytes, {
        contentType: "application/pdf",
      });
      expect(up.error).toBeNull();

      const sessReg = await openAuthenticatedSession(ownerAId);
      const sessRes = await openAuthenticatedSession(ownerAId);
      try {
        await sessReg.client.query(
          `SELECT public.register_expense_attachment_with_intent($1::uuid, $2::uuid, $3::uuid, $4::text, 'race-commit.pdf', 'application/pdf', $5::bigint);`,
          [orgAId, intentId, expId, pathA, pdfBytes.length]
        );

        const resolverPromise = sessRes.client.query<{
          res: { resolved: boolean; status: string; registered: boolean; cleanup_authorized: boolean; attachment_id: string };
        }>(
          `SELECT public.resolve_expense_attachment_upload_intent($1::uuid, $2::uuid, 'authorize_cleanup_uploaded') AS res;`,
          [orgAId, intentId]
        );

        await waitForLockWait(sessRes.pid);
        await sessReg.client.query("COMMIT;");

        const resolverOut = await resolverPromise;
        expect(resolverOut.rows[0]!.res.registered).toBe(true);
        expect(resolverOut.rows[0]!.res.cleanup_authorized).toBe(false);
        expect(resolverOut.rows[0]!.res.status).toBe("registered");
        await sessRes.client.query("COMMIT;");

        // Replay with identical intent & metadata succeeds idempotently; mismatch raises P0024
        const replay = await ownerAClient.rpc("register_expense_attachment_with_intent", {
          p_org_id: orgAId,
          p_intent_id: intentId,
          p_expense_id: expId,
          p_storage_path: pathA,
          p_file_name: "race-commit.pdf",
          p_mime_type: "application/pdf",
          p_file_size: pdfBytes.length,
        });
        expect(replay.error).toBeNull();
        expect((replay.data as { is_replay: boolean }).is_replay).toBe(true);

        const conflict = await ownerAClient.rpc("register_expense_attachment_with_intent", {
          p_org_id: orgAId,
          p_intent_id: intentId,
          p_expense_id: expId,
          p_storage_path: pathA,
          p_file_name: "tampered.pdf",
          p_mime_type: "application/pdf",
          p_file_size: pdfBytes.length,
        });
        expect(conflict.error?.code).toBe("P0024");
      } finally {
        await sessReg.client.query("ROLLBACK;").catch(() => null);
        await sessRes.client.query("ROLLBACK;").catch(() => null);
        await sessReg.client.end();
        await sessRes.client.end();
      }
    }

    // 2. Barrier Proof B: Registration rolls back -> blocked Cleanup authorizes cleanup_authorized -> Storage remove + cleaned_up
    {
      const pathB = `${orgAId}/${expId}/b0b0b0b0-b0b0-4b0b-8b0b-000000000802-race-rollback.pdf`;
      uploadedPaths.push(pathB);
      const intentRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_expense_id: expId,
        p_storage_path: pathB,
        p_file_name: "race-rollback.pdf",
        p_mime_type: "application/pdf",
        p_file_size: pdfBytes.length,
      });
      const intentId = (intentRes.data as { intent_id: string }).intent_id;

      await ownerAClient.storage.from("expense-attachments").upload(pathB, pdfBytes, {
        contentType: "application/pdf",
      });

      const sessReg = await openAuthenticatedSession(ownerAId);
      const sessRes = await openAuthenticatedSession(ownerAId);
      try {
        await sessReg.client.query(
          `SELECT public.register_expense_attachment_with_intent($1::uuid, $2::uuid, $3::uuid, $4::text, 'race-rollback.pdf', 'application/pdf', $5::bigint);`,
          [orgAId, intentId, expId, pathB, pdfBytes.length]
        );

        const resolverPromise = sessRes.client.query<{
          res: { resolved: boolean; status: string; registered: boolean; cleanup_authorized: boolean };
        }>(
          `SELECT public.resolve_expense_attachment_upload_intent($1::uuid, $2::uuid, 'authorize_cleanup_uploaded') AS res;`,
          [orgAId, intentId]
        );

        await waitForLockWait(sessRes.pid);
        await sessReg.client.query("ROLLBACK;");

        const resolverOut = await resolverPromise;
        expect(resolverOut.rows[0]!.res.registered).toBe(false);
        expect(resolverOut.rows[0]!.res.cleanup_authorized).toBe(true);
        expect(resolverOut.rows[0]!.res.status).toBe("cleanup_authorized");
        await sessRes.client.query("COMMIT;");

        const rm = await ownerAClient.storage.from("expense-attachments").remove([pathB]);
        expect(rm.error).toBeNull();
        expect(rm.data?.length).toBe(1);

        const done = await ownerAClient.rpc("complete_expense_attachment_upload_cleanup", {
          p_org_id: orgAId,
          p_intent_id: intentId,
        });
        expect(done.error).toBeNull();
      } finally {
        await sessReg.client.query("ROLLBACK;").catch(() => null);
        await sessRes.client.query("ROLLBACK;").catch(() => null);
        await sessReg.client.end();
        await sessRes.client.end();
      }
    }

    // 3. Barrier Proof C: Cleanup acquires lock first -> slow Registration waits on Lock -> fails P0085 ATTACHMENT_INTENT_CANCELLED
    {
      const pathC = `${orgAId}/${expId}/b0b0b0b0-b0b0-4b0b-8b0b-000000000803-cleanup-wins.pdf`;
      uploadedPaths.push(pathC);
      const intentRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_expense_id: expId,
        p_storage_path: pathC,
        p_file_name: "cleanup-wins.pdf",
        p_mime_type: "application/pdf",
        p_file_size: pdfBytes.length,
      });
      const intentId = (intentRes.data as { intent_id: string }).intent_id;

      await ownerAClient.storage.from("expense-attachments").upload(pathC, pdfBytes, {
        contentType: "application/pdf",
      });

      const sessCleanup = await openAuthenticatedSession(ownerAId);
      const sessReg = await openAuthenticatedSession(ownerAId);
      try {
        await sessCleanup.client.query(
          `SELECT public.resolve_expense_attachment_upload_intent($1::uuid, $2::uuid, 'authorize_cleanup_uploaded');`,
          [orgAId, intentId]
        );

        const regPromise = sessReg.client.query(
          `SELECT public.register_expense_attachment_with_intent($1::uuid, $2::uuid, $3::uuid, $4::text, 'cleanup-wins.pdf', 'application/pdf', $5::bigint);`,
          [orgAId, intentId, expId, pathC, pdfBytes.length]
        );

        await waitForLockWait(sessReg.pid);
        await sessCleanup.client.query("COMMIT;");

        let caughtCode: string | null = null;
        let caughtMsg = "";
        try {
          await regPromise;
        } catch (err: unknown) {
          caughtCode = (err as { code?: string }).code ?? null;
          caughtMsg = (err as { message?: string }).message ?? "";
        }
        expect(caughtCode).toBe("P0085");
        expect(caughtMsg).toContain("ATTACHMENT_INTENT_CANCELLED");

        const rm = await ownerAClient.storage.from("expense-attachments").remove([pathC]);
        expect(rm.data?.length).toBe(1);
        await ownerAClient.rpc("complete_expense_attachment_upload_cleanup", {
          p_org_id: orgAId,
          p_intent_id: intentId,
        });
      } finally {
        await sessCleanup.client.query("ROLLBACK;").catch(() => null);
        await sessReg.client.query("ROLLBACK;").catch(() => null);
        await sessCleanup.client.end();
        await sessReg.client.end();
      }
    }

    // 4. Barrier Proof D: Concurrent void_expense holds lock -> begin_expense_attachment_delete waits cleanly (zero deadlock) -> fails P0083
    {
      const pathD = `${orgAId}/${expId}/b0b0b0b0-b0b0-4b0b-8b0b-000000000804-void-race.pdf`;
      uploadedPaths.push(pathD);
      const intentRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_expense_id: expId,
        p_storage_path: pathD,
        p_file_name: "void-race.pdf",
        p_mime_type: "application/pdf",
        p_file_size: pdfBytes.length,
      });
      const intentId = (intentRes.data as { intent_id: string }).intent_id;
      await ownerAClient.storage.from("expense-attachments").upload(pathD, pdfBytes, {
        contentType: "application/pdf",
      });
      const reg = await ownerAClient.rpc("register_expense_attachment_with_intent", {
        p_org_id: orgAId,
        p_intent_id: intentId,
        p_expense_id: expId,
        p_storage_path: pathD,
        p_file_name: "void-race.pdf",
        p_mime_type: "application/pdf",
        p_file_size: pdfBytes.length,
      });
      const attId = (reg.data as { attachment_id: string }).attachment_id;

      const sessVoid = await openAuthenticatedSession(ownerAId);
      const sessDel = await openAuthenticatedSession(ownerAId);
      try {
        await sessVoid.client.query(
          `SELECT public.void_expense($1::uuid, $2::uuid, 'Concurrent void barrier', $3::uuid);`,
          [orgAId, expId, "70707070-7070-4070-8070-000000000809"]
        );

        const delPromise = sessDel.client.query(
          `SELECT public.begin_expense_attachment_delete($1::uuid, $2::uuid);`,
          [orgAId, attId]
        );

        await waitForLockWait(sessDel.pid);
        await sessVoid.client.query("COMMIT;");

        let delErrCode: string | null = null;
        try {
          await delPromise;
        } catch (err: unknown) {
          delErrCode = (err as { code?: string }).code ?? null;
        }
        expect(delErrCode).toBe("P0083");

        const signed = await ownerAClient.storage.from("expense-attachments").createSignedUrl(pathD, 60);
        expect(signed.error).toBeNull();
      } finally {
        await sessVoid.client.query("ROLLBACK;").catch(() => null);
        await sessDel.client.query("ROLLBACK;").catch(() => null);
        await sessVoid.client.end();
        await sessDel.client.end();
      }
    }

    // 5. TTL Recovery State Machine on active expense: deferred before TTL, cleanup authorized & cleaned_up after TTL
    {
      const activeExpRes = await ownerAClient.rpc("create_expense", {
        p_org_id: orgAId,
        p_title: "TTL Recovery Expense",
        p_category_id: catId,
        p_net_amount: 55,
        p_tax_amount: 5,
        p_expense_date: "2026-12-08",
        p_payee_name: "TTL Vendor",
        p_description: null,
        p_payment_status: "unpaid",
        p_payment_date: null,
        p_payment_method: null,
        p_reference_no: null,
        p_idempotency_key: "70707070-7070-4070-8070-000000000810",
      });
      const activeExpId = (activeExpRes.data as { expense_id: string }).expense_id;
      const ttlPath = `${orgAId}/${activeExpId}/b0b0b0b0-b0b0-4b0b-8b0b-000000000811-ttl-orphan.pdf`;
      uploadedPaths.push(ttlPath);

      const intentRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_expense_id: activeExpId,
        p_storage_path: ttlPath,
        p_file_name: "ttl-orphan.pdf",
        p_mime_type: "application/pdf",
        p_file_size: pdfBytes.length,
      });
      const ttlIntentId = (intentRes.data as { intent_id: string }).intent_id;

      await ownerAClient.storage.from("expense-attachments").upload(ttlPath, pdfBytes, {
        contentType: "application/pdf",
      });

      // Before TTL expiry -> authorize_cleanup_expired refuses with UPLOAD_IN_FLIGHT_RECOVERY_DEFERRED & object remains untouched
      const earlyRecovery = await ownerAClient.rpc("resolve_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_intent_id: ttlIntentId,
        p_resolution_mode: "authorize_cleanup_expired",
      });
      expect(earlyRecovery.error?.code).toBe("P0085");
      expect(earlyRecovery.error?.message).toContain("UPLOAD_IN_FLIGHT_RECOVERY_DEFERRED");

      const listBefore = await ownerAClient.rpc("get_expense_recoverable_upload_intents", {
        p_org_id: orgAId,
        p_expense_id: activeExpId,
      });
      expect(listBefore.error).toBeNull();
      expect((listBefore.data as Array<{ id: string }>).some((i) => i.id === ttlIntentId)).toBe(true);

      // Advance past upload_expires_at -> authorize_cleanup_expired authorizes cleanup & completes cleanly
      await pgClient.query(
        `UPDATE public.expense_attachment_upload_intents SET upload_expires_at = now() - interval '1 second' WHERE id = $1::uuid;`,
        [ttlIntentId]
      );

      const postTtlRecovery = await ownerAClient.rpc("resolve_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_intent_id: ttlIntentId,
        p_resolution_mode: "authorize_cleanup_expired",
      });
      expect(postTtlRecovery.error).toBeNull();
      expect((postTtlRecovery.data as { cleanup_authorized: boolean }).cleanup_authorized).toBe(true);

      const rmTtl = await ownerAClient.storage.from("expense-attachments").remove([ttlPath]);
      expect(rmTtl.error).toBeNull();
      expect(rmTtl.data?.length).toBe(1);

      const compTtl = await ownerAClient.rpc("complete_expense_attachment_upload_cleanup", {
        p_org_id: orgAId,
        p_intent_id: ttlIntentId,
      });
      expect(compTtl.error).toBeNull();

      const listAfter = await ownerAClient.rpc("get_expense_recoverable_upload_intents", {
        p_org_id: orgAId,
        p_expense_id: activeExpId,
      });
      expect(listAfter.error).toBeNull();
      expect((listAfter.data as Array<{ id: string }>).some((i) => i.id === ttlIntentId)).toBe(false);
    }
  });

  it("F006-P7-04: enforces durable upload intents at Storage INSERT/UPSERT boundary with serialization locks and zero orphaned backend bytes", async () => {
    const { data: catRows } = await ownerAClient
      .from("expense_categories")
      .select("id")
      .eq("organization_id", orgAId)
      .eq("status", "active")
      .limit(1);
    const catId = catRows![0]!.id;
    const pdfBytes = Buffer.from("%PDF-1.4\n%F006-P7-04 Storage INSERT Intent Enforcement\n", "utf8");

    async function createExp(suffix: string): Promise<string> {
      const r = await ownerAClient.rpc("create_expense", {
        p_org_id: orgAId,
        p_title: `P7-04 Guard Expense ${suffix}`,
        p_category_id: catId,
        p_net_amount: 80,
        p_tax_amount: 8,
        p_expense_date: "2026-12-08",
        p_payee_name: "Security Test Vendor",
        p_description: null,
        p_payment_status: "unpaid",
        p_payment_date: null,
        p_payment_method: null,
        p_reference_no: null,
        p_idempotency_key: `70707070-7070-4070-8070-${suffix.padStart(12, "0")}`,
      });
      expect(r.error).toBeNull();
      return (r.data as { expense_id: string }).expense_id;
    }

    async function createIntent(expId: string, path: string, mime = "application/pdf", size = pdfBytes.length): Promise<string> {
      const res = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_expense_id: expId,
        p_storage_path: path,
        p_file_name: "p704.pdf",
        p_mime_type: mime,
        p_file_size: size,
      });
      expect(res.error).toBeNull();
      return (res.data as { intent_id: string }).intent_id;
    }

    async function openAuthPg(userId: string): Promise<{ client: pg.Client; pid: number }> {
      const client = new pg.Client({ connectionString: DB_URL });
      await client.connect();
      await client.query("BEGIN;");
      await client.query("SET LOCAL ROLE authenticated;");
      await client.query(
        `SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true);`,
        [userId]
      );
      const { rows } = await client.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid;`);
      return { client, pid: rows[0]!.pid };
    }

    async function waitForPgLock(pid: number): Promise<void> {
      for (let i = 0; i < 120; i++) {
        const { rows } = await pgClient.query<{ state: string; wait_event_type: string | null }>(
          `SELECT state, wait_event_type FROM pg_stat_activity WHERE pid = $1;`,
          [pid]
        );
        if (rows[0]?.state === "active" && rows[0]?.wait_event_type === "Lock") {
          return;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for lock wait on pid ${pid}`);
    }

    const exp1 = await createExp("901");
    const exp2 = await createExp("902");

    // Second user inside Org A (manager with expenses:create/update) for cross-user intent test
    const managerEmail = `p7_manager_a_${ts}@example.com`;
    const mRes = await adminClient.auth.admin.createUser({ email: managerEmail, password, email_confirm: true });
    expect(mRes.error).toBeNull();
    const managerId = mRes.data.user!.id;
    createdUserIds.push(managerId);
    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES ($1::uuid, $2::uuid, 'manager', 'active');`,
      [orgAId, managerId]
    );
    const managerAClient = await signInAs(managerEmail);

    // 1. Normal upload with valid pending_upload intent succeeds and atomically transitions intent -> 'uploaded' -> 'registered'
    const validPath = `${orgAId}/${exp1}/c0c0c0c0-c0c0-4c0c-8c0c-000000000901-valid.pdf`;
    uploadedPaths.push(validPath);
    const validIntentId = await createIntent(exp1, validPath);
    const upValid = await ownerAClient.storage.from("expense-attachments").upload(validPath, pdfBytes, {
      contentType: "application/pdf",
      upsert: false,
    });
    expect(upValid.error).toBeNull();
    const { rows: afterUploadStatus } = await pgClient.query<{ status: string }>(
      `SELECT status FROM public.expense_attachment_upload_intents WHERE id = $1::uuid;`,
      [validIntentId]
    );
    expect(afterUploadStatus[0]!.status).toBe("uploaded");

    // Overwrite via upsert: true or second upload on the same intent is DENIED (403/409/trigger 42501)
    const upsertOverwrite = await ownerAClient.storage.from("expense-attachments").upload(validPath, pdfBytes, {
      contentType: "application/pdf",
      upsert: true,
    });
    expect(upsertOverwrite.error).not.toBeNull();

    const regValid = await ownerAClient.rpc("register_expense_attachment_with_intent", {
      p_org_id: orgAId,
      p_intent_id: validIntentId,
      p_expense_id: exp1,
      p_storage_path: validPath,
      p_file_name: "p704.pdf",
      p_mime_type: "application/pdf",
      p_file_size: pdfBytes.length,
    });
    expect(regValid.error).toBeNull();

    // 2. Direct Storage INSERT without any intent is denied (Storage API + direct SQL)
    const noIntentPath = `${orgAId}/${exp1}/c0c0c0c0-c0c0-4c0c-8c0c-000000000902-no-intent.pdf`;
    const denyNoIntent = await ownerAClient.storage.from("expense-attachments").upload(noIntentPath, pdfBytes, {
      contentType: "application/pdf",
    });
    expect(denyNoIntent.error).not.toBeNull();

    const { client: sqlOwner, pid: _pid1 } = await openAuthPg(ownerAId);
    try {
      let sqlErr: string | null = null;
      await sqlOwner.query("SAVEPOINT sp_nointent;");
      try {
        await sqlOwner.query(
          `INSERT INTO storage.objects (bucket_id, name, owner, owner_id, metadata)
           VALUES ('expense-attachments', $1, $2::uuid, $2::text, '{"mimetype":"application/pdf","size":100}'::jsonb);`,
          [noIntentPath, ownerAId]
        );
      } catch (e: unknown) {
        sqlErr = (e as { code?: string }).code ?? null;
      } finally {
        await sqlOwner.query("ROLLBACK TO SAVEPOINT sp_nointent;");
      }
      expect(sqlErr).toBe("42501");

      // 3. Intent owned by another user in the SAME org -> denied
      const ownerOnlyPath = `${orgAId}/${exp1}/c0c0c0c0-c0c0-4c0c-8c0c-000000000903-other-user.pdf`;
      await createIntent(exp1, ownerOnlyPath);
      const otherUserUp = await managerAClient.storage.from("expense-attachments").upload(ownerOnlyPath, pdfBytes, {
        contentType: "application/pdf",
      });
      expect(otherUserUp.error).not.toBeNull();

      // 4. Another expense's intent (exp1 intent vs exp2 path) -> denied
      const mismatchedExpPath = `${orgAId}/${exp2}/c0c0c0c0-c0c0-4c0c-8c0c-000000000903-other-user.pdf`;
      const otherExpUp = await ownerAClient.storage.from("expense-attachments").upload(mismatchedExpPath, pdfBytes, {
        contentType: "application/pdf",
      });
      expect(otherExpUp.error).not.toBeNull();

      // 5. Another organization's intent (Org B caller OR Org B path against Org A intent) -> denied
      const crossOrgUp = await ownerBClient.storage.from("expense-attachments").upload(ownerOnlyPath, pdfBytes, {
        contentType: "application/pdf",
      });
      expect(crossOrgUp.error).not.toBeNull();

      // 6. cleanup_authorized intent -> denied
      const cleanupAuthPath = `${orgAId}/${exp1}/c0c0c0c0-c0c0-4c0c-8c0c-000000000904-cleanup-auth.pdf`;
      const cleanupAuthIntentId = await createIntent(exp1, cleanupAuthPath);
      await pgClient.query(
        `UPDATE public.expense_attachment_upload_intents SET status = 'cleanup_authorized' WHERE id = $1::uuid;`,
        [cleanupAuthIntentId]
      );
      const denyCleanupAuthUp = await ownerAClient.storage.from("expense-attachments").upload(cleanupAuthPath, pdfBytes, {
        contentType: "application/pdf",
      });
      expect(denyCleanupAuthUp.error).not.toBeNull();

      // 7. cleaned_up intent -> denied
      const cleanedUpPath = `${orgAId}/${exp1}/c0c0c0c0-c0c0-4c0c-8c0c-000000000905-cleaned-up.pdf`;
      const cleanedUpIntentId = await createIntent(exp1, cleanedUpPath);
      const resolvedEmpty = await ownerAClient.rpc("resolve_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_intent_id: cleanedUpIntentId,
        p_resolution_mode: "authorize_cleanup_uploaded",
      });
      expect((resolvedEmpty.data as { status: string }).status).toBe("cleaned_up");
      const denyCleanedUp = await ownerAClient.storage.from("expense-attachments").upload(cleanedUpPath, pdfBytes, {
        contentType: "application/pdf",
      });
      expect(denyCleanedUp.error).not.toBeNull();

      // 8. registered intent -> denied (reuse path validPath -> fails)
      const denyRegisteredReuse = await ownerAClient.storage.from("expense-attachments").upload(validPath, pdfBytes, {
        contentType: "application/pdf",
      });
      expect(denyRegisteredReuse.error).not.toBeNull();

      // 9. Invalid MIME (text/plain and PNG vs PDF intent) & oversized (> 5 MB) remain denied
      const badMimePath = `${orgAId}/${exp1}/c0c0c0c0-c0c0-4c0c-8c0c-000000000906-bad-mime.pdf`;
      await createIntent(exp1, badMimePath, "application/pdf");
      const denyText = await ownerAClient.storage
        .from("expense-attachments")
        .upload(badMimePath, Buffer.from("plain text"), { contentType: "text/plain" });
      expect(denyText.error).not.toBeNull();
      const denyMismatchMime = await ownerAClient.storage
        .from("expense-attachments")
        .upload(badMimePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]), { contentType: "image/png" });
      expect(denyMismatchMime.error).not.toBeNull();

      const oversizedBytes = Buffer.alloc(5 * 1024 * 1024 + 16, 0x41);
      const denyOversized = await ownerAClient.storage
        .from("expense-attachments")
        .upload(badMimePath, oversizedBytes, { contentType: "application/pdf" });
      expect(denyOversized.error).not.toBeNull();

      // 10. Voided parent expense rejects upload even with prior pending_upload intent
      const expVoidRace = await createExp("903");
      const voidRacePath = `${orgAId}/${expVoidRace}/c0c0c0c0-c0c0-4c0c-8c0c-000000000907-voided-exp.pdf`;
      await createIntent(expVoidRace, voidRacePath);
      const voidedNow = await ownerAClient.rpc("void_expense", {
        p_org_id: orgAId,
        p_expense_id: expVoidRace,
        p_reason: "Void before upload",
        p_idempotency_key: "70707070-7070-4070-8070-000000000903",
      });
      expect(voidedNow.error).toBeNull();
      const denyVoidedUp = await ownerAClient.storage
        .from("expense-attachments")
        .upload(voidRacePath, pdfBytes, { contentType: "application/pdf" });
      expect(denyVoidedUp.error).not.toBeNull();
    } finally {
      await sqlOwner.query("ROLLBACK;").catch(() => null);
      await sqlOwner.end();
    }

    // 11. Storage INSERT holding intent lock blocks cleanup (wait_event_type='Lock') until COMMIT / ROLLBACK,
    //     and authenticated direct SQL COMMIT is rejected with 42501 so cleanup resolves cleanly
    {
      const lockPathA = `${orgAId}/${exp1}/c0c0c0c0-c0c0-4c0c-8c0c-000000000908-insert-locks-cleanup.pdf`;
      const lockIntentA = await createIntent(exp1, lockPathA);
      uploadedPaths.push(lockPathA);

      const sessIns = await openAuthPg(ownerAId);
      const sessCleanup = await openAuthPg(ownerAId);
      try {
        await sessIns.client.query(
          `INSERT INTO storage.objects (bucket_id, name, owner, owner_id, metadata)
           VALUES ('expense-attachments', $1, $2::uuid, $2::text, $3::jsonb);`,
          [lockPathA, ownerAId, JSON.stringify({ mimetype: "application/pdf", size: pdfBytes.length })]
        );

        const cleanupPromise = sessCleanup.client.query<{
          res: { status: string; cleanup_authorized: boolean };
        }>(
          `SELECT public.resolve_expense_attachment_upload_intent($1::uuid, $2::uuid, 'authorize_cleanup_uploaded') AS res;`,
          [orgAId, lockIntentA]
        );

        await waitForPgLock(sessCleanup.pid);

        let commitErrCode: string | null = null;
        try {
          await sessIns.client.query("COMMIT;");
        } catch (e: unknown) {
          commitErrCode = (e as { code?: string }).code ?? null;
        }
        expect(commitErrCode).toBe("42501");

        const cleanupOut = await cleanupPromise;
        expect(cleanupOut.rows[0]!.res.status).toBe("cleaned_up");
        expect(cleanupOut.rows[0]!.res.cleanup_authorized).toBe(false);
        await sessCleanup.client.query("COMMIT;");
      } finally {
        await sessIns.client.query("ROLLBACK;").catch(() => null);
        await sessCleanup.client.query("ROLLBACK;").catch(() => null);
        await sessIns.client.end();
        await sessCleanup.client.end();
      }
    }

    // 12. Cleanup acquiring intent lock first blocks concurrent Storage INSERT, then rejects it (42501)
    {
      const lockPathB = `${orgAId}/${exp1}/c0c0c0c0-c0c0-4c0c-8c0c-000000000909-cleanup-locks-insert.pdf`;
      const lockIntentB = await createIntent(exp1, lockPathB);

      const sessCleanup = await openAuthPg(ownerAId);
      const sessIns = await openAuthPg(ownerAId);
      try {
        await sessCleanup.client.query(
          `SELECT public.resolve_expense_attachment_upload_intent($1::uuid, $2::uuid, 'authorize_cleanup_uploaded');`,
          [orgAId, lockIntentB]
        );

        const insPromise = sessIns.client.query(
          `INSERT INTO storage.objects (bucket_id, name, owner, owner_id, metadata)
           VALUES ('expense-attachments', $1, $2::uuid, $2::text, $3::jsonb);`,
          [lockPathB, ownerAId, JSON.stringify({ mimetype: "application/pdf", size: pdfBytes.length })]
        );

        await waitForPgLock(sessIns.pid);
        await sessCleanup.client.query("COMMIT;");

        let insErrCode: string | null = null;
        try {
          await insPromise;
        } catch (e: unknown) {
          insErrCode = (e as { code?: string }).code ?? null;
        }
        expect(insErrCode).toBe("42501");
      } finally {
        await sessCleanup.client.query("ROLLBACK;").catch(() => null);
        await sessIns.client.query("ROLLBACK;").catch(() => null);
        await sessCleanup.client.end();
        await sessIns.client.end();
      }
    }

    // 13 & 14. In-flight HTTP upload paused after prepareUpload & staged on /mnt while cleanup authorizes & closes ->
    //          completeUpload is DENIED, zero rows in storage.objects & expense_attachments, Storage download fails, and zero /mnt bytes remain
    {
      const chunk1 = Buffer.from("%PDF-1.4\n%chunk1\n", "utf8");
      const chunk2 = Buffer.from("%chunk2\n%%EOF", "utf8");
      const totalLen = chunk1.length + chunk2.length;

      const racePath = `${orgAId}/${exp1}/c0c0c0c0-c0c0-4c0c-8c0c-000000000910-inflight-http-race.pdf`;
      const raceIntentId = await createIntent(exp1, racePath, "application/pdf", totalLen);
      const { data: sessData } = await ownerAClient.auth.getSession();
      const accessToken = sessData.session!.access_token;

      // Also verify Kong-proxied upload fails cleanly when cleanup runs prior to upload completion
      const preCleanupPath = `${orgAId}/${exp1}/c0c0c0c0-c0c0-4c0c-8c0c-000000000912-pre-cleanup.pdf`;
      const preCleanupIntentId = await createIntent(exp1, preCleanupPath);
      await pgClient.query(
        `UPDATE public.expense_attachment_upload_intents SET upload_expires_at = now() - interval '1 second' WHERE id = $1::uuid;`,
        [preCleanupIntentId]
      );
      await ownerAClient.rpc("resolve_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_intent_id: preCleanupIntentId,
        p_resolution_mode: "authorize_cleanup_expired",
      });
      const kongDeniedUp = await ownerAClient.storage.from("expense-attachments").upload(preCleanupPath, pdfBytes, {
        contentType: "application/pdf",
      });
      expect(kongDeniedUp.error).not.toBeNull();

      // Now stream directly to Storage API inside container (bypassing Kong body buffering) so we
      // pause AFTER prepareUpload succeeds AND /mnt staged file is physically created on disk.
      const containerScript = `
        const http = require("node:http");
        const fs = require("node:fs");
        const path = require("node:path");
        const token = ${JSON.stringify(accessToken)};
        const racePath = ${JSON.stringify(racePath)};
        const chunk1 = Buffer.from(${JSON.stringify(chunk1.toString("base64"))}, "base64");
        const chunk2 = Buffer.from(${JSON.stringify(chunk2.toString("base64"))}, "base64");
        const totalLen = ${totalLen};

        function findMatches(dir) {
          const hits = [];
          if (!fs.existsSync(dir)) return hits;
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (full.includes(racePath)) hits.push(full);
            if (entry.isDirectory()) hits.push(...findMatches(full));
          }
          return hits;
        }

        const req = http.request({
          hostname: "127.0.0.1",
          port: 5000,
          path: "/object/expense-attachments/" + racePath,
          method: "POST",
          headers: {
            "Authorization": "Bearer " + token,
            "content-type": "application/pdf",
            "content-length": String(totalLen),
          },
        }, (res) => {
          const chunks = [];
          res.on("data", (d) => chunks.push(d));
          res.on("end", () => {
            console.log("HTTP:" + res.statusCode);
            process.exit(0);
          });
        });
        req.on("error", (err) => {
          console.error("ERR:" + err.message);
          process.exit(1);
        });
        req.write(chunk1);

        const started = Date.now();
        const timer = setInterval(() => {
          const matches = findMatches("/mnt");
          if (matches.length > 0) {
            clearInterval(timer);
            console.log("STAGED:" + matches.length);
          } else if (Date.now() - started > 5000) {
            clearInterval(timer);
            console.log("STAGED:0");
          }
        }, 50);

        process.stdin.setEncoding("utf8");
        process.stdin.on("data", (line) => {
          if (line.includes("FINISH")) {
            req.end(chunk2);
          }
        });
      `;

      const child = spawn("docker", ["exec", "-i", "supabase_storage_BizFlow-AI", "node", "-e", containerScript], {
        stdio: ["pipe", "pipe", "pipe"],
      });

      const stagedCount = await new Promise<number>((resolve, reject) => {
        let buf = "";
        child.stdout.on("data", (d: Buffer) => {
          buf += d.toString("utf8");
          const m = /STAGED:(\d+)/.exec(buf);
          if (m) resolve(Number(m[1]));
        });
        child.stderr.on("data", (d: Buffer) => {
          if (d.toString("utf8").includes("ERR:")) reject(new Error(d.toString("utf8")));
        });
        child.on("error", reject);
      });
      expect(stagedCount).toBeGreaterThan(0);

      // Concurrent expired TTL cleanup authorizes/closes intent while staged upload bytes exist on /mnt BEFORE completeUpload
      await pgClient.query(
        `UPDATE public.expense_attachment_upload_intents SET upload_expires_at = now() - interval '1 second' WHERE id = $1::uuid;`,
        [raceIntentId]
      );
      const cleanupWhileStreaming = await ownerAClient.rpc("resolve_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_intent_id: raceIntentId,
        p_resolution_mode: "authorize_cleanup_expired",
      });
      expect(cleanupWhileStreaming.error).toBeNull();
      expect((cleanupWhileStreaming.data as { status: string }).status).toBe("cleaned_up");

      // Finish streaming chunk 2 -> completeUpload runs RLS + trigger -> rejects 403 -> ObjectAdminDelete removes staged bytes
      const httpStatus = await new Promise<number>((resolve, reject) => {
        let out = "";
        child.stdout.on("data", (d: Buffer) => {
          out += d.toString("utf8");
          const m = /HTTP:(\d+)/.exec(out);
          if (m) resolve(Number(m[1]));
        });
        child.on("close", (code) => {
          const m = /HTTP:(\d+)/.exec(out);
          if (m) resolve(Number(m[1]));
          else reject(new Error(`Helper exited (${code}) without HTTP status: ${out}`));
        });
        child.stdin.write("FINISH\n");
      });
      expect(httpStatus).toBeGreaterThanOrEqual(400);
      expect([400, 403]).toContain(httpStatus);

      // Registration MUST NOT succeed against cancelled intent / missing object
      const postRaceReg = await ownerAClient.rpc("register_expense_attachment_with_intent", {
        p_org_id: orgAId,
        p_intent_id: raceIntentId,
        p_expense_id: exp1,
        p_storage_path: racePath,
        p_file_name: "p704.pdf",
        p_mime_type: "application/pdf",
        p_file_size: totalLen,
      });
      expect(postRaceReg.error?.code).toBe("P0085");

      // Verify zero metadata rows in storage.objects and expense_attachments
      const { rows: objRows } = await pgClient.query(
        `SELECT id FROM storage.objects WHERE bucket_id = 'expense-attachments' AND name = $1;`,
        [racePath]
      );
      expect(objRows).toHaveLength(0);

      const { rows: attRows } = await pgClient.query(
        `SELECT id FROM public.expense_attachments WHERE storage_path = $1;`,
        [racePath]
      );
      expect(attRows).toHaveLength(0);

      // Verify real Storage API download (even as service_role!) returns error / object absent
      const dlCheck = await adminClient.storage.from("expense-attachments").download(racePath);
      expect(dlCheck.error).not.toBeNull();

      // Verify physical /mnt backend files in local Storage container are cleaned by ObjectAdminDelete
      let backendFilesLeft = -1;
      for (let attempt = 0; attempt < 15; attempt++) {
        const out = execFileSync(
          "docker",
          [
            "exec",
            "supabase_storage_BizFlow-AI",
            "sh",
            "-c",
            `find /mnt -path "*${racePath}*" 2>/dev/null | wc -l`,
          ],
          { encoding: "utf8" }
        ).trim();
        backendFilesLeft = Number(out);
        if (backendFilesLeft === 0) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(backendFilesLeft).toBe(0);
    }

    // 15. Abandoned upload past TTL still cleans safely after deferred in-flight window
    {
      const abPath = `${orgAId}/${exp1}/c0c0c0c0-c0c0-4c0c-8c0c-000000000911-abandoned-uploaded.pdf`;
      const abIntentId = await createIntent(exp1, abPath);
      uploadedPaths.push(abPath);
      const upAb = await ownerAClient.storage.from("expense-attachments").upload(abPath, pdfBytes, {
        contentType: "application/pdf",
      });
      expect(upAb.error).toBeNull();

      // Even after 'uploaded' committed, expired-mode recovery defers while now() < upload_expires_at
      const deferred = await ownerAClient.rpc("resolve_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_intent_id: abIntentId,
        p_resolution_mode: "authorize_cleanup_expired",
      });
      expect(deferred.error?.code).toBe("P0085");
      expect(deferred.error?.message).toContain("UPLOAD_IN_FLIGHT_RECOVERY_DEFERRED");

      // After TTL passes, recovery authorizes cleanup, removes Storage object, and closes intent
      await pgClient.query(
        `UPDATE public.expense_attachment_upload_intents SET upload_expires_at = now() - interval '1 second' WHERE id = $1::uuid;`,
        [abIntentId]
      );
      const authExpired = await ownerAClient.rpc("resolve_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_intent_id: abIntentId,
        p_resolution_mode: "authorize_cleanup_expired",
      });
      expect((authExpired.data as { cleanup_authorized: boolean }).cleanup_authorized).toBe(true);
      const rmAb = await ownerAClient.storage.from("expense-attachments").remove([abPath]);
      expect(rmAb.data?.length).toBe(1);
      const doneAb = await ownerAClient.rpc("complete_expense_attachment_upload_cleanup", {
        p_org_id: orgAId,
        p_intent_id: abIntentId,
      });
      expect(doneAb.error).toBeNull();
    }
  });

  it("Section A: enforces exact Storage object size binding against durable upload_intent file_size across preflight, commit, and registration", async () => {
    const { data: catRows } = await ownerAClient
      .from("expense_categories")
      .select("id")
      .eq("organization_id", orgAId)
      .eq("status", "active")
      .limit(1);
    const catId = catRows![0]!.id;

    const expRes = await ownerAClient.rpc("create_expense", {
      p_org_id: orgAId,
      p_title: "Section A Size Binding Expense",
      p_category_id: catId,
      p_net_amount: 120,
      p_tax_amount: 12,
      p_expense_date: "2026-12-10",
      p_payee_name: "Size Audit Vendor",
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: "71717171-7171-4171-8171-000000000001",
    });
    expect(expRes.error).toBeNull();
    const expSizeId = (expRes.data as { expense_id: string }).expense_id;

    async function mkIntent(storagePath: string, size: number, mime = "application/pdf"): Promise<string> {
      const res = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_expense_id: expSizeId,
        p_storage_path: storagePath,
        p_file_name: "size-check.pdf",
        p_mime_type: mime,
        p_file_size: size,
      });
      expect(res.error).toBeNull();
      return (res.data as { intent_id: string }).intent_id;
    }

    function countContainerFiles(subPath: string): number {
      const out = execFileSync(
        "docker",
        ["exec", "supabase_storage_BizFlow-AI", "sh", "-c", `find /mnt -path "*${subPath}*" 2>/dev/null | wc -l`],
        { encoding: "utf8" }
      ).trim();
      return Number(out);
    }

    // 1. Exact size match succeeds across Storage upload, metadata, registration, and download
    const exactBytes = Buffer.concat([Buffer.from("%PDF-1.4\n", "utf8"), Buffer.alloc(1024 - 9, 0x41)]);
    expect(exactBytes.length).toBe(1024);
    const exactPath = `${orgAId}/${expSizeId}/d1d1d1d1-d1d1-4d1d-8d1d-000000000001-exact.pdf`;
    uploadedPaths.push(exactPath);
    const exactIntentId = await mkIntent(exactPath, exactBytes.length);

    const upExact = await ownerAClient.storage.from("expense-attachments").upload(exactPath, exactBytes, {
      contentType: "application/pdf",
      upsert: false,
    });
    expect(upExact.error).toBeNull();

    const { rows: exactObjRows } = await pgClient.query<{ size_val: string }>(
      `SELECT metadata->>'size' AS size_val FROM storage.objects WHERE bucket_id = 'expense-attachments' AND name = $1;`,
      [exactPath]
    );
    expect(exactObjRows[0]?.size_val).toBe("1024");

    const regExact = await ownerAClient.rpc("register_expense_attachment_with_intent", {
      p_org_id: orgAId,
      p_intent_id: exactIntentId,
      p_expense_id: expSizeId,
      p_storage_path: exactPath,
      p_file_name: "size-check.pdf",
      p_mime_type: "application/pdf",
      p_file_size: 1024,
    });
    expect(regExact.error).toBeNull();

    // 2. Smaller-than-intent upload (intent = 512, actual = 256) is rejected with zero DB/Storage/disk leftovers
    const smallPath = `${orgAId}/${expSizeId}/d1d1d1d1-d1d1-4d1d-8d1d-000000000002-small.pdf`;
    const smallIntentId = await mkIntent(smallPath, 512);
    const smallBytes = Buffer.concat([Buffer.from("%PDF-1.4\n", "utf8"), Buffer.alloc(256 - 9, 0x42)]);
    const denySmall = await ownerAClient.storage.from("expense-attachments").upload(smallPath, smallBytes, {
      contentType: "application/pdf",
    });
    expect(denySmall.error).not.toBeNull();
    expect(countContainerFiles(smallPath)).toBe(0);
    const { rows: smallObjRows } = await pgClient.query(
      `SELECT id FROM storage.objects WHERE bucket_id = 'expense-attachments' AND name = $1;`,
      [smallPath]
    );
    expect(smallObjRows).toHaveLength(0);
    await ownerAClient.rpc("resolve_expense_attachment_upload_intent", {
      p_org_id: orgAId,
      p_intent_id: smallIntentId,
      p_resolution_mode: "authorize_cleanup_uploaded",
    });

    // 3. Larger-than-intent upload (intent = 256, actual = 512) is rejected at commit & cleaned from /mnt
    const largePath = `${orgAId}/${expSizeId}/d1d1d1d1-d1d1-4d1d-8d1d-000000000003-large.pdf`;
    const largeIntentId = await mkIntent(largePath, 256);
    const largeBytes = Buffer.concat([Buffer.from("%PDF-1.4\n", "utf8"), Buffer.alloc(512 - 9, 0x43)]);
    const denyLarge = await ownerAClient.storage.from("expense-attachments").upload(largePath, largeBytes, {
      contentType: "application/pdf",
    });
    expect(denyLarge.error).not.toBeNull();
    await new Promise((r) => setTimeout(r, 300));
    expect(countContainerFiles(largePath)).toBe(0);
    const { rows: largeObjRows } = await pgClient.query(
      `SELECT id FROM storage.objects WHERE bucket_id = 'expense-attachments' AND name = $1;`,
      [largePath]
    );
    expect(largeObjRows).toHaveLength(0);
    await ownerAClient.rpc("resolve_expense_attachment_upload_intent", {
      p_org_id: orgAId,
      p_intent_id: largeIntentId,
      p_resolution_mode: "authorize_cleanup_uploaded",
    });

    // 4. Null, zero, negative, malformed, overflowing, and >5MB sizes all return FALSE cleanly
    const boundaryPath = `${orgAId}/${expSizeId}/d1d1d1d1-d1d1-4d1d-8d1d-000000000004-boundary.pdf`;
    const boundaryIntentId = await mkIntent(boundaryPath, 256);
    const authConn = new pg.Client({ connectionString: DB_URL });
    await authConn.connect();
    try {
      const invalidCases: Array<[string | null, string | null]> = [
        [null, null],
        ["0", "0"],
        ["-1", "-1"],
        ["12.5", "12.5"],
        ["not-a-number", null],
        ["999999999999999999999999", null],
        ["5242881", "5242881"],
        ["128", "128"], // mismatched (< 256)
        ["512", "512"], // mismatched (> 256)
        [null, "128"], // preflight contentLength < 256
        [null, "-5"],
        [null, "999999999999999999999999"],
        [null, "5242881"],
      ];

      for (const [sizeArg, contentLenArg] of invalidCases) {
        await authConn.query("BEGIN;");
        await authConn.query("SET LOCAL ROLE authenticated;");
        await authConn.query(
          `SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true);`,
          [ownerAId]
        );
        const { rows } = await authConn.query<{ allowed: boolean }>(
          `SELECT public.can_insert_expense_storage_object($1, 'application/pdf', $2, $3, $4::uuid, $4::text) AS allowed;`,
          [boundaryPath, sizeArg, contentLenArg, ownerAId]
        );
        await authConn.query("ROLLBACK;");
        expect(rows[0]?.allowed).toBe(false);
      }

      // Valid commit size (256) and valid preflight contentLength (446 multipart framing >= 256) return true
      for (const [sizeArg, contentLenArg] of [
        ["256", "256"],
        [null, "446"],
      ] as Array<[string | null, string | null]>) {
        await authConn.query("BEGIN;");
        await authConn.query("SET LOCAL ROLE authenticated;");
        await authConn.query(
          `SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true);`,
          [ownerAId]
        );
        const { rows } = await authConn.query<{ allowed: boolean }>(
          `SELECT public.can_insert_expense_storage_object($1, 'application/pdf', $2, $3, $4::uuid, $4::text) AS allowed;`,
          [boundaryPath, sizeArg, contentLenArg, ownerAId]
        );
        await authConn.query("ROLLBACK;");
        expect(rows[0]?.allowed).toBe(true);
      }
    } finally {
      await authConn.query("ROLLBACK;").catch(() => null);
      await authConn.end();
    }
    await ownerAClient.rpc("resolve_expense_attachment_upload_intent", {
      p_org_id: orgAId,
      p_intent_id: boundaryIntentId,
      p_resolution_mode: "authorize_cleanup_uploaded",
    });

    // 5. Even if storage.objects metadata were out of sync with intent/payload size, registration rejects cleanly (P0085)
    //    and storage.objects UPDATE remains blocked by trg_block_expense_storage_update
    const tamPath = `${orgAId}/${expSizeId}/d1d1d1d1-d1d1-4d1d-8d1d-000000000005-tamper.pdf`;
    uploadedPaths.push(tamPath);
    const tamIntentId = await mkIntent(tamPath, exactBytes.length);
    const upTam = await ownerAClient.storage.from("expense-attachments").upload(tamPath, exactBytes, {
      contentType: "application/pdf",
    });
    expect(upTam.error).toBeNull();

    // Direct storage.objects metadata mutation is blocked (42501)
    let updateBlockedCode: string | null = null;
    try {
      await pgClient.query(
        `UPDATE storage.objects SET metadata = jsonb_set(metadata, '{size}', '777'::jsonb)
         WHERE bucket_id = 'expense-attachments' AND name = $1;`,
        [tamPath]
      );
    } catch (e: unknown) {
      updateBlockedCode = (e as { code?: string }).code ?? null;
    }
    expect(updateBlockedCode).toBe("42501");

    // Passing mismatched p_file_size against intent is blocked (P0024)
    const regTamMismatchParam = await ownerAClient.rpc("register_expense_attachment_with_intent", {
      p_org_id: orgAId,
      p_intent_id: tamIntentId,
      p_expense_id: expSizeId,
      p_storage_path: tamPath,
      p_file_name: "size-check.pdf",
      p_mime_type: "application/pdf",
      p_file_size: 777,
    });
    expect(regTamMismatchParam.error?.code).toBe("P0024");

    // Simulate out-of-sync intent file_size (777) vs committed storage.objects metadata size (1024) -> P0085 INVALID_ATTACHMENT
    await pgClient.query(
      `UPDATE public.expense_attachment_upload_intents SET file_size = 777 WHERE id = $1::uuid;`,
      [tamIntentId]
    );
    const regTam = await ownerAClient.rpc("register_expense_attachment_with_intent", {
      p_org_id: orgAId,
      p_intent_id: tamIntentId,
      p_expense_id: expSizeId,
      p_storage_path: tamPath,
      p_file_name: "size-check.pdf",
      p_mime_type: "application/pdf",
      p_file_size: 777,
    });
    expect(regTam.error?.code).toBe("P0085");
    expect(regTam.error?.message).toContain("INVALID_ATTACHMENT");
    // Cleanup tampered upload cleanly
    await ownerAClient.rpc("resolve_expense_attachment_upload_intent", {
      p_org_id: orgAId,
      p_intent_id: tamIntentId,
      p_resolution_mode: "authorize_cleanup_uploaded",
    });
    await ownerAClient.storage.from("expense-attachments").remove([tamPath]);
    await ownerAClient.rpc("complete_expense_attachment_upload_cleanup", {
      p_org_id: orgAId,
      p_intent_id: tamIntentId,
    });
  });

  it("Section B: proves storage.objects ACLs + authenticated direct-SQL INSERT with valid intent cannot commit ghost objects or ghost attachments", async () => {
    // 1. Inspect actual PostgreSQL ACLs & table privileges on storage.objects
    const { rows: aclRows } = await pgClient.query<{
      relacl: string[];
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
      auth_can_insert: boolean;
      anon_can_insert: boolean;
    }>(
      `SELECT
         c.relacl::text[] AS relacl,
         c.relrowsecurity,
         c.relforcerowsecurity,
         has_table_privilege('authenticated', 'storage.objects', 'INSERT') AS auth_can_insert,
         has_table_privilege('anon', 'storage.objects', 'INSERT') AS anon_can_insert
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'storage' AND c.relname = 'objects';`
    );
    expect(aclRows[0]!.relrowsecurity).toBe(true);
    // Authenticated MUST hold INSERT ACL because storage-api testPermission runs SET LOCAL ROLE authenticated INSERT probes
    expect(aclRows[0]!.auth_can_insert).toBe(true);
    expect(aclRows[0]!.relacl.some((entry) => entry.startsWith("authenticated="))).toBe(true);

    // 2. Create a valid active expense + valid pending_upload intent
    const { data: catRows } = await ownerAClient
      .from("expense_categories")
      .select("id")
      .eq("organization_id", orgAId)
      .eq("status", "active")
      .limit(1);
    const expRes = await ownerAClient.rpc("create_expense", {
      p_org_id: orgAId,
      p_title: "Section B Direct SQL Expense",
      p_category_id: catRows![0]!.id,
      p_net_amount: 55,
      p_tax_amount: 0,
      p_expense_date: "2026-12-10",
      p_payee_name: "ACL Audit Vendor",
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: "72727272-7272-4272-8272-000000000001",
    });
    expect(expRes.error).toBeNull();
    const expAclId = (expRes.data as { expense_id: string }).expense_id;

    const ghostPath = `${orgAId}/${expAclId}/d2d2d2d2-d2d2-4d2d-8d2d-000000000001-ghost.pdf`;
    const ghostIntentRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
      p_org_id: orgAId,
      p_expense_id: expAclId,
      p_storage_path: ghostPath,
      p_file_name: "ghost.pdf",
      p_mime_type: "application/pdf",
      p_file_size: 256,
    });
    expect(ghostIntentRes.error).toBeNull();
    const ghostIntentId = (ghostIntentRes.data as { intent_id: string }).intent_id;

    // 3. Separate authenticated PostgreSQL session attempts direct SQL INSERT + COMMIT with valid intent
    const authSql = new pg.Client({ connectionString: DB_URL });
    await authSql.connect();
    let commitCode: string | null = null;
    let commitMsg = "";
    try {
      await authSql.query("BEGIN;");
      await authSql.query("SET LOCAL ROLE authenticated;");
      await authSql.query(
        `SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true);`,
        [ownerAId]
      );
      await authSql.query(
        `INSERT INTO storage.objects (bucket_id, name, owner, owner_id, metadata)
         VALUES ('expense-attachments', $1, $2::uuid, $2::text, '{"mimetype":"application/pdf","size":256}'::jsonb);`,
        [ghostPath, ownerAId]
      );
      await authSql.query("COMMIT;");
    } catch (e: unknown) {
      const pgErr = e as { code?: string; message?: string };
      commitCode = pgErr.code ?? null;
      commitMsg = pgErr.message ?? "";
    } finally {
      await authSql.query("ROLLBACK;").catch(() => null);
      await authSql.end();
    }
    expect(commitCode).toBe("42501");
    expect(commitMsg).toContain("Direct SQL INSERT commit into storage.objects for expense-attachments is prohibited");

    // 4. Verify intent remains 'pending_upload' (NOT 'uploaded' or 'registered') and storage.objects has zero rows
    const { rows: intentAfter } = await pgClient.query<{ status: string }>(
      `SELECT status FROM public.expense_attachment_upload_intents WHERE id = $1::uuid;`,
      [ghostIntentId]
    );
    expect(intentAfter[0]?.status).toBe("pending_upload");

    const { rows: ghostObjRows } = await pgClient.query(
      `SELECT id FROM storage.objects WHERE bucket_id = 'expense-attachments' AND name = $1;`,
      [ghostPath]
    );
    expect(ghostObjRows).toHaveLength(0);

    // 5. Attempt registration -> must fail safely without creating an attachment
    const regGhost = await ownerAClient.rpc("register_expense_attachment_with_intent", {
      p_org_id: orgAId,
      p_intent_id: ghostIntentId,
      p_expense_id: expAclId,
      p_storage_path: ghostPath,
      p_file_name: "ghost.pdf",
      p_mime_type: "application/pdf",
      p_file_size: 256,
    });
    expect(regGhost.error?.code).toBe("P0085");
    expect(regGhost.error?.message).toContain("ATTACHMENT_STORAGE_OBJECT_MISSING");

    // 6. Verify Storage download fails and zero ghost attachments exist
    const dlGhost = await adminClient.storage.from("expense-attachments").download(ghostPath);
    expect(dlGhost.error).not.toBeNull();

    const { rows: ghostAttRows } = await pgClient.query(
      `SELECT id FROM public.expense_attachments WHERE storage_path = $1;`,
      [ghostPath]
    );
    expect(ghostAttRows).toHaveLength(0);

    await ownerAClient.rpc("resolve_expense_attachment_upload_intent", {
      p_org_id: orgAId,
      p_intent_id: ghostIntentId,
      p_resolution_mode: "authorize_cleanup_uploaded",
    });
  });

  it("Section C (Option 2): blocks all TUS creation & existing-session PATCH requests before staging bytes while preserving normal Storage uploads", async () => {
    const { data: catRows } = await ownerAClient
      .from("expense_categories")
      .select("id")
      .eq("organization_id", orgAId)
      .eq("status", "active")
      .limit(1);
    const expRes = await ownerAClient.rpc("create_expense", {
      p_org_id: orgAId,
      p_title: "Section C TUS Disabled Expense",
      p_category_id: catRows![0]!.id,
      p_net_amount: 95,
      p_tax_amount: 0,
      p_expense_date: "2026-12-10",
      p_payee_name: "TUS Disabled Vendor",
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: "73737373-7373-4373-8373-000000000001",
    });
    expect(expRes.error).toBeNull();
    const expTusId = (expRes.data as { expense_id: string }).expense_id;

    const { data: sessData } = await ownerAClient.auth.getSession();
    const token = sessData.session!.access_token;
    const tusEndpoint = `${SUPABASE_URL}/storage/v1/upload/resumable`;
    const encodeB64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
    const tusMetaHeader = (objectName: string) =>
      [
        `bucketName ${encodeB64("expense-attachments")}`,
        `objectName ${encodeB64(objectName)}`,
        `contentType ${encodeB64("application/pdf")}`,
        `cacheControl ${encodeB64("3600")}`,
      ].join(",");

    // 1. TUS POST without intent -> 403 Denied, zero staging files
    const noIntentTusPath = `${orgAId}/${expTusId}/d3d3d3d3-d3d3-4d3d-8d3d-000000000001-no-intent-tus.pdf`;
    const tusNoIntentRes = await fetch(tusEndpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: ANON_KEY,
        "Tus-Resumable": "1.0.0",
        "Upload-Length": "32",
        "Upload-Metadata": tusMetaHeader(noIntentTusPath),
      },
    });
    expect(tusNoIntentRes.status).toBe(403);

    // 2. TUS POST WITH valid pending_upload intent AND exact Upload-Length -> STILL 403 Denied (TUS blocked!), zero staging bytes
    const tusPath = `${orgAId}/${expTusId}/d3d3d3d3-d3d3-4d3d-8d3d-000000000002-tus-blocked.pdf`;
    const tusPayload = Buffer.from("%PDF-1.4\n%Non-TUS payload bytes 1234567890", "utf8");
    const tusIntentRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
      p_org_id: orgAId,
      p_expense_id: expTusId,
      p_storage_path: tusPath,
      p_file_name: "tus-blocked.pdf",
      p_mime_type: "application/pdf",
      p_file_size: tusPayload.length,
    });
    expect(tusIntentRes.error).toBeNull();
    const tusIntentId = (tusIntentRes.data as { intent_id: string }).intent_id;

    const tusWithIntentRes = await fetch(tusEndpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: ANON_KEY,
        "Tus-Resumable": "1.0.0",
        "Upload-Length": String(tusPayload.length),
        "Upload-Metadata": tusMetaHeader(tusPath),
      },
    });
    expect(tusWithIntentRes.status).toBe(403);

    const tusDeferRes = await fetch(tusEndpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: ANON_KEY,
        "Tus-Resumable": "1.0.0",
        "Upload-Defer-Length": "1",
        "Upload-Metadata": tusMetaHeader(tusPath),
      },
    });
    expect(tusDeferRes.status).toBe(403);

    const stagedCountAfterPost = execFileSync(
      "docker",
      ["exec", "supabase_storage_BizFlow-AI", "sh", "-c", `find /mnt -path "*${expTusId}*" 2>/dev/null | wc -l`],
      { encoding: "utf8" }
    ).trim();
    expect(Number(stagedCountAfterPost)).toBe(0);

    // 3. Existing-session TUS PATCH attempt against a pre-existing FileStore session -> 403 Denied, zero new bytes written
    const fakeVer = "e1e1e1e1-e1e1-4e1e-8e1e-000000000001";
    const tusUploadId = `stub/expense-attachments/${tusPath}/${fakeVer}`;
    const b64UploadToken = Buffer.from(`expense-attachments/${tusPath}/${fakeVer}`, "utf8").toString("base64url");
    try {
      const sidecar = JSON.stringify({
        id: tusUploadId,
        size: tusPayload.length,
        offset: 16,
        metadata: {
          bucketName: "expense-attachments",
          objectName: tusPath,
          contentType: "application/pdf",
          cacheControl: "no-cache",
        },
        creation_date: new Date().toISOString(),
      });
      execFileSync(
        "docker",
        [
          "exec",
          "supabase_storage_BizFlow-AI",
          "node",
          "-e",
          `const fs=require("fs"),p=require("path");const f=${JSON.stringify("/mnt/stub/" + tusUploadId)};fs.mkdirSync(p.dirname(f),{recursive:true});fs.writeFileSync(f,Buffer.alloc(16,65));fs.writeFileSync(f+".json",${JSON.stringify(sidecar)});`,
        ],
        { stdio: "ignore" }
      );

      const patchExistingRes = await fetch(`${tusEndpoint}/${b64UploadToken}`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          apikey: ANON_KEY,
          "Tus-Resumable": "1.0.0",
          "Upload-Offset": "16",
          "Content-Type": "application/offset+octet-stream",
        },
        body: new Uint8Array(tusPayload.subarray(16)),
      });
      expect(patchExistingRes.status).toBe(403);

      const stagedByteLen = execFileSync(
        "docker",
        ["exec", "supabase_storage_BizFlow-AI", "sh", "-c", `wc -c < "/mnt/stub/${tusUploadId}"`],
        { encoding: "utf8" }
      ).trim();
      expect(Number(stagedByteLen)).toBe(16);
    } finally {
      execFileSync(
        "docker",
        [
          "exec",
          "supabase_storage_BizFlow-AI",
          "sh",
          "-c",
          `find /mnt -path "*${expTusId}*" -delete 2>/dev/null; rm -rf "/mnt/stub/stub/expense-attachments/${orgAId}" "/mnt/stub/expense-attachments/${orgAId}" 2>/dev/null; true`,
        ],
        { stdio: "ignore" }
      );
    }

    // Direct signed-TUS GUC check via SQL also returns FALSE
    const authConn = new pg.Client({ connectionString: DB_URL });
    await authConn.connect();
    try {
      await authConn.query("BEGIN;");
      await authConn.query("SET LOCAL ROLE authenticated;");
      await authConn.query(
        `SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true),
                set_config('storage.operation', 'storage.tus.upload.part_signed', true),
                set_config('request.path', '/upload/resumable/sign/abc', true);`,
        [ownerAId]
      );
      const { rows } = await authConn.query<{ allowed: boolean }>(
        `SELECT public.can_insert_expense_storage_object($1, 'application/pdf', NULL, $2, $3::uuid, $3::text) AS allowed;`,
        [tusPath, String(tusPayload.length), ownerAId]
      );
      expect(rows[0]?.allowed).toBe(false);
      await authConn.query("ROLLBACK;");
    } finally {
      await authConn.query("ROLLBACK;").catch(() => null);
      await authConn.end();
    }

    // 4. Ordinary non-resumable Storage API upload with that same valid intent STILL succeeds & registers cleanly
    uploadedPaths.push(tusPath);
    const stdUploadRes = await ownerAClient.storage.from("expense-attachments").upload(tusPath, tusPayload, {
      contentType: "application/pdf",
      upsert: false,
    });
    expect(stdUploadRes.error).toBeNull();
    const regStdRes = await ownerAClient.rpc("register_expense_attachment_with_intent", {
      p_org_id: orgAId,
      p_intent_id: tusIntentId,
      p_expense_id: expTusId,
      p_storage_path: tusPath,
      p_file_name: "tus-blocked.pdf",
      p_mime_type: "application/pdf",
      p_file_size: tusPayload.length,
    });
    expect(regStdRes.error).toBeNull();

    // 5. Bounded unresolved-intent cap (max 10 per expense) + purge capacity recovery still enforce cleanly
    const capExpRes = await ownerAClient.rpc("create_expense", {
      p_org_id: orgAId,
      p_title: "Section C Intent Cap Expense",
      p_category_id: catRows![0]!.id,
      p_net_amount: 50,
      p_tax_amount: 0,
      p_expense_date: "2026-12-10",
      p_payee_name: "Cap Vendor",
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: "74747474-7474-4474-8474-000000000001",
    });
    expect(capExpRes.error).toBeNull();
    const expCapId = (capExpRes.data as { expense_id: string }).expense_id;

    const capIntentIds: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const capPath = `${orgAId}/${expCapId}/d4d4d4d4-d4d4-4d4d-8d4d-${String(i).padStart(12, "0")}-cap.pdf`;
      const capRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_expense_id: expCapId,
        p_storage_path: capPath,
        p_file_name: `cap-${i}.pdf`,
        p_mime_type: "application/pdf",
        p_file_size: 128,
      });
      expect(capRes.error).toBeNull();
      capIntentIds.push((capRes.data as { intent_id: string }).intent_id);
    }

    const eleventhRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
      p_org_id: orgAId,
      p_expense_id: expCapId,
      p_storage_path: `${orgAId}/${expCapId}/d4d4d4d4-d4d4-4d4d-8d4d-000000000011-cap.pdf`,
      p_file_name: "cap-11.pdf",
      p_mime_type: "application/pdf",
      p_file_size: 128,
    });
    expect(eleventhRes.error?.code).toBe("P0085");
    expect(eleventhRes.error?.message).toContain("UPLOAD_INTENT_LIMIT_EXCEEDED");

    await pgClient.query(
      `UPDATE public.expense_attachment_upload_intents SET upload_expires_at = now() - interval '1 minute' WHERE id = ANY($1::uuid[]);`,
      [capIntentIds]
    );
    const capStagingDir = await fs.mkdtemp(path.join(os.tmpdir(), "bizflow-cap-staging-"));
    try {
      const liveIntentPurge = await purgeAbandonedExpenseUploads(adminClient, pgClient, {
        dryRun: false,
        organizationId: orgAId,
        tusStagingDir: capStagingDir,
      });
      expect(liveIntentPurge.cleanedIntents).toBeGreaterThanOrEqual(10);
    } finally {
      await fs.rm(capStagingDir, { recursive: true, force: true }).catch(() => null);
    }
  });

  it("Section D: eliminates purge-vs-registration race and verifies lock-ordered worker cleanup, overlap, and crash recovery", async () => {
    const workerStagingDir = await fs.mkdtemp(path.join(os.tmpdir(), "bizflow-worker-d-"));
    try {
    const { data: catRows } = await ownerAClient
      .from("expense_categories")
      .select("id")
      .eq("organization_id", orgAId)
      .eq("status", "active")
      .limit(1);
    const catId = catRows![0]!.id;
    const payload = Buffer.from("%PDF-1.4\n%Section D Concurrency Safe Cleanup\n", "utf8");

    const expRes = await ownerAClient.rpc("create_expense", {
      p_org_id: orgAId,
      p_title: "Section D Race Expense",
      p_category_id: catId,
      p_net_amount: 140,
      p_tax_amount: 0,
      p_expense_date: "2026-12-10",
      p_payee_name: "Concurrency Vendor",
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: "75757575-7575-4575-8575-000000000001",
    });
    expect(expRes.error).toBeNull();
    const expRaceId = (expRes.data as { expense_id: string }).expense_id;

    async function stageExpiredUpload(tag: string): Promise<{ intentId: string; storagePath: string }> {
      const storagePath = `${orgAId}/${expRaceId}/e5e5e5e5-e5e5-4e5e-8e5e-${tag.padStart(12, "0")}.pdf`;
      uploadedPaths.push(storagePath);
      const intentRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_expense_id: expRaceId,
        p_storage_path: storagePath,
        p_file_name: `${tag}.pdf`,
        p_mime_type: "application/pdf",
        p_file_size: payload.length,
      });
      expect(intentRes.error).toBeNull();
      const intentId = (intentRes.data as { intent_id: string }).intent_id;
      const up = await ownerAClient.storage.from("expense-attachments").upload(storagePath, payload, {
        contentType: "application/pdf",
      });
      expect(up.error).toBeNull();
      await pgClient.query(
        `UPDATE public.expense_attachment_upload_intents SET upload_expires_at = now() - interval '2 minutes' WHERE id = $1::uuid;`,
        [intentId]
      );
      return { intentId, storagePath };
    }

    async function openWorkerPg(): Promise<{ client: pg.Client; pid: number }> {
      const client = new pg.Client({ connectionString: DB_URL });
      await client.connect();
      await client.query("BEGIN;");
      const { rows } = await client.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid;`);
      return { client, pid: rows[0]!.pid };
    }

    async function openUserPg(userId: string): Promise<{ client: pg.Client; pid: number }> {
      const client = new pg.Client({ connectionString: DB_URL });
      await client.connect();
      await client.query("BEGIN;");
      await client.query("SET LOCAL ROLE authenticated;");
      await client.query(
        `SELECT set_config('request.jwt.claims', json_build_object('sub', $1::text, 'role', 'authenticated')::text, true);`,
        [userId]
      );
      const { rows } = await client.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid;`);
      return { client, pid: rows[0]!.pid };
    }

    async function waitLock(pid: number): Promise<void> {
      for (let i = 0; i < 120; i++) {
        const { rows } = await pgClient.query<{ state: string; wait_event_type: string | null }>(
          `SELECT state, wait_event_type FROM pg_stat_activity WHERE pid = $1;`,
          [pid]
        );
        if (rows[0]?.state === "active" && rows[0]?.wait_event_type === "Lock") {
          return;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for PostgreSQL Lock on pid ${pid}`);
    }

    // 1. Authenticated users CANNOT invoke system cleanup RPCs (42501)
    const denyAuthList = await ownerAClient.rpc("list_abandoned_expense_upload_candidates", { p_org_id: orgAId });
    expect(denyAuthList.error).not.toBeNull();
    const denyAuthCleanup = await ownerAClient.rpc("authorize_system_expense_upload_cleanup", {
      p_storage_path: `${orgAId}/${expRaceId}/dummy.pdf`,
    });
    expect(denyAuthCleanup.error).not.toBeNull();

    // 2. Race A: Registration acquires lock first; purge waits on lock; registration commits; purge preserves object
    const case1 = await stageExpiredUpload("case1");
    {
      const sessReg = await openUserPg(ownerAId);
      const sessPurge = await openWorkerPg();
      try {
        const regRes = await sessReg.client.query<{ res: { attachment_id: string } }>(
          `SELECT public.register_expense_attachment_with_intent($1::uuid, $2::uuid, $3::uuid, $4, 'case1.pdf', 'application/pdf', $5::bigint) AS res;`,
          [orgAId, case1.intentId, expRaceId, case1.storagePath, payload.length]
        );
        expect(regRes.rows[0]!.res.attachment_id).toBeTruthy();

        const purgePromise = sessPurge.client.query<{ res: { action: string; cleanup_authorized: boolean } }>(
          `SELECT public.authorize_system_expense_upload_cleanup($1::uuid, NULL, 10, false, false, now()) AS res;`,
          [case1.intentId]
        );

        await waitLock(sessPurge.pid);
        await sessReg.client.query("COMMIT;");

        const purgeDecision = await purgePromise;
        await sessPurge.client.query("COMMIT;");
        expect(purgeDecision.rows[0]!.res.action).toBe("skip_registered");
        expect(purgeDecision.rows[0]!.res.cleanup_authorized).toBe(false);
      } finally {
        await sessReg.client.query("ROLLBACK;").catch(() => null);
        await sessPurge.client.query("ROLLBACK;").catch(() => null);
        await sessReg.client.end();
        await sessPurge.client.end();
      }

      // Full worker pass also preserves the newly registered attachment & real Storage bytes
      const postWorker = await purgeAbandonedExpenseUploads(adminClient, pgClient, {
        dryRun: false,
        organizationId: orgAId,
        tusStagingDir: workerStagingDir,
      });
      expect(postWorker.removedStorageObjects).not.toContain(case1.storagePath);
      const dlPreserved = await adminClient.storage.from("expense-attachments").download(case1.storagePath);
      expect(dlPreserved.error).toBeNull();
      expect(Buffer.from(await dlPreserved.data!.arrayBuffer()).equals(payload)).toBe(true);
    }

    // 3. Race B: Purge acquires lock first; registration waits; registration fails after cleanup authorization
    const case2 = await stageExpiredUpload("case2");
    {
      const sessPurge = await openWorkerPg();
      const sessReg = await openUserPg(ownerAId);
      try {
        const pAuth = await sessPurge.client.query<{ res: { action: string; cleanup_authorized: boolean } }>(
          `SELECT public.authorize_system_expense_upload_cleanup($1::uuid, NULL, 10, false, false, now()) AS res;`,
          [case2.intentId]
        );
        expect(pAuth.rows[0]!.res.action).toBe("authorize_cleanup");
        expect(pAuth.rows[0]!.res.cleanup_authorized).toBe(true);

        const regResultPromise = sessReg.client
          .query(
            `SELECT public.register_expense_attachment_with_intent($1::uuid, $2::uuid, $3::uuid, $4, 'case2.pdf', 'application/pdf', $5::bigint) AS res;`,
            [orgAId, case2.intentId, expRaceId, case2.storagePath, payload.length]
          )
          .then(
            () => ({ ok: true as const, code: null as string | null, message: "" }),
            (err: unknown) => ({
              ok: false as const,
              code: (err as { code?: string }).code ?? null,
              message: (err as { message?: string }).message ?? "",
            })
          );

        await waitLock(sessReg.pid);
        await sessPurge.client.query("COMMIT;");

        const regOutcome = await regResultPromise;
        expect(regOutcome.ok).toBe(false);
        expect(regOutcome.code).toBe("P0085");
        expect(regOutcome.message).toContain("ATTACHMENT_INTENT_CANCELLED");
      } finally {
        await sessPurge.client.query("ROLLBACK;").catch(() => null);
        await sessReg.client.query("ROLLBACK;").catch(() => null);
        await sessPurge.client.end();
        await sessReg.client.end();
      }

      // Complete cleanup via worker & prove object and intent are cleaned up
      const fin2 = await purgeAbandonedExpenseUploads(adminClient, pgClient, {
        dryRun: false,
        organizationId: orgAId,
        tusStagingDir: workerStagingDir,
      });
      expect(fin2.removedStorageObjects).toContain(case2.storagePath);
      const dlGone2 = await adminClient.storage.from("expense-attachments").download(case2.storagePath);
      expect(dlGone2.error).not.toBeNull();
    }

    // 4. Race C: Registration rolls back while purge waits -> purge safely completes cleanup
    const case3 = await stageExpiredUpload("case3");
    {
      const sessReg = await openUserPg(ownerAId);
      const sessPurge = await openWorkerPg();
      try {
        await sessReg.client.query(
          `SELECT public.register_expense_attachment_with_intent($1::uuid, $2::uuid, $3::uuid, $4, 'case3.pdf', 'application/pdf', $5::bigint) AS res;`,
          [orgAId, case3.intentId, expRaceId, case3.storagePath, payload.length]
        );

        const purgePromise = sessPurge.client.query<{ res: { action: string; cleanup_authorized: boolean } }>(
          `SELECT public.authorize_system_expense_upload_cleanup($1::uuid, NULL, 10, false, false, now()) AS res;`,
          [case3.intentId]
        );

        await waitLock(sessPurge.pid);
        await sessReg.client.query("ROLLBACK;");

        const pDecision = await purgePromise;
        await sessPurge.client.query("COMMIT;");
        expect(pDecision.rows[0]!.res.action).toBe("authorize_cleanup");
        expect(pDecision.rows[0]!.res.cleanup_authorized).toBe(true);
      } finally {
        await sessReg.client.query("ROLLBACK;").catch(() => null);
        await sessPurge.client.query("ROLLBACK;").catch(() => null);
        await sessReg.client.end();
        await sessPurge.client.end();
      }

      const fin3 = await purgeAbandonedExpenseUploads(adminClient, pgClient, {
        dryRun: false,
        organizationId: orgAId,
        tusStagingDir: workerStagingDir,
      });
      expect(fin3.removedStorageObjects).toContain(case3.storagePath);
      const dlGone3 = await adminClient.storage.from("expense-attachments").download(case3.storagePath);
      expect(dlGone3.error).not.toBeNull();
    }

    // 5. Concurrent attachment deletion (begin_expense_attachment_delete) vs upload cleanup -> cleanup skips registered
    {
      const { rows: att1Rows } = await pgClient.query<{ id: string }>(
        `SELECT id FROM public.expense_attachments WHERE storage_path = $1;`,
        [case1.storagePath]
      );
      const att1Id = att1Rows[0]!.id;

      const sessDel = await openUserPg(ownerAId);
      const sessPurge = await openWorkerPg();
      try {
        const beginDel = await sessDel.client.query<{ res: { success: boolean; deletion_requested_at: string } }>(
          `SELECT public.begin_expense_attachment_delete($1::uuid, $2::uuid) AS res;`,
          [orgAId, att1Id]
        );
        expect(beginDel.rows[0]!.res.success).toBe(true);
        expect(beginDel.rows[0]!.res.deletion_requested_at).toBeTruthy();

        const purgePromise = sessPurge.client.query<{ res: { action: string; cleanup_authorized: boolean } }>(
          `SELECT public.authorize_system_expense_upload_cleanup($1::uuid, $2::text, 10, false, false, now()) AS res;`,
          [case1.intentId, case1.storagePath]
        );
        await waitLock(sessPurge.pid);
        await sessDel.client.query("COMMIT;");

        const decision = await purgePromise;
        await sessPurge.client.query("COMMIT;");
        expect(decision.rows[0]!.res.action).toBe("skip_registered");
        expect(decision.rows[0]!.res.cleanup_authorized).toBe(false);
      } finally {
        await sessDel.client.query("ROLLBACK;").catch(() => null);
        await sessPurge.client.query("ROLLBACK;").catch(() => null);
        await sessDel.client.end();
        await sessPurge.client.end();
      }

      // Abort delete so case1 remains intact & registered
      await ownerAClient.rpc("abort_expense_attachment_delete", {
        p_org_id: orgAId,
        p_attachment_id: att1Id,
      });
      const dlStillAlive = await adminClient.storage.from("expense-attachments").download(case1.storagePath);
      expect(dlStillAlive.error).toBeNull();
    }

    // 6. Overlapping concurrent cleanup workers processing the exact same expired intent -> exactly once finalized, zero error
    const case4 = await stageExpiredUpload("case4");
    {
      const workerPg1 = new pg.Client({ connectionString: DB_URL });
      const workerPg2 = new pg.Client({ connectionString: DB_URL });
      await workerPg1.connect();
      await workerPg2.connect();
      try {
        const [r1, r2] = await Promise.all([
          purgeAbandonedExpenseUploads(adminClient, workerPg1, {
            dryRun: false,
            organizationId: orgAId,
            tusStagingDir: workerStagingDir,
          }),
          purgeAbandonedExpenseUploads(adminClient, workerPg2, {
            dryRun: false,
            organizationId: orgAId,
            tusStagingDir: workerStagingDir,
          }),
        ]);
        expect(r1.failedStorageObjects).toHaveLength(0);
        expect(r2.failedStorageObjects).toHaveLength(0);
        expect(r1.cleanedIntents + r2.cleanedIntents).toBe(1);

        const { rows: c4Intent } = await pgClient.query<{ status: string }>(
          `SELECT status FROM public.expense_attachment_upload_intents WHERE id = $1::uuid;`,
          [case4.intentId]
        );
        expect(c4Intent[0]?.status).toBe("cleaned_up");
        const dlGone4 = await adminClient.storage.from("expense-attachments").download(case4.storagePath);
        expect(dlGone4.error).not.toBeNull();
      } finally {
        await workerPg1.end();
        await workerPg2.end();
      }
    }

    // 7. Partial failure / finalize refusal while Storage bytes remain & safe recovery after Storage remove succeeds
    const case5 = await stageExpiredUpload("case5");
    {
      // Authorize cleanup -> status = 'cleanup_authorized'
      const { rows: auth5 } = await pgClient.query<{ res: { cleanup_authorized: boolean } }>(
        `SELECT public.authorize_system_expense_upload_cleanup($1::uuid, NULL, 10, false, false, now()) AS res;`,
        [case5.intentId]
      );
      expect(auth5[0]!.res.cleanup_authorized).toBe(true);

      // Finalize BEFORE Storage removal MUST refuse (intent stays 'cleanup_authorized')
      const { rows: finPremature } = await pgClient.query<{
        res: { finalized: boolean; status: string; reason: string };
      }>(
        `SELECT public.finalize_system_expense_upload_cleanup($1::uuid, false) AS res;`,
        [case5.intentId]
      );
      expect(finPremature[0]!.res.finalized).toBe(false);
      expect(finPremature[0]!.res.status).toBe("cleanup_authorized");
      expect(finPremature[0]!.res.reason).toBe("ATTACHMENT_STORAGE_DELETE_INCOMPLETE");

      // Storage remove succeeds, crash before finalize (intent still 'cleanup_authorized') -> next worker run safely recovers to 'cleaned_up'
      const rm5 = await adminClient.storage.from("expense-attachments").remove([case5.storagePath]);
      expect(rm5.error).toBeNull();
      const recoverRun = await purgeAbandonedExpenseUploads(adminClient, pgClient, {
        dryRun: false,
        organizationId: orgAId,
        tusStagingDir: workerStagingDir,
      });
      expect(recoverRun.cleanedIntents).toBeGreaterThanOrEqual(1);
      const { rows: c5After } = await pgClient.query<{ status: string }>(
        `SELECT status FROM public.expense_attachment_upload_intents WHERE id = $1::uuid;`,
        [case5.intentId]
      );
      expect(c5After[0]?.status).toBe("cleaned_up");
    }

    // 8. Final check: registered attachment case1 still intact with physical Storage bytes; default dryRun does not mutate;
    //    tusStagingDir never touches registered paths or files outside root
    const tmpSafeDir = await fs.mkdtemp(path.join(os.tmpdir(), "bizflow-tus-safe-"));
    try {
      const regStaging = path.join(tmpSafeDir, "stub", "expense-attachments", case1.storagePath, "ver-reg-1");
      await fs.mkdir(path.dirname(regStaging), { recursive: true });
      await fs.writeFile(regStaging, payload);
      await fs.writeFile(
        `${regStaging}.json`,
        JSON.stringify({ creation_date: "2020-01-01T00:00:00Z" })
      );

      const defaultDry = await purgeAbandonedExpenseUploads(adminClient, pgClient, {
        organizationId: orgAId,
        tusStagingDir: tmpSafeDir,
        maxTusAgeMs: 1000,
      });
      expect(defaultDry.dryRun).toBe(true);
      expect(defaultDry.removedTusFiles).toHaveLength(0);
      expect(defaultDry.skippedActivePaths).toBeGreaterThanOrEqual(1);

      const liveSafe = await purgeAbandonedExpenseUploads(adminClient, pgClient, {
        dryRun: false,
        organizationId: orgAId,
        tusStagingDir: tmpSafeDir,
        maxTusAgeMs: 1000,
      });
      expect(liveSafe.removedTusFiles).toHaveLength(0);
      await expect(fs.stat(regStaging)).resolves.toBeDefined();
    } finally {
      await fs.rm(tmpSafeDir, { recursive: true, force: true }).catch(() => null);
    }

    const dlFinal = await adminClient.storage.from("expense-attachments").download(case1.storagePath);
    expect(dlFinal.error).toBeNull();
    expect(Buffer.from(await dlFinal.data!.arrayBuffer()).equals(payload)).toBe(true);
    } finally {
      await fs.rm(workerStagingDir, { recursive: true, force: true }).catch(() => null);
    }
  });

  it("F006-P7-05: enforces fail-closed TUS staging validation, post-deletion re-scan, orphaned sidecar removal, and outside-root safety", async () => {
    const { data: catRows } = await ownerAClient
      .from("expense_categories")
      .select("id")
      .eq("organization_id", orgAId)
      .eq("status", "active")
      .limit(1);
    const catId = catRows![0]!.id;
    const payload = Buffer.from("%PDF-1.4\n%F006-P7-05 Fail-Closed TUS Staging\n", "utf8");

    const expRes = await ownerAClient.rpc("create_expense", {
      p_org_id: orgAId,
      p_title: "F006-P7-05 Staging Expense",
      p_category_id: catId,
      p_net_amount: 75,
      p_tax_amount: 0,
      p_expense_date: "2026-12-11",
      p_payee_name: "Fail-Closed Vendor",
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: "76767676-7676-4676-8676-000000000001",
    });
    expect(expRes.error).toBeNull();
    const expId = (expRes.data as { expense_id: string }).expense_id;

    async function createExpiredUploaded(tag: string): Promise<{ intentId: string; storagePath: string }> {
      const storagePath = `${orgAId}/${expId}/f6f6f6f6-f6f6-4f6f-8f6f-${tag.padStart(12, "0")}.pdf`;
      uploadedPaths.push(storagePath);
      const intentRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_expense_id: expId,
        p_storage_path: storagePath,
        p_file_name: `${tag}.pdf`,
        p_mime_type: "application/pdf",
        p_file_size: payload.length,
      });
      expect(intentRes.error).toBeNull();
      const intentId = (intentRes.data as { intent_id: string }).intent_id;
      const up = await ownerAClient.storage.from("expense-attachments").upload(storagePath, payload, {
        contentType: "application/pdf",
      });
      expect(up.error).toBeNull();
      await pgClient.query(
        `UPDATE public.expense_attachment_upload_intents SET upload_expires_at = now() - interval '2 minutes' WHERE id = $1::uuid;`,
        [intentId]
      );
      return { intentId, storagePath };
    }

    // 1. Destructive cleanup without tusStagingDir (omitted or blank) MUST fail closed before any DB transition
    const t1 = await createExpiredUploaded("p705t1");
    await expect(
      purgeAbandonedExpenseUploads(adminClient, pgClient, {
        dryRun: false,
        organizationId: orgAId,
      })
    ).rejects.toThrow(/tusStagingDir is required/);
    await expect(
      purgeAbandonedExpenseUploads(adminClient, pgClient, {
        dryRun: false,
        organizationId: orgAId,
        tusStagingDir: "   ",
      })
    ).rejects.toThrow(/tusStagingDir is required/);

    const { rows: t1AfterNoDir } = await pgClient.query<{ status: string }>(
      `SELECT status FROM public.expense_attachment_upload_intents WHERE id = $1::uuid;`,
      [t1.intentId]
    );
    expect(t1AfterNoDir[0]?.status).toBe("uploaded");
    const dlT1 = await adminClient.storage.from("expense-attachments").download(t1.storagePath);
    expect(dlT1.error).toBeNull();

    // 2. Missing, file (non-directory), and unreadable staging roots MUST fail closed before any DB transition
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), "bizflow-p705-"));
    try {
      const missingDir = path.join(tempBase, "does-not-exist");
      await expect(
        purgeAbandonedExpenseUploads(adminClient, pgClient, {
          dryRun: false,
          organizationId: orgAId,
          tusStagingDir: missingDir,
        })
      ).rejects.toThrow();

      const fileAsDir = path.join(tempBase, "not-a-dir.txt");
      await fs.writeFile(fileAsDir, "not a dir");
      await expect(
        purgeAbandonedExpenseUploads(adminClient, pgClient, {
          dryRun: false,
          organizationId: orgAId,
          tusStagingDir: fileAsDir,
        })
      ).rejects.toThrow(/not a directory/);

      // Symlink as staging root MUST fail closed
      const realSub = path.join(tempBase, "real-root");
      const symlinkRoot = path.join(tempBase, "symlink-root");
      await fs.mkdir(realSub, { recursive: true });
      let symlinkCreated = false;
      try {
        await fs.symlink(realSub, symlinkRoot, "junction");
        symlinkCreated = true;
      } catch {
        // Windows unprivileged symlink creation may require Developer Mode; skip only if OS disallows creating symlink
      }
      if (symlinkCreated) {
        await expect(
          purgeAbandonedExpenseUploads(adminClient, pgClient, {
            dryRun: false,
            organizationId: orgAId,
            tusStagingDir: symlinkRoot,
          })
        ).rejects.toThrow(/symbolic link/);
      }

      // Unreadable staging root MUST fail closed before any DB transition
      const unreadableRoot = path.join(tempBase, "unreadable-root");
      await fs.mkdir(unreadableRoot, { recursive: true });
      let readDenied = false;
      try {
        if (process.platform === "win32") {
          execFileSync("icacls", [unreadableRoot, "/deny", "*S-1-1-0:(RD)"], { stdio: "ignore" });
          readDenied = true;
        } else {
          await fs.chmod(unreadableRoot, 0o000);
          readDenied = true;
        }
      } catch {
        readDenied = false;
      }
      if (readDenied) {
        try {
          await expect(
            purgeAbandonedExpenseUploads(adminClient, pgClient, {
              dryRun: false,
              organizationId: orgAId,
              tusStagingDir: unreadableRoot,
            })
          ).rejects.toThrow();
        } finally {
          if (process.platform === "win32") {
            execFileSync("icacls", [unreadableRoot, "/remove:d", "*S-1-1-0"], { stdio: "ignore" });
          } else {
            await fs.chmod(unreadableRoot, 0o755);
          }
        }
      }

      // Intent t1 is STILL 'uploaded' and Storage bytes are intact after all failed root validations
      const { rows: t1AfterInvalidRoots } = await pgClient.query<{ status: string }>(
        `SELECT status FROM public.expense_attachment_upload_intents WHERE id = $1::uuid;`,
        [t1.intentId]
      );
      expect(t1AfterInvalidRoots[0]?.status).toBe("uploaded");

      // 3. Dry-run with staged data + sidecar remains completely non-mutating
      const stagingRoot = path.join(tempBase, "staging");
      await fs.mkdir(stagingRoot, { recursive: true });
      const t1Data = path.join(stagingRoot, "stub", "expense-attachments", t1.storagePath, "ver-1");
      const t1Sidecar = `${t1Data}.json`;
      await fs.mkdir(path.dirname(t1Data), { recursive: true });
      await fs.writeFile(t1Data, payload.subarray(0, 10));
      await fs.writeFile(t1Sidecar, JSON.stringify({ creation_date: "2026-12-01T00:00:00Z" }));

      const dryRes = await purgeAbandonedExpenseUploads(adminClient, pgClient, {
        dryRun: true,
        organizationId: orgAId,
        tusStagingDir: stagingRoot,
      });
      expect(dryRes.dryRun).toBe(true);
      expect(dryRes.removedStorageObjects).toContain(t1.storagePath);
      expect(dryRes.removedTusFiles.length).toBeGreaterThanOrEqual(2);
      await expect(fs.stat(t1Data)).resolves.toBeDefined();
      await expect(fs.stat(t1Sidecar)).resolves.toBeDefined();
      const { rows: t1DryStatus } = await pgClient.query<{ status: string }>(
        `SELECT status FROM public.expense_attachment_upload_intents WHERE id = $1::uuid;`,
        [t1.intentId]
      );
      expect(t1DryStatus[0]?.status).toBe("uploaded");

      // Live cleanup removes Storage object, data file, AND sidecar, verifies absence, and finalizes to 'cleaned_up'
      const cleanT1 = await purgeAbandonedExpenseUploads(adminClient, pgClient, {
        dryRun: false,
        organizationId: orgAId,
        tusStagingDir: stagingRoot,
      });
      expect(cleanT1.cleanedIntents).toBeGreaterThanOrEqual(1);
      await expect(fs.stat(t1Data)).rejects.toThrow();
      await expect(fs.stat(t1Sidecar)).rejects.toThrow();
      const { rows: t1DoneStatus } = await pgClient.query<{ status: string }>(
        `SELECT status FROM public.expense_attachment_upload_intents WHERE id = $1::uuid;`,
        [t1.intentId]
      );
      expect(t1DoneStatus[0]?.status).toBe("cleaned_up");

      // 4. Orphaned .json sidecar (without data file) + registered path & outside-root protection
      const regPath = `${orgAId}/${expId}/f6f6f6f6-f6f6-4f6f-8f6f-000000000002-reg.pdf`;
      uploadedPaths.push(regPath);
      const regIntentRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_expense_id: expId,
        p_storage_path: regPath,
        p_file_name: "reg.pdf",
        p_mime_type: "application/pdf",
        p_file_size: payload.length,
      });
      expect(regIntentRes.error).toBeNull();
      const regIntentId = (regIntentRes.data as { intent_id: string }).intent_id;
      await ownerAClient.storage.from("expense-attachments").upload(regPath, payload, {
        contentType: "application/pdf",
      });
      const regCommit = await ownerAClient.rpc("register_expense_attachment_with_intent", {
        p_org_id: orgAId,
        p_intent_id: regIntentId,
        p_expense_id: expId,
        p_storage_path: regPath,
        p_file_name: "reg.pdf",
        p_mime_type: "application/pdf",
        p_file_size: payload.length,
      });
      expect(regCommit.error).toBeNull();

      const tOrphanSidecar = await createExpiredUploaded("p705sidecar");
      const orphanSidecarFile = path.join(
        stagingRoot,
        "stub",
        "expense-attachments",
        tOrphanSidecar.storagePath,
        "ver-orphan-only.json"
      );
      const regStagedFile = path.join(stagingRoot, "stub", "expense-attachments", regPath, "ver-reg");
      const outsideFile = path.join(tempBase, "outside-secret.txt");
      await fs.mkdir(path.dirname(orphanSidecarFile), { recursive: true });
      await fs.mkdir(path.dirname(regStagedFile), { recursive: true });
      await fs.writeFile(orphanSidecarFile, JSON.stringify({ creation_date: "2026-12-01T00:00:00Z" }));
      await fs.writeFile(regStagedFile, payload);
      await fs.writeFile(outsideFile, "do-not-delete");

      const sidecarPurge = await purgeAbandonedExpenseUploads(adminClient, pgClient, {
        dryRun: false,
        organizationId: orgAId,
        tusStagingDir: stagingRoot,
      });
      expect(sidecarPurge.cleanedIntents).toBeGreaterThanOrEqual(1);
      await expect(fs.stat(orphanSidecarFile)).rejects.toThrow();
      await expect(fs.stat(regStagedFile)).resolves.toBeDefined();
      await expect(fs.stat(outsideFile)).resolves.toBeDefined();

      // 5. Staging file appearing/remaining AFTER the initial scan MUST prevent finalization (stays 'cleanup_authorized')
      const tLate = await createExpiredUploaded("p705late");
      const lateStagingFile = path.join(stagingRoot, "stub", "expense-attachments", tLate.storagePath, "ver-late");
      const proxyAdmin = new Proxy(adminClient, {
        get(target, prop) {
          if (prop === "storage") {
            return {
              from(bucket: string) {
                const realBucket = target.storage.from(bucket);
                return {
                  remove: async (paths: string[]) => {
                    const res = await realBucket.remove(paths);
                    if (paths.includes(tLate.storagePath)) {
                      await fs.mkdir(path.dirname(lateStagingFile), { recursive: true });
                      await fs.writeFile(lateStagingFile, payload.subarray(0, 8));
                    }
                    return res;
                  },
                };
              },
            };
          }
          return Reflect.get(target, prop);
        },
      });

      const lateRes = await purgeAbandonedExpenseUploads(proxyAdmin as unknown as SupabaseClient, pgClient, {
        dryRun: false,
        organizationId: orgAId,
        tusStagingDir: stagingRoot,
      });
      expect(lateRes.removedStorageObjects).toContain(tLate.storagePath);
      expect(lateRes.cleanedIntents).toBe(0);
      const { rows: tLateStatusBlocked } = await pgClient.query<{ status: string }>(
        `SELECT status FROM public.expense_attachment_upload_intents WHERE id = $1::uuid;`,
        [tLate.intentId]
      );
      expect(tLateStatusBlocked[0]?.status).toBe("cleanup_authorized");

      // Next clean pass removes the lingering staging file, re-scans cleanly, and finalizes to 'cleaned_up'
      const lateRecover = await purgeAbandonedExpenseUploads(adminClient, pgClient, {
        dryRun: false,
        organizationId: orgAId,
        tusStagingDir: stagingRoot,
      });
      expect(lateRecover.cleanedIntents).toBe(1);
      await expect(fs.stat(lateStagingFile)).rejects.toThrow();
      const { rows: tLateStatusDone } = await pgClient.query<{ status: string }>(
        `SELECT status FROM public.expense_attachment_upload_intents WHERE id = $1::uuid;`,
        [tLate.intentId]
      );
      expect(tLateStatusDone[0]?.status).toBe("cleaned_up");

      // 6. Failed file or sidecar removal (un-deletable due to OS delete-deny ACL) leaves intent 'cleanup_authorized'
      const tLocked = await createExpiredUploaded("p705lock");
      const lockedSidecar = path.join(
        stagingRoot,
        "stub",
        "expense-attachments",
        tLocked.storagePath,
        "ver-locked.json"
      );
      await fs.mkdir(path.dirname(lockedSidecar), { recursive: true });
      await fs.writeFile(lockedSidecar, JSON.stringify({ creation_date: "2026-12-01T00:00:00Z" }));

      const lockedDir = path.dirname(lockedSidecar);
      let aclLocked = false;
      try {
        if (process.platform === "win32") {
          execFileSync("icacls", [lockedDir, "/deny", "*S-1-1-0:(DC)"], { stdio: "ignore" });
          execFileSync("icacls", [lockedSidecar, "/deny", "*S-1-1-0:(DE)"], { stdio: "ignore" });
          aclLocked = true;
        } else {
          await fs.chmod(lockedDir, 0o555);
          aclLocked = true;
        }
      } catch {
        aclLocked = false;
      }

      if (aclLocked) {
        try {
          const lockedRun = await purgeAbandonedExpenseUploads(adminClient, pgClient, {
            dryRun: false,
            organizationId: orgAId,
            tusStagingDir: stagingRoot,
          });
          expect(lockedRun.cleanedIntents).toBe(0);
          expect(lockedRun.failedTusFiles.length).toBeGreaterThanOrEqual(1);
          expect(lockedRun.failedTusFiles.some((f) => f.path.includes("ver-locked.json"))).toBe(true);
          expect(lockedRun.removedTusFiles.some((p) => p.includes("ver-locked.json"))).toBe(false);
          const { rows: tLockedStatus } = await pgClient.query<{ status: string }>(
            `SELECT status FROM public.expense_attachment_upload_intents WHERE id = $1::uuid;`,
            [tLocked.intentId]
          );
          expect(tLockedStatus[0]?.status).toBe("cleanup_authorized");
        } finally {
          if (process.platform === "win32") {
            try {
              execFileSync("icacls", [lockedSidecar, "/remove:d", "*S-1-1-0"], { stdio: "ignore" });
            } catch {
              // ignore cleanup errors if file vanished
            }
            try {
              execFileSync("icacls", [lockedDir, "/remove:d", "*S-1-1-0"], { stdio: "ignore" });
            } catch {
              // ignore cleanup errors if dir vanished
            }
          } else {
            await fs.chmod(lockedDir, 0o755);
          }
        }

        // Once unlocked, recovery cleanly removes lockedSidecar and finalizes to 'cleaned_up'
        const unlockRecover = await purgeAbandonedExpenseUploads(adminClient, pgClient, {
          dryRun: false,
          organizationId: orgAId,
          tusStagingDir: stagingRoot,
        });
        expect(unlockRecover.cleanedIntents).toBe(1);
        expect(unlockRecover.failedTusFiles).toHaveLength(0);
        await expect(fs.stat(lockedSidecar)).rejects.toThrow();
        const { rows: tLockedDone } = await pgClient.query<{ status: string }>(
          `SELECT status FROM public.expense_attachment_upload_intents WHERE id = $1::uuid;`,
          [tLocked.intentId]
        );
        expect(tLockedDone[0]?.status).toBe("cleaned_up");
      }
    } finally {
      await fs.rm(tempBase, { recursive: true, force: true }).catch(() => null);
    }
  });

  it("F006-P7-06: verifies authoritative DB finalization after empty remove() and explicit worker unlink errors (ENOENT, EIO)", async () => {
    const { data: catRows } = await ownerAClient
      .from("expense_categories")
      .select("id")
      .eq("organization_id", orgAId)
      .eq("status", "active")
      .limit(1);
    const catId = catRows![0]!.id;
    const payload = Buffer.from("%PDF-1.4\n%F006-P7-06 Live Integration\n", "utf8");

    const expRes = await ownerAClient.rpc("create_expense", {
      p_org_id: orgAId,
      p_title: "F006-P7-06 Cleanup Expense",
      p_category_id: catId,
      p_net_amount: 65,
      p_tax_amount: 0,
      p_expense_date: "2026-12-11",
      p_payee_name: "Cleanup Integrity Vendor",
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: "77777777-7777-4777-8777-000000000001",
    });
    expect(expRes.error).toBeNull();
    const expId = (expRes.data as { expense_id: string }).expense_id;

    async function createUploaded(tag: string, expired = false): Promise<{ intentId: string; storagePath: string }> {
      const storagePath = `${orgAId}/${expId}/f7f7f7f7-f7f7-4f7f-8f7f-${tag.padStart(12, "0")}.pdf`;
      uploadedPaths.push(storagePath);
      const intentRes = await ownerAClient.rpc("create_expense_attachment_upload_intent", {
        p_org_id: orgAId,
        p_expense_id: expId,
        p_storage_path: storagePath,
        p_file_name: `${tag}.pdf`,
        p_mime_type: "application/pdf",
        p_file_size: payload.length,
      });
      expect(intentRes.error).toBeNull();
      const intentId = (intentRes.data as { intent_id: string }).intent_id;
      const up = await ownerAClient.storage.from("expense-attachments").upload(storagePath, payload, {
        contentType: "application/pdf",
      });
      expect(up.error).toBeNull();
      if (expired) {
        await pgClient.query(
          `UPDATE public.expense_attachment_upload_intents SET upload_expires_at = now() - interval '2 minutes' WHERE id = $1::uuid;`,
          [intentId]
        );
      }
      return { intentId, storagePath };
    }

    // 1. Live DB finalization stays authoritative on empty remove():
    //    - While storage.objects row still exists -> complete_expense_attachment_upload_cleanup rejects P0085
    //    - After actual Storage remove -> retry with empty remove() { data: [], error: null } succeeds -> 'cleaned_up'
    const authRetry = await createUploaded("p706retry", false);
    const resAuth = await ownerAClient.rpc("resolve_expense_attachment_upload_intent", {
      p_org_id: orgAId,
      p_intent_id: authRetry.intentId,
      p_resolution_mode: "authorize_cleanup_uploaded",
    });
    expect(resAuth.error).toBeNull();
    expect((resAuth.data as { status: string }).status).toBe("cleanup_authorized");

    const prematureComplete = await ownerAClient.rpc("complete_expense_attachment_upload_cleanup", {
      p_org_id: orgAId,
      p_intent_id: authRetry.intentId,
    });
    expect(prematureComplete.error?.code).toBe("P0085");
    expect(prematureComplete.error?.message).toContain("ATTACHMENT_STORAGE_DELETE_INCOMPLETE");

    // Actually remove from Storage (simulating prior pass that removed object before complete RPC succeeded)
    const firstRemove = await ownerAClient.storage.from("expense-attachments").remove([authRetry.storagePath]);
    expect(firstRemove.error).toBeNull();
    expect(firstRemove.data?.length).toBe(1);

    // Retry remove() returns empty [] because object is already gone, then complete_expense_attachment_upload_cleanup succeeds
    const emptyRetryRemove = await ownerAClient.storage.from("expense-attachments").remove([authRetry.storagePath]);
    expect(emptyRetryRemove.error).toBeNull();
    expect(emptyRetryRemove.data).toEqual([]);

    const finalComplete = await ownerAClient.rpc("complete_expense_attachment_upload_cleanup", {
      p_org_id: orgAId,
      p_intent_id: authRetry.intentId,
    });
    expect(finalComplete.error).toBeNull();
    expect((finalComplete.data as { status: string }).status).toBe("cleaned_up");

    // 2. Worker ENOENT (file disappears right after initial scan) vs unexpected EIO error (reported & blocks finalization)
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "bizflow-p706-"));
    try {
      // 2A. ENOENT case: file is removed by another process between initial scan and worker unlink
      const enoentTarget = await createUploaded("p706enoent", true);
      const enoentFile = path.join(tempDir, "stub", "expense-attachments", enoentTarget.storagePath, "ver-enoent");
      await fs.mkdir(path.dirname(enoentFile), { recursive: true });
      await fs.writeFile(enoentFile, payload.subarray(0, 8));

      const origUnlink = fs.unlink.bind(fs);
      let simulatedEnoent = false;
      const unlinkSpy = vi.spyOn(fs, "unlink").mockImplementation(async (targetPath) => {
        if (!simulatedEnoent && String(targetPath) === path.resolve(enoentFile)) {
          simulatedEnoent = true;
          await origUnlink(targetPath);
          throw Object.assign(new Error(`ENOENT: no such file or directory, unlink '${String(targetPath)}'`), {
            code: "ENOENT",
          });
        }
        return origUnlink(targetPath);
      });

      try {
        const enoentRun = await purgeAbandonedExpenseUploads(adminClient, pgClient, {
          dryRun: false,
          organizationId: orgAId,
          tusStagingDir: tempDir,
        });
        expect(enoentRun.cleanedIntents).toBe(1);
        expect(enoentRun.failedTusFiles).toHaveLength(0);
        expect(enoentRun.removedTusFiles.some((p) => p.includes("ver-enoent"))).toBe(false);
        const { rows: enoentStatus } = await pgClient.query<{ status: string }>(
          `SELECT status FROM public.expense_attachment_upload_intents WHERE id = $1::uuid;`,
          [enoentTarget.intentId]
        );
        expect(enoentStatus[0]?.status).toBe("cleaned_up");
      } finally {
        unlinkSpy.mockRestore();
      }

      // 2B. Unexpected filesystem error (EIO) -> recorded in failedTusFiles, never in removedTusFiles, intent stays cleanup_authorized
      const eioTarget = await createUploaded("p706eio", true);
      const eioFile = path.join(tempDir, "stub", "expense-attachments", eioTarget.storagePath, "ver-eio");
      await fs.mkdir(path.dirname(eioFile), { recursive: true });
      await fs.writeFile(eioFile, payload.subarray(0, 8));

      const unlinkEioSpy = vi.spyOn(fs, "unlink").mockImplementation(async (targetPath) => {
        if (String(targetPath) === path.resolve(eioFile)) {
          throw Object.assign(new Error(`EIO: unexpected disk read/write failure '${String(targetPath)}'`), {
            code: "EIO",
          });
        }
        return origUnlink(targetPath);
      });

      try {
        const eioRun = await purgeAbandonedExpenseUploads(adminClient, pgClient, {
          dryRun: false,
          organizationId: orgAId,
          tusStagingDir: tempDir,
        });
        expect(eioRun.cleanedIntents).toBe(0);
        expect(eioRun.failedTusFiles).toHaveLength(1);
        expect(eioRun.failedTusFiles[0]?.path).toContain("ver-eio");
        expect(eioRun.failedTusFiles[0]?.reason).toContain("EIO");
        expect(eioRun.removedTusFiles.some((p) => p.includes("ver-eio"))).toBe(false);

        const { rows: eioStatus } = await pgClient.query<{ status: string }>(
          `SELECT status FROM public.expense_attachment_upload_intents WHERE id = $1::uuid;`,
          [eioTarget.intentId]
        );
        expect(eioStatus[0]?.status).toBe("cleanup_authorized");
      } finally {
        unlinkEioSpy.mockRestore();
      }

      // Once underlying I/O failure clears, retry cleans cleanly with zero failedTusFiles -> 'cleaned_up'
      const eioRetry = await purgeAbandonedExpenseUploads(adminClient, pgClient, {
        dryRun: false,
        organizationId: orgAId,
        tusStagingDir: tempDir,
      });
      expect(eioRetry.cleanedIntents).toBe(1);
      expect(eioRetry.failedTusFiles).toHaveLength(0);
      expect(eioRetry.removedTusFiles.some((p) => p.includes("ver-eio"))).toBe(true);
      await expect(fs.stat(eioFile)).rejects.toThrow();
      const { rows: eioDone } = await pgClient.query<{ status: string }>(
        `SELECT status FROM public.expense_attachment_upload_intents WHERE id = $1::uuid;`,
        [eioTarget.intentId]
      );
      expect(eioDone[0]?.status).toBe("cleaned_up");
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => null);
    }
  });
});
