import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import pg from "pg";
import { randomUUID } from "crypto";
import {
  cleanupIsolatedPhase9Data,
  resolveLocalTestEnvironment,
  type LocalTestEnvironment,
} from "../../helpers/local-test-env";
import type { Database } from "@/types/database";
import type { CustomerAnalyticsReport, InventoryAnalyticsReport } from "@/types/analytics";

describe("T041 (US5): Inventory & Customer Analytics Integration, Valuation Triple-Gate & SEC-009 Read-Only Tests", () => {
  let env!: LocalTestEnvironment;
  let adminClient!: SupabaseClient<Database>;
  let pgClient!: pg.Client;

  const ts = Date.now();
  const password = "Password123!F007InvCust";
  const ownerEmail = `f007_ic_owner_${ts}@example.com`;
  const managerEmail = `f007_ic_mgr_${ts}@example.com`;
  const cashierEmail = `f007_ic_cash_${ts}@example.com`;

  let ownerId = "";
  let managerId = "";
  let cashierId = "";
  let ownerClient!: SupabaseClient<Database>;
  let managerClient!: SupabaseClient<Database>;
  let cashierClient!: SupabaseClient<Database>;
  let orgId = "";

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

    const [oRes, mRes, cRes] = await Promise.all([
      adminClient.auth.admin.createUser({ email: ownerEmail, password, email_confirm: true }),
      adminClient.auth.admin.createUser({ email: managerEmail, password, email_confirm: true }),
      adminClient.auth.admin.createUser({ email: cashierEmail, password, email_confirm: true }),
    ]);
    ownerId = oRes.data.user!.id;
    managerId = mRes.data.user!.id;
    cashierId = cRes.data.user!.id;

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'IC', 'Owner'), ($2, 'IC', 'Manager'), ($3, 'IC', 'Cashier')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerId, managerId, cashierId]
    );

    const orgRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Inv & Cust Store', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [`f007-ic-${ts}`, ownerId]
    );
    orgId = orgRes.rows[0]!.id;

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'manager', 'active'), ($1, $4, 'cashier', 'active');`,
      [orgId, ownerId, managerId, cashierId]
    );

    [ownerClient, managerClient, cashierClient] = await Promise.all([
      signIn(ownerEmail),
      signIn(managerEmail),
      signIn(cashierEmail),
    ]);

    // Seed 3 active products (valued in-stock, low-stock unvalued, out-of-stock) + 1 archived product
    const pValuedId = randomUUID();
    const pUnvaluedLowId = randomUUID();
    const pOosId = randomUUID();
    const pArchId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.products (id, organization_id, name, sku, selling_price, unit_of_measure, status, created_by, updated_by, archived_at, archived_by)
       VALUES
         ($1, $5, 'Valued Tea', 'VT-1', 25.0000, 'pack', 'active', $6, $6, NULL, NULL),
         ($2, $5, 'Unvalued Cup', 'UC-1', 15.0000, 'piece', 'active', $6, $6, NULL, NULL),
         ($3, $5, 'Out Of Stock Mug', 'OM-1', 20.0000, 'piece', 'active', $6, $6, NULL, NULL),
         ($4, $5, 'Archived Item', 'AR-1', 10.0000, 'piece', 'archived', $6, $6, now(), $6);`,
      [pValuedId, pUnvaluedLowId, pOosId, pArchId, orgId, ownerId]
    );
    const invValuedId = (
      await pgClient.query<{ id: string }>(
        `UPDATE public.inventory SET quantity = 10.0000, reorder_point = 3.0000 WHERE organization_id = $1 AND product_id = $2 RETURNING id;`,
        [orgId, pValuedId]
      )
    ).rows[0]!.id;
    const invUnvaluedLowId = (
      await pgClient.query<{ id: string }>(
        `UPDATE public.inventory SET quantity = 2.0000, reorder_point = 5.0000 WHERE organization_id = $1 AND product_id = $2 RETURNING id;`,
        [orgId, pUnvaluedLowId]
      )
    ).rows[0]!.id;
    await pgClient.query(
      `UPDATE public.inventory SET quantity = 0.0000, reorder_point = 2.0000 WHERE organization_id = $1 AND product_id = $2;`,
      [orgId, pOosId]
    );
    await pgClient.query(
      `INSERT INTO public.product_costs (organization_id, product_id, cost_price) VALUES ($1, $2, 12.5000);`,
      [orgId, pValuedId]
    );

    // Seed movements across movement types (initial, restock, adjustment, damage, loss, internal_use, sale, return)
    const mvSaleId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.stock_movements (id, organization_id, product_id, inventory_id, movement_type, quantity_before, quantity_delta, quantity_after, reason, created_by, created_at)
       VALUES
         (gen_random_uuid(), $2, $3, $5, 'initial', 0.0000, 10.0000, 10.0000, 'Open stock', $7, '2026-03-01T10:00:00Z'),
         (gen_random_uuid(), $2, $3, $5, 'restock', 10.0000, 5.0000, 15.0000, 'Supplier restock', $7, '2026-03-02T10:00:00Z'),
         (gen_random_uuid(), $2, $3, $5, 'damage', 15.0000, -1.0000, 14.0000, 'Damaged unit', $7, '2026-03-03T10:00:00Z'),
         (gen_random_uuid(), $2, $3, $5, 'loss', 14.0000, -1.0000, 13.0000, 'Shrinkage', $7, '2026-03-04T10:00:00Z'),
         (gen_random_uuid(), $2, $3, $5, 'internal_use', 13.0000, -1.0000, 12.0000, 'Store sample', $7, '2026-03-05T10:00:00Z'),
         ($1, $2, $3, $5, 'sale', 12.0000, -2.0000, 10.0000, 'POS sale', $7, '2026-03-06T10:00:00Z'),
         (gen_random_uuid(), $2, $4, $6, 'adjustment', 1.0000, 1.0000, 2.0000, 'Cycle adjustment', $7, '2026-03-07T10:00:00Z');`,
      [mvSaleId, orgId, pValuedId, pUnvaluedLowId, invValuedId, invUnvaluedLowId, ownerId]
    );

    // Seed customers: 1 new active buyer, 1 active no-purchase customer, 1 archived historical buyer + walk-in sale
    const cActiveBuyerId = randomUUID();
    const cSilentId = randomUUID();
    const cArchBuyerId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.customers (id, organization_id, name, email, status, created_at)
       VALUES
         ($1, $4, 'Active Maya', 'maya@example.com', 'active', '2026-03-05T10:00:00Z'),
         ($2, $4, 'Silent Sam', 'sam@example.com', 'active', '2026-02-01T10:00:00Z'),
         ($3, $4, 'Archived Leo', 'leo@example.com', 'archived', '2026-01-10T10:00:00Z');`,
      [cActiveBuyerId, cSilentId, cArchBuyerId, orgId]
    );

    const sCustId = randomUUID();
    const sArchCustId = randomUUID();
    const sWalkInId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sales (id, organization_id, sale_number, customer_id, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash, created_at)
       VALUES
         ($1, $4, 'IC-S1', $5, $7, 50.0000, 0.0000, 50.0000, 'USD', 'completed', 'paid', gen_random_uuid(), 'ics1', '2026-03-08T10:00:00Z'),
         ($2, $4, 'IC-S2', $6, $7, 30.0000, 0.0000, 30.0000, 'USD', 'completed', 'paid', gen_random_uuid(), 'ics2', '2026-03-09T10:00:00Z'),
         ($3, $4, 'IC-WALK', NULL, $7, 20.0000, 0.0000, 20.0000, 'USD', 'completed', 'paid', gen_random_uuid(), 'icw1', '2026-03-10T10:00:00Z');`,
      [sCustId, sArchCustId, sWalkInId, orgId, cActiveBuyerId, cArchBuyerId, ownerId]
    );

    await pgClient.query(
      `INSERT INTO public.invoices (organization_id, invoice_number, customer_id, customer_name_snapshot, issue_date, due_date, status, currency, subtotal, taxable_amount, tax_amount, total_amount, paid_amount, outstanding_balance, issued_at, issued_by, draft_idempotency_key, draft_idempotency_hash, created_by)
       VALUES ($1, 'INV-IC-1', $2, 'Active Maya', '2026-03-11', '2026-03-25', 'issued', 'USD', 200.0000, 200.0000, 0.0000, 200.0000, 0.0000, 200.0000, now(), $3, gen_random_uuid(), 'icinv1', $3);`,
      [orgId, cActiveBuyerId, ownerId]
    );
  });

  afterAll(async () => {
    try {
      if (orgId) {
        await pgClient.query(`DELETE FROM public.payments WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.sale_items WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.sales WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.stock_movements WHERE organization_id = $1;`, [orgId]);
        await cleanupIsolatedPhase9Data({
          pgClient,
          adminClient,
          orgIds: [orgId],
          nonOwnerUserIds: [managerId, cashierId],
        });
      }
    } finally {
      await pgClient?.end().catch(() => null);
    }
  });

  it("reconciles inventory snapshot, movement totals, valuation triple-gate & read-only table integrity", async () => {
    const beforeCounts = await pgClient.query<{ inv_cnt: string; mv_cnt: string }>(
      `SELECT (SELECT COUNT(*)::text FROM public.inventory WHERE organization_id = $1) AS inv_cnt,
              (SELECT COUNT(*)::text FROM public.stock_movements WHERE organization_id = $1) AS mv_cnt;`,
      [orgId]
    );

    const { data, error } = await ownerClient.rpc("get_inventory_analytics_report", {
      p_org_id: orgId,
      p_from_date: "2026-03-01",
      p_to_date: "2026-03-31",
      p_granularity: "daily",
      p_include_archived: false,
    });
    expect(error).toBeNull();
    const inv = data as unknown as InventoryAnalyticsReport;

    // Snapshot: 3 active tracked (1 in_stock qty 10, 1 low_stock qty 2, 1 out_of_stock qty 0); 12 units on hand!
    expect(inv.snapshot.totalTrackedProducts).toBe(3);
    expect(inv.snapshot.inStockCount).toBe(1);
    expect(inv.snapshot.lowStockCount).toBe(1);
    expect(inv.snapshot.outOfStockCount).toBe(1);
    expect(inv.snapshot.totalOnHandUnits).toBe("12.0000");

    // Valuation: 10 units * $12.50 = $125.0000, 1 valued, 2 unvalued!
    expect(inv.snapshot.valuation?.totalValuation).toBe("125.0000");
    expect(inv.snapshot.valuation?.valuedProductsCount).toBe(1);
    expect(inv.snapshot.valuation?.unvaluedProductsCount).toBe(2);

    // Movement summary FM-18: stock-in (10 + 5 + 1 = 16.0000), stock-out (1 + 1 + 1 + 2 = 5.0000), 7 movements!
    expect(inv.movementSummary?.movementCount).toBe(7);
    expect(inv.movementSummary?.stockInUnits).toBe("16.0000");
    expect(inv.movementSummary?.stockOutUnits).toBe("5.0000");

    // Triple-gate valuation check: strip products:read_cost from manager -> valuation MUST become null while counts stay!
    try {
      await pgClient.query(
        `DELETE FROM public.role_permissions WHERE role = 'manager' AND permission_id = 'products:read_cost';`
      );
      const mgrNoCost = await managerClient.rpc("get_inventory_analytics_report", {
        p_org_id: orgId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
      });
      expect(mgrNoCost.error).toBeNull();
      const mgrInv = mgrNoCost.data as unknown as InventoryAnalyticsReport;
      expect(mgrInv.snapshot.valuation).toBeNull();
      expect(mgrInv.valuationRows.every((r) => r.costPrice === null && r.lineValuation === null)).toBe(true);
    } finally {
      await pgClient.query(
        `INSERT INTO public.role_permissions (role, permission_id) VALUES ('manager', 'products:read_cost') ON CONFLICT DO NOTHING;`
      );
    }

    // Read-only invariant: inventory & stock_movements unchanged!
    const afterCounts = await pgClient.query<{ inv_cnt: string; mv_cnt: string }>(
      `SELECT (SELECT COUNT(*)::text FROM public.inventory WHERE organization_id = $1) AS inv_cnt,
              (SELECT COUNT(*)::text FROM public.stock_movements WHERE organization_id = $1) AS mv_cnt;`,
      [orgId]
    );
    expect(afterCounts.rows[0]).toEqual(beforeCounts.rows[0]);
  });

  it("reconciles active vs archived customers, walk-in isolation, and invoicedBilledTotal financial gate", async () => {
    const [ownRes, mgrRes, cashRes] = await Promise.all([
      ownerClient.rpc("get_customer_analytics_report", {
        p_org_id: orgId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
      }),
      managerClient.rpc("get_customer_analytics_report", {
        p_org_id: orgId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
      }),
      cashierClient.rpc("get_customer_analytics_report", {
        p_org_id: orgId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
      }),
    ]);

    expect(ownRes.error).toBeNull();
    expect(mgrRes.error).toBeNull();
    expect(cashRes.error?.code).toBe("42501");

    const own = ownRes.data as unknown as CustomerAnalyticsReport;
    const mgr = mgrRes.data as unknown as CustomerAnalyticsReport;

    // Active count = 2 (Maya + Sam, Archived Leo excluded!); newCustomers in March = 1 (Maya)
    expect(own.summary.totalActiveCustomers).toBe(2);
    expect(own.summary.newCustomers).toBe(1);
    expect(own.summary.activeBuyingCustomers).toBe(2); // Maya + Leo historical purchase

    // Walk-in isolated cleanly: $20
    expect(own.summary.walkInSummary.transactionCount).toBe(1);
    expect(own.summary.walkInSummary.netPosSpend).toBe("20.0000");

    // Archived Leo appears in leaderboard with status = 'archived'; Maya has invoicedBilledTotal = $200 for Owner, null for Manager!
    const leoRow = own.rows.find((r) => r.name === "Archived Leo");
    const mayaRow = own.rows.find((r) => r.name === "Active Maya");
    const mayaMgrRow = mgr.rows.find((r) => r.name === "Active Maya");
    expect(leoRow?.status).toBe("archived");
    expect(mayaRow?.invoicedBilledTotal).toBe("200.0000");
    expect(mayaMgrRow?.invoicedBilledTotal).toBeNull();
  });

  it("reconciles NY DST movement buckets (daily/weekly/monthly) via width_bucket and deferred name/valuation sorting", async () => {
    let nyOrgId = "";

    try {
      const oRes = await pgClient.query<{ id: string }>(
        `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
         VALUES ('NY DST Store', $1, 'USD', 'America/New_York', 'retail', 'US', true, $2) RETURNING id;`,
        [`f007-ic-ny-${ts}`, ownerId]
      );
      nyOrgId = oRes.rows[0]!.id;
      await pgClient.query(
        `INSERT INTO public.organization_memberships (organization_id, user_id, role, status) VALUES ($1, $2, 'owner', 'active');`,
        [nyOrgId, ownerId]
      );

      const pAlpha = randomUUID();
      const pZeta = randomUUID();
      await pgClient.query(
        `INSERT INTO public.products (id, organization_id, name, sku, selling_price, unit_of_measure, status, created_by, updated_by)
         VALUES
           ($1, $3, 'Alpha Matcha', 'AM-1', 20.0000, 'pack', 'active', $4, $4),
           ($2, $3, 'Zeta Kettle', 'ZK-1', 40.0000, 'piece', 'active', $4, $4);`,
        [pAlpha, pZeta, nyOrgId, ownerId]
      );
      const invAlpha = (
        await pgClient.query<{ id: string }>(
          `UPDATE public.inventory SET quantity = 0.0000, reorder_point = 2.0000 WHERE organization_id = $1 AND product_id = $2 RETURNING id;`,
          [nyOrgId, pAlpha]
        )
      ).rows[0]!.id;
      const invZeta = (
        await pgClient.query<{ id: string }>(
          `UPDATE public.inventory SET quantity = 4.0000, reorder_point = 10.0000 WHERE organization_id = $1 AND product_id = $2 RETURNING id;`,
          [nyOrgId, pZeta]
        )
      ).rows[0]!.id;
      await pgClient.query(
        `INSERT INTO public.product_costs (organization_id, product_id, cost_price) VALUES ($1, $2, 10.0000), ($1, $3, 15.0000);`,
        [nyOrgId, pAlpha, pZeta]
      );

      // Movements across US spring-forward DST night (2026-03-08: 04:30 UTC = 23:30 EST Mar 7; 08:30 UTC = 04:30 EDT Mar 8)
      // and US fall-back DST night (2026-11-01: 05:30 UTC = 01:30 EDT Nov 1)
      await pgClient.query(
        `INSERT INTO public.stock_movements (organization_id, product_id, inventory_id, movement_type, quantity_before, quantity_delta, quantity_after, reason, created_by, created_at)
         VALUES
           ($1, $2, $4, 'restock', 0.0000, 3.0000, 3.0000, 'Spring EST Mar 7', $6, '2026-03-08T04:30:00Z'),
           ($1, $3, $5, 'sale', 5.0000, -1.0000, 4.0000, 'Spring EDT Mar 8', $6, '2026-03-08T08:30:00Z'),
           ($1, $2, $4, 'restock', 3.0000, 2.0000, 5.0000, 'Fall DST Nov 1', $6, '2026-11-01T05:30:00Z');`,
        [nyOrgId, pAlpha, pZeta, invAlpha, invZeta, ownerId]
      );

      const [dailyRes, weeklyRes, monthlyRes, nameSortDescRes] = await Promise.all([
        ownerClient.rpc("get_inventory_analytics_report", {
          p_org_id: nyOrgId,
          p_from_date: "2026-03-06",
          p_to_date: "2026-03-10",
          p_granularity: "daily",
        }),
        ownerClient.rpc("get_inventory_analytics_report", {
          p_org_id: nyOrgId,
          p_from_date: "2026-03-02",
          p_to_date: "2026-03-15",
          p_granularity: "weekly",
        }),
        ownerClient.rpc("get_inventory_analytics_report", {
          p_org_id: nyOrgId,
          p_from_date: "2026-10-01",
          p_to_date: "2026-11-30",
          p_granularity: "monthly",
        }),
        ownerClient.rpc("get_inventory_analytics_report", {
          p_org_id: nyOrgId,
          p_from_date: "2026-03-06",
          p_to_date: "2026-03-10",
          p_sort_by: "name",
          p_sort_dir: "desc",
        }),
      ]);

      expect(dailyRes.error).toBeNull();
      expect(weeklyRes.error).toBeNull();
      expect(monthlyRes.error).toBeNull();
      expect(nameSortDescRes.error).toBeNull();

      const daily = dailyRes.data as unknown as InventoryAnalyticsReport;
      expect(daily.movementSummary?.trendSeries).toHaveLength(5);
      expect(daily.movementSummary?.trendSeries.find((b) => b.bucketKey === "2026-03-07")?.stockInUnits).toBe("3.0000");
      expect(daily.movementSummary?.trendSeries.find((b) => b.bucketKey === "2026-03-08")?.stockOutUnits).toBe("1.0000");
      expect(daily.movementSummary?.trendSeries.find((b) => b.bucketKey === "2026-03-09")?.movementCount).toBe(0);

      // out_of_stock Alpha Matcha must sort ahead of low_stock Zeta Kettle in lowStockPriorityRows
      expect(daily.lowStockPriorityRows.map((r) => r.name)).toEqual(["Alpha Matcha", "Zeta Kettle"]);

      const weekly = weeklyRes.data as unknown as InventoryAnalyticsReport;
      expect(weekly.movementSummary?.trendSeries).toHaveLength(2);
      expect(weekly.movementSummary?.stockInUnits).toBe("3.0000");
      expect(weekly.movementSummary?.stockOutUnits).toBe("1.0000");

      const monthly = monthlyRes.data as unknown as InventoryAnalyticsReport;
      expect(monthly.movementSummary?.trendSeries.find((b) => b.bucketKey === "2026-11")?.stockInUnits).toBe("2.0000");

      const nameSorted = nameSortDescRes.data as unknown as InventoryAnalyticsReport;
      expect(nameSorted.valuationRows.map((r) => r.name)).toEqual(["Zeta Kettle", "Alpha Matcha"]);
    } finally {
      if (nyOrgId) {
        await pgClient.query(`DELETE FROM public.stock_movements WHERE organization_id = $1;`, [nyOrgId]);
        await cleanupIsolatedPhase9Data({ pgClient, adminClient, orgIds: [nyOrgId], nonOwnerUserIds: [] });
      }
    }
  });
});
