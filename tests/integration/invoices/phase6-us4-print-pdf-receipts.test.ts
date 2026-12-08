import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import pg from "pg";
import { buildInvoicePdfBuffer } from "@/lib/invoices/pdf-builder";
import { formatExactCurrency } from "@/lib/invoices/print-formatters";
import type { InvoiceDetail } from "@/types/invoices";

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

function toNum(v: unknown): number {
  return typeof v === "number" ? v : Number(v ?? 0);
}

function mapRpcToDetail(raw: Record<string, unknown>): InvoiceDetail {
  const inv = raw.invoice as Record<string, unknown>;
  const org = raw.organization as Record<string, unknown>;
  const items = (raw.items as Array<Record<string, unknown>>) || [];
  const payments = (raw.payments as Array<Record<string, unknown>>) || [];
  return {
    invoice: {
      id: String(inv.id),
      organizationId: String(inv.organization_id),
      invoiceNumber: (inv.invoice_number as string | null) ?? null,
      customerId: String(inv.customer_id),
      customerNameSnapshot: String(inv.customer_name_snapshot),
      customerEmailSnapshot: (inv.customer_email_snapshot as string | null) ?? null,
      customerPhoneSnapshot: (inv.customer_phone_snapshot as string | null) ?? null,
      issueDate: String(inv.issue_date),
      dueDate: String(inv.due_date),
      status: String(inv.status) as InvoiceDetail["invoice"]["status"],
      isOverdue: Boolean(inv.is_overdue),
      currency: String(inv.currency),
      taxName: String(inv.tax_name),
      taxRate: toNum(inv.tax_rate),
      isTaxInclusive: Boolean(inv.is_tax_inclusive),
      isTaxExempt: Boolean(inv.is_tax_exempt),
      subtotal: toNum(inv.subtotal),
      invoiceDiscountAmount: toNum(inv.invoice_discount_amount),
      taxableAmount: toNum(inv.taxable_amount),
      taxAmount: toNum(inv.tax_amount),
      totalAmount: toNum(inv.total_amount),
      paidAmount: toNum(inv.paid_amount),
      outstandingBalance: toNum(inv.outstanding_balance),
      notes: (inv.notes as string | null) ?? null,
      paymentInstructions: (inv.payment_instructions as string | null) ?? null,
      issuedAt: (inv.issued_at as string | null) ?? null,
      issuedBy: (inv.issued_by as string | null) ?? null,
      paidAt: (inv.paid_at as string | null) ?? null,
      cancelledAt: (inv.cancelled_at as string | null) ?? null,
      cancelledBy: (inv.cancelled_by as string | null) ?? null,
      cancellationReason: (inv.cancellation_reason as string | null) ?? null,
      createdBy: String(inv.created_by),
      createdAt: String(inv.created_at),
      updatedAt: String(inv.updated_at),
    },
    organization: {
      id: String(org.id),
      name: String(org.name),
      address: (org.address as string | null) ?? null,
      phone: (org.phone as string | null) ?? null,
      email: (org.email as string | null) ?? null,
      taxId: (org.tax_id as string | null) ?? null,
      currency: String(org.currency),
      timezone: String(org.timezone),
    },
    items: items.map((item) => ({
      id: String(item.id),
      sortOrder: toNum(item.sort_order),
      productId: (item.product_id as string | null) ?? null,
      skuSnapshot: (item.sku_snapshot as string | null) ?? null,
      unitOfMeasureSnapshot: (item.unit_of_measure_snapshot as string | null) ?? null,
      description: String(item.description),
      quantity: toNum(item.quantity),
      unitPrice: toNum(item.unit_price),
      lineDiscountAmount: toNum(item.line_discount_amount),
      allocatedInvoiceDisc: toNum(item.allocated_invoice_disc),
      isTaxable: Boolean(item.is_taxable),
      taxableAmount: toNum(item.taxable_amount),
      allocatedTaxAmount: toNum(item.allocated_tax_amount),
      totalPrice: toNum(item.total_price),
    })),
    payments: payments.map((payment) => ({
      id: String(payment.id),
      paymentNumber: String(payment.payment_number),
      paymentMethod: String(
        payment.payment_method
      ) as InvoiceDetail["payments"][number]["paymentMethod"],
      amount: toNum(payment.amount),
      balanceAfterPayment: toNum(payment.balance_after_payment),
      paymentDate: String(payment.payment_date),
      referenceNo: (payment.reference_no as string | null) ?? null,
      notes: (payment.notes as string | null) ?? null,
      status: String(payment.status) as InvoiceDetail["payments"][number]["status"],
      reversedAt: (payment.reversed_at as string | null) ?? null,
      reversedBy: (payment.reversed_by as string | null) ?? null,
      reversalReason: (payment.reversal_reason as string | null) ?? null,
      createdBy: String(payment.created_by),
      createdAt: String(payment.created_at),
    })),
  };
}

