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

describe("Phase 4 (US2) Live PostgreSQL Invoice Payment Lifecycle, Concurrency, Precision & Isolation", () => {
  const ts = Date.now();
  const password = "Password123!Phase4Pay";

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
  let orgAId: string;
  let orgJpyId: string;
  let orgBId: string;
  let custAId: string;
  let custJpyId: string;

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

  async function createAndIssueInvoice(
    client: SupabaseClient,
    orgId: string,
    customerId: string,
    unitPrice: number,
    seedSuffix: string
  ): Promise<string> {
    const keyNum = seedSuffix.padStart(12, "0").slice(-12);
    const draftRes = await client.rpc("create_invoice", {
      p_org_id: orgId,
      p_customer_id: customerId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-20",
      p_items: [
        {
          sort_order: 0,
          product_id: null,
          description: `Item ${seedSuffix}`,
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
      p_idempotency_key: `aaaaaaaa-aaaa-4aaa-8aaa-${keyNum}`,
    });
    if (draftRes.error) throw new Error(`create_invoice failed: ${draftRes.error.message}`);
    const invoiceId = String((draftRes.data as Record<string, unknown>).invoice_id);

    const issueRes = await client.rpc("issue_invoice", {
      p_org_id: orgId,
      p_invoice_id: invoiceId,
      p_idempotency_key: `bbbbbbbb-bbbb-4bbb-8bbb-${keyNum}`,
    });
    if (issueRes.error) throw new Error(`issue_invoice failed: ${issueRes.error.message}`);
    return invoiceId;
  }

  beforeAll(async () => {
    pgClient = new pg.Client({ connectionString: DB_URL });
    await pgClient.connect();

    const ownerAEmail = `p4_owner_a_${ts}@example.com`;
    const cashierAEmail = `p4_cashier_a_${ts}@example.com`;
    const ownerBEmail = `p4_owner_b_${ts}@example.com`;

    const [u1, u2, u3] = await Promise.all([
      adminClient.auth.admin.createUser({
        email: ownerAEmail,
        password,
        email_confirm: true,
        user_metadata: { first_name: "P4", last_name: "OwnerA" },
      }),
      adminClient.auth.admin.createUser({
        email: cashierAEmail,
        password,
        email_confirm: true,
        user_metadata: { first_name: "P4", last_name: "CashierA" },
      }),
      adminClient.auth.admin.createUser({
        email: ownerBEmail,
        password,
        email_confirm: true,
        user_metadata: { first_name: "P4", last_name: "OwnerB" },
      }),
    ]);

    ownerAId = u1.data.user!.id;
    cashierAId = u2.data.user!.id;
    const ownerBId = u3.data.user!.id;
    createdUserIds.push(ownerAId, cashierAId, ownerBId);

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'P4', 'OwnerA'), ($2, 'P4', 'CashierA'), ($3, 'P4', 'OwnerB')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerAId, cashierAId, ownerBId]
    );

    const orgARes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('P4 Alpha USD', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [`p4-usd-${ts}`, ownerAId]
    );
    orgAId = orgARes.rows[0]!.id;

    const orgJpyRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('P4 Alpha JPY', $1, 'JPY', 'Asia/Tokyo', 'retail', 'JP', true, $2) RETURNING id;`,
      [`p4-jpy-${ts}`, ownerAId]
    );
    orgJpyId = orgJpyRes.rows[0]!.id;

    const orgBRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('P4 Beta USD', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [`p4-beta-${ts}`, ownerBId]
    );
    orgBId = orgBRes.rows[0]!.id;
    createdOrgIds.push(orgAId, orgJpyId, orgBId);

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES
         ($1, $2, 'owner', 'active'),
         ($1, $3, 'cashier', 'active'),
         ($4, $2, 'owner', 'active'),
         ($5, $6, 'owner', 'active');`,
      [orgAId, ownerAId, cashierAId, orgJpyId, orgBId, ownerBId]
    );

    for (const oId of [orgAId, orgJpyId, orgBId]) {
      await pgClient.query(
        `INSERT INTO public.organization_tax_settings (organization_id, tax_name, default_tax_rate, is_tax_inclusive, updated_by)
         VALUES ($1, 'VAT', 0.0000, false, $2)
         ON CONFLICT (organization_id) DO NOTHING;`,
        [oId, oId === orgBId ? ownerBId : ownerAId]
      );
    }

    const custARes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, email, status)
       VALUES ($1, 'P4 Customer USD', 'p4cust@example.com', 'active') RETURNING id;`,
      [orgAId]
    );
    custAId = custARes.rows[0]!.id;

    const custJpyRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, email, status)
       VALUES ($1, 'P4 Customer JPY', 'p4jpy@example.com', 'active') RETURNING id;`,
      [orgJpyId]
    );
    custJpyId = custJpyRes.rows[0]!.id;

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

  it("executes full/partial payments, immutable snapshots, P0074/P0075/P0057/23505/P0024 guards, JPY precision, concurrency, and RLS/POS isolation", async () => {
    // 0. Baseline schema & POS/inventory row-count snapshot before any invoice payment
    const registerTables = await pgClient.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND (table_name ILIKE '%register%' OR table_name ILIKE '%drawer%');`
    );
    expect(registerTables.rows).toHaveLength(0);

    const posAndInventoryTables = [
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

    const snapshotOrgTableCounts = async () => {
      const counts: Record<string, number> = {};
      for (const tbl of posAndInventoryTables) {
        const res = await pgClient.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM public.${tbl} WHERE organization_id = ANY($1::uuid[]);`,
          [createdOrgIds]
        );
        counts[tbl] = Number(res.rows[0]!.cnt);
      }
      return counts;
    };

    const beforePosCounts = await snapshotOrgTableCounts();
    for (const tbl of posAndInventoryTables) {
      expect(beforePosCounts[tbl]).toBe(0);
    }

    // 1. Full single payment on $150 invoice
    const fullInvId = await createAndIssueInvoice(ownerAClient, orgAId, custAId, 150, "0001");
    const fullPayRes = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: fullInvId,
      p_payment_method: "card",
      p_amount: 150,
      p_payment_date: "2026-12-04",
      p_reference_no: `CARD-FULL-${ts}`,
      p_notes: "Full card payment",
      p_idempotency_key: "11111111-1111-4111-8111-000000000001",
    });
    expect(fullPayRes.error).toBeNull();
    expect((fullPayRes.data as Record<string, unknown>).invoice_status).toBe("paid");
    expect((fullPayRes.data as Record<string, unknown>).outstanding_balance).toBe("0.0000");

    // 2. Payment on already-paid invoice rejected (P0074)
    const payPaid = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: fullInvId,
      p_payment_method: "cash",
      p_amount: 10,
      p_payment_date: "2026-12-04",
      p_reference_no: null,
      p_notes: null,
      p_idempotency_key: "11111111-1111-4111-8111-000000000002",
    });
    expect(payPaid.error?.code).toBe("P0074");

    // 3. Partial payments ($75 bank_transfer + $125 cash on $200) -> immutable snapshots
    const partialInvId = await createAndIssueInvoice(ownerAClient, orgAId, custAId, 200, "0002");

    // Duplicate active reference check + missing non-cash ref P0057
    const missingRef = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: partialInvId,
      p_payment_method: "bank_transfer",
      p_amount: 75,
      p_payment_date: "2026-12-04",
      p_reference_no: "   ",
      p_notes: null,
      p_idempotency_key: "11111111-1111-4111-8111-000000000003",
    });
    expect(missingRef.error?.code).toBe("P0057");

    const p1Key = "11111111-1111-4111-8111-000000000004";
    const p1Ref = `WT-PART-${ts}`;
    const p1Res = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: partialInvId,
      p_payment_method: "bank_transfer",
      p_amount: 75,
      p_payment_date: "2026-12-04",
      p_reference_no: p1Ref,
      p_notes: "Partial 1",
      p_idempotency_key: p1Key,
    });
    expect(p1Res.error).toBeNull();
    expect((p1Res.data as Record<string, unknown>).invoice_status).toBe("partially_paid");
    expect((p1Res.data as Record<string, unknown>).balance_after_payment).toBe("125.0000");

    // 4. Idempotent replay (same key + same payload) -> is_replay=true, still 1 payment
    const p1Replay = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: partialInvId,
      p_payment_method: "bank_transfer",
      p_amount: 75,
      p_payment_date: "2026-12-04",
      p_reference_no: p1Ref,
      p_notes: "Partial 1",
      p_idempotency_key: p1Key,
    });
    expect(p1Replay.error).toBeNull();
    expect((p1Replay.data as Record<string, unknown>).is_replay).toBe(true);

    // 5. Idempotency conflict (same key + altered payload) -> P0024
    const p1Conflict = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: partialInvId,
      p_payment_method: "bank_transfer",
      p_amount: 76,
      p_payment_date: "2026-12-04",
      p_reference_no: p1Ref,
      p_notes: "Partial 1",
      p_idempotency_key: p1Key,
    });
    expect(p1Conflict.error?.code).toBe("P0024");

    // 6. Duplicate active reference under same org & method -> 23505
    const dupRef = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: partialInvId,
      p_payment_method: "bank_transfer",
      p_amount: 25,
      p_payment_date: "2026-12-04",
      p_reference_no: p1Ref,
      p_notes: null,
      p_idempotency_key: "11111111-1111-4111-8111-000000000005",
    });
    expect(dupRef.error?.code).toBe("23505");

    // 7. Overpayment ($150 against $125 balance) -> P0075
    const overPay = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: partialInvId,
      p_payment_method: "cash",
      p_amount: 150,
      p_payment_date: "2026-12-04",
      p_reference_no: null,
      p_notes: null,
      p_idempotency_key: "11111111-1111-4111-8111-000000000006",
    });
    expect(overPay.error?.code).toBe("P0075");

    // 8. Final cash payment ($125) -> transitions to paid, keeps payment #1 snapshot = 125.0000!
    const p2Res = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: partialInvId,
      p_payment_method: "cash",
      p_amount: 125,
      p_payment_date: "2026-12-04",
      p_reference_no: null,
      p_notes: "Final balance",
      p_idempotency_key: "11111111-1111-4111-8111-000000000007",
    });
    expect(p2Res.error).toBeNull();
    expect((p2Res.data as Record<string, unknown>).invoice_status).toBe("paid");
    expect((p2Res.data as Record<string, unknown>).outstanding_balance).toBe("0.0000");

    const detailAfter = await ownerAClient.rpc("get_invoice_detail", {
      p_org_id: orgAId,
      p_invoice_id: partialInvId,
    });
    expect(detailAfter.error).toBeNull();
    const payments = (detailAfter.data as Record<string, unknown>).payments as Array<
      Record<string, unknown>
    >;
    expect(payments).toHaveLength(2);
    expect(payments[0]!.balance_after_payment).toBe("125.0000");
    expect(payments[1]!.balance_after_payment).toBe("0.0000");
    expect(String(payments[0]!.payment_number)).toMatch(/^IPAY-\d{8}-\d{4}$/);

    // 9. Draft & Cancelled invoices reject payments with P0074
    const draftRes = await ownerAClient.rpc("create_invoice", {
      p_org_id: orgAId,
      p_customer_id: custAId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-20",
      p_items: [
        {
          sort_order: 0,
          product_id: null,
          description: "Draft only",
          quantity: 1,
          unit_price: 50,
          line_discount_amount: 0,
          is_taxable: false,
        },
      ],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: true,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: "11111111-1111-4111-8111-000000000008",
    });
    const draftId = String((draftRes.data as Record<string, unknown>).invoice_id);
    const payDraft = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: draftId,
      p_payment_method: "cash",
      p_amount: 10,
      p_payment_date: "2026-12-04",
      p_reference_no: null,
      p_notes: null,
      p_idempotency_key: "11111111-1111-4111-8111-000000000009",
    });
    expect(payDraft.error?.code).toBe("P0074");

    const cancelInvId = await createAndIssueInvoice(ownerAClient, orgAId, custAId, 80, "0003");
    const cancelRes = await ownerAClient.rpc("cancel_invoice", {
      p_org_id: orgAId,
      p_invoice_id: cancelInvId,
      p_reason: "Customer cancelled",
      p_idempotency_key: "11111111-1111-4111-8111-000000000010",
    });
    expect(cancelRes.error).toBeNull();
    const payCancelled = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: cancelInvId,
      p_payment_method: "cash",
      p_amount: 10,
      p_payment_date: "2026-12-04",
      p_reference_no: null,
      p_notes: null,
      p_idempotency_key: "11111111-1111-4111-8111-000000000011",
    });
    expect(payCancelled.error?.code).toBe("P0074");

    // 10. Real concurrency: two $60 payments against $100 invoice -> exactly 1 succeeds, 1 rejects P0075
    const raceInvId = await createAndIssueInvoice(ownerAClient, orgAId, custAId, 100, "0004");
    const [race1, race2] = await Promise.all([
      ownerAClient.rpc("record_invoice_payment", {
        p_org_id: orgAId,
        p_invoice_id: raceInvId,
        p_payment_method: "cash",
        p_amount: 60,
        p_payment_date: "2026-12-04",
        p_reference_no: null,
        p_notes: "Race 1",
        p_idempotency_key: "11111111-1111-4111-8111-000000000012",
      }),
      ownerAClient.rpc("record_invoice_payment", {
        p_org_id: orgAId,
        p_invoice_id: raceInvId,
        p_payment_method: "cash",
        p_amount: 60,
        p_payment_date: "2026-12-04",
        p_reference_no: null,
        p_notes: "Race 2",
        p_idempotency_key: "11111111-1111-4111-8111-000000000013",
      }),
    ]);

    const raceResults = [race1, race2];
    const successes = raceResults.filter((r) => r.error === null);
    const failures = raceResults.filter((r) => r.error !== null);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.error?.code).toBe("P0075");

    const raceRow = await pgClient.query<{ paid_amount: string; outstanding_balance: string }>(
      `SELECT paid_amount::text, outstanding_balance::text FROM public.invoices WHERE id = $1;`,
      [raceInvId]
    );
    expect(raceRow.rows[0]!.paid_amount).toBe("60.0000");
    expect(raceRow.rows[0]!.outstanding_balance).toBe("40.0000");

    // 11. Currency exponent enforcement: JPY rejects fractional amount with P0016
    const jpyInvId = await createAndIssueInvoice(ownerAClient, orgJpyId, custJpyId, 1000, "0005");
    const jpyFrac = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgJpyId,
      p_invoice_id: jpyInvId,
      p_payment_method: "cash",
      p_amount: 500.5,
      p_payment_date: "2026-12-04",
      p_reference_no: null,
      p_notes: null,
      p_idempotency_key: "11111111-1111-4111-8111-000000000014",
    });
    expect(jpyFrac.error?.code).toBe("P0016");

    // 12. Security: Cashier & cross-tenant Owner B rejected + direct DML denied + zero POS/inventory impact
    const cashierPay = await cashierAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: raceInvId,
      p_payment_method: "cash",
      p_amount: 10,
      p_payment_date: "2026-12-04",
      p_reference_no: null,
      p_notes: null,
      p_idempotency_key: "11111111-1111-4111-8111-000000000015",
    });
    expect(cashierPay.error?.code).toBe("42501");

    const crossPay = await ownerBClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: raceInvId,
      p_payment_method: "cash",
      p_amount: 10,
      p_payment_date: "2026-12-04",
      p_reference_no: null,
      p_notes: null,
      p_idempotency_key: "11111111-1111-4111-8111-000000000016",
    });
    expect(["42501", "P0002", "P0070"]).toContain(crossPay.error?.code);

    const directInsert = await ownerAClient.from("invoice_payments").insert({
      organization_id: orgAId,
      invoice_id: raceInvId,
      payment_number: "IPAY-DIRECT-9999",
      payment_method: "cash",
      amount: 10,
      balance_after_payment: 30,
      payment_date: "2026-12-04",
      status: "recorded",
      idempotency_key: "11111111-1111-4111-8111-000000000017",
      idempotency_hash: "deadbeef",
      created_by: ownerAId,
    });
    expect(directInsert.error).not.toBeNull();
    expect(directInsert.error?.code).toBe("42501");

    const afterPosCounts = await snapshotOrgTableCounts();
    expect(afterPosCounts).toEqual(beforePosCounts);

    // 13. Payment-history read authorization in PostgreSQL (RPC + direct RLS)
    const ownerDetail = await ownerAClient.rpc("get_invoice_detail", {
      p_org_id: orgAId,
      p_invoice_id: fullInvId,
    });
    expect(ownerDetail.error).toBeNull();
    expect((ownerDetail.data as { payments: unknown[] }).payments).toHaveLength(1);

    const ownerDirectPayments = await ownerAClient
      .from("invoice_payments")
      .select("id, payment_number")
      .eq("invoice_id", fullInvId);
    expect(ownerDirectPayments.error).toBeNull();
    expect(ownerDirectPayments.data).toHaveLength(1);

    const cashierDetail = await cashierAClient.rpc("get_invoice_detail", {
      p_org_id: orgAId,
      p_invoice_id: fullInvId,
    });
    expect(cashierDetail.error?.code).toBe("42501");

    const cashierDirectPayments = await cashierAClient
      .from("invoice_payments")
      .select("*")
      .eq("invoice_id", fullInvId);
    expect(cashierDirectPayments.error).toBeNull();
    expect(cashierDirectPayments.data).toEqual([]);

    const crossDetail = await ownerBClient.rpc("get_invoice_detail", {
      p_org_id: orgAId,
      p_invoice_id: fullInvId,
    });
    expect(["42501", "P0002", "P0070"]).toContain(crossDetail.error?.code);

    const crossDirectPayments = await ownerBClient
      .from("invoice_payments")
      .select("*")
      .eq("invoice_id", fullInvId);
    expect(crossDirectPayments.error).toBeNull();
    expect(crossDirectPayments.data).toEqual([]);

    // User holding invoices:read WITHOUT invoice_payments:read sees payments = [] from RPC and 0 rows via RLS
    await pgClient.query("BEGIN;");
    try {
      await pgClient.query(
        `INSERT INTO public.role_permissions (role, permission_id)
         VALUES ('cashier', 'invoices:read')
         ON CONFLICT DO NOTHING;`
      );
      await pgClient.query("SET LOCAL ROLE authenticated;");
      await pgClient.query(`SELECT set_config('request.jwt.claim.sub', $1, true);`, [cashierAId]);
      await pgClient.query(`SELECT set_config('request.jwt.claims', $1, true);`, [
        JSON.stringify({ sub: cashierAId, role: "authenticated" }),
      ]);

      const readOnlyDetail = await pgClient.query<{ detail: { payments: unknown[] } }>(
        `SELECT public.get_invoice_detail($1::uuid, $2::uuid) AS detail;`,
        [orgAId, fullInvId]
      );
      expect(readOnlyDetail.rows[0]!.detail.payments).toEqual([]);

      const directRls = await pgClient.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM public.invoice_payments WHERE invoice_id = $1::uuid;`,
        [fullInvId]
      );
      expect(Number(directRls.rows[0]!.cnt)).toBe(0);
    } finally {
      await pgClient.query("ROLLBACK;");
    }
  });
});
