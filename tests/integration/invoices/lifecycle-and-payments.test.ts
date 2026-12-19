import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import pg from "pg";
import { randomUUID } from "crypto";
import { calculateInvoiceTotals, getOrgLocalDateString } from "@/lib/invoices/financial-calc";
import {
  cleanupIsolatedPhase9Data,
  resolveLocalTestEnvironment,
  type LocalTestEnvironment,
} from "../../helpers/local-test-env";

interface RpcInvoiceResult {
  success: boolean;
  is_replay?: boolean;
  invoice_id: string;
  invoice_number?: string | null;
  status: string;
  total_amount?: string | number;
  outstanding_balance?: string | number;
}

interface RpcPaymentResult {
  success: boolean;
  is_replay?: boolean;
  payment_id: string;
  payment_number: string;
  balance_after_payment: string | number;
  invoice_status: string;
  outstanding_balance: string | number;
}

interface RpcInvoiceDetail {
  invoice: {
    id: string;
    invoice_number: string | null;
    status: string;
    is_overdue: boolean;
    customer_name_snapshot: string;
    customer_email_snapshot: string | null;
    customer_phone_snapshot: string | null;
    tax_name: string;
    tax_rate: string | number;
    is_tax_inclusive: boolean;
    total_amount: string | number;
    paid_amount: string | number;
    outstanding_balance: string | number;
    paid_at: string | null;
    cancelled_at: string | null;
  };
  items: Array<{
    description: string;
    sku_snapshot: string | null;
    unit_of_measure_snapshot: string | null;
    unit_price: string | number;
    total_price: string | number;
  }>;
  payments: Array<{
    id: string;
    payment_number: string;
    amount: string | number;
    status: string;
    reference_no: string | null;
    balance_after_payment: string | number;
  }>;
}

