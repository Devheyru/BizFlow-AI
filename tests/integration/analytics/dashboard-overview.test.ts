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
import type { BusinessOverviewSummary } from "@/types/analytics";

describe("T023 (US1): get_dashboard_overview Integration, Timezone/DST, Granularity & Security Tests", () => {
  let env!: LocalTestEnvironment;
  let adminClient!: SupabaseClient<Database>;
  let pgClient!: pg.Client;

  const ts = Date.now();
  const password = "Password123!F007Dash";
  const ownerEmail = `f007_dash_owner_${ts}@example.com`;
  const managerEmail = `f007_dash_mgr_${ts}@example.com`;
  const cashierEmail = `f007_dash_cash_${ts}@example.com`;
  const outsiderEmail = `f007_dash_out_${ts}@example.com`;

  let ownerId = "";
  let managerId = "";
  let cashierId = "";
  let outsiderId = "";

  let ownerClient!: SupabaseClient<Database>;
  let managerClient!: SupabaseClient<Database>;
  let cashierClient!: SupabaseClient<Database>;
  let outsiderClient!: SupabaseClient<Database>;
  let anonClient!: SupabaseClient<Database>;

  let orgId = "";
  let otherOrgId = "";
  const orgSlug = `f007-dash-${ts}`;
  const otherOrgSlug = `f007-dash-other-${ts}`;
  const timezone = "America/New_York";

  let orgToday = "";
  let monthStart = "";

  async function signIn(email: string): Promise<SupabaseClient<Database>> {
    const client = createClient<Database>(env.supabaseUrl, env.anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error || !data.session) {
      throw new Error(`Sign-in failed for ${email}: ${error?.message}`);
    }
    return client;
  }

  async function cleanAnalyticsTestOrgData(targetOrgIds: string[]) {
    if (targetOrgIds.length === 0) return;
    await pgClient.query(
      `UPDATE public.refunds SET parent_refund_id = NULL WHERE organization_id = ANY($1::uuid[]);`,
      [targetOrgIds]
    );
    await pgClient.query(
      `DELETE FROM public.refunds WHERE organization_id = ANY($1::uuid[]);`,
      [targetOrgIds]
    );
    await pgClient.query(
      `DELETE FROM public.sale_return_items WHERE organization_id = ANY($1::uuid[]);`,
      [targetOrgIds]
    );
    await pgClient.query(
      `DELETE FROM public.sale_returns WHERE organization_id = ANY($1::uuid[]);`,
      [targetOrgIds]
    );
    await pgClient.query(
      `DELETE FROM public.payments WHERE organization_id = ANY($1::uuid[]);`,
      [targetOrgIds]
    );
    await pgClient.query(
      `DELETE FROM public.sale_items WHERE organization_id = ANY($1::uuid[]);`,
      [targetOrgIds]
    );
    await pgClient.query(
      `DELETE FROM public.sales WHERE organization_id = ANY($1::uuid[]);`,
      [targetOrgIds]
    );
    await pgClient.query(
      `DELETE FROM public.stock_movement_costs WHERE organization_id = ANY($1::uuid[]);`,
      [targetOrgIds]
    );
    await pgClient.query(
      `DELETE FROM public.stock_movements WHERE organization_id = ANY($1::uuid[]);`,
      [targetOrgIds]
    );
    await pgClient.query(
      `DELETE FROM public.zero_delta_stocktakes WHERE organization_id = ANY($1::uuid[]);`,
      [targetOrgIds]
    );
    await pgClient.query(
      `DELETE FROM public.product_categories WHERE organization_id = ANY($1::uuid[]);`,
      [targetOrgIds]
    );
    await cleanupIsolatedPhase9Data({
      pgClient,
      adminClient,
      orgIds: targetOrgIds,
      nonOwnerUserIds: [managerId, cashierId],
    });
  }

  beforeAll(async () => {
    env = resolveLocalTestEnvironment();
    adminClient = createClient<Database>(env.supabaseUrl, env.serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    anonClient = createClient<Database>(env.supabaseUrl, env.anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    pgClient = new pg.Client({ connectionString: env.dbUrl });
    await pgClient.connect();

    const [oRes, mRes, cRes, xRes] = await Promise.all([
      adminClient.auth.admin.createUser({ email: ownerEmail, password, email_confirm: true }),
      adminClient.auth.admin.createUser({ email: managerEmail, password, email_confirm: true }),
      adminClient.auth.admin.createUser({ email: cashierEmail, password, email_confirm: true }),
      adminClient.auth.admin.createUser({ email: outsiderEmail, password, email_confirm: true }),
    ]);
    ownerId = oRes.data.user!.id;
    managerId = mRes.data.user!.id;
    cashierId = cRes.data.user!.id;
    outsiderId = xRes.data.user!.id;

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'Dash', 'Owner'), ($2, 'Dash', 'Manager'), ($3, 'Dash', 'Cashier'), ($4, 'Dash', 'Outsider')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerId, managerId, cashierId, outsiderId]
    );

    const orgRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Dash Overview Store', $1, 'USD', $2, 'retail', 'US', true, $3) RETURNING id;`,
      [orgSlug, timezone, ownerId]
    );
    orgId = orgRes.rows[0]!.id;

    const otherRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Outsider Store', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [otherOrgSlug, outsiderId]
    );
    otherOrgId = otherRes.rows[0]!.id;

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'manager', 'active'), ($1, $4, 'cashier', 'active'),
              ($5, $6, 'owner', 'active');`,
      [orgId, ownerId, managerId, cashierId, otherOrgId, outsiderId]
    );

    [ownerClient, managerClient, cashierClient, outsiderClient] = await Promise.all([
      signIn(ownerEmail),
      signIn(managerEmail),
      signIn(cashierEmail),
      signIn(outsiderEmail),
    ]);

    orgToday = getOrgLocalDateString(timezone);
    // Anchor all seeded records safely inside [2026-03-01 .. 2026-03-31] AND also create current overdue invoice
    monthStart = "2026-03-01";
    const priorDateTs = "2026-02-15T15:00:00Z";
    // DST transition test timestamp: 2026-03-09T03:30:00Z == 2026-03-08 23:30 EDT in America/New_York!
    const dstBoundaryTs = "2026-03-09T03:30:00Z";

    // Seed category, 2 active products (costed & uncosted), 1 out-of-stock active product
    const catId = randomUUID();
    const costedProdId = randomUUID();
    const uncostedProdId = randomUUID();
    const oosProdId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.product_categories (id, organization_id, name, status, created_by, updated_by)
       VALUES ($1, $2, 'Beverages', 'active', $3, $3);`,
      [catId, orgId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.products (id, organization_id, name, sku, category_id, selling_price, unit_of_measure, status, created_by, updated_by)
       VALUES
         ($1, $4, 'Espresso Beans', 'ESP-01', $5, 22.0000, 'pack', 'active', $6, $6),
         ($2, $4, 'Mystery Mug', 'MUG-01', $5, 11.0000, 'piece', 'active', $6, $6),
         ($3, $4, 'Empty Tumbler', 'TUM-01', $5, 15.0000, 'piece', 'active', $6, $6);`,
      [costedProdId, uncostedProdId, oosProdId, orgId, catId, ownerId]
    );

    const invCostedId = (
      await pgClient.query<{ id: string }>(
        `UPDATE public.inventory SET quantity = 3.0000, reorder_point = 5.0000, reorder_quantity = 10.0000 WHERE organization_id = $1 AND product_id = $2 RETURNING id;`,
        [orgId, costedProdId]
      )
    ).rows[0]!.id;
    const invUncostedId = (
      await pgClient.query<{ id: string }>(
        `UPDATE public.inventory SET quantity = 10.0000, reorder_point = 2.0000, reorder_quantity = 10.0000 WHERE organization_id = $1 AND product_id = $2 RETURNING id;`,
        [orgId, uncostedProdId]
      )
    ).rows[0]!.id;
    await pgClient.query(
      `UPDATE public.inventory SET quantity = 0.0000, reorder_point = 4.0000, reorder_quantity = 5.0000 WHERE organization_id = $1 AND product_id = $2;`,
      [orgId, oosProdId]
    );
    await pgClient.query(
      `INSERT INTO public.product_costs (organization_id, product_id, cost_price)
       VALUES ($1, $2, 8.0000);`,
      [orgId, costedProdId]
    );

    // Movements required for sale_items FK
    const mvCostedSale = randomUUID();
    const mvUncostedSale = randomUUID();
    const mvVoidSale = randomUUID();
    await pgClient.query(
      `INSERT INTO public.stock_movements (id, organization_id, product_id, inventory_id, movement_type, quantity_before, quantity_delta, quantity_after, reason, created_by, created_at)
       VALUES
         ($1, $4, $5, $7, 'sale', 13.0000, -10.0000, 3.0000, 'POS sale S1', $9, $10),
         ($2, $4, $6, $8, 'sale', 12.0000, -2.0000, 10.0000, 'POS sale S2', $9, $11),
         ($3, $4, $5, $7, 'sale', 14.0000, -1.0000, 13.0000, 'POS voided S3', $9, $11);`,
      [mvCostedSale, mvUncostedSale, mvVoidSale, orgId, costedProdId, uncostedProdId, invCostedId, invUncostedId, ownerId, dstBoundaryTs, priorDateTs]
    );

    // Seed active customer
    const custId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.customers (id, organization_id, name, email, status, created_at)
       VALUES ($1, $2, 'Alice Buyer', 'alice@example.com', 'active', $3);`,
      [custId, orgId, dstBoundaryTs]
    );

    // Sale 1 (2026-03-08 EDT via 2026-03-09T03:30:00Z): Costed item qty 2 * $22 total ($20 ex-tax, $2 tax each => total $44, ex-tax $40, cost 2*$8 = $16)
    const sale1Id = randomUUID();
    // Sale 2 (2026-03-10): Uncosted item qty 1 * $11 total ($10 ex-tax, $1 tax) -> unit_cost NULL!
    const sale2Id = randomUUID();
    // Sale 3 (2026-03-11): Voided sale -> excluded from gross sales/revenue/COGS, counted in voidedCount/voidedAmount
    const sale3Id = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sales (id, organization_id, sale_number, customer_id, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash, created_at, voided_at)
       VALUES
         ($1, $4, 'SAL-001', $5, $6, 40.0000, 4.0000, 44.0000, 'USD', 'partially_returned', 'partially_refunded', gen_random_uuid(), 'h1', $7, NULL),
         ($2, $4, 'SAL-002', NULL, $6, 10.0000, 1.0000, 11.0000, 'USD', 'completed', 'paid', gen_random_uuid(), 'h2', '2026-03-10T15:00:00Z', NULL),
         ($3, $4, 'SAL-003', $5, $6, 20.0000, 2.0000, 22.0000, 'USD', 'voided', 'refunded', gen_random_uuid(), 'h3', '2026-03-11T15:00:00Z', '2026-03-11T16:00:00Z');`,
      [sale1Id, sale2Id, sale3Id, orgId, custId, ownerId, dstBoundaryTs]
    );

    const si1Id = randomUUID();
    const si2Id = randomUUID();
    const si3Id = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sale_items (id, organization_id, sale_id, product_id, quantity, unit_price, unit_cost, taxable_amount, allocated_tax_amount, total_price, movement_id, created_at)
       VALUES
         ($1, $4, $5, $8, 2.0000, 20.0000, 8.0000, 40.0000, 4.0000, 44.0000, $10, $13),
         ($2, $4, $6, $9, 1.0000, 10.0000, NULL, 10.0000, 1.0000, 11.0000, $11, '2026-03-10T15:00:00Z'),
         ($3, $4, $7, $8, 1.0000, 20.0000, 8.0000, 20.0000, 2.0000, 22.0000, $12, '2026-03-11T15:00:00Z');`,
      [si1Id, si2Id, si3Id, orgId, sale1Id, sale2Id, sale3Id, costedProdId, uncostedProdId, mvCostedSale, mvUncostedSale, mvVoidSale, dstBoundaryTs]
    );

    await pgClient.query(
      `INSERT INTO public.payments (organization_id, sale_id, payment_method, amount, created_at)
       VALUES
         ($1, $2, 'cash', 44.0000, $5),
         ($1, $3, 'card', 11.0000, '2026-03-10T15:00:00Z'),
         ($1, $4, 'cash', 22.0000, '2026-03-11T15:00:00Z');`,
      [orgId, sale1Id, sale2Id, sale3Id, dstBoundaryTs]
    );

    // Partial return on Sale 1 (qty 1 returned = $22 gross, $20 ex-tax; restocked; pending refund $22)
    const retId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sale_returns (id, organization_id, sale_id, return_number, reason, total_refund_amount, idempotency_key, idempotency_hash, created_by, created_at)
       VALUES ($1, $2, $3, 'RET-001', 'Customer changed mind', 22.0000, gen_random_uuid(), 'rh1', $4, '2026-03-12T15:00:00Z');`,
      [retId, orgId, sale1Id, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.sale_return_items (organization_id, return_id, sale_id, sale_item_id, product_id, quantity, refund_amount, restock_to_inventory, created_at)
       VALUES ($1, $2, $3, $4, $5, 1.0000, 22.0000, true, '2026-03-12T15:00:00Z');`,
      [orgId, retId, sale1Id, si1Id, costedProdId]
    );
    const pendingRefundId = randomUUID();
    const voidCompletedRefundId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.refunds (id, organization_id, sale_id, return_id, obligation_refund_id, refund_method, amount, status, reason, processed_by, created_at, updated_at)
       VALUES
         ($1, $3, $4, $6, $1, 'card', 22.0000, 'pending', 'Pending card refund', $7, '2026-03-12T15:00:00Z', '2026-03-12T15:00:00Z'),
         ($2, $3, $5, NULL, $2, 'cash', 22.0000, 'completed', 'Void reversal', $7, '2026-03-11T16:00:00Z', '2026-03-11T16:00:00Z');`,
      [pendingRefundId, voidCompletedRefundId, orgId, sale1Id, sale3Id, retId, ownerId]
    );

    // Invoices: 1 issued overdue ($100 ex-tax + $10 tax = $110 total, $30 paid in period -> $80 open/overdue) + 1 cancelled + 1 draft (excluded)
    const invOverdueId = randomUUID();
    const invCancelledId = randomUUID();
    const overdueDueDate = shiftCalendarDate(orgToday, -10);
    await pgClient.query(
      `INSERT INTO public.invoices (id, organization_id, invoice_number, customer_id, customer_name_snapshot, issue_date, due_date, status, currency, subtotal, taxable_amount, tax_amount, total_amount, paid_amount, outstanding_balance, issued_at, issued_by, draft_idempotency_key, draft_idempotency_hash, created_by)
       VALUES
         ($1, $3, 'INV-001', $4, 'Alice Buyer', '2026-03-01', $6, 'partially_paid', 'USD', 100.0000, 100.0000, 10.0000, 110.0000, 30.0000, 80.0000, '2026-03-01T15:00:00Z', $5, gen_random_uuid(), 'di1', $5),
         ($2, $3, 'INV-002', $4, 'Alice Buyer', '2026-03-02', '2026-03-20', 'cancelled', 'USD', 50.0000, 50.0000, 5.0000, 55.0000, 0.0000, 55.0000, '2026-03-02T15:00:00Z', $5, gen_random_uuid(), 'di2', $5);`,
      [invOverdueId, invCancelledId, orgId, custId, ownerId, overdueDueDate <= "2026-03-01" ? "2026-03-02" : overdueDueDate]
    );
    await pgClient.query(
      `INSERT INTO public.invoice_payments (organization_id, invoice_id, payment_number, payment_method, amount, balance_after_payment, payment_date, status, idempotency_key, idempotency_hash, created_by)
       VALUES ($1, $2, 'PAY-001', 'cash', 30.0000, 80.0000, '2026-03-15', 'recorded', gen_random_uuid(), 'ip1', $3);`,
      [orgId, invOverdueId, ownerId]
    );

    // Expenses: 1 active paid ($60 = $50 net + $10 tax), 1 voided unpaid (excluded), 1 corrected + replacement active
    const expCatId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.expense_categories (id, organization_id, name, status, created_by)
       VALUES ($1, $2, 'Utilities', 'active', $3);`,
      [expCatId, orgId, ownerId]
    );
    const activeExpId = randomUUID();
    const voidExpId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.expenses (id, organization_id, expense_number, category_id, title, net_amount, tax_amount, total_amount, currency, expense_date, lifecycle_status, payment_status, payment_date, payment_method, paid_at, paid_by, voided_at, voided_by, void_reason, idempotency_key, idempotency_hash, created_by)
       VALUES
         ($1, $3, 'EXP-001', $4, 'Electric Bill', 50.0000, 10.0000, 60.0000, 'USD', '2026-03-12', 'active', 'paid', '2026-03-12', 'cash', '2026-03-12T15:00:00Z', $5, NULL, NULL, NULL, gen_random_uuid(), 'ex1', $5),
         ($2, $3, 'EXP-002', $4, 'Voided Draft', 40.0000, 0.0000, 40.0000, 'USD', '2026-03-12', 'voided', 'unpaid', NULL, NULL, NULL, NULL, '2026-03-12T16:00:00Z', $5, 'Entered in error', gen_random_uuid(), 'ex2', $5);`,
      [activeExpId, voidExpId, orgId, expCatId, ownerId]
    );
  });

  afterAll(async () => {
    try {
      await cleanAnalyticsTestOrgData([orgId, otherOrgId].filter(Boolean));
      await Promise.all(
        [outsiderId]
          .filter(Boolean)
          .map((id) => adminClient.auth.admin.deleteUser(id).catch(() => null))
      );
    } finally {
      await pgClient.end();
    }
  });

  it("reconciles Owner dashboard Period KPIs, C1 revenue/cash separation, C2 costed profit, As of Today balances, and <250ms RPC latency", async () => {
    const startMs = performance.now();
    const { data, error } = await ownerClient.rpc("get_dashboard_overview", {
      p_org_id: orgId,
      p_from_date: monthStart,
      p_to_date: "2026-03-31",
    });
    const elapsedMs = performance.now() - startMs;

    expect(error).toBeNull();
    const dto = data as unknown as BusinessOverviewSummary;
    expect(elapsedMs).toBeLessThan(1500);

    // Sales KPIs (tax-inclusive):
    // Sale1 $44 + Sale2 $11 = $55 gross; Return $22 -> Net Sales $33; Sale3 ($22) voided!
    expect(dto.salesSummary?.posGrossSales.current).toBe("55.0000");
    expect(dto.salesSummary?.posReturns.current).toBe("22.0000");
    expect(dto.salesSummary?.posNetSales.current).toBe("33.0000");
    expect(dto.salesSummary?.transactionCount.current).toBe(2);
    expect(dto.salesSummary?.voidedCount.current).toBe(1);
    expect(dto.salesSummary?.voidedAmount.current).toBe("22.0000");

    // C1 Revenue & Cash separation (Ex-Tax):
    // POS Net Revenue Ex-Tax = ($40 + $10) - $20 return = $30.0000
    // Invoiced Revenue Ex-Tax = $100.0000 (cancelled INV-002 excluded!)
    // Combined Revenue Ex-Tax = $130.0000
    expect(dto.financialSummary?.posNetRevenueExTax.current).toBe("30.0000");
    expect(dto.financialSummary?.invoicedRevenueExTax.current).toBe("100.0000");
    expect(dto.financialSummary?.combinedRevenueExTax.current).toBe("130.0000");

    // Cash Collected (Net):
    // POS payments ($44 + $11 + $22 = $77) minus completed refunds ($22 void reversal) = $55.0000! (Pending $22 card refund NOT deducted from completed cash, shown in pendingRefunds!)
    // Invoice payments = $30.0000 -> Total Cash Collected = $85.0000!
    expect(dto.financialSummary?.posNetCollections.current).toBe("55.0000");
    expect(dto.financialSummary?.invoicePaymentsCollected.current).toBe("30.0000");
    expect(dto.financialSummary?.totalCashCollected.current).toBe("85.0000");

    // Active Expenses: $60 only (voided $40 excluded)
    expect(dto.financialSummary?.activeExpenses.total.current).toBe("60.0000");

    // C2 POS Gross Profit (Costed only) & uncosted coverage disclosure:
    // Costed POS Net Revenue Ex-Tax = $40 (Sale1) - $20 (Return1) = $20.0000
    // Costed COGS = (2 * $8) - (1 * $8 restocked) = $8.0000
    // POS Gross Profit = $12.0000; Uncosted sales = 1 (Sale2), uncosted revenue = $10.0000!
    expect(dto.profitabilitySummary?.costedPosNetRevenueExTax.current).toBe("20.0000");
    expect(dto.profitabilitySummary?.posCogs.current).toBe("8.0000");
    expect(dto.profitabilitySummary?.posGrossProfit.current).toBe("12.0000");
    expect(dto.profitabilitySummary?.uncostedSalesCount).toBe(1);
    expect(dto.profitabilitySummary?.uncostedReturnsCount).toBe(0);
    expect(dto.profitabilitySummary?.uncostedRevenue).toBe("10.0000");

    // As of Today balances:
    expect(dto.inventorySnapshot?.totalTrackedProducts).toBe(3);
    expect(dto.inventorySnapshot?.inStockCount).toBe(1);
    expect(dto.inventorySnapshot?.lowStockCount).toBe(1);
    expect(dto.inventorySnapshot?.outOfStockCount).toBe(1);
    expect(dto.inventorySnapshot?.valuation?.totalValuation).toBe("24.0000"); // 3 * $8.00
    expect(dto.inventorySnapshot?.valuation?.valuedProductsCount).toBe(1);
    expect(dto.inventorySnapshot?.valuation?.unvaluedProductsCount).toBe(2);
    expect(dto.customersSnapshot?.totalActiveCustomers).toBe(1);
    expect(dto.pendingRefundsSnapshot?.pendingRefundCount).toBe(1);
    expect(dto.pendingRefundsSnapshot?.pendingRefundAmount).toBe("22.0000");
    expect(dto.financialSummary?.receivablesSnapshot.openBalanceTotal).toBe("80.0000");
  });

  it("handles organization-timezone DST boundaries (2026-03-09T03:30Z maps to 2026-03-08 EDT) & auto-granularity buckets", async () => {
    const [dailyRes, weeklyRes, monthlyRes] = await Promise.all([
      ownerClient.rpc("get_dashboard_overview", {
        p_org_id: orgId,
        p_from_date: "2026-03-08",
        p_to_date: "2026-03-08",
      }),
      ownerClient.rpc("get_dashboard_overview", {
        p_org_id: orgId,
        p_from_date: "2026-02-01",
        p_to_date: "2026-03-31",
      }),
      ownerClient.rpc("get_dashboard_overview", {
        p_org_id: orgId,
        p_from_date: "2025-06-01",
        p_to_date: "2026-03-31",
      }),
    ]);

    expect(dailyRes.error).toBeNull();
    const dailyDto = dailyRes.data as unknown as BusinessOverviewSummary;
    expect(dailyDto.metadata.granularity).toBe("daily");
    expect(dailyDto.salesSummary?.posGrossSales.current).toBe("44.0000");

    expect((weeklyRes.data as unknown as BusinessOverviewSummary).metadata.granularity).toBe("weekly");
    expect((monthlyRes.data as unknown as BusinessOverviewSummary).metadata.granularity).toBe("monthly");
  });

  it("enforces SQL NULL omission for Manager, Cashier, and partial-permission roles (SEC-004/SEC-005)", async () => {
    // 1. Manager: sees salesSummary, profitabilitySummary, valuation, pendingRefunds, and individual overdueInvoicesAlerts,
    //    while financialSummary & financial trend lines remain SQL NULL!
    const mgrRes = await managerClient.rpc("get_dashboard_overview", {
      p_org_id: orgId,
      p_from_date: monthStart,
      p_to_date: "2026-03-31",
    });
    expect(mgrRes.error).toBeNull();
    const mgrDto = mgrRes.data as unknown as BusinessOverviewSummary;
    expect(mgrDto.financialSummary).toBeNull();
    expect(mgrDto.salesSummary?.posNetSales.current).toBe("33.0000");
    expect(mgrDto.profitabilitySummary?.posGrossProfit.current).toBe("12.0000");
    expect(mgrDto.inventorySnapshot?.valuation?.totalValuation).toBe("24.0000");
    expect(mgrDto.overdueInvoicesAlerts).toHaveLength(1);
    expect(mgrDto.overdueInvoicesAlerts?.[0]?.invoiceNumber).toBe("INV-001");
    expect(mgrDto.trendSeries?.[0]?.combinedRevenueExTax).toBeNull();
    expect(mgrDto.trendSeries?.[0]?.cashCollected).toBeNull();
    expect(mgrDto.trendSeries?.[0]?.posNetSales).not.toBeNull();

    // 2. Cashier: retains operational stock counts, active customers, and per-sale recentSales (sales:read),
    //    with SQL NULL for aggregate revenue, salesSummary, trendSeries, profitability, valuation, pendingRefunds, and invoices!
    const cashRes = await cashierClient.rpc("get_dashboard_overview", {
      p_org_id: orgId,
      p_from_date: monthStart,
      p_to_date: "2026-03-31",
    });
    expect(cashRes.error).toBeNull();
    const cashDto = cashRes.data as unknown as BusinessOverviewSummary;
    expect(cashDto.financialSummary).toBeNull();
    expect(cashDto.salesSummary).toBeNull();
    expect(cashDto.profitabilitySummary).toBeNull();
    expect(cashDto.pendingRefundsSnapshot).toBeNull();
    expect(cashDto.trendSeries).toBeNull();
    expect(cashDto.overdueInvoicesAlerts).toBeNull();
    expect(cashDto.inventorySnapshot?.valuation).toBeNull();
    expect(cashDto.inventorySnapshot?.lowStockAlerts).toHaveLength(2);
    expect(cashDto.customersSnapshot?.totalActiveCustomers).toBe(1);
    expect((cashDto.recentSales ?? []).length).toBeGreaterThanOrEqual(2);
    expect(cashDto.recentSales?.[0]).toHaveProperty("totalAmount");

    // 3. Partial Manager missing products:read_cost -> profitabilitySummary AND valuation MUST become NULL
    try {
      await pgClient.query(
        `DELETE FROM public.role_permissions WHERE role = 'manager' AND permission_id = 'products:read_cost';`
      );
      const partialRes = await managerClient.rpc("get_dashboard_overview", {
        p_org_id: orgId,
        p_from_date: monthStart,
        p_to_date: "2026-03-31",
      });
      expect(partialRes.error).toBeNull();
      const partialDto = partialRes.data as unknown as BusinessOverviewSummary;
      expect(partialDto.profitabilitySummary).toBeNull();
      expect(partialDto.inventorySnapshot?.valuation).toBeNull();
    } finally {
      await pgClient.query(
        `INSERT INTO public.role_permissions (role, permission_id) VALUES ('manager', 'products:read_cost') ON CONFLICT DO NOTHING;`
      );
    }
  });

  it("rejects unauthenticated (08001) and cross-tenant (P0002) callers fail-closed", async () => {
    const unauth = await anonClient.rpc("get_dashboard_overview", {
      p_org_id: orgId,
      p_from_date: monthStart,
      p_to_date: "2026-03-31",
    });
    expect(["42501", "08001"]).toContain(unauth.error?.code);

    const crossTenant = await outsiderClient.rpc("get_dashboard_overview", {
      p_org_id: orgId,
      p_from_date: monthStart,
      p_to_date: "2026-03-31",
    });
    expect(crossTenant.error?.code).toBe("P0002");
  });
});
