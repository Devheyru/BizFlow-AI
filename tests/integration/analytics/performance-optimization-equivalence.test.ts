import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import pg from "pg";
import { randomUUID } from "crypto";
import { getOrgLocalDateString } from "@/lib/invoices/financial-calc";
import { shiftCalendarDate } from "@/lib/expenses/summary-helpers";
import { resolveTenantContext } from "@/lib/auth/context";
import {
  fetchDashboardOverview,
  fetchDashboardOverviewMonolithic,
} from "@/lib/analytics/queries";
import {
  cleanupIsolatedPhase9Data,
  resolveLocalTestEnvironment,
  type LocalTestEnvironment,
} from "../../helpers/local-test-env";
import type { Database } from "@/types/database";

vi.mock("server-only", () => ({}));

interface RawMoneyComparison {
  current: string;
  previous: string;
  delta: string;
  pctChange: number | null;
}

interface RawCountComparison {
  current: number;
  previous: number;
  delta: number;
  pctChange: number | null;
}

interface RawDashboardPayload {
  financialSummary: {
    posNetRevenueExTax: RawMoneyComparison;
    invoicedRevenueExTax: RawMoneyComparison;
    combinedRevenueExTax: RawMoneyComparison;
    totalCashCollected: RawMoneyComparison;
    activeExpenses: {
      total: RawMoneyComparison;
      paid: string;
      unpaid: string;
    };
    receivablesSnapshot: {
      openInvoiceCount: number;
      openBalanceTotal: string;
      overdueInvoiceCount: number;
      overdueBalanceTotal: string;
    };
  } | null;
  salesSummary: {
    posGrossSales: RawMoneyComparison;
    posReturns: RawMoneyComparison;
    posNetSales: RawMoneyComparison;
    transactionCount: RawCountComparison;
    voidedCount: RawCountComparison;
    voidedAmount: RawMoneyComparison;
  } | null;
  profitabilitySummary: {
    costedPosNetRevenueExTax: RawMoneyComparison;
    posCogs: RawMoneyComparison;
    posGrossProfit: RawMoneyComparison;
    uncostedSalesCount: number;
    uncostedReturnsCount: number;
    uncostedRevenue: string;
  } | null;
  inventorySnapshot: {
    totalTrackedProducts: number;
    inStockCount: number;
    lowStockCount: number;
    outOfStockCount: number;
    valuation: {
      totalValuation: string;
      valuedProductsCount: number;
      unvaluedProductsCount: number;
    } | null;
  } | null;
  customersSnapshot: {
    totalActiveCustomers: number;
    newCustomersInPeriod: number;
  } | null;
}

interface RawSalesReportPayload {
  summary: {
    posGrossSales: string;
    posReturns: string;
    posNetSales: string;
    posNetRevenueExTax: string;
    transactionCount: number;
    voidedCount: number;
    voidedAmount: string;
    posNetCollections: string;
    pendingRefundObligations: string;
  };
  tenderMix: Array<{ method: string; paymentCount: number; amount: string }> | null;
  topProducts: Array<{
    productId: string;
    name: string;
    grossSales: string;
    netSales: string;
    netRevenueExTax: string;
  }>;
  categoryBreakdown: Array<{
    categoryId: string;
    categoryName: string;
    grossSales: string;
    returnsAmount: string;
    netSales: string;
    netRevenueExTax: string;
  }>;
  rows: Array<{ id: string; rowType: string; documentNumber: string; amount: string }>;
  totalCount: number;
}

interface RawRevenueReportPayload {
  summary: {
    posNetRevenueExTax: string;
    invoicedRevenueExTax: string;
    combinedRevenueExTax: string;
    issuedInvoiceCount: number;
    paidInvoiceCount: number;
    partiallyPaidInvoiceCount: number;
    openInvoiceCount: number;
    openBalanceTotal: string;
    overdueInvoiceCount: number;
    overdueBalanceTotal: string;
    totalCashCollected: string;
  };
  overdueAgingBuckets: Array<{ bucket: string; invoiceCount: number; outstandingBalance: string }>;
  invoicePaymentMethods: Array<{ method: string; paymentCount: number; amount: string }>;
  totalCount: number;
}

interface RawProfitabilityReportPayload {
  summary: {
    costedPosNetRevenueExTax: string;
    posCogs: string;
    posGrossProfit: string;
    posGrossMarginPct: number | null;
    uncostedSalesCount: number;
    uncostedReturnsCount: number;
    uncostedRevenue: string;
  };
  separateOperatingExpensesTotal: string | null;
  rows: Array<{
    productId: string;
    costedRevenueExTax: string;
    posCogs: string;
    grossProfit: string;
  }>;
  totalCount: number;
}

interface RawInventoryReportPayload {
  snapshot: {
    totalTrackedProducts: number;
    inStockCount: number;
    lowStockCount: number;
    outOfStockCount: number;
    valuation: {
      totalValuation: string;
      valuedProductsCount: number;
      unvaluedProductsCount: number;
    } | null;
  };
  valuationRows: Array<{ productId: string; productStatus: string; stockStatus: string }>;
  totalCount: number;
}

interface RawCustomerReportPayload {
  summary: {
    totalActiveCustomers: number;
    newCustomers: number;
    activeBuyingCustomers: number;
    customerTransactionCount: number;
    walkInSummary: {
      transactionCount: number;
      grossSales: string;
      returnsAmount: string;
      netPosSpend: string;
    };
  };
  rows: Array<{
    customerId: string;
    orderCount: number;
    grossSpend: string;
    returnsAmount: string;
    netPosSpend: string;
    invoicedBilledTotal: string | null;
  }>;
  totalCount: number;
}