describe("T065: Invoice & Payment Lifecycle Integration Tests", () => {
  let localEnv: LocalTestEnvironment;
  let adminClient!: SupabaseClient;
  let pgClient!: pg.Client;

  const ts = Date.now();
  const password = "Password123!Phase9T065";
  const ownerEmail = `p9_t065_owner_${ts}@example.com`;

  let ownerId = "";
  let ownerClient: SupabaseClient;
  const createdOrgIds: string[] = [];

  let orgUsdId = "";
  let orgTokyoId = "";
  let orgHonoluluId = "";

  let customerUsdId = "";
  let archivedCustomerId = "";
  let customerTokyoId = "";
  let customerHonoluluId = "";
  let activeProductId = "";
  let archivedProductId = "";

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
      user_metadata: { first_name: "T065", last_name: "Owner" },
    });
    if (userRes.error || !userRes.data.user) {
      throw new Error(`Failed creating test owner: ${userRes.error?.message}`);
    }
    ownerId = userRes.data.user.id;

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'T065', 'Owner') ON CONFLICT (id) DO NOTHING;`,
      [ownerId]
    );

    const orgUsdRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('T065 USD Org', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [`t065-usd-${ts}`, ownerId]
    );
    orgUsdId = orgUsdRow.rows[0]!.id;

    const orgTokyoRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('T065 Tokyo Org', $1, 'JPY', 'Asia/Tokyo', 'retail', 'JP', true, $2) RETURNING id;`,
      [`t065-tokyo-${ts}`, ownerId]
    );
    orgTokyoId = orgTokyoRow.rows[0]!.id;

    const orgHonoluluRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('T065 Honolulu Org', $1, 'USD', 'Pacific/Honolulu', 'retail', 'US', true, $2) RETURNING id;`,
      [`t065-hnl-${ts}`, ownerId]
    );
    orgHonoluluId = orgHonoluluRow.rows[0]!.id;

    createdOrgIds.push(orgUsdId, orgTokyoId, orgHonoluluId);

    for (const oId of createdOrgIds) {
      await pgClient.query(
        `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
         VALUES ($1, $2, 'owner', 'active');`,
        [oId, ownerId]
      );
      await pgClient.query(
        `INSERT INTO public.organization_tax_settings (organization_id, tax_name, default_tax_rate, is_tax_inclusive, updated_by)
         VALUES ($1, 'VAT', 10.0000, false, $2)
         ON CONFLICT (organization_id) DO UPDATE SET default_tax_rate = 10.0000, tax_name = 'VAT', updated_by = EXCLUDED.updated_by;`,
        [oId, ownerId]
      );
    }

    const custUsdRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, email, phone, status)
       VALUES ($1, 'Northstar Manufacturing', 'northstar@example.com', '+12025550101', 'active')
       RETURNING id;`,
      [orgUsdId]
    );
    customerUsdId = custUsdRes.rows[0]!.id;

    const archCustRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, email, phone, status)
       VALUES ($1, 'Retired Account LLC', 'retired@example.com', '+12025550102', 'archived')
       RETURNING id;`,
      [orgUsdId]
    );
    archivedCustomerId = archCustRes.rows[0]!.id;

    const custTokyoRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, status)
       VALUES ($1, 'Tokyo Client', 'active') RETURNING id;`,
      [orgTokyoId]
    );
    customerTokyoId = custTokyoRes.rows[0]!.id;

    const custHonoluluRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, status)
       VALUES ($1, 'Honolulu Client', 'active') RETURNING id;`,
      [orgHonoluluId]
    );
    customerHonoluluId = custHonoluluRes.rows[0]!.id;

    const activeProdRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.products (organization_id, name, sku, selling_price, unit_of_measure, status, created_by, updated_by)
       VALUES ($1, 'Industrial Turbine', $2, 100.0000, 'unit', 'active', $3, $3) RETURNING id;`,
      [orgUsdId, `SKU-TURB-${ts}`, ownerId]
    );
    activeProductId = activeProdRes.rows[0]!.id;

    const archivedProdRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.products (organization_id, name, sku, selling_price, unit_of_measure, status, archived_at, archived_by, created_by, updated_by)
       VALUES ($1, 'Obsolete Gasket', $2, 35.0000, 'box', 'archived', now(), $3, $3, $3) RETURNING id;`,
      [orgUsdId, `SKU-OBS-${ts}`, ownerId]
    );
    archivedProductId = archivedProdRes.rows[0]!.id;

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

  it("enforces F-07 draft idempotency, single-row guarantees, key drift P0024, and P0072 immutability after issue", async () => {
    const draftKey = randomUUID();
    const issueKey = randomUUID();
    const items = [
      {
        sort_order: 0,
        product_id: activeProductId,
        description: "Industrial Turbine",
        quantity: 2,
        unit_price: 100,
        line_discount_amount: 10,
        is_taxable: true,
      },
    ];

    const create1 = await ownerClient.rpc("create_invoice", {
      p_org_id: orgUsdId,
      p_customer_id: customerUsdId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-15",
      p_items: items,
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: false,
      p_notes: "Initial F-07 draft",
      p_payment_instructions: "Wire ACH",
      p_idempotency_key: draftKey,
    });
    expect(create1.error).toBeNull();
    const res1 = create1.data as RpcInvoiceResult;
    expect(res1.is_replay).toBe(false);
    expect(res1.status).toBe("draft");
    expect(res1.invoice_number).toBeNull();

    // Replay same idempotency key & identical normalized payload
    const replay = await ownerClient.rpc("create_invoice", {
      p_org_id: orgUsdId,
      p_customer_id: customerUsdId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-15",
      p_items: items,
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: false,
      p_notes: "Initial F-07 draft",
      p_payment_instructions: "Wire ACH",
      p_idempotency_key: draftKey,
    });
    expect(replay.error).toBeNull();
    const resReplay = replay.data as RpcInvoiceResult;
    expect(resReplay.is_replay).toBe(true);
    expect(resReplay.invoice_id).toBe(res1.invoice_id);

    const { rows: countRows } = await pgClient.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM public.invoices WHERE organization_id = $1 AND draft_idempotency_key = $2;`,
      [orgUsdId, draftKey]
    );
    expect(Number(countRows[0]!.cnt)).toBe(1);

    // Same key + modified payload -> P0024
    const drift = await ownerClient.rpc("create_invoice", {
      p_org_id: orgUsdId,
      p_customer_id: customerUsdId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-15",
      p_items: [{ ...items[0], unit_price: 120 }],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: false,
      p_notes: "Initial F-07 draft",
      p_payment_instructions: "Wire ACH",
      p_idempotency_key: draftKey,
    });
    expect(drift.error?.code).toBe("P0024");

    // Edit draft & verify BigInt parity
    const updItems = [
      ...items,
      {
        sort_order: 1,
        product_id: null,
        description: "Commissioning Labor",
        quantity: 1,
        unit_price: 60,
        line_discount_amount: 0,
        is_taxable: false,
      },
    ];
    const upd = await ownerClient.rpc("update_invoice", {
      p_org_id: orgUsdId,
      p_invoice_id: res1.invoice_id,
      p_customer_id: customerUsdId,
      p_issue_date: "2026-12-02",
      p_due_date: "2026-12-20",
      p_items: updItems,
      p_invoice_discount_amount: 10,
      p_is_tax_exempt: false,
      p_notes: "Edited draft notes",
      p_payment_instructions: "Wire ACH Updated",
    });
    expect(upd.error).toBeNull();
    const expectedTotals = calculateInvoiceTotals({
      items: [
        {
          sortOrder: 0,
          description: "Industrial Turbine",
          quantity: 2,
          unitPrice: 100,
          lineDiscountAmount: 10,
          isTaxable: true,
        },
        {
          sortOrder: 1,
          description: "Commissioning Labor",
          quantity: 1,
          unitPrice: 60,
          lineDiscountAmount: 0,
          isTaxable: false,
        },
      ],
      invoiceDiscountAmount: 10,
      taxRate: 10,
      isTaxInclusive: false,
      isTaxExempt: false,
      currency: "USD",
    });
    expect(Number((upd.data as RpcInvoiceResult).total_amount)).toBe(expectedTotals.totalAmount);

    // Issue invoice, verify F-03 snapshots hold even after live customer/tax/product mutations
    const issue = await ownerClient.rpc("issue_invoice", {
      p_org_id: orgUsdId,
      p_invoice_id: res1.invoice_id,
      p_idempotency_key: issueKey,
    });
    expect(issue.error).toBeNull();
    const issued = issue.data as RpcInvoiceResult;
    expect(issued.status).toBe("issued");
    expect(issued.invoice_number).toMatch(/^INV-\d{8}-\d{4}$/);

    // Mutate customer, tax settings, and catalog item AFTER issuance
    await pgClient.query(
      `UPDATE public.customers SET name = 'Mutated Customer Name', email = 'new@example.com', phone = '+19999999999' WHERE id = $1;`,
      [customerUsdId]
    );
    await pgClient.query(
      `UPDATE public.organization_tax_settings SET default_tax_rate = 22.5000, tax_name = 'GST' WHERE organization_id = $1;`,
      [orgUsdId]
    );
    await pgClient.query(
      `UPDATE public.products SET selling_price = 999.0000, sku = 'MUTATED-SKU', unit_of_measure = 'box' WHERE id = $1;`,
      [activeProductId]
    );

    const detail = await ownerClient.rpc("get_invoice_detail", {
      p_org_id: orgUsdId,
      p_invoice_id: res1.invoice_id,
    });
    expect(detail.error).toBeNull();
    const d = detail.data as RpcInvoiceDetail;
    expect(d.invoice.customer_name_snapshot).toBe("Northstar Manufacturing");
    expect(d.invoice.customer_email_snapshot).toBe("northstar@example.com");
    expect(d.invoice.customer_phone_snapshot).toBe("+12025550101");
    expect(d.invoice.tax_name).toBe("VAT");
    expect(Number(d.invoice.tax_rate)).toBe(10);
    expect(Number(d.invoice.total_amount)).toBe(expectedTotals.totalAmount);
    expect(d.items[0]!.sku_snapshot).toBe(`SKU-TURB-${ts}`);
    expect(d.items[0]!.unit_of_measure_snapshot).toBe("unit");

    // Post-issue update_invoice & delete_draft_invoice reject with P0072
    const postUpd = await ownerClient.rpc("update_invoice", {
      p_org_id: orgUsdId,
      p_invoice_id: res1.invoice_id,
      p_customer_id: customerUsdId,
      p_issue_date: "2026-12-02",
      p_due_date: "2026-12-20",
      p_items: updItems,
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: false,
      p_notes: null,
      p_payment_instructions: null,
    });
    expect(postUpd.error?.code).toBe("P0072");

    const postDel = await ownerClient.rpc("delete_draft_invoice", {
      p_org_id: orgUsdId,
      p_invoice_id: res1.invoice_id,
    });
    expect(postDel.error?.code).toBe("P0072");

    // Restore orgUsd tax rate for subsequent tests
    await pgClient.query(
      `UPDATE public.organization_tax_settings SET default_tax_rate = 10.0000, tax_name = 'VAT' WHERE organization_id = $1;`,
      [orgUsdId]
    );
  });

  it("enforces P0073 empty items, P0086 archived product, P0041 archived customer, zero-value auto-paid, and FK 23503 rollback safety", async () => {
    // 1. Empty items draft cannot be issued (P0073)
    const emptyDraft = await ownerClient.rpc("create_invoice", {
      p_org_id: orgUsdId,
      p_customer_id: customerUsdId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-10",
      p_items: [],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: false,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: randomUUID(),
    });
    expect(emptyDraft.error).toBeNull();
    const emptyId = (emptyDraft.data as RpcInvoiceResult).invoice_id;

    const emptyIssue = await ownerClient.rpc("issue_invoice", {
      p_org_id: orgUsdId,
      p_invoice_id: emptyId,
      p_idempotency_key: randomUUID(),
    });
    expect(emptyIssue.error?.code).toBe("P0073");

    const delEmpty = await ownerClient.rpc("delete_draft_invoice", {
      p_org_id: orgUsdId,
      p_invoice_id: emptyId,
    });
    expect(delEmpty.error).toBeNull();

    // 2. Draft created with active product that is later archived -> issue_invoice rejects P0086
    const prodToArchiveRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.products (organization_id, name, sku, selling_price, unit_of_measure, status, created_by, updated_by)
       VALUES ($1, 'Transient Sensor', $2, 40.0000, 'unit', 'active', $3, $3) RETURNING id;`,
      [orgUsdId, `SKU-TRANS-${ts}`, ownerId]
    );
    const transientProdId = prodToArchiveRes.rows[0]!.id;

    const transientDraft = await ownerClient.rpc("create_invoice", {
      p_org_id: orgUsdId,
      p_customer_id: customerUsdId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-10",
      p_items: [
        {
          sort_order: 0,
          product_id: transientProdId,
          description: "Transient Sensor",
          quantity: 1,
          unit_price: 40,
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
    expect(transientDraft.error).toBeNull();
    const transientInvId = (transientDraft.data as RpcInvoiceResult).invoice_id;

    // Archive product before issuing
    await pgClient.query(
      `UPDATE public.products SET status = 'archived', archived_at = now(), archived_by = $2 WHERE id = $1;`,
      [transientProdId, ownerId]
    );
    const issueArchivedProd = await ownerClient.rpc("issue_invoice", {
      p_org_id: orgUsdId,
      p_invoice_id: transientInvId,
      p_idempotency_key: randomUUID(),
    });
    expect(issueArchivedProd.error?.code).toBe("P0086");

    // Pre-archived product rejected directly too
    const directArchProdDraft = await ownerClient.rpc("create_invoice", {
      p_org_id: orgUsdId,
      p_customer_id: customerUsdId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-10",
      p_items: [
        {
          sort_order: 0,
          product_id: archivedProductId,
          description: "Obsolete Gasket",
          quantity: 1,
          unit_price: 35,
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
    expect(directArchProdDraft.error).not.toBeNull();

    // 3. Archived customer rejected with P0041
    const archCustDraft = await ownerClient.rpc("create_invoice", {
      p_org_id: orgUsdId,
      p_customer_id: archivedCustomerId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-10",
      p_items: [
        {
          sort_order: 0,
          product_id: null,
          description: "Service",
          quantity: 1,
          unit_price: 10,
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
    expect(archCustDraft.error?.code).toBe("P0041");

    // 4. Zero-value invoice transitions directly to 'paid' on issue
    const zeroDraft = await ownerClient.rpc("create_invoice", {
      p_org_id: orgUsdId,
      p_customer_id: customerUsdId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-10",
      p_items: [
        {
          sort_order: 0,
          product_id: null,
          description: "Warranty Replacement",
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
      p_idempotency_key: randomUUID(),
    });
    expect(zeroDraft.error).toBeNull();
    const zeroId = (zeroDraft.data as RpcInvoiceResult).invoice_id;
    const zeroIssue = await ownerClient.rpc("issue_invoice", {
      p_org_id: orgUsdId,
      p_invoice_id: zeroId,
      p_idempotency_key: randomUUID(),
    });
    expect(zeroIssue.error).toBeNull();
    expect((zeroIssue.data as RpcInvoiceResult).status).toBe("paid");
    const zeroDetail = await ownerClient.rpc("get_invoice_detail", {
      p_org_id: orgUsdId,
      p_invoice_id: zeroId,
    });
    expect((zeroDetail.data as RpcInvoiceDetail).invoice.paid_at).not.toBeNull();
    expect(Number((zeroDetail.data as RpcInvoiceDetail).invoice.outstanding_balance)).toBe(0);

    // 5. Missing customer rejects via RPC (P0040) & raw SQL FK rejects 23503 cleanly without orphan rows
    const fakeCustomerId = randomUUID();
    const missingCustRpc = await ownerClient.rpc("create_invoice", {
      p_org_id: orgUsdId,
      p_customer_id: fakeCustomerId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-10",
      p_items: [
        {
          sort_order: 0,
          product_id: null,
          description: "Ghost Customer Item",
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
    expect(missingCustRpc.error?.code).toBe("P0040");

    let fkCode = "";
    try {
      await pgClient.query(
        `INSERT INTO public.invoices (
           organization_id, customer_id, customer_name_snapshot, issue_date, due_date,
           currency, tax_name, tax_rate, draft_idempotency_key, draft_idempotency_hash, created_by
         ) VALUES ($1, $2, 'Missing Customer', '2026-12-01', '2026-12-10', 'USD', 'VAT', 0, $3, 'fk_probe_hash', $4);`,
        [orgUsdId, fakeCustomerId, randomUUID(), ownerId]
      );
    } catch (err) {
      fkCode = (err as { code?: string }).code ?? "";
    }
    expect(fkCode).toBe("23503");

    const { rows: orphanRows } = await pgClient.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM public.invoices WHERE customer_id = $1;`,
      [fakeCustomerId]
    );
    expect(Number(orphanRows[0]!.cnt)).toBe(0);
  });

  it("enforces partial/final payments (F-02), immutable balance_after_payment, overpayment P0075, reversal replay/ref reuse/cancel block (P0076/P0078), and zero customer refund", async () => {
    const draft = await ownerClient.rpc("create_invoice", {
      p_org_id: orgUsdId,
      p_customer_id: customerUsdId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-28",
      p_items: [
        {
          sort_order: 0,
          product_id: null,
          description: "Annual Maintenance Contract",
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
      p_idempotency_key: randomUUID(),
    });
    const invoiceId = (draft.data as RpcInvoiceResult).invoice_id;
    const issue = await ownerClient.rpc("issue_invoice", {
      p_org_id: orgUsdId,
      p_invoice_id: invoiceId,
      p_idempotency_key: randomUUID(),
    });
    const invoiceNumber = (issue.data as RpcInvoiceResult).invoice_number!;

    // Payment 1 ($75 card)
    const ref1 = `CARD-T065-${ts}`;
    const pay1 = await ownerClient.rpc("record_invoice_payment", {
      p_org_id: orgUsdId,
      p_invoice_id: invoiceId,
      p_payment_method: "card",
      p_amount: 75,
      p_payment_date: "2026-12-02",
      p_reference_no: ref1,
      p_notes: "Deposit",
      p_idempotency_key: randomUUID(),
    });
    expect(pay1.error).toBeNull();
    const p1 = pay1.data as RpcPaymentResult;
    expect(Number(p1.balance_after_payment)).toBe(125);
    expect(p1.invoice_status).toBe("partially_paid");

    // Duplicate active reference on same (org, method, reference_no) -> 23505 mapped conflict
    const dupRef = await ownerClient.rpc("record_invoice_payment", {
      p_org_id: orgUsdId,
      p_invoice_id: invoiceId,
      p_payment_method: "card",
      p_amount: 10,
      p_payment_date: "2026-12-02",
      p_reference_no: ref1,
      p_notes: null,
      p_idempotency_key: randomUUID(),
    });
    expect(dupRef.error?.code).toBe("23505");

    // Cancel while active recorded payment exists -> P0076
    const cancelBlocked = await ownerClient.rpc("cancel_invoice", {
      p_org_id: orgUsdId,
      p_invoice_id: invoiceId,
      p_reason: "Active payment present",
      p_idempotency_key: randomUUID(),
    });
    expect(cancelBlocked.error?.code).toBe("P0076");

    // Overpayment ($130 > $125) -> P0075
    const overpay = await ownerClient.rpc("record_invoice_payment", {
      p_org_id: orgUsdId,
      p_invoice_id: invoiceId,
      p_payment_method: "cash",
      p_amount: 130,
      p_payment_date: "2026-12-03",
      p_reference_no: null,
      p_notes: null,
      p_idempotency_key: randomUUID(),
    });
    expect(overpay.error?.code).toBe("P0075");

    // Payment 2 ($125 cash) settles to 'paid'
    const pay2 = await ownerClient.rpc("record_invoice_payment", {
      p_org_id: orgUsdId,
      p_invoice_id: invoiceId,
      p_payment_method: "cash",
      p_amount: 125,
      p_payment_date: "2026-12-03",
      p_reference_no: null,
      p_notes: "Final installment",
      p_idempotency_key: randomUUID(),
    });
    expect(pay2.error).toBeNull();
    const p2 = pay2.data as RpcPaymentResult;
    expect(Number(p2.balance_after_payment)).toBe(0);
    expect(p2.invoice_status).toBe("paid");

    // F-02: Verify Payment 1's stored balance_after_payment remains immutable (125) after Payment 2 settled to 0
    const settledDetail = await ownerClient.rpc("get_invoice_detail", {
      p_org_id: orgUsdId,
      p_invoice_id: invoiceId,
    });
    const payments = (settledDetail.data as RpcInvoiceDetail).payments;
    expect(Number(payments.find((p) => p.id === p1.payment_id)!.balance_after_payment)).toBe(125);
    expect(Number(payments.find((p) => p.id === p2.payment_id)!.balance_after_payment)).toBe(0);

    // Reverse Payment 1 -> balance becomes 75, status returns to partially_paid
    const rev1Key = randomUUID();
    const rev1 = await ownerClient.rpc("reverse_invoice_payment", {
      p_org_id: orgUsdId,
      p_payment_id: p1.payment_id,
      p_reason: "Entered on wrong customer card",
      p_idempotency_key: rev1Key,
    });
    expect(rev1.error).toBeNull();

    // Replay same reversal key -> is_replay: true even though status is 'reversed' (D2)
    const rev1Replay = await ownerClient.rpc("reverse_invoice_payment", {
      p_org_id: orgUsdId,
      p_payment_id: p1.payment_id,
      p_reason: "Entered on wrong customer card",
      p_idempotency_key: rev1Key,
    });
    expect(rev1Replay.error).toBeNull();
    expect((rev1Replay.data as { is_replay: boolean }).is_replay).toBe(true);

    // Fresh key against already-reversed payment -> P0078
    const rev1Twice = await ownerClient.rpc("reverse_invoice_payment", {
      p_org_id: orgUsdId,
      p_payment_id: p1.payment_id,
      p_reason: "Duplicate fresh key reversal",
      p_idempotency_key: randomUUID(),
    });
    expect(rev1Twice.error?.code).toBe("P0078");

    // Reuse previously reversed reference number on a new recorded payment -> succeeds
    const pay3Reuse = await ownerClient.rpc("record_invoice_payment", {
      p_org_id: orgUsdId,
      p_invoice_id: invoiceId,
      p_payment_method: "card",
      p_amount: 75,
      p_payment_date: "2026-12-04",
      p_reference_no: ref1,
      p_notes: "Re-recorded after fixing card",
      p_idempotency_key: randomUUID(),
    });
    expect(pay3Reuse.error).toBeNull();
    const p3 = pay3Reuse.data as RpcPaymentResult;

    // Reverse Payment 2 and Payment 3 -> zero recorded payments -> cancel_invoice succeeds
    const rev2 = await ownerClient.rpc("reverse_invoice_payment", {
      p_org_id: orgUsdId,
      p_payment_id: p2.payment_id,
      p_reason: "Customer cancelled annual contract",
      p_idempotency_key: randomUUID(),
    });
    expect(rev2.error).toBeNull();
    const rev3 = await ownerClient.rpc("reverse_invoice_payment", {
      p_org_id: orgUsdId,
      p_payment_id: p3.payment_id,
      p_reason: "Customer cancelled annual contract",
      p_idempotency_key: randomUUID(),
    });
    expect(rev3.error).toBeNull();

    const cancelOk = await ownerClient.rpc("cancel_invoice", {
      p_org_id: orgUsdId,
      p_invoice_id: invoiceId,
      p_reason: "Contract cancelled before activation",
      p_idempotency_key: randomUUID(),
    });
    expect(cancelOk.error).toBeNull();

    const cancelledDetail = await ownerClient.rpc("get_invoice_detail", {
      p_org_id: orgUsdId,
      p_invoice_id: invoiceId,
    });
    const cancelledInv = (cancelledDetail.data as RpcInvoiceDetail).invoice;
    expect(cancelledInv.status).toBe("cancelled");
    expect(cancelledInv.invoice_number).toBe(invoiceNumber);
    expect(cancelledInv.cancelled_at).not.toBeNull();

    // Zero customer refunds / POS payouts generated
    const { rows: posRefunds } = await pgClient.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM public.refunds WHERE organization_id = $1;`,
      [orgUsdId]
    );
    expect(Number(posRefunds[0]!.cnt)).toBe(0);

    // Audit trail contains created, issued, payment_recorded, payment_reversed, and cancelled
    const { rows: audits } = await pgClient.query<{ event_type: string }>(
      `SELECT event_type FROM public.organization_audit_events
       WHERE organization_id = $1 AND (metadata->>'invoice_id' = $2 OR metadata->>'payment_id' = $3)
       ORDER BY created_at ASC;`,
      [orgUsdId, invoiceId, p1.payment_id]
    );
    const eventTypes = audits.map((r) => r.event_type);
    expect(eventTypes).toContain("invoice.created");
    expect(eventTypes).toContain("invoice.issued");
    expect(eventTypes).toContain("invoice_payment.recorded");
    expect(eventTypes).toContain("invoice_payment.reversed");
    expect(eventTypes).toContain("invoice.cancelled");
  });

  it("derives is_overdue accurately per organization timezone boundary and excludes draft, paid, and cancelled", async () => {
    const tokyoToday = getOrgLocalDateString("Asia/Tokyo");
    const hnlToday = getOrgLocalDateString("Pacific/Honolulu");

    const { rows: shiftedDates } = await pgClient.query<{
      tokyo_yest: string;
      hnl_yest: string;
    }>(
      `SELECT
         ((now() AT TIME ZONE 'Asia/Tokyo')::DATE - 1)::TEXT AS tokyo_yest,
         ((now() AT TIME ZONE 'Pacific/Honolulu')::DATE - 1)::TEXT AS hnl_yest;`
    );
    const { tokyo_yest, hnl_yest } = shiftedDates[0]!;

    async function createAndIssue(
      orgId: string,
      custId: string,
      issueDate: string,
      dueDate: string,
      shouldIssue = true
    ): Promise<string> {
      const dRes = await ownerClient.rpc("create_invoice", {
        p_org_id: orgId,
        p_customer_id: custId,
        p_issue_date: issueDate,
        p_due_date: dueDate,
        p_items: [
          {
            sort_order: 0,
            product_id: null,
            description: "Timezone Boundary Item",
            quantity: 1,
            unit_price: 100,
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
      expect(dRes.error).toBeNull();
      const invId = (dRes.data as RpcInvoiceResult).invoice_id;
      if (shouldIssue) {
        const iRes = await ownerClient.rpc("issue_invoice", {
          p_org_id: orgId,
          p_invoice_id: invId,
          p_idempotency_key: randomUUID(),
        });
        expect(iRes.error).toBeNull();
      }
      return invId;
    }

    const tokyoDueTodayId = await createAndIssue(orgTokyoId, customerTokyoId, tokyo_yest, tokyoToday, true);
    const tokyoPastDueId = await createAndIssue(orgTokyoId, customerTokyoId, tokyo_yest, tokyo_yest, true);
    const hnlDueTodayId = await createAndIssue(orgHonoluluId, customerHonoluluId, hnl_yest, hnlToday, true);
    const hnlPastDueId = await createAndIssue(orgHonoluluId, customerHonoluluId, hnl_yest, hnl_yest, true);
    const tokyoDraftPastDueId = await createAndIssue(orgTokyoId, customerTokyoId, tokyo_yest, tokyo_yest, false);

    // Partial payment on tokyoPastDueId remains overdue; full payment clears overdue
    const partialRes = await ownerClient.rpc("record_invoice_payment", {
      p_org_id: orgTokyoId,
      p_invoice_id: tokyoPastDueId,
      p_payment_method: "cash",
      p_amount: 40,
      p_payment_date: tokyoToday,
      p_reference_no: null,
      p_notes: null,
      p_idempotency_key: randomUUID(),
    });
    expect(partialRes.error).toBeNull();

    const [d1, d2, d3, d4, d5] = await Promise.all([
      ownerClient.rpc("get_invoice_detail", { p_org_id: orgTokyoId, p_invoice_id: tokyoDueTodayId }),
      ownerClient.rpc("get_invoice_detail", { p_org_id: orgTokyoId, p_invoice_id: tokyoPastDueId }),
      ownerClient.rpc("get_invoice_detail", { p_org_id: orgHonoluluId, p_invoice_id: hnlDueTodayId }),
      ownerClient.rpc("get_invoice_detail", { p_org_id: orgHonoluluId, p_invoice_id: hnlPastDueId }),
      ownerClient.rpc("get_invoice_detail", { p_org_id: orgTokyoId, p_invoice_id: tokyoDraftPastDueId }),
    ]);
    expect((d1.data as RpcInvoiceDetail).invoice.is_overdue).toBe(false);
    expect((d2.data as RpcInvoiceDetail).invoice.is_overdue).toBe(true);
    expect((d2.data as RpcInvoiceDetail).invoice.status).toBe("partially_paid");
    expect((d3.data as RpcInvoiceDetail).invoice.is_overdue).toBe(false);
    expect((d4.data as RpcInvoiceDetail).invoice.is_overdue).toBe(true);
    expect((d5.data as RpcInvoiceDetail).invoice.is_overdue).toBe(false);

    // Settle tokyoPastDueId -> is_overdue becomes false
    const settleRes = await ownerClient.rpc("record_invoice_payment", {
      p_org_id: orgTokyoId,
      p_invoice_id: tokyoPastDueId,
      p_payment_method: "cash",
      p_amount: 60,
      p_payment_date: tokyoToday,
      p_reference_no: null,
      p_notes: null,
      p_idempotency_key: randomUUID(),
    });
    expect(settleRes.error).toBeNull();

    const d2Paid = await ownerClient.rpc("get_invoice_detail", {
      p_org_id: orgTokyoId,
      p_invoice_id: tokyoPastDueId,
    });
    expect((d2Paid.data as RpcInvoiceDetail).invoice.status).toBe("paid");
    expect((d2Paid.data as RpcInvoiceDetail).invoice.is_overdue).toBe(false);
  });
});
