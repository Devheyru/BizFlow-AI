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
import type { PosProfitabilityReport, SalesAnalyticsReport } from "@/types/analytics";

describe("T036 (US4): get_pos_profitability_report Integration, Cross-Period Uncosted Return & Dual-Cost Security Tests", () => {
  let env!: LocalTestEnvironment;
  let adminClient!: SupabaseClient<Database>;
  let pgClient!: pg.Client;

  const ts = Date.now();
  const password = "Password123!F007Prof";
  const ownerEmail = `f007_prof_owner_${ts}@example.com`;
  const managerEmail = `f007_prof_mgr_${ts}@example.com`;
  const cashierEmail = `f007_prof_cash_${ts}@example.com`;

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
       VALUES ($1, 'Prof', 'Owner'), ($2, 'Prof', 'Manager'), ($3, 'Prof', 'Cashier')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerId, managerId, cashierId]
    );

    const orgRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Profitability Store', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [`f007-prof-${ts}`, ownerId]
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

    // Seed costed product & uncosted product
    const pCostedId = randomUUID();
    const pUncostedId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.products (id, organization_id, name, sku, selling_price, unit_of_measure, status, created_by, updated_by)
       VALUES
         ($1, $3, 'Costed Widget', 'CW-1', 50.0000, 'piece', 'active', $4, $4),
         ($2, $3, 'Uncosted Gizmo', 'UG-1', 30.0000, 'piece', 'active', $4, $4);`,
      [pCostedId, pUncostedId, orgId, ownerId]
    );
    const invCostedId = (
      await pgClient.query<{ id: string }>(
        `UPDATE public.inventory SET quantity = 100.0000 WHERE organization_id = $1 AND product_id = $2 RETURNING id;`,
        [orgId, pCostedId]
      )
    ).rows[0]!.id;
    const invUncostedId = (
      await pgClient.query<{ id: string }>(
        `UPDATE public.inventory SET quantity = 100.0000 WHERE organization_id = $1 AND product_id = $2 RETURNING id;`,
        [orgId, pUncostedId]
      )
    ).rows[0]!.id;

    const mvC = randomUUID();
    const mvU1 = randomUUID();
    const mvU2 = randomUUID();
    await pgClient.query(
      `INSERT INTO public.stock_movements (id, organization_id, product_id, inventory_id, movement_type, quantity_before, quantity_delta, quantity_after, reason, created_by)
       VALUES
         ($1, $4, $5, $7, 'sale', 105.0000, -5.0000, 100.0000, 'Sale costed', $9),
         ($2, $4, $6, $8, 'sale', 102.0000, -2.0000, 100.0000, 'Sale uncosted 1', $9),
         ($3, $4, $6, $8, 'sale', 102.0000, -2.0000, 100.0000, 'Sale uncosted 2', $9);`,
      [mvC, mvU1, mvU2, orgId, pCostedId, pUncostedId, invCostedId, invUncostedId, ownerId]
    );

    // 1. In-period Costed Sale (2026-03-10): qty 4 @ $50 ex-tax = $200 rev, unit_cost = $20 => $80 COGS.
    //    Followed by 2 returns in period:
    //      - Return A: qty 1 restocked (restock_to_inventory = true): deducts $50 rev & deducts $20 COGS!
    //      - Return B: qty 1 damaged (restock_to_inventory = false): deducts $50 rev & keeps $20 COGS (net costed rev = $100, COGS = $60, Gross Profit = $40)!
    const sCostedId = randomUUID();
    const siCostedId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sales (id, organization_id, sale_number, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash, created_at)
       VALUES ($1, $2, 'PROF-C1', $3, 200.0000, 20.0000, 220.0000, 'USD', 'partially_returned', 'partially_refunded', gen_random_uuid(), 'pc1', '2026-03-10T12:00:00Z');`,
      [sCostedId, orgId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.sale_items (id, organization_id, sale_id, product_id, quantity, unit_price, unit_cost, taxable_amount, allocated_tax_amount, total_price, movement_id)
       VALUES ($1, $2, $3, $4, 4.0000, 50.0000, 20.0000, 200.0000, 20.0000, 220.0000, $5);`,
      [siCostedId, orgId, sCostedId, pCostedId, mvC]
    );
    const retRestockId = randomUUID();
    const retDamageId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sale_returns (id, organization_id, sale_id, return_number, reason, total_refund_amount, idempotency_key, idempotency_hash, created_by, created_at)
       VALUES
         ($1, $3, $4, 'PR-R1', 'Unopened box', 55.0000, gen_random_uuid(), 'pr1', $5, '2026-03-12T12:00:00Z'),
         ($2, $3, $4, 'PR-R2', 'Damaged unit', 55.0000, gen_random_uuid(), 'pr2', $5, '2026-03-13T12:00:00Z');`,
      [retRestockId, retDamageId, orgId, sCostedId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.sale_return_items (organization_id, return_id, sale_id, sale_item_id, product_id, quantity, refund_amount, restock_to_inventory, created_at)
       VALUES
         ($1, $2, $4, $5, $6, 1.0000, 55.0000, true, '2026-03-12T12:00:00Z'),
         ($1, $3, $4, $5, $6, 1.0000, 55.0000, false, '2026-03-13T12:00:00Z');`,
      [orgId, retRestockId, retDamageId, sCostedId, siCostedId, pCostedId]
    );

    // 2. In-period Uncosted Sale (2026-03-14): unit_cost NULL, $60 ex-tax -> uncostedSalesCount = 1, uncostedRevenue += $60
    const sUncostedId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sales (id, organization_id, sale_number, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash, created_at)
       VALUES ($1, $2, 'PROF-U1', $3, 60.0000, 6.0000, 66.0000, 'USD', 'completed', 'paid', gen_random_uuid(), 'pu1', '2026-03-14T12:00:00Z');`,
      [sUncostedId, orgId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.sale_items (organization_id, sale_id, product_id, quantity, unit_price, unit_cost, taxable_amount, allocated_tax_amount, total_price, movement_id)
       VALUES ($1, $2, $3, 2.0000, 30.0000, NULL, 60.0000, 6.0000, 66.0000, $4);`,
      [orgId, sUncostedId, pUncostedId, mvU1]
    );

    // 3. Prior-period (2026-02-15) Uncosted Sale returned INSIDE March 2026 (2026-03-15):
    //    -$30 ex-tax => must increment uncostedReturnsCount = 1 cleanly and subtract $30 from uncostedRevenue ($60 - $30 = $30) so costed + uncosted == FM-04 ($100 + $30 = $130)!
    const sPriorUncostedId = randomUUID();
    const siPriorUncostedId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sales (id, organization_id, sale_number, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash, created_at)
       VALUES ($1, $2, 'PROF-PU1', $3, 60.0000, 6.0000, 66.0000, 'USD', 'partially_returned', 'partially_refunded', gen_random_uuid(), 'ppu1', '2026-02-15T12:00:00Z');`,
      [sPriorUncostedId, orgId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.sale_items (id, organization_id, sale_id, product_id, quantity, unit_price, unit_cost, taxable_amount, allocated_tax_amount, total_price, movement_id)
       VALUES ($1, $2, $3, $4, 2.0000, 30.0000, NULL, 60.0000, 6.0000, 66.0000, $5);`,
      [siPriorUncostedId, orgId, sPriorUncostedId, pUncostedId, mvU2]
    );
    const retCrossId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sale_returns (id, organization_id, sale_id, return_number, reason, total_refund_amount, idempotency_key, idempotency_hash, created_by, created_at)
       VALUES ($1, $2, $3, 'PR-CROSS-1', 'Cross-period uncosted return', 33.0000, gen_random_uuid(), 'prcross1', $4, '2026-03-15T12:00:00Z');`,
      [retCrossId, orgId, sPriorUncostedId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.sale_return_items (organization_id, return_id, sale_id, sale_item_id, product_id, quantity, refund_amount, restock_to_inventory, created_at)
       VALUES ($1, $2, $3, $4, $5, 1.0000, 33.0000, true, '2026-03-15T12:00:00Z');`,
      [orgId, retCrossId, sPriorUncostedId, siPriorUncostedId, pUncostedId]
    );

    // 4. Active operating expense ($25): visible in separateOperatingExpensesTotal ONLY for Owner, NULL for Manager!
    const expCatId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.expense_categories (id, organization_id, name, status, created_by)
       VALUES ($1, $2, 'Ops', 'active', $3);`,
      [expCatId, orgId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.expenses (organization_id, expense_number, category_id, title, net_amount, tax_amount, total_amount, currency, expense_date, lifecycle_status, payment_status, payment_date, payment_method, paid_at, paid_by, idempotency_key, idempotency_hash, created_by)
       VALUES ($1, 'EXP-P1', $2, 'Supplies', 25.0000, 0.0000, 25.0000, 'USD', '2026-03-16', 'active', 'paid', '2026-03-16', 'cash', now(), $3, gen_random_uuid(), 'epp1', $3);`,
      [orgId, expCatId, ownerId]
    );
  });

  afterAll(async () => {
    try {
      if (orgId) {
        await pgClient.query(`UPDATE public.refunds SET parent_refund_id = NULL WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.refunds WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.sale_return_items WHERE organization_id = $1;`, [orgId]);
        await pgClient.query(`DELETE FROM public.sale_returns WHERE organization_id = $1;`, [orgId]);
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

  it("reconciles restocked vs non-restocked COGS, cross-period uncosted return, costed+uncosted=FM-04, zero Net Profit & Manager expense omission", async () => {
    const [ownProfRes, ownSalesRes, mgrProfRes] = await Promise.all([
      ownerClient.rpc("get_pos_profitability_report", {
        p_org_id: orgId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
      }),
      ownerClient.rpc("get_sales_analytics_report", {
        p_org_id: orgId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
      }),
      managerClient.rpc("get_pos_profitability_report", {
        p_org_id: orgId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
      }),
    ]);

    expect(ownProfRes.error).toBeNull();
    expect(ownSalesRes.error).toBeNull();
    expect(mgrProfRes.error).toBeNull();

    const prof = ownProfRes.data as unknown as PosProfitabilityReport;
    const sales = ownSalesRes.data as unknown as SalesAnalyticsReport;
    const mgrProf = mgrProfRes.data as unknown as PosProfitabilityReport;

    // Costed rev = $200 - $50 - $50 = $100; COGS = $80 - $20 (restocked) = $60 -> Gross Profit = $40 (40.0%)!
    expect(prof.summary.costedPosNetRevenueExTax).toBe("100.0000");
    expect(prof.summary.posCogs).toBe("60.0000");
    expect(prof.summary.posGrossProfit).toBe("40.0000");
    expect(prof.summary.posGrossMarginPct).toBe(40);

    // Uncosted disclosure: 1 uncosted sale ($60) + 1 cross-period uncosted return (-$30) -> $30 uncostedRevenue
    expect(prof.summary.uncostedSalesCount).toBe(1);
    expect(prof.summary.uncostedReturnsCount).toBe(1);
    expect(prof.summary.uncostedRevenue).toBe("30.0000");

    // Invariant: costed + uncosted == FM-04 posNetRevenueExTax ($100 + $30 == $130)
    expect(Number(prof.summary.costedPosNetRevenueExTax) + Number(prof.summary.uncostedRevenue)).toBe(
      Number(sales.summary.posNetRevenueExTax)
    );

    // Zero Accounting Net Profit (FM-16): separateOperatingExpensesTotal is shown separately for Owner, null for Manager!
    expect(prof.summary).not.toHaveProperty("netProfit");
    expect(prof.separateOperatingExpensesTotal).toBe("25.0000");
    expect(mgrProf.separateOperatingExpensesTotal).toBeNull();
  });

  it("denies Cashier and fails closed (42501) when ANY single one of the 5 profitability permissions is missing", async () => {
    const cashDeny = await cashierClient.rpc("get_pos_profitability_report", {
      p_org_id: orgId,
      p_from_date: "2026-03-01",
      p_to_date: "2026-03-31",
    });
    expect(cashDeny.error?.code).toBe("42501");

    const requiredPerms = [
      "analytics:profitability",
      "inventory:read_valuation",
      "products:read_cost",
      "sales:read",
      "reports:read",
    ];

    for (const missingPerm of requiredPerms) {
      try {
        await pgClient.query(
          `DELETE FROM public.role_permissions WHERE role = 'manager' AND permission_id = $1;`,
          [missingPerm]
        );
        const denied = await managerClient.rpc("get_pos_profitability_report", {
          p_org_id: orgId,
          p_from_date: "2026-03-01",
          p_to_date: "2026-03-31",
        });
        expect(denied.error?.code, `Expected 42501 when missing ${missingPerm}`).toBe("42501");
      } finally {
        await pgClient.query(
          `INSERT INTO public.role_permissions (role, permission_id) VALUES ('manager', $1) ON CONFLICT DO NOTHING;`,
          [missingPerm]
        );
      }
    }
  });

  it("verifies zero-returns v_has_returns fast path and deterministic >25 product pagination & category Hash Join reconciliation", async () => {
    const bulkEmail = `f007_prof_bulk_${ts}@example.com`;
    const uRes = await adminClient.auth.admin.createUser({ email: bulkEmail, password, email_confirm: true });
    const bulkUid = uRes.data.user!.id;
    let bulkOrgId = "";

    try {
      await pgClient.query(
        `INSERT INTO public.profiles (id, first_name, last_name) VALUES ($1, 'Bulk', 'Owner') ON CONFLICT (id) DO NOTHING;`,
        [bulkUid]
      );
      const oRes = await pgClient.query<{ id: string }>(
        `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
         VALUES ('Bulk Prof Store', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
        [`f007-prof-bulk-${ts}`, bulkUid]
      );
      bulkOrgId = oRes.rows[0]!.id;
      await pgClient.query(
        `INSERT INTO public.organization_memberships (organization_id, user_id, role, status) VALUES ($1, $2, 'owner', 'active');`,
        [bulkOrgId, bulkUid]
      );

      const client = await signIn(bulkEmail);
      const catId = randomUUID();
      await pgClient.query(
        `INSERT INTO public.product_categories (id, organization_id, name, status, created_by, updated_by)
         VALUES ($1, $2, 'Hardware', 'active', $3, $3);`,
        [catId, bulkOrgId, bulkUid]
      );

      // Seed 26 costed products with distinct gross profit ($1..$26) and zero returns
      await pgClient.query(
        `INSERT INTO public.products (organization_id, category_id, name, sku, selling_price, unit_of_measure, status, created_by, updated_by)
         SELECT $1, $2, 'Item ' || lpad(g::text, 2, '0'), 'ITM-' || g, 10.0000 + g, 'piece', 'active', $3, $3
         FROM generate_series(1, 26) AS g;`,
        [bulkOrgId, catId, bulkUid]
      );
      await pgClient.query(
        `WITH prod AS (
           SELECT p.id AS pid, i.id AS iid, row_number() OVER (ORDER BY p.name ASC)::int AS idx
           FROM public.products p JOIN public.inventory i ON i.organization_id = p.organization_id AND i.product_id = p.id
           WHERE p.organization_id = $1
         ),
         gen AS (
           SELECT pid, iid, idx, gen_random_uuid() AS sid, gen_random_uuid() AS mid
           FROM prod
         ),
         ins_mv AS (
           INSERT INTO public.stock_movements (id, organization_id, product_id, inventory_id, movement_type, quantity_before, quantity_delta, quantity_after, reason, created_by, created_at)
           SELECT mid, $1, pid, iid, 'sale', 10, -1, 9, 'Bulk sale', $2, '2026-04-05T12:00:00Z' FROM gen
         ),
         ins_s AS (
           INSERT INTO public.sales (id, organization_id, sale_number, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash, created_at)
           SELECT sid, $1, 'BP-' || idx, $2, 10.0000 + idx, 0.0000, 10.0000 + idx, 'USD', 'completed', 'paid', gen_random_uuid(), 'bp-' || idx, '2026-04-05T12:00:00Z' FROM gen
         )
         INSERT INTO public.sale_items (organization_id, sale_id, product_id, quantity, unit_price, unit_cost, taxable_amount, allocated_tax_amount, total_price, movement_id)
         SELECT $1, sid, pid, 1.0000, 10.0000 + idx, 10.0000, 10.0000 + idx, 0.0000, 10.0000 + idx, mid FROM gen;`,
        [bulkOrgId, bulkUid]
      );

      const [page1Res, page2Res, nameAscRes] = await Promise.all([
        client.rpc("get_pos_profitability_report", {
          p_org_id: bulkOrgId,
          p_from_date: "2026-04-01",
          p_to_date: "2026-04-30",
          p_sort_by: "gross_profit",
          p_sort_dir: "desc",
          p_page: 1,
          p_page_size: 20,
        }),
        client.rpc("get_pos_profitability_report", {
          p_org_id: bulkOrgId,
          p_from_date: "2026-04-01",
          p_to_date: "2026-04-30",
          p_sort_by: "gross_profit",
          p_sort_dir: "desc",
          p_page: 2,
          p_page_size: 20,
        }),
        client.rpc("get_pos_profitability_report", {
          p_org_id: bulkOrgId,
          p_from_date: "2026-04-01",
          p_to_date: "2026-04-30",
          p_sort_by: "name",
          p_sort_dir: "asc",
          p_page: 1,
          p_page_size: 5,
        }),
      ]);

      expect(page1Res.error).toBeNull();
      expect(page2Res.error).toBeNull();
      expect(nameAscRes.error).toBeNull();

      const p1 = page1Res.data as unknown as PosProfitabilityReport;
      const p2 = page2Res.data as unknown as PosProfitabilityReport;
      const nameAsc = nameAscRes.data as unknown as PosProfitabilityReport;

      // Total rev = sum_{1..26}(10+i) = 260 + 351 = 611.0000; COGS = 260.0000; Gross profit = 351.0000
      expect(p1.summary.costedPosNetRevenueExTax).toBe("611.0000");
      expect(p1.summary.posCogs).toBe("260.0000");
      expect(p1.summary.posGrossProfit).toBe("351.0000");
      expect(p1.summary.uncostedSalesCount).toBe(0);
      expect(p1.summary.uncostedReturnsCount).toBe(0);
      expect(p1.categoryBreakdown).toHaveLength(1);
      expect(p1.categoryBreakdown[0]?.posGrossProfit).toBe("351.0000");

      expect(p1.totalCount).toBe(26);
      expect(p1.rows).toHaveLength(20);
      expect(p1.rows[0]?.name).toBe("Item 26");
      expect(p2.rows).toHaveLength(6);
      expect(p2.rows[0]?.name).toBe("Item 06");
      expect(p2.rows[5]?.name).toBe("Item 01");
      expect(nameAsc.rows.map((r) => r.name)).toEqual(["Item 01", "Item 02", "Item 03", "Item 04", "Item 05"]);
    } finally {
      if (bulkOrgId) {
        await pgClient.query(`DELETE FROM public.sale_items WHERE organization_id = $1;`, [bulkOrgId]);
        await pgClient.query(`DELETE FROM public.sales WHERE organization_id = $1;`, [bulkOrgId]);
        await pgClient.query(`DELETE FROM public.stock_movements WHERE organization_id = $1;`, [bulkOrgId]);
        await cleanupIsolatedPhase9Data({ pgClient, adminClient, orgIds: [bulkOrgId], nonOwnerUserIds: [] });
      }
    }
  });
});
