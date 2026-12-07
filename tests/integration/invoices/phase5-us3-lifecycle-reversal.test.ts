import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import pg from "pg";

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

describe("Phase 5 (US3) Live PostgreSQL Cancellation, Overdue Timezone & Payment Reversal Integration", () => {
  const ts = Date.now();
  const password = "Password123!Phase5US3";

  let pgClient: pg.Client;
  const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const createdOrgIds: string[] = [];
  const createdUserIds: string[] = [];

  let ownerAClient: SupabaseClient;
  let cashierAClient: SupabaseClient;
  let ownerBClient: SupabaseClient;

  let ownerAId: string;
  let cashierAId: string;
  let ownerBId: string;

  let orgAId: string;
  let orgTokyoId: string;
  let orgHonoluluId: string;
  let orgBId: string;

  let custAId: string;
  let custTokyoId: string;
  let custHonoluluId: string;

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

  async function createInvoice(
    client: SupabaseClient,
    orgId: string,
    customerId: string,
    unitPrice: number,
    issueDate: string,
    dueDate: string,
    seedSuffix: string,
    shouldIssue: boolean = true
  ): Promise<{ invoiceId: string; invoiceNumber: string | null }> {
    const keyNum = seedSuffix.padStart(12, "0").slice(-12);
    const draftRes = await client.rpc("create_invoice", {
      p_org_id: orgId,
      p_customer_id: customerId,
      p_issue_date: issueDate,
      p_due_date: dueDate,
      p_items: [
        {
          sort_order: 0,
          product_id: null,
          description: `Phase 5 Item ${seedSuffix}`,
          quantity: 1,
          unit_price: unitPrice,
          line_discount_amount: 0,
          is_taxable: false,
        },
      ],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: true,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: `50505050-5050-4050-8050-${keyNum}`,
    });
    if (draftRes.error) throw new Error(`create_invoice failed: ${draftRes.error.message}`);
    const invoiceId = String((draftRes.data as Record<string, unknown>).invoice_id);

    if (!shouldIssue) {
      return { invoiceId, invoiceNumber: null };
    }

    const issueRes = await client.rpc("issue_invoice", {
      p_org_id: orgId,
      p_invoice_id: invoiceId,
      p_idempotency_key: `51515151-5151-4151-8151-${keyNum}`,
    });
    if (issueRes.error) throw new Error(`issue_invoice failed: ${issueRes.error.message}`);
    return {
      invoiceId,
      invoiceNumber: String((issueRes.data as Record<string, unknown>).invoice_number),
    };
  }

  beforeAll(async () => {
    pgClient = new pg.Client({ connectionString: DB_URL });
    await pgClient.connect();

    const ownerAEmail = `p5_owner_a_${ts}@example.com`;
    const cashierAEmail = `p5_cashier_a_${ts}@example.com`;
    const ownerBEmail = `p5_owner_b_${ts}@example.com`;

    const [u1, u2, u3] = await Promise.all([
      adminClient.auth.admin.createUser({
        email: ownerAEmail,
        password,
        email_confirm: true,
        user_metadata: { first_name: "P5", last_name: "OwnerA" },
      }),
      adminClient.auth.admin.createUser({
        email: cashierAEmail,
        password,
        email_confirm: true,
        user_metadata: { first_name: "P5", last_name: "CashierA" },
      }),
      adminClient.auth.admin.createUser({
        email: ownerBEmail,
        password,
        email_confirm: true,
        user_metadata: { first_name: "P5", last_name: "OwnerB" },
      }),
    ]);

    ownerAId = u1.data.user!.id;
    cashierAId = u2.data.user!.id;
    ownerBId = u3.data.user!.id;
    createdUserIds.push(ownerAId, cashierAId, ownerBId);

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'P5', 'OwnerA'), ($2, 'P5', 'CashierA'), ($3, 'P5', 'OwnerB')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerAId, cashierAId, ownerBId]
    );

    const orgARes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('P5 Alpha UTC', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [`p5-utc-${ts}`, ownerAId]
    );
    orgAId = orgARes.rows[0]!.id;

    const orgTokyoRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('P5 Tokyo', $1, 'JPY', 'Asia/Tokyo', 'retail', 'JP', true, $2) RETURNING id;`,
      [`p5-tokyo-${ts}`, ownerAId]
    );
    orgTokyoId = orgTokyoRes.rows[0]!.id;

    const orgHonoluluRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('P5 Honolulu', $1, 'USD', 'Pacific/Honolulu', 'retail', 'US', true, $2) RETURNING id;`,
      [`p5-honolulu-${ts}`, ownerAId]
    );
    orgHonoluluId = orgHonoluluRes.rows[0]!.id;

    const orgBRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('P5 Beta Org', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [`p5-beta-${ts}`, ownerBId]
    );
    orgBId = orgBRes.rows[0]!.id;

    createdOrgIds.push(orgAId, orgTokyoId, orgHonoluluId, orgBId);

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES
         ($1, $2, 'owner', 'active'),
         ($1, $3, 'cashier', 'active'),
         ($4, $2, 'owner', 'active'),
         ($5, $2, 'owner', 'active'),
         ($6, $7, 'owner', 'active');`,
      [orgAId, ownerAId, cashierAId, orgTokyoId, orgHonoluluId, orgBId, ownerBId]
    );

    for (const oId of createdOrgIds) {
      await pgClient.query(
        `INSERT INTO public.organization_tax_settings (organization_id, tax_name, default_tax_rate, is_tax_inclusive, updated_by)
         VALUES ($1, 'VAT', 0.0000, false, $2)
         ON CONFLICT (organization_id) DO NOTHING;`,
        [oId, oId === orgBId ? ownerBId : ownerAId]
      );
    }

    const custARes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, email, status)
       VALUES ($1, 'P5 Customer A', 'p5a@example.com', 'active') RETURNING id;`,
      [orgAId]
    );
    custAId = custARes.rows[0]!.id;

    const custTokyoRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, email, status)
       VALUES ($1, 'P5 Customer Tokyo', 'p5tokyo@example.com', 'active') RETURNING id;`,
      [orgTokyoId]
    );
    custTokyoId = custTokyoRes.rows[0]!.id;

    const custHonoluluRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, email, status)
       VALUES ($1, 'P5 Customer Honolulu', 'p5hnl@example.com', 'active') RETURNING id;`,
      [orgHonoluluId]
    );
    custHonoluluId = custHonoluluRes.rows[0]!.id;

    [ownerAClient, cashierAClient, ownerBClient] = await Promise.all([
      signInAs(ownerAEmail),
      signInAs(cashierAEmail),
      signInAs(ownerBEmail),
    ]);
  });

  afterAll(async () => {
    try {
      if (pgClient && createdOrgIds.length > 0) {
        await pgClient.query(
          `DELETE FROM public.payments WHERE organization_id = ANY($1::uuid[]);`,
          [createdOrgIds]
        );
        await pgClient.query(
          `DELETE FROM public.sales WHERE organization_id = ANY($1::uuid[]);`,
          [createdOrgIds]
        );
        await pgClient.query(
          `DELETE FROM public.invoice_payments WHERE organization_id = ANY($1::uuid[]);`,
          [createdOrgIds]
        );
        await pgClient.query(
          `DELETE FROM public.invoice_items WHERE organization_id = ANY($1::uuid[]);`,
          [createdOrgIds]
        );
        await pgClient.query(
          `DELETE FROM public.invoices WHERE organization_id = ANY($1::uuid[]);`,
          [createdOrgIds]
        );
        await pgClient.query(
          `DELETE FROM public.financial_sequences WHERE organization_id = ANY($1::uuid[]);`,
          [createdOrgIds]
        );
        await pgClient.query(
          `DELETE FROM public.customers WHERE organization_id = ANY($1::uuid[]);`,
          [createdOrgIds]
        );
        await pgClient.query(
          `DELETE FROM public.organization_tax_settings WHERE organization_id = ANY($1::uuid[]);`,
          [createdOrgIds]
        );
        await pgClient.query(
          `DELETE FROM public.organization_audit_events WHERE organization_id = ANY($1::uuid[]);`,
          [createdOrgIds]
        );
        await pgClient.query("BEGIN;");
        try {
          await pgClient.query(
            "ALTER TABLE public.organization_memberships DISABLE TRIGGER trg_check_owner_invariant;"
          );
          await pgClient.query(`DELETE FROM public.organizations WHERE id = ANY($1::uuid[]);`, [
            createdOrgIds,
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
        createdUserIds.map((id) => adminClient.auth.admin.deleteUser(id).catch(() => null))
      );
    } finally {
      await pgClient?.end();
    }
  });

  it("verifies full cancel_invoice, reverse_invoice_payment, derived timezone is_overdue, concurrency, idempotency, security, and pre-existing POS/inventory isolation", async () => {
    // 0. Seed pre-existing POS sale + payment in Org A to prove zero mutation of existing POS records
    const seededSaleRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.sales (
         organization_id, sale_number, customer_id, created_by, subtotal, total_amount,
         currency, status, payment_status, idempotency_key, idempotency_hash
       )
       VALUES (
         $1, $2, $3, $4, 88.0000, 88.0000,
         'USD', 'completed', 'paid', '59595959-5959-4959-8959-000000000001', 'seeded_pos_hash'
       ) RETURNING id;`,
      [orgAId, `SALE-PRE-${ts}`, custAId, ownerAId]
    );
    const seededSaleId = seededSaleRes.rows[0]!.id;

    await pgClient.query(
      `INSERT INTO public.payments (organization_id, sale_id, payment_method, amount, reference_no)
       VALUES ($1, $2, 'card', 88.0000, $3);`,
      [orgAId, seededSaleId, `POS-PRE-${ts}`]
    );

    const posTables = [
      "sales",
      "sale_items",
      "payments",
      "sale_sequences",
      "sale_returns",
      "sale_return_items",
      "refunds",
      "inventory",
      "stock_movements",
    ] as const;

    const snapshotCounts = async () => {
      const counts: Record<string, number> = {};
      for (const tbl of posTables) {
        const res = await pgClient.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM public.${tbl} WHERE organization_id = ANY($1::uuid[]);`,
          [createdOrgIds]
        );
        counts[tbl] = Number(res.rows[0]!.cnt);
      }
      return counts;
    };

    const beforeCounts = await snapshotCounts();
    expect(beforeCounts.sales).toBe(1);
    expect(beforeCounts.payments).toBe(1);

    // 1. Overdue timezone derivation in live PostgreSQL (Asia/Tokyo vs Pacific/Honolulu)
    const tzDates = await pgClient.query<{
      tokyo_today: string;
      tokyo_yesterday: string;
      honolulu_today: string;
      honolulu_yesterday: string;
      utc_today: string;
      utc_yesterday: string;
    }>(`
      SELECT
        (now() AT TIME ZONE 'Asia/Tokyo')::DATE::TEXT AS tokyo_today,
        ((now() AT TIME ZONE 'Asia/Tokyo')::DATE - 1)::TEXT AS tokyo_yesterday,
        (now() AT TIME ZONE 'Pacific/Honolulu')::DATE::TEXT AS honolulu_today,
        ((now() AT TIME ZONE 'Pacific/Honolulu')::DATE - 1)::TEXT AS honolulu_yesterday,
        (now() AT TIME ZONE 'UTC')::DATE::TEXT AS utc_today,
        ((now() AT TIME ZONE 'UTC')::DATE - 1)::TEXT AS utc_yesterday;
    `);
    const {
      tokyo_today,
      tokyo_yesterday,
      honolulu_today,
      honolulu_yesterday,
      utc_today,
      utc_yesterday,
    } = tzDates.rows[0]!;

    // Due today -> NOT overdue; Due yesterday -> IS overdue (issued & partially_paid)
    const { invoiceId: tokyoDueToday } = await createInvoice(
      ownerAClient,
      orgTokyoId,
      custTokyoId,
      1000,
      tokyo_yesterday,
      tokyo_today,
      "0001"
    );
    const { invoiceId: tokyoOverdue } = await createInvoice(
      ownerAClient,
      orgTokyoId,
      custTokyoId,
      1000,
      tokyo_yesterday,
      tokyo_yesterday,
      "0002"
    );
    const { invoiceId: honoluluDueToday } = await createInvoice(
      ownerAClient,
      orgHonoluluId,
      custHonoluluId,
      100,
      honolulu_yesterday,
      honolulu_today,
      "0003"
    );
    const { invoiceId: honoluluOverdue } = await createInvoice(
      ownerAClient,
      orgHonoluluId,
      custHonoluluId,
      100,
      honolulu_yesterday,
      honolulu_yesterday,
      "0004"
    );

    const [d1, d2, d3, d4] = await Promise.all([
      ownerAClient.rpc("get_invoice_detail", { p_org_id: orgTokyoId, p_invoice_id: tokyoDueToday }),
      ownerAClient.rpc("get_invoice_detail", { p_org_id: orgTokyoId, p_invoice_id: tokyoOverdue }),
      ownerAClient.rpc("get_invoice_detail", { p_org_id: orgHonoluluId, p_invoice_id: honoluluDueToday }),
      ownerAClient.rpc("get_invoice_detail", { p_org_id: orgHonoluluId, p_invoice_id: honoluluOverdue }),
    ]);
    expect((d1.data as { invoice: { is_overdue: boolean } }).invoice.is_overdue).toBe(false);
    expect((d2.data as { invoice: { is_overdue: boolean } }).invoice.is_overdue).toBe(true);
    expect((d3.data as { invoice: { is_overdue: boolean } }).invoice.is_overdue).toBe(false);
    expect((d4.data as { invoice: { is_overdue: boolean } }).invoice.is_overdue).toBe(true);

    // Draft with due_date < today is NEVER overdue, and cannot be cancelled via cancel_invoice (P0072)
    const { invoiceId: draftPastDue } = await createInvoice(
      ownerAClient,
      orgAId,
      custAId,
      50,
      utc_yesterday,
      utc_yesterday,
      "0005",
      false
    );
    const draftDetail = await ownerAClient.rpc("get_invoice_detail", {
      p_org_id: orgAId,
      p_invoice_id: draftPastDue,
    });
    expect((draftDetail.data as { invoice: { is_overdue: boolean } }).invoice.is_overdue).toBe(false);

    const cancelDraft = await ownerAClient.rpc("cancel_invoice", {
      p_org_id: orgAId,
      p_invoice_id: draftPastDue,
      p_reason: "Cannot cancel draft",
      p_idempotency_key: "52525252-5252-4252-8252-000000000001",
    });
    expect(cancelDraft.error?.code).toBe("P0072");

    // 2. Payment Collection + Cancellation Blocked (P0076) + Reversal Lifecycle (FR-022) + Reference Reuse + Replay + Concurrency
    const { invoiceId: mainInvId, invoiceNumber: mainInvNum } = await createInvoice(
      ownerAClient,
      orgAId,
      custAId,
      200,
      utc_yesterday,
      utc_yesterday,
      "0006",
      true
    );

    // Overdue while issued
    const mainIssuedDetail = await ownerAClient.rpc("get_invoice_detail", {
      p_org_id: orgAId,
      p_invoice_id: mainInvId,
    });
    expect((mainIssuedDetail.data as { invoice: { is_overdue: boolean } }).invoice.is_overdue).toBe(true);

    const pay1 = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: mainInvId,
      p_payment_method: "card",
      p_amount: 75,
      p_payment_date: utc_today,
      p_reference_no: `CARD-REUSE-${ts}`,
      p_notes: "Partial 1",
      p_idempotency_key: "53535353-5353-4353-8353-000000000001",
    });
    expect(pay1.error).toBeNull();
    const pay1Id = String((pay1.data as Record<string, unknown>).payment_id);

    const pay2 = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: mainInvId,
      p_payment_method: "bank_transfer",
      p_amount: 125,
      p_payment_date: utc_today,
      p_reference_no: `WT-SECOND-${ts}`,
      p_notes: "Final 2",
      p_idempotency_key: "53535353-5353-4353-8353-000000000002",
    });
    expect(pay2.error).toBeNull();
    const pay2Id = String((pay2.data as Record<string, unknown>).payment_id);

    // Once paid, is_overdue becomes FALSE even though due_date is yesterday
    const mainPaidDetail = await ownerAClient.rpc("get_invoice_detail", {
      p_org_id: orgAId,
      p_invoice_id: mainInvId,
    });
    const paidInvHeader = (mainPaidDetail.data as { invoice: { status: string; is_overdue: boolean } }).invoice;
    expect(paidInvHeader.status).toBe("paid");
    expect(paidInvHeader.is_overdue).toBe(false);

    // Cancellation blocked when active recorded payments exist (P0076)
    const blockedCancel = await ownerAClient.rpc("cancel_invoice", {
      p_org_id: orgAId,
      p_invoice_id: mainInvId,
      p_reason: "Should fail with active payments",
      p_idempotency_key: "52525252-5252-4252-8252-000000000002",
    });
    expect(blockedCancel.error?.code).toBe("P0076");

    // Reverse Payment 1 -> paid -> partially_paid, outstanding restored to 75.0000, is_overdue becomes true again
    const rev1Key = "54545454-5454-4454-8454-000000000001";
    const rev1Res = await ownerAClient.rpc("reverse_invoice_payment", {
      p_org_id: orgAId,
      p_payment_id: pay1Id,
      p_reason: "Card dispute opened",
      p_idempotency_key: rev1Key,
    });
    expect(rev1Res.error).toBeNull();
    const rev1Data = rev1Res.data as Record<string, unknown>;
    expect(rev1Data.is_replay).toBe(false);
    expect(rev1Data.status).toBe("reversed");
    expect(rev1Data.invoice_status).toBe("partially_paid");
    expect(rev1Data.outstanding_balance).toBe("75.0000");

    // Historical row still preserves original amount & balance_after_payment (125.0000)
    const pay1Row = await pgClient.query<{
      status: string;
      amount: string;
      balance_after_payment: string;
      reversal_reason: string;
    }>(
      `SELECT status, amount::text, balance_after_payment::text, reversal_reason
       FROM public.invoice_payments WHERE id = $1;`,
      [pay1Id]
    );
    expect(pay1Row.rows[0]).toEqual({
      status: "reversed",
      amount: "75.0000",
      balance_after_payment: "125.0000",
      reversal_reason: "Card dispute opened",
    });

    // Precedence Case A: identical retry with rev1Key returns is_replay=true even though status='reversed'
    const rev1Replay = await ownerAClient.rpc("reverse_invoice_payment", {
      p_org_id: orgAId,
      p_payment_id: pay1Id,
      p_reason: "Card dispute opened",
      p_idempotency_key: rev1Key,
    });
    expect(rev1Replay.error).toBeNull();
    expect((rev1Replay.data as Record<string, unknown>).is_replay).toBe(true);

    // Precedence Case B: same key + differing reason raises P0024
    const rev1Drift = await ownerAClient.rpc("reverse_invoice_payment", {
      p_org_id: orgAId,
      p_payment_id: pay1Id,
      p_reason: "Different reason text",
      p_idempotency_key: rev1Key,
    });
    expect(rev1Drift.error?.code).toBe("P0024");

    // Precedence Case C: reusing rev1Key on another payment (pay2Id) raises P0024
    const revCrossReuse = await ownerAClient.rpc("reverse_invoice_payment", {
      p_org_id: orgAId,
      p_payment_id: pay2Id,
      p_reason: "Card dispute opened",
      p_idempotency_key: rev1Key,
    });
    expect(revCrossReuse.error?.code).toBe("P0024");

    // Precedence Case D: fresh key against already-reversed Payment 1 raises P0078
    const rev1FreshDup = await ownerAClient.rpc("reverse_invoice_payment", {
      p_org_id: orgAId,
      p_payment_id: pay1Id,
      p_reason: "Second attempt",
      p_idempotency_key: "54545454-5454-4454-8454-000000000002",
    });
    expect(rev1FreshDup.error?.code).toBe("P0078");

    // Missing payment raises P0077; short reason raises 23514
    const revMissing = await ownerAClient.rpc("reverse_invoice_payment", {
      p_org_id: orgAId,
      p_payment_id: "00000000-0000-4000-8000-000000000000",
      p_reason: "Missing payment check",
      p_idempotency_key: "54545454-5454-4454-8454-000000000003",
    });
    expect(revMissing.error?.code).toBe("P0077");

    const revShort = await ownerAClient.rpc("reverse_invoice_payment", {
      p_org_id: orgAId,
      p_payment_id: pay2Id,
      p_reason: "no",
      p_idempotency_key: "54545454-5454-4454-8454-000000000004",
    });
    expect(revShort.error?.code).toBe("23514");

    // Reference reuse after reversal: card ref CARD-REUSE-<ts> succeeds cleanly on a new payment
    const pay3Reuse = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: mainInvId,
      p_payment_method: "card",
      p_amount: 25,
      p_payment_date: utc_today,
      p_reference_no: `CARD-REUSE-${ts}`,
      p_notes: "Replacement card payment reusing reversed ref",
      p_idempotency_key: "53535353-5353-4353-8353-000000000003",
    });
    expect(pay3Reuse.error).toBeNull();
    const pay3Id = String((pay3Reuse.data as Record<string, unknown>).payment_id);

    // Concurrency test on reversing Payment 2 with two distinct keys -> exactly 1 succeeds, 1 rejects P0078
    const [raceRevA, raceRevB] = await Promise.all([
      ownerAClient.rpc("reverse_invoice_payment", {
        p_org_id: orgAId,
        p_payment_id: pay2Id,
        p_reason: "Concurrent reversal A",
        p_idempotency_key: "54545454-5454-4454-8454-000000000010",
      }),
      ownerAClient.rpc("reverse_invoice_payment", {
        p_org_id: orgAId,
        p_payment_id: pay2Id,
        p_reason: "Concurrent reversal B",
        p_idempotency_key: "54545454-5454-4454-8454-000000000011",
      }),
    ]);
    const revOutcomes = [raceRevA, raceRevB];
    expect(revOutcomes.filter((r) => r.error === null)).toHaveLength(1);
    const revFailures = revOutcomes.filter((r) => r.error !== null);
    expect(revFailures).toHaveLength(1);
    expect(revFailures[0]!.error?.code).toBe("P0078");

    // Reverse pay3Id so invoice returns cleanly to issued with paid_amount = 0.0000
    const rev3Res = await ownerAClient.rpc("reverse_invoice_payment", {
      p_org_id: orgAId,
      p_payment_id: pay3Id,
      p_reason: "Closing invoice order",
      p_idempotency_key: "54545454-5454-4454-8454-000000000012",
    });
    expect(rev3Res.error).toBeNull();
    expect((rev3Res.data as Record<string, unknown>).invoice_status).toBe("issued");
    expect((rev3Res.data as Record<string, unknown>).outstanding_balance).toBe("200.0000");

    // Cancel invoice now succeeds cleanly, preserves invoice_number, and reverts is_overdue -> false
    const cancelKey = "52525252-5252-4252-8252-000000000003";
    const cancelRes = await ownerAClient.rpc("cancel_invoice", {
      p_org_id: orgAId,
      p_invoice_id: mainInvId,
      p_reason: "Order abandoned after reversal",
      p_idempotency_key: cancelKey,
    });
    expect(cancelRes.error).toBeNull();
    const cancelData = cancelRes.data as Record<string, unknown>;
    expect(cancelData.is_replay).toBe(false);
    expect(cancelData.status).toBe("cancelled");
    expect(cancelData.invoice_number).toBe(mainInvNum);

    // Idempotent replay + conflict + fresh duplicate cancel attempt (P0072) + is_overdue=false check
    const cancelReplay = await ownerAClient.rpc("cancel_invoice", {
      p_org_id: orgAId,
      p_invoice_id: mainInvId,
      p_reason: "Order abandoned after reversal",
      p_idempotency_key: cancelKey,
    });
    expect(cancelReplay.error).toBeNull();
    expect((cancelReplay.data as Record<string, unknown>).is_replay).toBe(true);

    const cancelDrift = await ownerAClient.rpc("cancel_invoice", {
      p_org_id: orgAId,
      p_invoice_id: mainInvId,
      p_reason: "Different reason",
      p_idempotency_key: cancelKey,
    });
    expect(cancelDrift.error?.code).toBe("P0024");

    const cancelDup = await ownerAClient.rpc("cancel_invoice", {
      p_org_id: orgAId,
      p_invoice_id: mainInvId,
      p_reason: "Another key cancel attempt",
      p_idempotency_key: "52525252-5252-4252-8252-000000000004",
    });
    expect(cancelDup.error?.code).toBe("P0072");

    const cancelledDetail = await ownerAClient.rpc("get_invoice_detail", {
      p_org_id: orgAId,
      p_invoice_id: mainInvId,
    });
    const cancelledHeader = (cancelledDetail.data as {
      invoice: { status: string; is_overdue: boolean; invoice_number: string; cancellation_reason: string };
    }).invoice;
    expect(cancelledHeader.status).toBe("cancelled");
    expect(cancelledHeader.is_overdue).toBe(false);
    expect(cancelledHeader.invoice_number).toBe(mainInvNum);
    expect(cancelledHeader.cancellation_reason).toBe("Order abandoned after reversal");

    // 3. Audit trail verification
    const auditRows = await pgClient.query<{ event_type: string; metadata: Record<string, unknown> }>(
      `SELECT event_type, metadata FROM public.organization_audit_events
       WHERE organization_id = $1 AND metadata->>'invoice_id' = $2
       ORDER BY created_at ASC;`,
      [orgAId, mainInvId]
    );
    const eventTypes = auditRows.rows.map((r) => r.event_type);
    expect(eventTypes).toContain("invoice_payment.reversed");
    expect(eventTypes).toContain("invoice.cancelled");
    const reversalAudit = auditRows.rows.find((r) => r.event_type === "invoice_payment.reversed");
    expect(reversalAudit?.metadata.internal_ledger_correction_only).toBe(true);

    // 4. Security & Cross-Tenant Isolation: Cashier (42501) and Owner B (P0002/42501)
    const { invoiceId: isolInvId } = await createInvoice(
      ownerAClient,
      orgAId,
      custAId,
      90,
      utc_today,
      utc_today,
      "0007",
      true
    );
    const isolPay = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: isolInvId,
      p_payment_method: "cash",
      p_amount: 45,
      p_payment_date: utc_today,
      p_reference_no: null,
      p_notes: null,
      p_idempotency_key: "53535353-5353-4353-8353-000000000004",
    });
    const isolPayId = String((isolPay.data as Record<string, unknown>).payment_id);

    const cashierCancel = await cashierAClient.rpc("cancel_invoice", {
      p_org_id: orgAId,
      p_invoice_id: isolInvId,
      p_reason: "Unauthorized cashier cancel",
      p_idempotency_key: "52525252-5252-4252-8252-000000000005",
    });
    expect(cashierCancel.error?.code).toBe("42501");

    const cashierReverse = await cashierAClient.rpc("reverse_invoice_payment", {
      p_org_id: orgAId,
      p_payment_id: isolPayId,
      p_reason: "Unauthorized cashier reverse",
      p_idempotency_key: "54545454-5454-4454-8454-000000000020",
    });
    expect(cashierReverse.error?.code).toBe("42501");

    const crossCancel = await ownerBClient.rpc("cancel_invoice", {
      p_org_id: orgAId,
      p_invoice_id: isolInvId,
      p_reason: "Cross-tenant cancel",
      p_idempotency_key: "52525252-5252-4252-8252-000000000006",
    });
    expect(["42501", "P0002", "P0070"]).toContain(crossCancel.error?.code);

    const crossReverse = await ownerBClient.rpc("reverse_invoice_payment", {
      p_org_id: orgAId,
      p_payment_id: isolPayId,
      p_reason: "Cross-tenant reverse",
      p_idempotency_key: "54545454-5454-4454-8454-000000000021",
    });
    expect(["42501", "P0002", "P0077"]).toContain(crossReverse.error?.code);

    // 5. Verify ALL POS & inventory tables + pre-existing POS sale/payment remain completely untouched
    const afterCounts = await snapshotCounts();
    expect(afterCounts).toEqual(beforeCounts);

    const preservedSale = await pgClient.query<{
      status: string;
      payment_status: string;
      total_amount: string;
    }>(`SELECT status, payment_status, total_amount::text FROM public.sales WHERE id = $1;`, [
      seededSaleId,
    ]);
    expect(preservedSale.rows[0]).toEqual({
      status: "completed",
      payment_status: "paid",
      total_amount: "88.0000",
    });
  });
});