interface RawExpenseReportPayload {
  summary: {
    activeCount: number;
    paidCount: number;
    unpaidCount: number;
    netTotal: string;
    taxTotal: string;
    activeTotal: RawMoneyComparison;
    paidTotal: RawMoneyComparison;
    unpaidTotal: RawMoneyComparison;
  };
  categoryBreakdown: Array<{
    categoryId: string;
    categoryName: string;
    expenseCount: number;
    totalAmount: string;
    paidAmount: string;
    unpaidAmount: string;
  }>;
  totalCount: number;
}

describe("Feature 007 Optimization Semantics & Edge-Case Equivalence (Migration 20261220000039)", () => {
  let env!: LocalTestEnvironment;
  let adminClient!: SupabaseClient<Database>;
  let pgClient!: pg.Client;

  const ts = Date.now();
  const password = "Password123!F007OptEq";
  const ownerEmail = `f007_opteq_owner_${ts}@example.com`;
  let ownerId = "";
  let ownerClient!: SupabaseClient<Database>;
  let orgId = "";

  const catBevId = randomUUID();
  const prodCostedId = randomUUID();
  const prodUncostedId = randomUUID();
  const prodArchivedId = randomUUID();
  const custAliceId = randomUUID();
  const expCatOpsId = randomUUID();

  const timezone = "America/New_York";
  let orgToday = "";

  async function cleanTestOrgData(targetOrgId: string) {
    await pgClient.query(`UPDATE public.refunds SET parent_refund_id = NULL WHERE organization_id = $1;`, [targetOrgId]);
    await pgClient.query(`DELETE FROM public.refunds WHERE organization_id = $1;`, [targetOrgId]);
    await pgClient.query(`DELETE FROM public.sale_return_items WHERE organization_id = $1;`, [targetOrgId]);
    await pgClient.query(`DELETE FROM public.sale_returns WHERE organization_id = $1;`, [targetOrgId]);
    await pgClient.query(`DELETE FROM public.payments WHERE organization_id = $1;`, [targetOrgId]);
    await pgClient.query(`DELETE FROM public.sale_items WHERE organization_id = $1;`, [targetOrgId]);
    await pgClient.query(`DELETE FROM public.sales WHERE organization_id = $1;`, [targetOrgId]);
    await pgClient.query(`DELETE FROM public.stock_movement_costs WHERE organization_id = $1;`, [targetOrgId]);
    await pgClient.query(`DELETE FROM public.stock_movements WHERE organization_id = $1;`, [targetOrgId]);
    await pgClient.query(`DELETE FROM public.zero_delta_stocktakes WHERE organization_id = $1;`, [targetOrgId]);
    await cleanupIsolatedPhase9Data({
      pgClient,
      adminClient,
      orgIds: [targetOrgId],
      nonOwnerUserIds: [],
    });
  }

  beforeAll(async () => {
    env = resolveLocalTestEnvironment();
    adminClient = createClient<Database>(env.supabaseUrl, env.serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    pgClient = new pg.Client({ connectionString: env.dbUrl });
    await pgClient.connect();

    const ownerRes = await adminClient.auth.admin.createUser({
      email: ownerEmail,
      password,
      email_confirm: true,
    });
    if (ownerRes.error || !ownerRes.data.user) {
      throw new Error(`Create owner failed: ${ownerRes.error?.message}`);
    }
    ownerId = ownerRes.data.user.id;

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name) VALUES ($1, 'OptEq', 'Owner') ON CONFLICT (id) DO NOTHING;`,
      [ownerId]
    );

    const orgRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Equivalence Opt Store', $1, 'USD', $2, 'retail', 'US', true, $3) RETURNING id;`,
      [`f007-opteq-${ts}`, timezone, ownerId]
    );
    orgId = orgRes.rows[0]!.id;

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES ($1, $2, 'owner', 'active');`,
      [orgId, ownerId]
    );

    ownerClient = createClient<Database>(env.supabaseUrl, env.anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const signIn = await ownerClient.auth.signInWithPassword({ email: ownerEmail, password });
    if (signIn.error || !signIn.data.session) throw new Error(signIn.error?.message ?? "Sign in failed");

    orgToday = getOrgLocalDateString(timezone);

    // Categories & Products (1 costed categorized, 1 uncosted uncategorized, 1 archived ignored from snapshot)
    await pgClient.query(
      `INSERT INTO public.product_categories (id, organization_id, name, status, created_by, updated_by)
       VALUES ($1, $2, 'Beverages', 'active', $3, $3);`,
      [catBevId, orgId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.products (id, organization_id, category_id, name, sku, selling_price, unit_of_measure, status, archived_at, archived_by, created_by, updated_by)
       VALUES
         ($1, $4, $5, 'Costed Latte', 'LAT-1', 22.0000, 'piece', 'active', NULL, NULL, $6, $6),
         ($2, $4, NULL, 'Uncosted Cookie', 'CKY-1', 11.0000, 'piece', 'active', NULL, NULL, $6, $6),
         ($3, $4, $5, 'Old Seasonal', 'OLD-1', 15.0000, 'piece', 'archived', now(), $6, $6, $6);`,
      [prodCostedId, prodUncostedId, prodArchivedId, orgId, catBevId, ownerId]
    );
    const invCostedId = (
      await pgClient.query<{ id: string }>(
        `UPDATE public.inventory SET quantity = 4.0000, reorder_point = 5.0000 WHERE organization_id = $1 AND product_id = $2 RETURNING id;`,
        [orgId, prodCostedId]
      )
    ).rows[0]!.id;
    const invUncostedId = (
      await pgClient.query<{ id: string }>(
        `UPDATE public.inventory SET quantity = 20.0000, reorder_point = 5.0000 WHERE organization_id = $1 AND product_id = $2 RETURNING id;`,
        [orgId, prodUncostedId]
      )
    ).rows[0]!.id;
    await pgClient.query(
      `UPDATE public.inventory SET quantity = 9.0000 WHERE organization_id = $1 AND product_id = $2;`,
      [orgId, prodArchivedId]
    );
    await pgClient.query(
      `INSERT INTO public.product_costs (organization_id, product_id, cost_price) VALUES ($1, $2, 7.0000);`,
      [orgId, prodCostedId]
    );

    // Movements for POS lines
    const mv1 = randomUUID();
    const mv2 = randomUUID();
    const mv3 = randomUUID();
    const mv4 = randomUUID();
    await pgClient.query(
      `INSERT INTO public.stock_movements (id, organization_id, product_id, inventory_id, movement_type, quantity_before, quantity_delta, quantity_after, reason, created_by, created_at)
       VALUES
         ($1, $5, $6, $8, 'sale', 10.0000, -3.0000, 7.0000, 'S1 costed line', $10, '2026-03-10T15:00:00Z'),
         ($2, $5, $7, $9, 'sale', 25.0000, -2.0000, 23.0000, 'S1 uncosted line', $10, '2026-03-10T15:00:00Z'),
         ($3, $5, $6, $8, 'sale', 7.0000, -1.0000, 6.0000, 'S2 walkin', $10, '2026-03-11T15:00:00Z'),
         ($4, $5, $7, $9, 'sale', 27.0000, -2.0000, 25.0000, 'S_PRIOR uncosted', $10, '2026-02-15T15:00:00Z');`,
      [mv1, mv2, mv3, mv4, orgId, prodCostedId, prodUncostedId, invCostedId, invUncostedId, ownerId]
    );

    await pgClient.query(
      `INSERT INTO public.customers (id, organization_id, name, email, status, created_at)
       VALUES ($1, $2, 'Alice Equivalence', 'alice.eq@example.com', 'active', '2026-03-01T15:00:00Z');`,
      [custAliceId, orgId]
    );

    // 1. Multi-item sale S1 (2026-03-10):
    //    - 3 * Costed Latte ($20 ex-tax + $2 tax = $22 => $60 ex-tax, $6 tax, $66 total; unit_cost = $7 => $21 COGS)
    //    - 2 * Uncosted Cookie ($10 ex-tax + $1 tax = $11 => $20 ex-tax, $2 tax, $22 total; unit_cost = NULL!)
    //    Sale total: subtotal $80, tax $8, total $88 (paid card $88). Must count as 1 transaction, not 2!
    const saleMultiId = randomUUID();
    const siMultiCostedId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sales (id, organization_id, sale_number, customer_id, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash, created_at)
       VALUES ($1, $2, 'EQ-MULTI-1', $3, $4, 80.0000, 8.0000, 88.0000, 'USD', 'partially_returned', 'partially_refunded', gen_random_uuid(), 'eqm1', '2026-03-10T15:00:00Z');`,
      [saleMultiId, orgId, custAliceId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.sale_items (id, organization_id, sale_id, product_id, quantity, unit_price, unit_cost, taxable_amount, allocated_tax_amount, total_price, movement_id)
       VALUES
         ($1, $2, $3, $4, 3.0000, 20.0000, 7.0000, 60.0000, 6.0000, 66.0000, $6),
         (gen_random_uuid(), $2, $3, $5, 2.0000, 10.0000, NULL, 20.0000, 2.0000, 22.0000, $7);`,
      [siMultiCostedId, orgId, saleMultiId, prodCostedId, prodUncostedId, mv1, mv2]
    );
    await pgClient.query(
      `INSERT INTO public.payments (organization_id, sale_id, payment_method, amount, created_at)
       VALUES ($1, $2, 'card', 88.0000, '2026-03-10T15:00:00Z');`,
      [orgId, saleMultiId]
    );

    // Two returns on costed item in S1:
    //  - Ret A (2026-03-12): qty 1 restocked -> deducts $20 ex-tax ($22 gross) & deducts $7 COGS
    //  - Ret B (2026-03-13): qty 1 damaged (restock = false) -> deducts $20 ex-tax ($22 gross), keeps $7 COGS!
    const retRestockId = randomUUID();
    const retDamagedId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sale_returns (id, organization_id, sale_id, return_number, reason, total_refund_amount, idempotency_key, idempotency_hash, created_by, created_at)
       VALUES
         ($1, $3, $4, 'EQ-RET-1', 'Restock', 22.0000, gen_random_uuid(), 'eqr1', $5, '2026-03-12T15:00:00Z'),
         ($2, $3, $4, 'EQ-RET-2', 'Damaged', 22.0000, gen_random_uuid(), 'eqr2', $5, '2026-03-13T15:00:00Z');`,
      [retRestockId, retDamagedId, orgId, saleMultiId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.sale_return_items (organization_id, return_id, sale_id, sale_item_id, product_id, quantity, refund_amount, restock_to_inventory, created_at)
       VALUES
         ($1, $2, $4, $5, $6, 1.0000, 22.0000, true, '2026-03-12T15:00:00Z'),
         ($1, $3, $4, $5, $6, 1.0000, 22.0000, false, '2026-03-13T15:00:00Z');`,
      [orgId, retRestockId, retDamagedId, saleMultiId, siMultiCostedId, prodCostedId]
    );

    // 2. Walk-in cash sale S2 (2026-03-11): 1 * Costed Latte ($20 ex-tax, $2 tax, $22 gross, $7 COGS)
    const saleWalkInId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sales (id, organization_id, sale_number, customer_id, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash, created_at)
       VALUES ($1, $2, 'EQ-WALK-2', NULL, $3, 20.0000, 2.0000, 22.0000, 'USD', 'completed', 'paid', gen_random_uuid(), 'eqw2', '2026-03-11T15:00:00Z');`,
      [saleWalkInId, orgId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.sale_items (organization_id, sale_id, product_id, quantity, unit_price, unit_cost, taxable_amount, allocated_tax_amount, total_price, movement_id)
       VALUES ($1, $2, $3, 1.0000, 20.0000, 7.0000, 20.0000, 2.0000, 22.0000, $4);`,
      [orgId, saleWalkInId, prodCostedId, mv3]
    );
    await pgClient.query(
      `INSERT INTO public.payments (organization_id, sale_id, payment_method, amount, created_at)
       VALUES ($1, $2, 'cash', 22.0000, '2026-03-11T15:00:00Z');`,
      [orgId, saleWalkInId]
    );

    // 3. Voided multi-item sale S_VOID (2026-03-14): $44 cash payment + $44 completed refund
    const saleVoidId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sales (id, organization_id, sale_number, customer_id, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash, created_at, voided_at, voided_by, void_reason)
       VALUES ($1, $2, 'EQ-VOID-3', NULL, $3, 40.0000, 4.0000, 44.0000, 'USD', 'voided', 'refunded', gen_random_uuid(), 'eqv3', '2026-03-14T15:00:00Z', '2026-03-14T15:05:00Z', $3, 'Mistaken multi-item sale');`,
      [saleVoidId, orgId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.payments (organization_id, sale_id, payment_method, amount, created_at)
       VALUES ($1, $2, 'cash', 44.0000, '2026-03-14T15:00:00Z');`,
      [orgId, saleVoidId]
    );
    const voidRefId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.refunds (id, organization_id, sale_id, obligation_refund_id, refund_method, amount, status, reason, processed_by, created_at, updated_at)
       VALUES ($1, $2, $3, $1, 'cash', 44.0000, 'completed', 'Voided multi', $4, '2026-03-14T15:05:00Z', '2026-03-14T15:05:00Z');`,
      [voidRefId, orgId, saleVoidId, ownerId]
    );

    // 4. Prior-period (2026-02-15) uncosted sale returned inside March 2026 (2026-03-15): -$10 ex-tax (-$11 gross)
    const salePriorId = randomUUID();
    const siPriorId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sales (id, organization_id, sale_number, customer_id, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash, created_at)
       VALUES ($1, $2, 'EQ-PRIOR-4', $3, $4, 20.0000, 2.0000, 22.0000, 'USD', 'partially_returned', 'partially_refunded', gen_random_uuid(), 'eqp4', '2026-02-15T15:00:00Z');`,
      [salePriorId, orgId, custAliceId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.sale_items (id, organization_id, sale_id, product_id, quantity, unit_price, unit_cost, taxable_amount, allocated_tax_amount, total_price, movement_id)
       VALUES ($1, $2, $3, $4, 2.0000, 10.0000, NULL, 20.0000, 2.0000, 22.0000, $5);`,
      [siPriorId, orgId, salePriorId, prodUncostedId, mv4]
    );
    const retCrossId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sale_returns (id, organization_id, sale_id, return_number, reason, total_refund_amount, idempotency_key, idempotency_hash, created_by, created_at)
       VALUES ($1, $2, $3, 'EQ-RET-CROSS', 'Cross-period uncosted return', 11.0000, gen_random_uuid(), 'eqrc1', $4, '2026-03-15T15:00:00Z');`,
      [retCrossId, orgId, salePriorId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.sale_return_items (organization_id, return_id, sale_id, sale_item_id, product_id, quantity, refund_amount, restock_to_inventory, created_at)
       VALUES ($1, $2, $3, $4, $5, 1.0000, 11.0000, true, '2026-03-15T15:00:00Z');`,
      [orgId, retCrossId, salePriorId, siPriorId, prodUncostedId]
    );

    // 5. Invoices (issued overdue in 1-30 bucket, paid, cancelled):
    const overdue15 = shiftCalendarDate(orgToday, -15);
    const invOpenId = randomUUID();
    const invPaidId = randomUUID();
    const invCancId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.invoices (id, organization_id, invoice_number, customer_id, customer_name_snapshot, issue_date, due_date, status, currency, subtotal, taxable_amount, tax_amount, total_amount, paid_amount, outstanding_balance, issued_at, issued_by, draft_idempotency_key, draft_idempotency_hash, created_by)
       VALUES
         ($1, $4, 'EQ-INV-OPEN', $5, 'Alice Equivalence', '2026-03-05', $7, 'partially_paid', 'USD', 200.0000, 200.0000, 20.0000, 220.0000, 50.0000, 170.0000, '2026-03-05T15:00:00Z', $6, gen_random_uuid(), 'eqi1', $6),
         ($2, $4, 'EQ-INV-PAID', $5, 'Alice Equivalence', '2026-03-06', '2026-03-20', 'paid', 'USD', 100.0000, 100.0000, 10.0000, 110.0000, 110.0000, 0.0000, '2026-03-06T15:00:00Z', $6, gen_random_uuid(), 'eqi2', $6),
         ($3, $4, 'EQ-INV-CANC', $5, 'Alice Equivalence', '2026-03-07', '2026-03-21', 'cancelled', 'USD', 80.0000, 80.0000, 8.0000, 88.0000, 0.0000, 88.0000, '2026-03-07T15:00:00Z', $6, gen_random_uuid(), 'eqi3', $6);`,
      [invOpenId, invPaidId, invCancId, orgId, custAliceId, ownerId, overdue15]
    );
    await pgClient.query(
      `INSERT INTO public.invoice_payments (organization_id, invoice_id, payment_number, payment_method, amount, balance_after_payment, payment_date, reference_no, status, idempotency_key, idempotency_hash, created_by)
       VALUES
         ($1, $2, 'EQ-IP-1', 'card', 50.0000, 170.0000, '2026-03-08', 'CARD-EQ-1', 'recorded', gen_random_uuid(), 'eqip1', $4),
         ($1, $3, 'EQ-IP-2', 'bank_transfer', 110.0000, 0.0000, '2026-03-09', 'WT-EQ-2', 'recorded', gen_random_uuid(), 'eqip2', $4);`,
      [orgId, invOpenId, invPaidId, ownerId]
    );

    // 6. Expenses (1 active paid $60, 1 active unpaid $40, 1 voided $30 excluded)
    await pgClient.query(
      `INSERT INTO public.expense_categories (id, organization_id, name, status, created_by)
       VALUES ($1, $2, 'Operations', 'active', $3);`,
      [expCatOpsId, orgId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.expenses (organization_id, expense_number, category_id, title, net_amount, tax_amount, total_amount, currency, expense_date, lifecycle_status, payment_status, payment_date, payment_method, paid_at, paid_by, voided_at, voided_by, void_reason, idempotency_key, idempotency_hash, created_by)
       VALUES
         ($1, 'EQ-EXP-1', $2, 'Paid Op', 50.0000, 10.0000, 60.0000, 'USD', '2026-03-10', 'active', 'paid', '2026-03-10', 'cash', '2026-03-10T15:00:00Z', $3, NULL, NULL, NULL, gen_random_uuid(), 'eqe1', $3),
         ($1, 'EQ-EXP-2', $2, 'Unpaid Op', 35.0000, 5.0000, 40.0000, 'USD', '2026-03-11', 'active', 'unpaid', NULL, NULL, NULL, NULL, NULL, NULL, NULL, gen_random_uuid(), 'eqe2', $3),
         ($1, 'EQ-EXP-3', $2, 'Void Op', 30.0000, 0.0000, 30.0000, 'USD', '2026-03-12', 'voided', 'unpaid', NULL, NULL, NULL, NULL, '2026-03-12T16:00:00Z', $3, 'Mistake', gen_random_uuid(), 'eqe3', $3);`,
      [orgId, expCatOpsId, ownerId]
    );
  });

  afterAll(async () => {
    try {
      if (orgId) await cleanTestOrgData(orgId);
    } finally {
      await pgClient?.end().catch(() => null);
    }
  });

  it("verifies multi-item sales never double-count KPIs, cross-period returns, and damaged vs restocked COGS in Dashboard & Profitability", async () => {
    const [dashRes, profRes] = await Promise.all([
      ownerClient.rpc("get_dashboard_overview", {
        p_org_id: orgId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
      }),
      ownerClient.rpc("get_pos_profitability_report", {
        p_org_id: orgId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
      }),
    ]);

    expect(dashRes.error).toBeNull();
    expect(profRes.error).toBeNull();

    const dash = dashRes.data as unknown as RawDashboardPayload;
    const prof = profRes.data as unknown as RawProfitabilityReportPayload;

    // Multi-item S1 ($88) + Walk-in S2 ($22) = $110 Gross Sales, 2 transactions (NOT 3!)
    // Returns inside March: Ret A ($22) + Ret B ($22) + Ret Cross ($11) = $55 -> Net Sales = $55.0000
    expect(dash.salesSummary?.transactionCount.current).toBe(2);
    expect(dash.salesSummary?.posGrossSales.current).toBe("110.0000");
    expect(dash.salesSummary?.posReturns.current).toBe("55.0000");
    expect(dash.salesSummary?.posNetSales.current).toBe("55.0000");
    expect(dash.salesSummary?.voidedCount.current).toBe(1);
    expect(dash.salesSummary?.voidedAmount.current).toBe("44.0000");

    // Ex-Tax POS Net Revenue = ($60 + $20 + $20) - ($20 + $20 + $10) = $50.0000
    // Invoiced Revenue Ex-Tax = $200 + $100 = $300.0000 -> Combined = $350.0000
    expect(dash.financialSummary?.posNetRevenueExTax.current).toBe("50.0000");
    expect(dash.financialSummary?.invoicedRevenueExTax.current).toBe("300.0000");
    expect(dash.financialSummary?.combinedRevenueExTax.current).toBe("350.0000");

    // Cash collected: POS ($88 + $22 + $44 - $44 void refund = $110) + Invoice payments ($50 + $110 = $160) = $270.0000
    expect(dash.financialSummary?.totalCashCollected.current).toBe("270.0000");

    // Costed POS Net Revenue Ex-Tax: ($60 + $20) - ($20 + $20) = $40.0000
    // Costed COGS: (3*7 + 1*7 = 28) - (1*7 restocked = 7; damaged kept) = $21.0000 -> Gross Profit = $19.0000
    // Uncosted: S1 ($20 ex-tax) - Cross return ($10 ex-tax) = $10.0000; uncostedSalesCount = 1, uncostedReturnsCount = 1
    expect(dash.profitabilitySummary?.costedPosNetRevenueExTax.current).toBe("40.0000");
    expect(dash.profitabilitySummary?.posCogs.current).toBe("21.0000");
    expect(dash.profitabilitySummary?.posGrossProfit.current).toBe("19.0000");
    expect(dash.profitabilitySummary?.uncostedSalesCount).toBe(1);
    expect(dash.profitabilitySummary?.uncostedReturnsCount).toBe(1);
    expect(dash.profitabilitySummary?.uncostedRevenue).toBe("10.0000");

    expect(prof.summary.costedPosNetRevenueExTax).toBe("40.0000");
    expect(prof.summary.posCogs).toBe("21.0000");
    expect(prof.summary.posGrossProfit).toBe("19.0000");
    expect(prof.summary.uncostedSalesCount).toBe(1);
    expect(prof.summary.uncostedReturnsCount).toBe(1);
    expect(prof.summary.uncostedRevenue).toBe("10.0000");
    expect(prof.separateOperatingExpensesTotal).toBe("100.0000");
  });

  it("verifies filtered get_sales_analytics_report (paymentMethod, categoryId, status, pagination sort order)", async () => {
    const [unfilteredRes, cardFilterRes, uncatFilterRes, statusSortRes] = await Promise.all([
      ownerClient.rpc("get_sales_analytics_report", {
        p_org_id: orgId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
        p_sort_by: "amount",
        p_sort_dir: "desc",
      }),
      ownerClient.rpc("get_sales_analytics_report", {
        p_org_id: orgId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
        p_filters: { paymentMethod: "card" },
      }),
      ownerClient.rpc("get_sales_analytics_report", {
        p_org_id: orgId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
        p_filters: { categoryId: "uncategorized" },
      }),
      ownerClient.rpc("get_sales_analytics_report", {
        p_org_id: orgId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
        p_filters: { status: "partially_returned" },
        p_sort_by: "number",
        p_sort_dir: "asc",
      }),
    ]);

    expect(unfilteredRes.error).toBeNull();
    expect(cardFilterRes.error).toBeNull();
    expect(uncatFilterRes.error).toBeNull();
    expect(statusSortRes.error).toBeNull();

    const unfiltered = unfilteredRes.data as unknown as RawSalesReportPayload;
    expect(unfiltered.summary.transactionCount).toBe(2);
    expect(unfiltered.summary.posGrossSales).toBe("110.0000");
    expect(unfiltered.summary.posReturns).toBe("55.0000");
    expect(unfiltered.summary.posNetRevenueExTax).toBe("50.0000");
    expect(unfiltered.rows.length).toBe(6); // 3 sales (2 active + 1 voided) + 3 returns
    expect(unfiltered.rows[0]?.documentNumber).toBe("EQ-MULTI-1"); // sorted desc by amount ($88)

    const cardOnly = cardFilterRes.data as unknown as RawSalesReportPayload;
    expect(cardOnly.summary.transactionCount).toBe(1);
    expect(cardOnly.summary.posGrossSales).toBe("88.0000");

    const uncatOnly = uncatFilterRes.data as unknown as RawSalesReportPayload;
    expect(uncatOnly.summary.transactionCount).toBe(1); // Only S1 contains an uncategorized Cookie line; S2 excluded
    expect(uncatOnly.summary.posGrossSales).toBe("88.0000");
    const uncatCat = uncatOnly.categoryBreakdown.find((c) => c.categoryId === "uncategorized");
    expect(uncatCat?.grossSales).toBe("22.0000"); // Cookie line ($22) in S1
    expect(uncatCat?.returnsAmount).toBe("11.0000"); // Cross-period Cookie return ($11)
    expect(uncatCat?.netSales).toBe("11.0000");

    const partRet = statusSortRes.data as unknown as RawSalesReportPayload;
    expect(partRet.rows.every((r) => r.documentNumber === "EQ-MULTI-1" || r.rowType === "return")).toBe(true);
  });

  it("verifies Revenue, Expenses, Inventory (archived exclusion & valuation), and Customer reports parity", async () => {
    const [revRes, expRes, invRes, custRes] = await Promise.all([
      ownerClient.rpc("get_revenue_receivables_report", {
        p_org_id: orgId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
      }),
      ownerClient.rpc("get_expense_analytics_report", {
        p_org_id: orgId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
      }),
      ownerClient.rpc("get_inventory_analytics_report", {
        p_org_id: orgId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
        p_include_archived: false,
      }),
      ownerClient.rpc("get_customer_analytics_report", {
        p_org_id: orgId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
      }),
    ]);

    expect(revRes.error).toBeNull();
    expect(expRes.error).toBeNull();
    expect(invRes.error).toBeNull();
    expect(custRes.error).toBeNull();

    // Revenue & Receivables
    const rev = revRes.data as unknown as RawRevenueReportPayload;
    expect(rev.summary.issuedInvoiceCount).toBe(2); // cancelled EQ-INV-CANC excluded
    expect(rev.summary.paidInvoiceCount).toBe(1);
    expect(rev.summary.partiallyPaidInvoiceCount).toBe(1);
    expect(rev.summary.openInvoiceCount).toBe(1);
    expect(rev.summary.openBalanceTotal).toBe("170.0000");
    expect(rev.summary.overdueInvoiceCount).toBe(1);
    expect(rev.summary.overdueBalanceTotal).toBe("170.0000");
    expect(rev.summary.combinedRevenueExTax).toBe("350.0000");
    expect(rev.summary.totalCashCollected).toBe("270.0000");
    const bucket1to30 = rev.overdueAgingBuckets.find((b) => b.bucket === "1_30");
    expect(bucket1to30?.invoiceCount).toBe(1);
    expect(bucket1to30?.outstandingBalance).toBe("170.0000");
    expect(rev.invoicePaymentMethods).toHaveLength(2);

    // Expenses (active paid $60 + active unpaid $40; voided $30 excluded)
    const exp = expRes.data as unknown as RawExpenseReportPayload;
    expect(exp.summary.activeCount).toBe(2);
    expect(exp.summary.paidCount).toBe(1);
    expect(exp.summary.unpaidCount).toBe(1);
    expect(exp.summary.activeTotal.current).toBe("100.0000");
    expect(exp.summary.paidTotal.current).toBe("60.0000");
    expect(exp.summary.unpaidTotal.current).toBe("40.0000");
    expect(exp.summary.netTotal).toBe("85.0000");
    expect(exp.summary.taxTotal).toBe("15.0000");
    expect(exp.categoryBreakdown).toHaveLength(1);

    // Inventory (2 non-archived active products; Old Seasonal archived excluded; 4 * $7 = $28 valuation)
    const inv = invRes.data as unknown as RawInventoryReportPayload;
    expect(inv.snapshot.totalTrackedProducts).toBe(2);
    expect(inv.snapshot.lowStockCount).toBe(1);
    expect(inv.snapshot.inStockCount).toBe(1);
    expect(inv.snapshot.valuation?.totalValuation).toBe("28.0000");
    expect(inv.snapshot.valuation?.valuedProductsCount).toBe(1);
    expect(inv.snapshot.valuation?.unvaluedProductsCount).toBe(1);
    expect(inv.valuationRows.every((r) => r.productStatus !== "archived")).toBe(true);

    // Customers (Alice + Walk-in)
    const cust = custRes.data as unknown as RawCustomerReportPayload;
    expect(cust.summary.activeBuyingCustomers).toBe(1);
    expect(cust.summary.walkInSummary.transactionCount).toBe(1);
    expect(cust.summary.walkInSummary.grossSales).toBe("22.0000");
    expect(cust.summary.walkInSummary.netPosSpend).toBe("22.0000");
    expect(cust.rows).toHaveLength(1);
    expect(cust.rows[0]?.customerId).toBe(custAliceId);
    expect(cust.rows[0]?.orderCount).toBe(1);
    expect(cust.rows[0]?.grossSpend).toBe("88.0000");
    expect(cust.rows[0]?.returnsAmount).toBe("55.0000"); // $22 + $22 + $11 cross-period on Alice's prior sale!
    expect(cust.rows[0]?.netPosSpend).toBe("33.0000");
    expect(cust.rows[0]?.invoicedBilledTotal).toBe("300.0000");
  });

  it("verifies parallel Dashboard Card-Group RPCs match get_dashboard_overview bit-for-bit across Owner, Manager, Cashier & reject cross-tenant access", async () => {
    const slug = `f007-opteq-${ts}`;
    const mkActiveOrgs = (role: "owner" | "manager" | "cashier") => async () => [
      {
        id: orgId,
        name: "Equivalence Opt Store",
        slug,
        businessType: "retail",
        country: "US",
        currency: "USD",
        timezone,
        isActive: true,
        role,
      },
    ];
    const ownerCtxRes = await resolveTenantContext(slug, {
      supabaseClient: ownerClient as unknown as SupabaseClient,
      getUserActiveOrganizations: mkActiveOrgs("owner"),
    });
    expect(ownerCtxRes.ok).toBe(true);
    if (!ownerCtxRes.ok) throw new Error(ownerCtxRes.error);
    const ownerCtx = ownerCtxRes.context;

    // 1. Owner bit-for-bit parity (daily & weekly ranges)
    const [parDaily, monoDaily, parWeekly, monoWeekly] = await Promise.all([
      fetchDashboardOverview(ownerClient, ownerCtx, {
        fromDate: "2026-03-01",
        toDate: "2026-03-31",
        periodPreset: "custom",
      }),
      fetchDashboardOverviewMonolithic(ownerClient, ownerCtx, {
        fromDate: "2026-03-01",
        toDate: "2026-03-31",
        periodPreset: "custom",
      }),
      fetchDashboardOverview(ownerClient, ownerCtx, {
        fromDate: "2026-02-01",
        toDate: "2026-03-31",
        periodPreset: "custom",
      }),
      fetchDashboardOverviewMonolithic(ownerClient, ownerCtx, {
        fromDate: "2026-02-01",
        toDate: "2026-03-31",
        periodPreset: "custom",
      }),
    ]);
    expect(parDaily).toEqual(monoDaily);
    expect(parWeekly).toEqual(monoWeekly);

    // 2. Manager & Cashier direct card-group RPC security & parity
    const mgrEmail = `f007_opteq_mgr_${ts}@example.com`;
    const cashEmail = `f007_opteq_cash_${ts}@example.com`;
    const [mU, cU] = await Promise.all([
      adminClient.auth.admin.createUser({ email: mgrEmail, password, email_confirm: true }),
      adminClient.auth.admin.createUser({ email: cashEmail, password, email_confirm: true }),
    ]);
    const mgrId = mU.data.user!.id;
    const cashId = cU.data.user!.id;

    try {
      await pgClient.query(
        `INSERT INTO public.profiles (id, first_name, last_name) VALUES ($1, 'Eq', 'Mgr'), ($2, 'Eq', 'Cash') ON CONFLICT (id) DO NOTHING;`,
        [mgrId, cashId]
      );
      await pgClient.query(
        `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
         VALUES ($1, $2, 'manager', 'active'), ($1, $3, 'cashier', 'active');`,
        [orgId, mgrId, cashId]
      );

      const mgrClient = createClient<Database>(env.supabaseUrl, env.anonKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
      const cashClient = createClient<Database>(env.supabaseUrl, env.anonKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
      await Promise.all([
        mgrClient.auth.signInWithPassword({ email: mgrEmail, password }),
        cashClient.auth.signInWithPassword({ email: cashEmail, password }),
      ]);

      const [mgrCtxRes, cashCtxRes] = await Promise.all([
        resolveTenantContext(slug, {
          supabaseClient: mgrClient as unknown as SupabaseClient,
          getUserActiveOrganizations: mkActiveOrgs("manager"),
        }),
        resolveTenantContext(slug, {
          supabaseClient: cashClient as unknown as SupabaseClient,
          getUserActiveOrganizations: mkActiveOrgs("cashier"),
        }),
      ]);
      expect(mgrCtxRes.ok).toBe(true);
      expect(cashCtxRes.ok).toBe(true);
      if (!mgrCtxRes.ok || !cashCtxRes.ok) throw new Error("Context resolution failed");
      const mgrCtx = mgrCtxRes.context;
      const cashCtx = cashCtxRes.context;

      const [mgrPar, mgrMono, cashPar, cashMono, cashFinDirect, cashPosDirect, crossTenantRes] =
        await Promise.all([
          fetchDashboardOverview(mgrClient, mgrCtx, { fromDate: "2026-03-01", toDate: "2026-03-31", periodPreset: "custom" }),
          fetchDashboardOverviewMonolithic(mgrClient, mgrCtx, { fromDate: "2026-03-01", toDate: "2026-03-31", periodPreset: "custom" }),
          fetchDashboardOverview(cashClient, cashCtx, { fromDate: "2026-03-01", toDate: "2026-03-31", periodPreset: "custom" }),
          fetchDashboardOverviewMonolithic(cashClient, cashCtx, { fromDate: "2026-03-01", toDate: "2026-03-31", periodPreset: "custom" }),
          cashClient.rpc("get_dashboard_financial_card_group", { p_org_id: orgId, p_from_date: "2026-03-01", p_to_date: "2026-03-31" }),
          cashClient.rpc("get_dashboard_pos_card_group", { p_org_id: orgId, p_from_date: "2026-03-01", p_to_date: "2026-03-31" }),
          cashClient.rpc("get_dashboard_operations_card_group", { p_org_id: randomUUID(), p_from_date: "2026-03-01", p_to_date: "2026-03-31" }),
        ]);

      expect(mgrPar).toEqual(mgrMono);
      expect(mgrPar.financialSummary).toBeNull();
      expect(mgrPar.overdueInvoicesAlerts).not.toBeNull();
      expect(cashPar).toEqual(cashMono);
      expect(cashPar.financialSummary).toBeNull();
      expect(cashPar.salesSummary).toBeNull();
      expect(cashPar.profitabilitySummary).toBeNull();
      expect(cashPar.trendSeries).toBeNull();
      expect(cashPar.inventorySnapshot?.valuation).toBeNull();

      // Direct card-group RPC redaction checks
      const finDirect = cashFinDirect.data as Record<string, unknown>;
      expect(finDirect.financialParts).toBeNull();
      expect(finDirect.financeTrendBuckets).toBeNull();
      expect(finDirect.overdueInvoicesAlerts).toBeNull();

      const posDirect = cashPosDirect.data as Record<string, unknown>;
      expect(posDirect.salesSummary).toBeNull();
      expect(posDirect.profitabilitySummary).toBeNull();
      expect(posDirect.posFinanceParts).toBeNull();
      expect(posDirect.posTrendBuckets).toBeNull();

      expect(crossTenantRes.error).not.toBeNull();
    } finally {
      await pgClient.query(`DELETE FROM public.organization_memberships WHERE user_id = ANY($1::uuid[]);`, [[mgrId, cashId]]);
      await pgClient.query(`DELETE FROM public.profiles WHERE id = ANY($1::uuid[]);`, [[mgrId, cashId]]);
      await adminClient.auth.admin.deleteUser(mgrId).catch(() => null);
      await adminClient.auth.admin.deleteUser(cashId).catch(() => null);
    }
  });
});