describe("Phase 6 (US4) Live PostgreSQL PDF Generation & Immutable Payment Receipt Integration", () => {
  const ts = Date.now();
  const password = "Password123!Phase6US4";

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
  let orgBId: string;
  let customerAId: string;
  let productAId: string;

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

    const [ownerARes, cashierARes, ownerBRes] = await Promise.all([
      adminClient.auth.admin.createUser({
        email: `p6_owner_a_${ts}@example.com`,
        password,
        email_confirm: true,
        user_metadata: { first_name: "P6", last_name: "OwnerA" },
      }),
      adminClient.auth.admin.createUser({
        email: `p6_cashier_a_${ts}@example.com`,
        password,
        email_confirm: true,
        user_metadata: { first_name: "P6", last_name: "CashierA" },
      }),
      adminClient.auth.admin.createUser({
        email: `p6_owner_b_${ts}@example.com`,
        password,
        email_confirm: true,
        user_metadata: { first_name: "P6", last_name: "OwnerB" },
      }),
    ]);

    ownerAId = ownerARes.data.user!.id;
    cashierAId = cashierARes.data.user!.id;
    ownerBId = ownerBRes.data.user!.id;
    createdUserIds.push(ownerAId, cashierAId, ownerBId);

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'P6', 'OwnerA'), ($2, 'P6', 'CashierA'), ($3, 'P6', 'OwnerB')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerAId, cashierAId, ownerBId]
    );

    const orgARow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, address, phone, email, tax_id, is_active, created_by)
       VALUES ('Phase 6 Print Supply Ltd', $1, 'USD', 'UTC', 'retail', 'US', '700 Pine Blvd, Seattle WA', '+12065550144', 'invoices@p6print.example.com', 'US-TIN-60606', true, $2) RETURNING id;`,
      [`p6-org-a-${ts}`, ownerAId]
    );
    orgAId = orgARow.rows[0]!.id;

    const orgBRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Phase 6 Tenant B', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [`p6-org-b-${ts}`, ownerBId]
    );
    orgBId = orgBRow.rows[0]!.id;
    createdOrgIds.push(orgAId, orgBId);

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'cashier', 'active'), ($4, $5, 'owner', 'active');`,
      [orgAId, ownerAId, cashierAId, orgBId, ownerBId]
    );

    await pgClient.query(
      `INSERT INTO public.organization_tax_settings (organization_id, tax_name, default_tax_rate, is_tax_inclusive, updated_by)
       VALUES ($1, 'Sales Tax', 10.0000, false, $2)
       ON CONFLICT (organization_id) DO UPDATE SET tax_name = EXCLUDED.tax_name, default_tax_rate = EXCLUDED.default_tax_rate;`,
      [orgAId, ownerAId]
    );

    const custRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, email, phone, status)
       VALUES ($1, 'Cascade Builders Inc', 'ap@cascade.example.com', '+12065550199', 'active') RETURNING id;`,
      [orgAId]
    );
    customerAId = custRow.rows[0]!.id;

    // Seed catalog product WITH confidential cost_price = 43.21 to prove zero cost leakage
    const prodRow = await pgClient.query<{ id: string }>(
      `INSERT INTO public.products (organization_id, name, sku, unit_of_measure, selling_price, status, created_by, updated_by)
       VALUES ($1, 'Commercial Valve Assembly', $2, 'piece', 100.0000, 'active', $3, $3) RETURNING id;`,
      [orgAId, `P6-VALVE-${ts}`, ownerAId]
    );
    productAId = prodRow.rows[0]!.id;

    await pgClient.query(
      `INSERT INTO public.product_costs (organization_id, product_id, cost_price)
       VALUES ($1, $2, 43.2100);`,
      [orgAId, productAId]
    );

    [ownerAClient, cashierAClient, ownerBClient] = await Promise.all([
      signInAs(`p6_owner_a_${ts}@example.com`),
      signInAs(`p6_cashier_a_${ts}@example.com`),
      signInAs(`p6_owner_b_${ts}@example.com`),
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
          `DELETE FROM public.product_costs WHERE organization_id = ANY($1::uuid[]);`,
          [createdOrgIds]
        );
        await pgClient.query(
          `DELETE FROM public.products WHERE organization_id = ANY($1::uuid[]);`,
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
        createdUserIds.map((uid) => adminClient.auth.admin.deleteUser(uid).catch(() => null))
      );
    } finally {
      await pgClient?.end();
    }
  });

  it("generates exact persisted PDF without cost leakage, preserves historical balance_after_payment across multiple payments, enforces multi-page <2s SLA, and leaves POS/inventory untouched", async () => {
    const beforeCounts = await pgClient.query<{
      sales_count: string;
      payments_count: string;
      inv_count: string;
      mov_count: string;
    }>(
      `SELECT
        (SELECT count(*) FROM public.sales WHERE organization_id = $1) AS sales_count,
        (SELECT count(*) FROM public.payments WHERE organization_id = $1) AS payments_count,
        (SELECT count(*) FROM public.inventory WHERE organization_id = $1) AS inv_count,
        (SELECT count(*) FROM public.stock_movements WHERE organization_id = $1) AS mov_count`,
      [orgAId]
    );

    // 1. Create and issue $220.00 ($200 + 10% tax) invoice referencing productAId
    const draftRes = await ownerAClient.rpc("create_invoice", {
      p_org_id: orgAId,
      p_customer_id: customerAId,
      p_issue_date: "2026-12-01",
      p_due_date: "2026-12-20",
      p_items: [
        {
          sort_order: 0,
          product_id: productAId,
          description: "Commercial Valve Assembly",
          quantity: 2,
          unit_price: 100,
          line_discount_amount: 0,
          is_taxable: true,
        },
      ],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: false,
      p_notes: "Deliver to North Dock",
      p_payment_instructions: "ACH Account 11223344",
      p_idempotency_key: "61616161-6161-4161-8161-000000000001",
    });
    expect(draftRes.error).toBeNull();
    const invoiceId = (draftRes.data as { invoice_id: string }).invoice_id;

    const issueRes = await ownerAClient.rpc("issue_invoice", {
      p_org_id: orgAId,
      p_invoice_id: invoiceId,
      p_idempotency_key: "62626262-6262-4262-8262-000000000001",
    });
    expect(issueRes.error).toBeNull();
    const invoiceNumber = (issueRes.data as { invoice_number: string }).invoice_number;

    // 2. Fetch get_invoice_detail -> build PDF and verify org/customer/math & zero 43.21 cost exposure
    const detail1Res = await ownerAClient.rpc("get_invoice_detail", {
      p_org_id: orgAId,
      p_invoice_id: invoiceId,
    });
    expect(detail1Res.error).toBeNull();
    const detail1 = mapRpcToDetail(detail1Res.data as Record<string, unknown>);

    const pdf1 = buildInvoicePdfBuffer(detail1);
    const pdf1Text = pdf1.toString("latin1");
    expect(pdf1Text.startsWith("%PDF-1.4")).toBe(true);
    expect(pdf1Text).toContain("Phase 6 Print Supply Ltd");
    expect(pdf1Text).toContain("US-TIN-60606");
    expect(pdf1Text).toContain(invoiceNumber);
    expect(pdf1Text).toContain("Cascade Builders Inc");
    expect(pdf1Text).toContain("$200.00");
    expect(pdf1Text).toContain("$20.00");
    expect(pdf1Text).toContain("$220.00");
    expect(pdf1Text).not.toContain("43.21");
    expect(pdf1Text).not.toContain("product_costs");

    // 3. Record Payment 1 ($75 -> balance_after_payment = 145) & Payment 2 ($145 -> balance_after_payment = 0)
    const pay1Res = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: invoiceId,
      p_amount: 75,
      p_payment_method: "card",
      p_payment_date: "2026-12-02",
      p_reference_no: "CARD-P6-01",
      p_notes: "Part 1",
      p_idempotency_key: "63636363-6363-4363-8363-000000000001",
    });
    expect(pay1Res.error).toBeNull();

    const pay2Res = await ownerAClient.rpc("record_invoice_payment", {
      p_org_id: orgAId,
      p_invoice_id: invoiceId,
      p_amount: 145,
      p_payment_method: "cash",
      p_payment_date: "2026-12-03",
      p_reference_no: null,
      p_notes: "Final balance",
      p_idempotency_key: "64646464-6464-4464-8464-000000000001",
    });
    expect(pay2Res.error).toBeNull();

    // 4. Verify Payment 1's persisted balanceAfterPayment STILL equals 145.00 even after full settlement
    const detail2Res = await ownerAClient.rpc("get_invoice_detail", {
      p_org_id: orgAId,
      p_invoice_id: invoiceId,
    });
    expect(detail2Res.error).toBeNull();
    const detail2 = mapRpcToDetail(detail2Res.data as Record<string, unknown>);
    expect(detail2.invoice.status).toBe("paid");
    expect(detail2.invoice.outstandingBalance).toBe(0);

    const pmt1 = detail2.payments.find((p) => p.referenceNo === "CARD-P6-01")!;
    const pmt2 = detail2.payments.find((p) => p.paymentMethod === "cash")!;
    expect(pmt1.amount).toBe(75);
    expect(pmt1.balanceAfterPayment).toBe(145);
    expect(pmt2.amount).toBe(145);
    expect(pmt2.balanceAfterPayment).toBe(0);

    const pdf2Text = buildInvoicePdfBuffer(detail2).toString("latin1");
    expect(pdf2Text).toContain(pmt1.paymentNumber);
    expect(pdf2Text).toContain("$145.00");
    expect(pdf2Text).toContain(pmt2.paymentNumber);
    expect(pdf2Text).toContain("$0.00");

    // 5. Cross-tenant Owner B & unauthorized Cashier A fail closed on get_invoice_detail
    const cashierAttempt = await cashierAClient.rpc("get_invoice_detail", {
      p_org_id: orgAId,
      p_invoice_id: invoiceId,
    });
    expect(cashierAttempt.error?.code).toBe("42501");

    const crossTenantAttempt = await ownerBClient.rpc("get_invoice_detail", {
      p_org_id: orgAId,
      p_invoice_id: invoiceId,
    });
    expect(crossTenantAttempt.error).not.toBeNull();

    // 6. Real DB 105-item draft invoice -> multi-page PDF with DRAFT watermark in < 2s
    const bulkItems = Array.from({ length: 105 }, (_, i) => ({
      sort_order: i,
      product_id: null,
      description: `Bulk Line #${i + 1} Precision Brass Fitting`,
      quantity: 1,
      unit_price: 5,
      line_discount_amount: 0,
      is_taxable: true,
    }));
    const bulkDraft = await ownerAClient.rpc("create_invoice", {
      p_org_id: orgAId,
      p_customer_id: customerAId,
      p_issue_date: "2026-12-05",
      p_due_date: "2026-12-25",
      p_items: bulkItems,
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: false,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: "65656565-6565-4565-8565-000000000001",
    });
    expect(bulkDraft.error).toBeNull();
    const bulkId = (bulkDraft.data as { invoice_id: string }).invoice_id;
    const bulkDetailRes = await ownerAClient.rpc("get_invoice_detail", {
      p_org_id: orgAId,
      p_invoice_id: bulkId,
    });
    expect(bulkDetailRes.error).toBeNull();

    const t0 = performance.now();
    const bulkPdf = buildInvoicePdfBuffer(
      mapRpcToDetail(bulkDetailRes.data as Record<string, unknown>),
      { includeDraftWatermark: true }
    );
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(2000);
    const bulkRaw = bulkPdf.toString("latin1");
    expect(bulkRaw).toContain("(DRAFT) Tj");
    expect(bulkRaw).toContain("Bulk Line #105 Precision Brass Fitting");

    // 6b. Live PostgreSQL symmetric ROUND(numeric, exp) parity check across USD/KWD/JPY
    const pgRoundRes = await pgClient.query<{
      usd1: string;
      usd2: string;
      kwd: string;
      jpy: string;
    }>(
      `SELECT
        ROUND(1.0050::numeric, 2)::text AS usd1,
        ROUND(2.6750::numeric, 2)::text AS usd2,
        ROUND(1.2345::numeric, 3)::text AS kwd,
        ROUND(1234.5000::numeric, 0)::text AS jpy;`
    );
    expect(pgRoundRes.rows[0]).toEqual({
      usd1: "1.01",
      usd2: "2.68",
      kwd: "1.235",
      jpy: "1235",
    });
    expect(formatExactCurrency("1.0050", "USD")).toBe(`$${pgRoundRes.rows[0]!.usd1}`);
    expect(formatExactCurrency("2.6750", "USD")).toBe(`$${pgRoundRes.rows[0]!.usd2}`);
    expect(formatExactCurrency("1.2345", "KWD")).toBe(`KWD ${pgRoundRes.rows[0]!.kwd}`);
    expect(formatExactCurrency("1234.5000", "JPY")).toBe("¥1,235");

    // 7. Zero POS / inventory side effects
    const afterCounts = await pgClient.query<{
      sales_count: string;
      payments_count: string;
      inv_count: string;
      mov_count: string;
    }>(
      `SELECT
        (SELECT count(*) FROM public.sales WHERE organization_id = $1) AS sales_count,
        (SELECT count(*) FROM public.payments WHERE organization_id = $1) AS payments_count,
        (SELECT count(*) FROM public.inventory WHERE organization_id = $1) AS inv_count,
        (SELECT count(*) FROM public.stock_movements WHERE organization_id = $1) AS mov_count`,
      [orgAId]
    );
    expect(afterCounts.rows[0]).toEqual(beforeCounts.rows[0]);
  });
});
