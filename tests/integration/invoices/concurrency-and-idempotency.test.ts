import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import pg from "pg";
import { randomUUID } from "crypto";
import { getOrgLocalDateString } from "@/lib/invoices/financial-calc";
import {
  cleanupIsolatedPhase9Data,
  resolveLocalTestEnvironment,
  type LocalTestEnvironment,
} from "../../helpers/local-test-env";

describe("T066: Concurrency, Sequence Serialization & Idempotency Matrix Integration Tests", () => {
  let localEnv: LocalTestEnvironment;
  let adminClient!: SupabaseClient;
  let pgClient!: pg.Client;

  const ts = Date.now();
  const password = "Password123!Phase9T066";
  const ownerEmail = `p9_t066_owner_${ts}@example.com`;
  let ownerId = "";
  let ownerClient: SupabaseClient;

  const createdOrgIds: string[] = [];
  let orgMainId = "";
  let orgSeedId = "";
  let orgIsoId = "";
  let customerMainId = "";
  let customerIsoId = "";
  let categoryMainId = "";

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
      user_metadata: { first_name: "T066", last_name: "Owner" },
    });
    if (userRes.error || !userRes.data.user) {
      throw new Error(`Failed creating T066 user: ${userRes.error?.message}`);
    }
    ownerId = userRes.data.user.id;

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'T066', 'Owner') ON CONFLICT (id) DO NOTHING;`,
      [ownerId]
    );

    const orgMainRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('T066 Concurrency Org', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [`t066-main-${ts}`, ownerId]
    );
    orgMainId = orgMainRow.rows[0]!.id;

    const orgSeedRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('T066 Seed Race Org', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [`t066-seed-${ts}`, ownerId]
    );
    orgSeedId = orgSeedRow.rows[0]!.id;

    const orgIsoRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('T066 Isolated Seq Org', $1, 'JPY', 'Asia/Tokyo', 'retail', 'JP', true, $2) RETURNING id;`,
      [`t066-iso-${ts}`, ownerId]
    );
    orgIsoId = orgIsoRow.rows[0]!.id;

    createdOrgIds.push(orgMainId, orgSeedId, orgIsoId);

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

    const custRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, status)
       VALUES ($1, 'Concurrent Buyer Co', 'active') RETURNING id;`,
      [orgMainId]
    );
    customerMainId = custRow.rows[0]!.id;

    const custIsoRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, status)
       VALUES ($1, 'Tokyo Isolated Buyer', 'active') RETURNING id;`,
      [orgIsoId]
    );
    customerIsoId = custIsoRow.rows[0]!.id;

    const catRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.expense_categories (organization_id, name, is_system_default, status, created_by)
       VALUES ($1, 'Operations', false, 'active', $2) RETURNING id;`,
      [orgMainId, ownerId]
    );
    categoryMainId = catRow.rows[0]!.id;

    ownerClient = await signInAs(ownerEmail);
  });

  afterAll(async () => {
    try {
      await cleanupIsolatedPhase9Data({
        pgClient: pgClient ?? null,
        adminClient: adminClient ?? null,
        orgIds: createdOrgIds,
      });
    } finally {
      await pgClient?.end().catch(() => null);
    }
  });

  it("allocates 100 genuinely concurrent EXP-, INV-, and IPAY- numbers without duplicates or gaps while preserving cross-org timezone isolation", async () => {
    const dbClient = pgClient!;
    const todayDate = getOrgLocalDateString("UTC");
    const utcYmd = todayDate.replaceAll("-", "");
    const tokyoToday = getOrgLocalDateString("Asia/Tokyo");
    const tokyoYmd = tokyoToday.replaceAll("-", "");

    function assertSequentialSuffixes(numbers: string[], prefix: string, expectedCount: number): void {
      expect(numbers).toHaveLength(expectedCount);
      expect(new Set(numbers).size).toBe(expectedCount);
      const regex = new RegExp(`^${prefix}-(\\d{4})$`);
      const suffixes = numbers.map((n) => {
        const match = n.match(regex);
        expect(match).not.toBeNull();
        return Number(match![1]);
      });
      suffixes.sort((a, b) => a - b);
      expect(suffixes).toEqual(Array.from({ length: expectedCount }, (_, idx) => idx + 1));
    }

    // 1. 100 genuinely concurrent EXP- allocations via create_expense
    const expResults = await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        ownerClient.rpc("create_expense", {
          p_org_id: orgMainId,
          p_title: `Concurrent Expense #${i + 1}`,
          p_category_id: categoryMainId,
          p_net_amount: 10 + (i % 5),
          p_tax_amount: 0,
          p_expense_date: todayDate,
          p_payee_name: "Stress Vendor",
          p_description: null,
          p_payment_status: "unpaid",
          p_payment_date: null,
          p_payment_method: null,
          p_reference_no: null,
          p_idempotency_key: randomUUID(),
        })
      )
    );
    const expNumbers = expResults.map((r) => {
      expect(r.error).toBeNull();
      return (r.data as { expense_number: string }).expense_number;
    });
    assertSequentialSuffixes(expNumbers, `EXP-${utcYmd}`, 100);

    // 2. Prepare 100 valid draft invoices, then run 100 genuinely concurrent issue_invoice calls
    const draftIds: string[] = [];
    for (let i = 0; i < 100; i++) {
      const d = await ownerClient.rpc("create_invoice", {
        p_org_id: orgMainId,
        p_customer_id: customerMainId,
        p_issue_date: todayDate,
        p_due_date: todayDate,
        p_items: [
          {
            sort_order: 0,
            product_id: null,
            description: `Concurrent Line #${i + 1}`,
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
        p_idempotency_key: randomUUID(),
      });
      expect(d.error).toBeNull();
      draftIds.push((d.data as { invoice_id: string }).invoice_id);
    }

    const issueResults = await Promise.all(
      draftIds.map((invId) =>
        ownerClient.rpc("issue_invoice", {
          p_org_id: orgMainId,
          p_invoice_id: invId,
          p_idempotency_key: randomUUID(),
        })
      )
    );
    const invNumbers = issueResults.map((r) => {
      expect(r.error).toBeNull();
      return (r.data as { invoice_number: string }).invoice_number;
    });
    assertSequentialSuffixes(invNumbers, `INV-${utcYmd}`, 100);

    // 3. Run 100 genuinely concurrent record_invoice_payment calls across those 100 issued invoices
    const paymentResults = await Promise.all(
      draftIds.map((invId) =>
        ownerClient.rpc("record_invoice_payment", {
          p_org_id: orgMainId,
          p_invoice_id: invId,
          p_payment_method: "cash",
          p_amount: 50,
          p_payment_date: todayDate,
          p_reference_no: null,
          p_notes: null,
          p_idempotency_key: randomUUID(),
        })
      )
    );
    const ipayNumbers = paymentResults.map((r) => {
      expect(r.error).toBeNull();
      return (r.data as { payment_number: string }).payment_number;
    });
    assertSequentialSuffixes(ipayNumbers, `IPAY-${utcYmd}`, 100);

    // 4. Verify persisted PostgreSQL state & financial_sequences agree 100% with returned results
    const { rows: dbCounts } = await dbClient.query<{
      exp_cnt: string;
      exp_uniq: string;
      inv_cnt: string;
      inv_uniq: string;
      ipay_cnt: string;
      ipay_uniq: string;
    }>(
      `SELECT
        (SELECT count(*)::text FROM public.expenses WHERE organization_id = $1) AS exp_cnt,
        (SELECT count(DISTINCT expense_number)::text FROM public.expenses WHERE organization_id = $1) AS exp_uniq,
        (SELECT count(*)::text FROM public.invoices WHERE organization_id = $1 AND status = 'paid') AS inv_cnt,
        (SELECT count(DISTINCT invoice_number)::text FROM public.invoices WHERE organization_id = $1 AND invoice_number IS NOT NULL) AS inv_uniq,
        (SELECT count(*)::text FROM public.invoice_payments WHERE organization_id = $1 AND status = 'recorded') AS ipay_cnt,
        (SELECT count(DISTINCT payment_number)::text FROM public.invoice_payments WHERE organization_id = $1) AS ipay_uniq;`,
      [orgMainId]
    );
    expect(Number(dbCounts[0]!.exp_cnt)).toBe(100);
    expect(Number(dbCounts[0]!.exp_uniq)).toBe(100);
    expect(Number(dbCounts[0]!.inv_cnt)).toBe(100);
    expect(Number(dbCounts[0]!.inv_uniq)).toBe(100);
    expect(Number(dbCounts[0]!.ipay_cnt)).toBe(100);
    expect(Number(dbCounts[0]!.ipay_uniq)).toBe(100);

    const { rows: seqRows } = await dbClient.query<{ sequence_type: string; last_number: number }>(
      `SELECT sequence_type, last_number
       FROM public.financial_sequences
       WHERE organization_id = $1 AND date_key = $2;`,
      [orgMainId, todayDate]
    );
    const seqMap = new Map(seqRows.map((r) => [r.sequence_type, r.last_number]));
    expect(seqMap.get("expense")).toBe(100);
    expect(seqMap.get("invoice")).toBe(100);
    expect(seqMap.get("invoice_payment")).toBe(100);

    // 5. Cross-organization & non-UTC timezone isolation: orgIsoId (Asia/Tokyo) starts at 0001 for all three
    const isoCatRow = await dbClient.query<{ id: string }>(
      `INSERT INTO public.expense_categories (organization_id, name, is_system_default, status, created_by)
       VALUES ($1, 'Iso Ops', false, 'active', $2) RETURNING id;`,
      [orgIsoId, ownerId]
    );
    const isoExp = await ownerClient.rpc("create_expense", {
      p_org_id: orgIsoId,
      p_title: "Isolated First Expense",
      p_category_id: isoCatRow.rows[0]!.id,
      p_net_amount: 1000,
      p_tax_amount: 0,
      p_expense_date: tokyoToday,
      p_payee_name: null,
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: randomUUID(),
    });
    expect(isoExp.error).toBeNull();
    expect((isoExp.data as { expense_number: string }).expense_number).toBe(`EXP-${tokyoYmd}-0001`);

    const isoDraft = await ownerClient.rpc("create_invoice", {
      p_org_id: orgIsoId,
      p_customer_id: customerIsoId,
      p_issue_date: tokyoToday,
      p_due_date: tokyoToday,
      p_items: [
        { sort_order: 0, product_id: null, description: "Tokyo Fee", quantity: 1, unit_price: 2000, line_discount_amount: 0, is_taxable: false },
      ],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: true,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: randomUUID(),
    });
    const isoInvId = (isoDraft.data as { invoice_id: string }).invoice_id;
    const isoIssue = await ownerClient.rpc("issue_invoice", {
      p_org_id: orgIsoId,
      p_invoice_id: isoInvId,
      p_idempotency_key: randomUUID(),
    });
    expect(isoIssue.error).toBeNull();
    expect((isoIssue.data as { invoice_number: string }).invoice_number).toBe(`INV-${tokyoYmd}-0001`);

    const isoPay = await ownerClient.rpc("record_invoice_payment", {
      p_org_id: orgIsoId,
      p_invoice_id: isoInvId,
      p_payment_method: "cash",
      p_amount: 2000,
      p_payment_date: tokyoToday,
      p_reference_no: null,
      p_notes: null,
      p_idempotency_key: randomUUID(),
    });
    expect(isoPay.error).toBeNull();
    expect((isoPay.data as { payment_number: string }).payment_number).toBe(`IPAY-${tokyoYmd}-0001`);
  }, 180_000);

  it("serializes simultaneous exact-balance and partial-overdraw payments to a single winner via FOR UPDATE lock", async () => {
    const todayDate = getOrgLocalDateString("UTC");

    async function createIssuedInvoice(amount: number): Promise<string> {
      const d = await ownerClient.rpc("create_invoice", {
        p_org_id: orgMainId,
        p_customer_id: customerMainId,
        p_issue_date: todayDate,
        p_due_date: todayDate,
        p_items: [
          {
            sort_order: 0,
            product_id: null,
            description: "Race Invoice",
            quantity: 1,
            unit_price: amount,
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
      const invId = (d.data as { invoice_id: string }).invoice_id;
      await ownerClient.rpc("issue_invoice", {
        p_org_id: orgMainId,
        p_invoice_id: invId,
        p_idempotency_key: randomUUID(),
      });
      return invId;
    }

    // Race A: Two simultaneous $100 full settlements on $100 invoice -> 1 winner, 1 P0074/P0075 loser
    const invA = await createIssuedInvoice(100);
    const raceFull = await Promise.all([
      ownerClient.rpc("record_invoice_payment", {
        p_org_id: orgMainId,
        p_invoice_id: invA,
        p_payment_method: "cash",
        p_amount: 100,
        p_payment_date: todayDate,
        p_reference_no: null,
        p_notes: "Race A1",
        p_idempotency_key: randomUUID(),
      }),
      ownerClient.rpc("record_invoice_payment", {
        p_org_id: orgMainId,
        p_invoice_id: invA,
        p_payment_method: "cash",
        p_amount: 100,
        p_payment_date: todayDate,
        p_reference_no: null,
        p_notes: "Race A2",
        p_idempotency_key: randomUUID(),
      }),
    ]);
    const fullSuccesses = raceFull.filter((r) => r.error === null);
    const fullFailures = raceFull.filter((r) => r.error !== null);
    expect(fullSuccesses).toHaveLength(1);
    expect(fullFailures).toHaveLength(1);
    expect(["P0074", "P0075"]).toContain(fullFailures[0]!.error?.code);

    const { rows: invARows } = await pgClient.query<{
      status: string;
      paid_amount: string;
      outstanding_balance: string;
    }>(
      `SELECT status, paid_amount::text, outstanding_balance::text FROM public.invoices WHERE id = $1;`,
      [invA]
    );
    expect(invARows[0]!.status).toBe("paid");
    expect(Number(invARows[0]!.paid_amount)).toBe(100);
    expect(Number(invARows[0]!.outstanding_balance)).toBe(0);

    // Race B: Two simultaneous $70 partial payments on $100 invoice -> 1 winner ($30 remaining), 1 P0075 loser
    const invB = await createIssuedInvoice(100);
    const racePartial = await Promise.all([
      ownerClient.rpc("record_invoice_payment", {
        p_org_id: orgMainId,
        p_invoice_id: invB,
        p_payment_method: "cash",
        p_amount: 70,
        p_payment_date: todayDate,
        p_reference_no: null,
        p_notes: "Race B1",
        p_idempotency_key: randomUUID(),
      }),
      ownerClient.rpc("record_invoice_payment", {
        p_org_id: orgMainId,
        p_invoice_id: invB,
        p_payment_method: "cash",
        p_amount: 70,
        p_payment_date: todayDate,
        p_reference_no: null,
        p_notes: "Race B2",
        p_idempotency_key: randomUUID(),
      }),
    ]);
    const partSuccesses = racePartial.filter((r) => r.error === null);
    const partFailures = racePartial.filter((r) => r.error !== null);
    expect(partSuccesses).toHaveLength(1);
    expect(partFailures).toHaveLength(1);
    expect(partFailures[0]!.error?.code).toBe("P0075");

    const { rows: invBRows } = await pgClient.query<{
      status: string;
      paid_amount: string;
      outstanding_balance: string;
    }>(
      `SELECT status, paid_amount::text, outstanding_balance::text FROM public.invoices WHERE id = $1;`,
      [invB]
    );
    expect(invBRows[0]!.status).toBe("partially_paid");
    expect(Number(invBRows[0]!.paid_amount)).toBe(70);
    expect(Number(invBRows[0]!.outstanding_balance)).toBe(30);
  });

  it("enforces Case C -> Case A -> Case B -> Case D reversal idempotency precedence and concurrent seed_default_expense_categories", async () => {
    const todayDate = getOrgLocalDateString("UTC");

    // Seed 2 recorded payments on one invoice to test Case C -> A -> B -> D
    const draft = await ownerClient.rpc("create_invoice", {
      p_org_id: orgMainId,
      p_customer_id: customerMainId,
      p_issue_date: todayDate,
      p_due_date: todayDate,
      p_items: [
        {
          sort_order: 0,
          product_id: null,
          description: "Matrix Test Service",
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
      p_idempotency_key: randomUUID(),
    });
    const invId = (draft.data as { invoice_id: string }).invoice_id;
    await ownerClient.rpc("issue_invoice", {
      p_org_id: orgMainId,
      p_invoice_id: invId,
      p_idempotency_key: randomUUID(),
    });

    const p1Res = await ownerClient.rpc("record_invoice_payment", {
      p_org_id: orgMainId,
      p_invoice_id: invId,
      p_payment_method: "cash",
      p_amount: 50,
      p_payment_date: todayDate,
      p_reference_no: null,
      p_notes: "P1",
      p_idempotency_key: randomUUID(),
    });
    const p2Res = await ownerClient.rpc("record_invoice_payment", {
      p_org_id: orgMainId,
      p_invoice_id: invId,
      p_payment_method: "cash",
      p_amount: 50,
      p_payment_date: todayDate,
      p_reference_no: null,
      p_notes: "P2",
      p_idempotency_key: randomUUID(),
    });
    const p1Id = (p1Res.data as { payment_id: string }).payment_id;
    const p2Id = (p2Res.data as { payment_id: string }).payment_id;

    // Reverse Payment 1 with key K1
    const keyK1 = randomUUID();
    const revOk = await ownerClient.rpc("reverse_invoice_payment", {
      p_org_id: orgMainId,
      p_payment_id: p1Id,
      p_reason: "Incorrect cashier allocation",
      p_idempotency_key: keyK1,
    });
    expect(revOk.error).toBeNull();

    // Case C: Reuse K1 on Payment 2 -> P0024 cross-record conflict
    const caseC = await ownerClient.rpc("reverse_invoice_payment", {
      p_org_id: orgMainId,
      p_payment_id: p2Id,
      p_reason: "Incorrect cashier allocation",
      p_idempotency_key: keyK1,
    });
    expect(caseC.error?.code).toBe("P0024");

    // Case A: Replay K1 with identical payload on already-reversed Payment 1 -> is_replay: true (D2)
    const caseA = await ownerClient.rpc("reverse_invoice_payment", {
      p_org_id: orgMainId,
      p_payment_id: p1Id,
      p_reason: "Incorrect cashier allocation",
      p_idempotency_key: keyK1,
    });
    expect(caseA.error).toBeNull();
    expect((caseA.data as { is_replay: boolean; status: string }).is_replay).toBe(true);
    expect((caseA.data as { is_replay: boolean; status: string }).status).toBe("reversed");

    // Case B: Replay K1 on Payment 1 with altered reason -> P0024 same-record drift
    const caseB = await ownerClient.rpc("reverse_invoice_payment", {
      p_org_id: orgMainId,
      p_payment_id: p1Id,
      p_reason: "Altered reason text",
      p_idempotency_key: keyK1,
    });
    expect(caseB.error?.code).toBe("P0024");

    // Case D: Fresh key against already-reversed Payment 1 -> P0078
    const caseD = await ownerClient.rpc("reverse_invoice_payment", {
      p_org_id: orgMainId,
      p_payment_id: p1Id,
      p_reason: "Fresh key reverse attempt",
      p_idempotency_key: randomUUID(),
    });
    expect(caseD.error?.code).toBe("P0078");

    // Concurrent first-time seed_default_expense_categories (10 simultaneous requests -> 0 errors, exactly 8 rows)
    const seedResults = await Promise.all(
      Array.from({ length: 10 }, () =>
        ownerClient.rpc("seed_default_expense_categories", { p_org_id: orgSeedId })
      )
    );
    for (const sr of seedResults) {
      expect(sr.error).toBeNull();
    }
    const { rows: seededCats } = await pgClient.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM public.expense_categories WHERE organization_id = $1;`,
      [orgSeedId]
    );
    expect(Number(seededCats[0]!.cnt)).toBe(8);
  });
});
