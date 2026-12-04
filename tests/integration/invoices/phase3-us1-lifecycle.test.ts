import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import pg from "pg";
import { calculateInvoiceTotals, getOrgLocalDateString } from "@/lib/invoices/financial-calc";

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

describe("Phase 3 (US1) Live PostgreSQL Lifecycle, Snapshots, Isolation & Security Integration", () => {
  const ts = Date.now();
  const password = "Password123!Phase3Inv";

  let pgClient: pg.Client;
  const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  let ownerAId: string;
  let cashierAId: string;
  let ownerBId: string;
  let orgAId: string;
  let orgBId: string;
  let customerAId: string;
  let activeProductId: string;
  let archivedProductId: string;

  let ownerAClient: SupabaseClient;
  let cashierAClient: SupabaseClient;
  let ownerBClient: SupabaseClient;

  async function signInAs(email: string): Promise<SupabaseClient> {
    const client = createClient(SUPABASE_URL, ANON_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data, error } = await client.auth.signInWithPassword({
      email,
      password,
    });
    if (error || !data.session) {
      throw new Error(`Sign-in failed for ${email}: ${error?.message}`);
    }
    return client;
  }

  beforeAll(async () => {
    pgClient = new pg.Client({ connectionString: DB_URL });
    await pgClient.connect();

    const ownerAEmail = `p3_owner_a_${ts}@example.com`;
    const cashierAEmail = `p3_cashier_a_${ts}@example.com`;
    const ownerBEmail = `p3_owner_b_${ts}@example.com`;

    const [u1, u2, u3] = await Promise.all([
      adminClient.auth.admin.createUser({
        email: ownerAEmail,
        password,
        email_confirm: true,
        user_metadata: { first_name: "Owner", last_name: "Alpha" },
      }),
      adminClient.auth.admin.createUser({
        email: cashierAEmail,
        password,
        email_confirm: true,
        user_metadata: { first_name: "Cashier", last_name: "Alpha" },
      }),
      adminClient.auth.admin.createUser({
        email: ownerBEmail,
        password,
        email_confirm: true,
        user_metadata: { first_name: "Owner", last_name: "Beta" },
      }),
    ]);

    ownerAId = u1.data.user!.id;
    cashierAId = u2.data.user!.id;
    ownerBId = u3.data.user!.id;

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'Owner', 'Alpha'), ($2, 'Cashier', 'Alpha'), ($3, 'Owner', 'Beta')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerAId, cashierAId, ownerBId]
    );

    const orgARes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, created_by)
       VALUES ('Phase 3 Alpha', $1, 'USD', 'Asia/Tokyo', 'retail', 'US', $2)
       RETURNING id;`,
      [`p3-alpha-${ts}`, ownerAId]
    );
    orgAId = orgARes.rows[0]!.id;

    const orgBRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, created_by)
       VALUES ('Phase 3 Beta', $1, 'USD', 'UTC', 'retail', 'US', $2)
       RETURNING id;`,
      [`p3-beta-${ts}`, ownerBId]
    );
    orgBId = orgBRes.rows[0]!.id;

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'cashier', 'active'), ($4, $5, 'owner', 'active');`,
      [orgAId, ownerAId, cashierAId, orgBId, ownerBId]
    );

    await pgClient.query(
      `INSERT INTO public.organization_tax_settings (organization_id, tax_name, default_tax_rate, is_tax_inclusive, updated_by)
       VALUES ($1, 'VAT', 15.0000, false, $2)
       ON CONFLICT (organization_id) DO UPDATE
       SET tax_name = EXCLUDED.tax_name, default_tax_rate = EXCLUDED.default_tax_rate, is_tax_inclusive = EXCLUDED.is_tax_inclusive, updated_by = EXCLUDED.updated_by;`,
      [orgAId, ownerAId]
    );

    const custRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, phone, email, status)
       VALUES ($1, 'Snapshot Customer', '+15550001010', 'snap@cust.com', 'active')
       RETURNING id;`,
      [orgAId]
    );
    customerAId = custRes.rows[0]!.id;

    const prodActiveRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.products (organization_id, name, sku, selling_price, unit_of_measure, status, created_by, updated_by)
       VALUES ($1, 'Solar Panel', $2, 100.0000, 'unit', 'active', $3, $3)
       RETURNING id;`,
      [orgAId, `SKU-ACT-${ts}`, ownerAId]
    );
    activeProductId = prodActiveRes.rows[0]!.id;

    const updatedCostRes = await pgClient.query(
      `UPDATE public.product_costs SET cost_price = 42.5000 WHERE organization_id = $1 AND product_id = $2;`,
      [orgAId, activeProductId]
    );
    if ((updatedCostRes.rowCount ?? 0) === 0) {
      await pgClient.query(
        `INSERT INTO public.product_costs (organization_id, product_id, cost_price) VALUES ($1, $2, 42.5000);`,
        [orgAId, activeProductId]
      );
    }
    await pgClient.query(
      `UPDATE public.inventory SET quantity = 25 WHERE organization_id = $1 AND product_id = $2;`,
      [orgAId, activeProductId]
    );

    const prodArchivedRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.products (organization_id, name, sku, selling_price, unit_of_measure, status, archived_at, archived_by, created_by, updated_by)
       VALUES ($1, 'Old Panel', $2, 50.0000, 'unit', 'archived', now(), $3, $3, $3)
       RETURNING id;`,
      [orgAId, `SKU-ARC-${ts}`, ownerAId]
    );
    archivedProductId = prodArchivedRes.rows[0]!.id;

    [ownerAClient, cashierAClient, ownerBClient] = await Promise.all([
      signInAs(ownerAEmail),
      signInAs(cashierAEmail),
      signInAs(ownerBEmail),
    ]);
  });

  afterAll(async () => {
    try {
      const orgIds = [orgAId, orgBId].filter(Boolean);
      if (pgClient && orgIds.length > 0) {
        await pgClient.query(`DELETE FROM public.invoice_items WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
        await pgClient.query(`DELETE FROM public.invoices WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
        await pgClient.query(`DELETE FROM public.financial_sequences WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
        await pgClient.query(`DELETE FROM public.customers WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
        await pgClient.query(`DELETE FROM public.product_costs WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
        await pgClient.query(`DELETE FROM public.inventory WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
        await pgClient.query(`DELETE FROM public.products WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
        await pgClient.query(`DELETE FROM public.organization_tax_settings WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
        await pgClient.query(`DELETE FROM public.organization_audit_events WHERE organization_id = ANY($1::uuid[]);`, [orgIds]);
        await pgClient.query("BEGIN;");
        try {
          await pgClient.query("ALTER TABLE public.organization_memberships DISABLE TRIGGER trg_check_owner_invariant;");
          await pgClient.query(`DELETE FROM public.organizations WHERE id = ANY($1::uuid[]);`, [orgIds]);
          await pgClient.query("ALTER TABLE public.organization_memberships ENABLE TRIGGER trg_check_owner_invariant;");
          await pgClient.query("COMMIT;");
        } catch (err) {
          await pgClient.query("ROLLBACK;").catch(() => null);
          throw err;
        }
      }
      await Promise.all(
        [ownerAId, cashierAId, ownerBId]
          .filter(Boolean)
          .map((id) => adminClient.auth.admin.deleteUser(id).catch(() => null))
      );
    } finally {
      await pgClient?.end();
    }
  });

  it("enforces full draft -> update -> idempotency -> atomic issue -> immutable snapshot & isolation lifecycle", async () => {
    const idemDraft1 = "11111111-1111-4111-8111-111111111111";
    const idemIssue1 = "22222222-2222-4222-8222-222222222222";
    const items = [
      {
        sort_order: 0,
        product_id: activeProductId,
        description: "Solar Panel",
        quantity: 2,
        unit_price: 100,
        line_discount_amount: 10,
        is_taxable: true,
      },
    ];

    // 1. Cashier (no invoice permissions) is denied create_invoice and table reads
    const cashierCreate = await cashierAClient.rpc("create_invoice", {
      p_org_id: orgAId,
      p_customer_id: customerAId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-15",
      p_items: items,
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: false,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: idemDraft1,
    });
    expect(cashierCreate.error).not.toBeNull();
    expect(cashierCreate.error!.code).toBe("42501");

    // 2. Owner A creates draft invoice
    const createRes = await ownerAClient.rpc("create_invoice", {
      p_org_id: orgAId,
      p_customer_id: customerAId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-15",
      p_items: items,
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: false,
      p_notes: "Initial draft",
      p_payment_instructions: null,
      p_idempotency_key: idemDraft1,
    });
    expect(createRes.error).toBeNull();
    const createdRpc = createRes.data as Record<string, unknown>;
    expect(createdRpc.success).toBe(true);
    expect(createdRpc.is_replay).toBe(false);
    expect(createdRpc.status).toBe("draft");
    expect(createdRpc.invoice_number).toBeNull();
    const invoice1Id = String(createdRpc.invoice_id);

    // 3. Idempotent replay succeeds; conflicting payload fails with P0024
    const replayRes = await ownerAClient.rpc("create_invoice", {
      p_org_id: orgAId,
      p_customer_id: customerAId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-15",
      p_items: items,
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: false,
      p_notes: "Initial draft",
      p_payment_instructions: null,
      p_idempotency_key: idemDraft1,
    });
    expect(replayRes.error).toBeNull();
    expect((replayRes.data as Record<string, unknown>).is_replay).toBe(true);
    expect((replayRes.data as Record<string, unknown>).invoice_id).toBe(invoice1Id);

    const conflictRes = await ownerAClient.rpc("create_invoice", {
      p_org_id: orgAId,
      p_customer_id: customerAId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-15",
      p_items: [{ ...items[0], unit_price: 999 }],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: false,
      p_notes: "Initial draft",
      p_payment_instructions: null,
      p_idempotency_key: idemDraft1,
    });
    expect(conflictRes.error).not.toBeNull();
    expect(conflictRes.error!.code).toBe("P0024");

    // 4. Update draft & verify BigInt parity with _f006 compute totals
    const updatedItems = [
      ...items,
      {
        sort_order: 1,
        product_id: null,
        description: "Custom Installation",
        quantity: 1,
        unit_price: 50,
        line_discount_amount: 0,
        is_taxable: false,
      },
    ];
    const updateRes = await ownerAClient.rpc("update_invoice", {
      p_org_id: orgAId,
      p_invoice_id: invoice1Id,
      p_customer_id: customerAId,
      p_issue_date: "2026-12-02",
      p_due_date: "2026-12-16",
      p_items: updatedItems,
      p_invoice_discount_amount: 10,
      p_is_tax_exempt: false,
      p_notes: "Updated draft",
      p_payment_instructions: "Pay via wire",
    });
    expect(updateRes.error).toBeNull();
    const expectedTotals = calculateInvoiceTotals({
      items: [
        {
          sortOrder: 0,
          description: "Solar Panel",
          quantity: 2,
          unitPrice: 100,
          lineDiscountAmount: 10,
          isTaxable: true,
        },
        {
          sortOrder: 1,
          description: "Custom Installation",
          quantity: 1,
          unitPrice: 50,
          lineDiscountAmount: 0,
          isTaxable: false,
        },
      ],
      invoiceDiscountAmount: 10,
      taxRate: 15,
      isTaxInclusive: false,
      isTaxExempt: false,
      currency: "USD",
    });
    expect(Number((updateRes.data as Record<string, unknown>).total_amount)).toBe(
      expectedTotals.totalAmount
    );

    // 5. Issue atomically and check sequential number (Asia/Tokyo YYYYMMDD)
    const issueRes = await ownerAClient.rpc("issue_invoice", {
      p_org_id: orgAId,
      p_invoice_id: invoice1Id,
      p_idempotency_key: idemIssue1,
    });
    expect(issueRes.error).toBeNull();
    const issueData = issueRes.data as Record<string, unknown>;
    expect(issueData.status).toBe("issued");
    expect(issueData.is_replay).toBe(false);
    const tokyoYmd = getOrgLocalDateString("Asia/Tokyo").replaceAll("-", "");
    expect(issueData.invoice_number).toBe(`INV-${tokyoYmd}-0001`);

    // Idempotent replay of issue_invoice returns same number
    const issueReplayRes = await ownerAClient.rpc("issue_invoice", {
      p_org_id: orgAId,
      p_invoice_id: invoice1Id,
      p_idempotency_key: idemIssue1,
    });
    expect(issueReplayRes.error).toBeNull();
    expect((issueReplayRes.data as Record<string, unknown>).is_replay).toBe(true);
    expect((issueReplayRes.data as Record<string, unknown>).invoice_number).toBe(
      `INV-${tokyoYmd}-0001`
    );

    // Mutate customer name & tax rate afterwards -> issued snapshots MUST stay frozen
    await pgClient.query(`UPDATE public.customers SET name = 'Renamed Customer' WHERE id = $1;`, [
      customerAId,
    ]);
    await pgClient.query(
      `UPDATE public.organization_tax_settings SET default_tax_rate = 25.0000 WHERE organization_id = $1;`,
      [orgAId]
    );

    const detailRes = await ownerAClient.rpc("get_invoice_detail", {
      p_org_id: orgAId,
      p_invoice_id: invoice1Id,
    });
    expect(detailRes.error).toBeNull();
    const detailInv = (detailRes.data as Record<string, unknown>).invoice as Record<string, unknown>;
    expect(detailInv.customer_name_snapshot).toBe("Snapshot Customer");
    expect(Number(detailInv.tax_rate)).toBe(15);

    // 6. Post-issue update and delete are blocked with P0072
    const postIssueUpdate = await ownerAClient.rpc("update_invoice", {
      p_org_id: orgAId,
      p_invoice_id: invoice1Id,
      p_customer_id: customerAId,
      p_issue_date: "2026-12-02",
      p_due_date: "2026-12-16",
      p_items: items,
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: false,
      p_notes: "Tamper",
      p_payment_instructions: null,
    });
    expect(postIssueUpdate.error?.code).toBe("P0072");

    const postIssueDelete = await ownerAClient.rpc("delete_draft_invoice", {
      p_org_id: orgAId,
      p_invoice_id: invoice1Id,
    });
    expect(postIssueDelete.error?.code).toBe("P0072");

    // 7. Cross-tenant Owner B cannot access or issue Org A invoice
    const crossDetail = await ownerBClient.rpc("get_invoice_detail", {
      p_org_id: orgAId,
      p_invoice_id: invoice1Id,
    });
    expect(crossDetail.error).not.toBeNull();
    expect(["42501", "P0002", "P0070"]).toContain(crossDetail.error?.code);

    // 8. Empty items (P0073 on issue_invoice) & archived product (P0086) guards
    const emptyDraftRes = await ownerAClient.rpc("create_invoice", {
      p_org_id: orgAId,
      p_customer_id: customerAId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-15",
      p_items: [],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: false,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: "33333333-3333-4333-8333-333333333333",
    });
    expect(emptyDraftRes.error).toBeNull();
    const emptyDraftId = String((emptyDraftRes.data as Record<string, unknown>).invoice_id);
    const emptyIssueRes = await ownerAClient.rpc("issue_invoice", {
      p_org_id: orgAId,
      p_invoice_id: emptyDraftId,
      p_idempotency_key: "33333333-3333-4333-8333-333333333334",
    });
    expect(emptyIssueRes.error?.code).toBe("P0073");
    await ownerAClient.rpc("delete_draft_invoice", {
      p_org_id: orgAId,
      p_invoice_id: emptyDraftId,
    });

    const archivedProdRes = await ownerAClient.rpc("create_invoice", {
      p_org_id: orgAId,
      p_customer_id: customerAId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-15",
      p_items: [
        {
          sort_order: 0,
          product_id: archivedProductId,
          description: "Old Panel",
          quantity: 1,
          unit_price: 50,
          line_discount_amount: 0,
          is_taxable: true,
        },
      ],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: false,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: "44444444-4444-4444-8444-444444444444",
    });
    expect(archivedProdRes.error?.code).toBe("P0086");

    // 9. Zero-total draft issues straight to 'paid' with sequence 0002
    const zeroDraft = await ownerAClient.rpc("create_invoice", {
      p_org_id: orgAId,
      p_customer_id: customerAId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-15",
      p_items: [
        {
          sort_order: 0,
          product_id: null,
          description: "Zero Cost Credit",
          quantity: 1,
          unit_price: 0,
          line_discount_amount: 0,
          is_taxable: true,
        },
      ],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: false,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: "55555555-5555-4555-8555-555555555555",
    });
    expect(zeroDraft.error).toBeNull();
    const zeroId = String((zeroDraft.data as Record<string, unknown>).invoice_id);
    const zeroIssue = await ownerAClient.rpc("issue_invoice", {
      p_org_id: orgAId,
      p_invoice_id: zeroId,
      p_idempotency_key: "66666666-6666-4666-8666-666666666666",
    });
    expect(zeroIssue.error).toBeNull();
    expect((zeroIssue.data as Record<string, unknown>).status).toBe("paid");
    expect((zeroIssue.data as Record<string, unknown>).invoice_number).toBe(`INV-${tokyoYmd}-0002`);

    // 10. Create & delete third draft -> removed cleanly + audit event logged
    const delDraft = await ownerAClient.rpc("create_invoice", {
      p_org_id: orgAId,
      p_customer_id: customerAId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-15",
      p_items: [
        {
          sort_order: 0,
          product_id: null,
          description: "Temp Draft",
          quantity: 1,
          unit_price: 10,
          line_discount_amount: 0,
          is_taxable: false,
        },
      ],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: false,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: "77777777-7777-4777-8777-777777777777",
    });
    const delId = String((delDraft.data as Record<string, unknown>).invoice_id);
    const delRes = await ownerAClient.rpc("delete_draft_invoice", {
      p_org_id: orgAId,
      p_invoice_id: delId,
    });
    expect(delRes.error).toBeNull();

    // 11. Isolation checks (INT-003, INT-004): zero impact on inventory, stock_movements, sales, payments
    const invRow = await pgClient.query<{ quantity: string }>(
      `SELECT quantity FROM public.inventory WHERE organization_id = $1 AND product_id = $2;`,
      [orgAId, activeProductId]
    );
    const smCount = await pgClient.query<{ cnt: string }>(
      `SELECT count(*) AS cnt FROM public.stock_movements WHERE organization_id = $1;`,
      [orgAId]
    );
    const salesCount = await pgClient.query<{ cnt: string }>(
      `SELECT count(*) AS cnt FROM public.sales WHERE organization_id = $1;`,
      [orgAId]
    );
    const payCount = await pgClient.query<{ cnt: string }>(
      `SELECT count(*) AS cnt FROM public.payments WHERE organization_id = $1;`,
      [orgAId]
    );
    const auditEvents = await pgClient.query<{ event_type: string }>(
      `SELECT event_type FROM public.organization_audit_events WHERE organization_id = $1 ORDER BY created_at ASC;`,
      [orgAId]
    );

    expect(Number(invRow.rows[0]!.quantity)).toBe(25);
    expect(Number(smCount.rows[0]!.cnt)).toBe(0);
    expect(Number(salesCount.rows[0]!.cnt)).toBe(0);
    expect(Number(payCount.rows[0]!.cnt)).toBe(0);

    const eventTypes = auditEvents.rows.map((r) => r.event_type);
    expect(eventTypes).toContain("invoice.created");
    expect(eventTypes).toContain("invoice.updated");
    expect(eventTypes).toContain("invoice.issued");
    expect(eventTypes).toContain("invoice.draft_deleted");

    // 12. Customer referenced by invoice cannot be hard-deleted (23503)
    await expect(
      pgClient.query(`DELETE FROM public.customers WHERE id = $1;`, [customerAId])
    ).rejects.toMatchObject({ code: "23503" });
  });
});
