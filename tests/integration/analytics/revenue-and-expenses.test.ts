import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import type { Database } from "@/types/database";
import type { ExpenseAnalyticsReport, RevenueReceivablesReport } from "@/types/analytics";

interface Feature006SummaryShape {
  period_invoices: { issued_total: string; collected_payments_total: string };
  current_receivables: { open_balance_total: string; overdue_balance_total: string };
  period_expenses: { active_total: string; paid_total: string; unpaid_total: string };
}

describe("T032 (US3): Revenue, Receivables & Expense Analytics Integration + Feature 006 Parity Tests", () => {
  let env!: LocalTestEnvironment;
  let adminClient!: SupabaseClient<Database>;
  let pgClient!: pg.Client;

  const ts = Date.now();
  const password = "Password123!F007RevExp";
  const ownerEmail = `f007_rev_owner_${ts}@example.com`;
  const managerEmail = `f007_rev_mgr_${ts}@example.com`;

  let ownerId = "";
  let managerId = "";
  let ownerClient!: SupabaseClient<Database>;
  let managerClient!: SupabaseClient<Database>;
  let orgId = "";
  let orgToday = "";
  let periodFrom = "";
  let periodTo = "";

  async function signIn(email: string): Promise<SupabaseClient<Database>> {
    const c = createClient<Database>(env.supabaseUrl, env.anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data, error } = await c.auth.signInWithPassword({ email, password });
    if (error || !data.session) throw new Error(error?.message ?? "Sign-in failed");
    return c;
  }

  beforeAll(async () => {
    env = resolveLocalTestEnvironment();
    adminClient = createClient<Database>(env.supabaseUrl, env.serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    pgClient = new pg.Client({ connectionString: env.dbUrl });
    await pgClient.connect();

    const [oRes, mRes] = await Promise.all([
      adminClient.auth.admin.createUser({ email: ownerEmail, password, email_confirm: true }),
      adminClient.auth.admin.createUser({ email: managerEmail, password, email_confirm: true }),
    ]);
    ownerId = oRes.data.user!.id;
    managerId = mRes.data.user!.id;

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'Rev', 'Owner'), ($2, 'Rev', 'Manager') ON CONFLICT (id) DO NOTHING;`,
      [ownerId, managerId]
    );

    const orgRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Rev & Exp Store', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [`f007-revexp-${ts}`, ownerId]
    );
    orgId = orgRes.rows[0]!.id;

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'manager', 'active');`,
      [orgId, ownerId, managerId]
    );

    [ownerClient, managerClient] = await Promise.all([
      signIn(ownerEmail),
      signIn(managerEmail),
    ]);

    orgToday = getOrgLocalDateString("UTC");
    periodFrom = shiftCalendarDate(orgToday, -120);
    periodTo = orgToday;

    const custId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.customers (id, organization_id, name, status) VALUES ($1, $2, 'Acme Client', 'active');`,
      [custId, orgId]
    );

    // 1. Ex-tax POS sale: subtotal $100, tax $10, total $110 -> POS Net Revenue Ex-Tax = $100, POS Net Collections = $110
    const prodId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.products (id, organization_id, name, sku, selling_price, unit_of_measure, status, created_by, updated_by)
       VALUES ($1, $2, 'Service Pack', 'SRV-1', 110.0000, 'pack', 'active', $3, $3);`,
      [prodId, orgId, ownerId]
    );
    const invId = (
      await pgClient.query<{ id: string }>(
        `UPDATE public.inventory SET quantity = 10.0000 WHERE organization_id = $1 AND product_id = $2 RETURNING id;`,
        [orgId, prodId]
      )
    ).rows[0]!.id;
    const mvId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.stock_movements (id, organization_id, product_id, inventory_id, movement_type, quantity_before, quantity_delta, quantity_after, reason, created_by, created_at)
       VALUES ($1, $2, $3, $4, 'sale', 11.0000, -1.0000, 10.0000, 'POS sale', $5, $6::timestamptz);`,
      [mvId, orgId, prodId, invId, ownerId, `${orgToday}T10:00:00Z`]
    );

    const saleId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sales (id, organization_id, sale_number, customer_id, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash, created_at)
       VALUES ($1, $2, 'REV-S1', $3, $4, 100.0000, 10.0000, 110.0000, 'USD', 'completed', 'paid', gen_random_uuid(), 'rs1', $5::timestamptz);`,
      [saleId, orgId, custId, ownerId, `${orgToday}T10:00:00Z`]
    );
    await pgClient.query(
      `INSERT INTO public.sale_items (organization_id, sale_id, product_id, quantity, unit_price, unit_cost, taxable_amount, allocated_tax_amount, total_price, movement_id)
       VALUES ($1, $2, $3, 1.0000, 100.0000, 40.0000, 100.0000, 10.0000, 110.0000, $4);`,
      [orgId, saleId, prodId, mvId]
    );
    await pgClient.query(
      `INSERT INTO public.payments (organization_id, sale_id, payment_method, amount, created_at)
       VALUES ($1, $2, 'card', 110.0000, $3::timestamptz);`,
      [orgId, saleId, `${orgToday}T10:00:00Z`]
    );

    // 2. Overdue Invoices spanning all 4 aging buckets (15d, 45d, 75d, 100d overdue) + partial payment + reversed payment + draft (excluded)
    const inv15Id = randomUUID();
    const inv45Id = randomUUID();
    const inv75Id = randomUUID();
    const inv100Id = randomUUID();
    const invDraftId = randomUUID();
    const d15 = shiftCalendarDate(orgToday, -15);
    const d45 = shiftCalendarDate(orgToday, -45);
    const d75 = shiftCalendarDate(orgToday, -75);
    const d100 = shiftCalendarDate(orgToday, -100);

    await pgClient.query(
      `INSERT INTO public.invoices (id, organization_id, invoice_number, customer_id, customer_name_snapshot, issue_date, due_date, status, currency, subtotal, taxable_amount, tax_amount, total_amount, paid_amount, outstanding_balance, issued_at, issued_by, draft_idempotency_key, draft_idempotency_hash, created_by)
       VALUES
         ($1, $6, 'INV-15', $7, 'Acme Client', $9::date, $9::date, 'partially_paid', 'USD', 200.0000, 200.0000, 20.0000, 220.0000, 70.0000, 150.0000, ($9::date)::timestamptz, $8, gen_random_uuid(), 'di15', $8),
         ($2, $6, 'INV-45', $7, 'Acme Client', $10::date, $10::date, 'issued', 'USD', 100.0000, 100.0000, 0.0000, 100.0000, 0.0000, 100.0000, ($10::date)::timestamptz, $8, gen_random_uuid(), 'di45', $8),
         ($3, $6, 'INV-75', $7, 'Acme Client', $11::date, $11::date, 'issued', 'USD', 100.0000, 100.0000, 0.0000, 100.0000, 0.0000, 100.0000, ($11::date)::timestamptz, $8, gen_random_uuid(), 'di75', $8),
         ($4, $6, 'INV-100', $7, 'Acme Client', $12::date, $12::date, 'issued', 'USD', 100.0000, 100.0000, 0.0000, 100.0000, 0.0000, 100.0000, ($12::date)::timestamptz, $8, gen_random_uuid(), 'di100', $8),
         ($5, $6, NULL, $7, 'Acme Client', $13::date, $13::date, 'draft', 'USD', 999.0000, 999.0000, 0.0000, 999.0000, 0.0000, 999.0000, NULL, NULL, gen_random_uuid(), 'didraft', $8);`,
      [inv15Id, inv45Id, inv75Id, inv100Id, invDraftId, orgId, custId, ownerId, d15, d45, d75, d100, orgToday]
    );

    // Invoice payments: $70 recorded bank_transfer + $50 reversed cash (must be excluded from FM-11!)
    await pgClient.query(
      `INSERT INTO public.invoice_payments (organization_id, invoice_id, payment_number, payment_method, amount, balance_after_payment, payment_date, reference_no, status, reversed_at, reversed_by, reversal_reason, idempotency_key, idempotency_hash, created_by)
       VALUES
         ($1, $2, 'IP-REC-1', 'bank_transfer', 70.0000, 150.0000, $4, 'WT-1001', 'recorded', NULL, NULL, NULL, gen_random_uuid(), 'ipr1', $3),
         ($1, $2, 'IP-REV-1', 'cash', 50.0000, 220.0000, $4, NULL, 'reversed', now(), $3, 'Mistaken entry', gen_random_uuid(), 'ipr2', $3);`,
      [orgId, inv15Id, ownerId, orgToday]
    );

    // 3. Expenses: 1 archived category; 1 corrected original ($80) + 1 replacement active ($90 paid); 1 active unpaid ($40 net + $10 tax = $50); 1 voided ($30)
    const archExpCatId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.expense_categories (id, organization_id, name, status, created_by)
       VALUES ($1, $2, 'Old Software', 'archived', $3);`,
      [archExpCatId, orgId, ownerId]
    );
    const expOrigId = randomUUID();
    const expReplId = randomUUID();
    const expUnpaidId = randomUUID();
    const expVoidId = randomUUID();

    await pgClient.query(
      `INSERT INTO public.expenses (id, organization_id, expense_number, category_id, title, net_amount, tax_amount, total_amount, currency, expense_date, lifecycle_status, payment_status, payment_date, payment_method, paid_at, paid_by, voided_at, voided_by, void_reason, correction_reason, idempotency_key, idempotency_hash, created_by)
       VALUES
         ($1, $5, 'EXP-ORIG', $6, 'Corrected Old', 80.0000, 0.0000, 80.0000, 'USD', $8, 'corrected', 'paid', $8, 'cash', now(), $7, NULL, NULL, NULL, 'Fix amount', gen_random_uuid(), 'eo1', $7),
         ($2, $5, 'EXP-REPL', $6, 'Replacement Active', 90.0000, 0.0000, 90.0000, 'USD', $8, 'active', 'paid', $8, 'cash', now(), $7, NULL, NULL, NULL, NULL, gen_random_uuid(), 'er1', $7),
         ($3, $5, 'EXP-UNP', $6, 'Cloud Hosting', 40.0000, 10.0000, 50.0000, 'USD', $8, 'active', 'unpaid', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, gen_random_uuid(), 'eu1', $7),
         ($4, $5, 'EXP-VOID', $6, 'Voided Lunch', 30.0000, 0.0000, 30.0000, 'USD', $8, 'voided', 'unpaid', NULL, NULL, NULL, NULL, now(), $7, 'Duplicate', NULL, gen_random_uuid(), 'ev1', $7);`,
      [expOrigId, expReplId, expUnpaidId, expVoidId, orgId, archExpCatId, ownerId, orgToday]
    );
    await pgClient.query(
      `UPDATE public.expenses SET corrected_by_expense_id = $2 WHERE id = $1;`,
      [expOrigId, expReplId]
    );
    await pgClient.query(
      `UPDATE public.expenses SET supersedes_expense_id = $1 WHERE id = $2;`,
      [expOrigId, expReplId]
    );
  });

  afterAll(async () => {
    try {
      if (orgId) {
        await pgClient.query(`DELETE FROM public.payments WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.sale_items WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.sales WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.stock_movements WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(
          `UPDATE public.expenses SET supersedes_expense_id = NULL, corrected_by_expense_id = NULL WHERE organization_id = $1;`,
          [orgId]
        );
        await cleanupIsolatedPhase9Data({
          pgClient,
          adminClient,
          orgIds: [orgId],
          nonOwnerUserIds: [managerId],
        });
      }
    } finally {
      await pgClient?.end().catch(() => null);
    }
  });

  it("enforces exact 1:1 parity with Feature 006 get_invoices_expenses_summary, overdue aging & reversed payment exclusion", async () => {
    const [revRes, expRes, f006Res] = await Promise.all([
      ownerClient.rpc("get_revenue_receivables_report", {
        p_org_id: orgId,
        p_from_date: periodFrom,
        p_to_date: periodTo,
        p_granularity: "monthly",
      }),
      ownerClient.rpc("get_expense_analytics_report", {
        p_org_id: orgId,
        p_from_date: periodFrom,
        p_to_date: periodTo,
        p_granularity: "monthly",
      }),
      ownerClient.rpc("get_invoices_expenses_summary", {
        p_org_id: orgId,
        p_from_date: periodFrom,
        p_to_date: periodTo,
      }),
    ]);

    expect(revRes.error).toBeNull();
    expect(expRes.error).toBeNull();
    expect(f006Res.error).toBeNull();

    const rev = revRes.data as unknown as RevenueReceivablesReport;
    const exp = expRes.data as unknown as ExpenseAnalyticsReport;
    const f006 = f006Res.data as unknown as Feature006SummaryShape;

    // C1 Revenue & Cash separation:
    // POS Ex-Tax = $100, Invoiced Ex-Tax = $200+$100+$100+$100 = $500 -> Combined Ex-Tax = $600 (Invoiced Gross = $520)
    // POS Net Collections = $110, Invoice Payments Collected = $70 (reversed $50 excluded!) -> Total Cash = $180
    // Unpaid receivables = $150+$100+$100+$100 = $450 (all overdue across 1-30, 31-60, 61-90, 90+!)
    expect(rev.summary.posNetRevenueExTax).toBe("100.0000");
    expect(rev.summary.invoicedRevenueExTax).toBe("500.0000");
    expect(rev.summary.combinedRevenueExTax).toBe("600.0000");
    expect(rev.summary.invoicedGrossTotal).toBe("520.0000");
    expect(rev.summary.posNetCollections).toBe("110.0000");
    expect(rev.summary.invoicePaymentsCollected).toBe("70.0000");
    expect(rev.summary.totalCashCollected).toBe("180.0000");
    expect(rev.summary.openBalanceTotal).toBe("450.0000");
    expect(rev.summary.overdueBalanceTotal).toBe("450.0000");

    // Verify invoicePaymentMethods FM-11 excludes reversed $50 cash
    expect(rev.invoicePaymentMethods).toHaveLength(1);
    expect(rev.invoicePaymentMethods[0]?.method).toBe("bank_transfer");
    expect(rev.invoicePaymentMethods[0]?.amount).toBe("70.0000");

    // Verify 4 overdue aging buckets populated cleanly
    const byBucket = Object.fromEntries(rev.overdueAgingBuckets.map((b) => [b.bucket, b]));
    expect(byBucket["1_30"]?.outstandingBalance).toBe("150.0000");
    expect(byBucket["31_60"]?.outstandingBalance).toBe("100.0000");
    expect(byBucket["61_90"]?.outstandingBalance).toBe("100.0000");
    expect(byBucket["90_plus"]?.outstandingBalance).toBe("100.0000");

    // Verify Feature 006 parity (to the 4th decimal place!)
    expect(Number(rev.summary.invoicedGrossTotal)).toBe(Number(f006.period_invoices.issued_total));
    expect(Number(rev.summary.invoicePaymentsCollected)).toBe(Number(f006.period_invoices.collected_payments_total));
    expect(Number(rev.summary.openBalanceTotal)).toBe(Number(f006.current_receivables.open_balance_total));
    expect(Number(rev.summary.overdueBalanceTotal)).toBe(Number(f006.current_receivables.overdue_balance_total));

    // Expense deduplication: Active only = $90 (paid) + $50 ($40 net + $10 tax unpaid) = $140 total ($130 net + $10 tax)
    expect(exp.summary.activeCount).toBe(2);
    expect(exp.summary.activeTotal.current).toBe("140.0000");
    expect(exp.summary.netTotal).toBe("130.0000");
    expect(exp.summary.taxTotal).toBe("10.0000");
    expect(exp.summary.paidTotal.current).toBe("90.0000");
    expect(exp.summary.unpaidTotal.current).toBe("50.0000");
    expect(exp.categoryBreakdown[0]?.categoryStatus).toBe("archived");
    expect(Number(exp.summary.activeTotal.current)).toBe(Number(f006.period_expenses.active_total));
    expect(Number(exp.summary.paidTotal.current)).toBe(Number(f006.period_expenses.paid_total));
    expect(Number(exp.summary.unpaidTotal.current)).toBe(Number(f006.period_expenses.unpaid_total));
  });

  it("denies Manager access (42501) to Revenue & Expense reports even when holding invoice_payments:read", async () => {
    const [revDeny, expDeny] = await Promise.all([
      managerClient.rpc("get_revenue_receivables_report", {
        p_org_id: orgId,
        p_from_date: periodFrom,
        p_to_date: periodTo,
      }),
      managerClient.rpc("get_expense_analytics_report", {
        p_org_id: orgId,
        p_from_date: periodFrom,
        p_to_date: periodTo,
      }),
    ]);

    expect(revDeny.error?.code).toBe("42501");
    expect(expDeny.error?.code).toBe("42501");
  });
});
