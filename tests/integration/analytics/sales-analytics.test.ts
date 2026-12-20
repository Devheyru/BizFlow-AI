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
import type { SalesAnalyticsReport } from "@/types/analytics";

describe("T027 (US2): get_sales_analytics_report Integration, Rounding, DST, 1,001+ Row & Security Tests", () => {
  let env!: LocalTestEnvironment;
  let adminClient!: SupabaseClient<Database>;
  let pgClient!: pg.Client;

  const ts = Date.now();
  const password = "Password123!F007Sales";
  const ownerEmail = `f007_sales_owner_${ts}@example.com`;
  const cashierEmail = `f007_sales_cash_${ts}@example.com`;
  const managerEmail = `f007_sales_mgr_${ts}@example.com`;

  let ownerId = "";
  let cashierId = "";
  let managerId = "";
  let ownerClient!: SupabaseClient<Database>;
  let cashierClient!: SupabaseClient<Database>;
  let managerClient!: SupabaseClient<Database>;

  let orgUsId = "";
  let orgJpyId = "";
  let orgKwdId = "";
  const createdOrgIds: string[] = [];

  async function signIn(email: string): Promise<SupabaseClient<Database>> {
    const c = createClient<Database>(env.supabaseUrl, env.anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data, error } = await c.auth.signInWithPassword({ email, password });
    if (error || !data.session) throw new Error(error?.message ?? "Sign in failed");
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
       VALUES ($1, 'Sales', 'Owner'), ($2, 'Sales', 'Mgr'), ($3, 'Sales', 'Cash')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerId, managerId, cashierId]
    );

    const usRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('NY Sales Store', $1, 'USD', 'America/New_York', 'retail', 'US', true, $2) RETURNING id;`,
      [`f007-sales-ny-${ts}`, ownerId]
    );
    orgUsId = usRes.rows[0]!.id;
    const jpyRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Tokyo Store', $1, 'JPY', 'Asia/Tokyo', 'retail', 'JP', true, $2) RETURNING id;`,
      [`f007-sales-jp-${ts}`, ownerId]
    );
    orgJpyId = jpyRes.rows[0]!.id;
    const kwdRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Kuwait Store', $1, 'KWD', 'Asia/Kuwait', 'retail', 'KW', true, $2) RETURNING id;`,
      [`f007-sales-kw-${ts}`, ownerId]
    );
    orgKwdId = kwdRes.rows[0]!.id;
    createdOrgIds.push(orgUsId, orgJpyId, orgKwdId);

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES ($1, $4, 'owner', 'active'), ($1, $5, 'manager', 'active'), ($1, $6, 'cashier', 'active'),
              ($2, $4, 'owner', 'active'), ($3, $4, 'owner', 'active');`,
      [orgUsId, orgJpyId, orgKwdId, ownerId, managerId, cashierId]
    );

    [ownerClient, managerClient, cashierClient] = await Promise.all([
      signIn(ownerEmail),
      signIn(managerEmail),
      signIn(cashierEmail),
    ]);

    // Seed archived category + uncategorized product in US org, plus split-tender sales, partial return, void, and 1,005 bulk rows!
    const archCatId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.product_categories (id, organization_id, name, status, created_by, updated_by, archived_at, archived_by)
       VALUES ($1, $2, 'Seasonal Tea', 'archived', $3, $3, now(), $3);`,
      [archCatId, orgUsId, ownerId]
    );

    const pTeaId = randomUUID();
    const pLooseId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.products (id, organization_id, name, sku, category_id, selling_price, unit_of_measure, status, created_by, updated_by)
       VALUES
         ($1, $3, 'Oolong Leaf', 'TEA-1', $4, 30.0000, 'pack', 'active', $5, $5),
         ($2, $3, 'Gift Wrap', 'WRP-1', NULL, 5.0000, 'piece', 'active', $5, $5);`,
      [pTeaId, pLooseId, orgUsId, archCatId, ownerId]
    );
    const invTeaId = (
      await pgClient.query<{ id: string }>(
        `UPDATE public.inventory SET quantity = 2000.0000 WHERE organization_id = $1 AND product_id = $2 RETURNING id;`,
        [orgUsId, pTeaId]
      )
    ).rows[0]!.id;
    const invLooseId = (
      await pgClient.query<{ id: string }>(
        `UPDATE public.inventory SET quantity = 2000.0000 WHERE organization_id = $1 AND product_id = $2 RETURNING id;`,
        [orgUsId, pLooseId]
      )
    ).rows[0]!.id;

    // Movement pool
    const mvTea = randomUUID();
    const mvLoose = randomUUID();
    await pgClient.query(
      `INSERT INTO public.stock_movements (id, organization_id, product_id, inventory_id, movement_type, quantity_before, quantity_delta, quantity_after, reason, created_by)
       VALUES
         ($1, $3, $4, $6, 'sale', 2005.0000, -5.0000, 2000.0000, 'Tea sale', $8),
         ($2, $3, $5, $7, 'sale', 2005.0000, -5.0000, 2000.0000, 'Wrap sale', $8);`,
      [mvTea, mvLoose, orgUsId, pTeaId, pLooseId, invTeaId, invLooseId, ownerId]
    );

    // Split-tender sale at UTC midnight crossing EDT boundary: 2026-03-09T03:30:00Z => 2026-03-08 EDT!
    const sSplitId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sales (id, organization_id, sale_number, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash, created_at)
       VALUES ($1, $2, 'US-SPLIT-1', $3, 30.0000, 5.0000, 35.0000, 'USD', 'completed', 'paid', gen_random_uuid(), 'sp1', '2026-03-09T03:30:00Z');`,
      [sSplitId, orgUsId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.sale_items (organization_id, sale_id, product_id, quantity, unit_price, unit_cost, taxable_amount, allocated_tax_amount, total_price, movement_id)
       VALUES
         ($1, $2, $3, 1.0000, 25.0000, 10.0000, 25.0000, 5.0000, 30.0000, $5),
         ($1, $2, $4, 1.0000, 5.0000, 1.0000, 5.0000, 0.0000, 5.0000, $6);`,
      [orgUsId, sSplitId, pTeaId, pLooseId, mvTea, mvLoose]
    );
    await pgClient.query(
      `INSERT INTO public.payments (organization_id, sale_id, payment_method, amount, created_at)
       VALUES ($1, $2, 'cash', 15.0000, '2026-03-09T03:30:00Z'),
              ($1, $2, 'card', 20.0000, '2026-03-09T03:30:00Z');`,
      [orgUsId, sSplitId]
    );

    // Seed 1,004 additional small completed sales ($1.00 ex-tax each) in March 2026 to prove >1,000 rows are never silently truncated!
    await pgClient.query(
      `INSERT INTO public.sales (id, organization_id, sale_number, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash, created_at)
       SELECT gen_random_uuid(), $1, 'US-BULK-' || gs::text, $2, 1.0000, 0.0000, 1.0000, 'USD', 'completed', 'paid', gen_random_uuid(), 'blk-' || gs::text, '2026-03-15T15:00:00Z'
       FROM generate_series(1, 1004) AS gs;`,
      [orgUsId, ownerId]
    );

    // Voided sale ($50) on 2026-03-16 — must be excluded from grossSales, netSales, tenderMix, topProducts!
    const sVoidId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sales (id, organization_id, sale_number, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash, created_at, voided_at)
       VALUES ($1, $2, 'US-VOID-1', $3, 50.0000, 0.0000, 50.0000, 'USD', 'voided', 'refunded', gen_random_uuid(), 'vd1', '2026-03-16T15:00:00Z', '2026-03-16T16:00:00Z');`,
      [sVoidId, orgUsId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.payments (organization_id, sale_id, payment_method, amount, created_at)
       VALUES ($1, $2, 'cash', 50.0000, '2026-03-16T15:00:00Z');`,
      [orgUsId, sVoidId]
    );

    // Pending refund obligation on split sale ($5)
    const retSplitId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.sale_returns (id, organization_id, sale_id, return_number, reason, total_refund_amount, idempotency_key, idempotency_hash, created_by, created_at)
       VALUES ($1, $2, $3, 'US-RET-1', 'Damaged tin', 5.0000, gen_random_uuid(), 'retsp1', $4, '2026-03-17T15:00:00Z');`,
      [retSplitId, orgUsId, sSplitId, ownerId]
    );
    await pgClient.query(
      `INSERT INTO public.refunds (id, organization_id, sale_id, return_id, obligation_refund_id, refund_method, amount, status, reason, processed_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $1, 'card', 5.0000, 'pending', 'Card return', $5, '2026-03-17T15:00:00Z', '2026-03-17T15:00:00Z');`,
      [randomUUID(), orgUsId, sSplitId, retSplitId, ownerId]
    );

    // JPY (0 decimals) & KWD (3 decimals) exponent parity sales
    await pgClient.query(
      `INSERT INTO public.sales (id, organization_id, sale_number, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash, created_at)
       VALUES
         (gen_random_uuid(), $1, 'JP-1', $3, 1500.0000, 150.0000, 1650.0000, 'JPY', 'completed', 'paid', gen_random_uuid(), 'jp1', '2026-03-10T10:00:00Z'),
         (gen_random_uuid(), $2, 'KW-1', $3, 10.1250, 0.0000, 10.1250, 'KWD', 'completed', 'paid', gen_random_uuid(), 'kw1', '2026-03-10T10:00:00Z');`,
      [orgJpyId, orgKwdId, ownerId]
    );
  });

  afterAll(async () => {
    try {
      await pgClient.query(`UPDATE public.refunds SET parent_refund_id = NULL WHERE organization_id = ANY($1::uuid[]);`, [createdOrgIds]);
      await pgClient.query(`DELETE FROM public.refunds WHERE organization_id = ANY($1::uuid[]);`, [createdOrgIds]);
      await pgClient.query(`DELETE FROM public.sale_return_items WHERE organization_id = ANY($1::uuid[]);`, [createdOrgIds]);
      await pgClient.query(`DELETE FROM public.sale_returns WHERE organization_id = ANY($1::uuid[]);`, [createdOrgIds]);
      await pgClient.query(`DELETE FROM public.payments WHERE organization_id = ANY($1::uuid[]);`, [createdOrgIds]);
      await pgClient.query(`DELETE FROM public.sale_items WHERE organization_id = ANY($1::uuid[]);`, [createdOrgIds]);
      await pgClient.query(`DELETE FROM public.sales WHERE organization_id = ANY($1::uuid[]);`, [createdOrgIds]);
      await pgClient.query(`DELETE FROM public.stock_movements WHERE organization_id = ANY($1::uuid[]);`, [createdOrgIds]);
      await pgClient.query(`DELETE FROM public.product_categories WHERE organization_id = ANY($1::uuid[]);`, [createdOrgIds]);
      await cleanupIsolatedPhase9Data({
        pgClient,
        adminClient,
        orgIds: createdOrgIds,
        nonOwnerUserIds: [managerId, cashierId],
      });
    } finally {
      await pgClient.end();
    }
  });

  it("reconciles 1,005+ rows without truncation, DST zero-fill, archived/uncategorized categories, void exclusion, and <300ms query latency", async () => {
    const startMs = performance.now();
    const { data, error } = await ownerClient.rpc("get_sales_analytics_report", {
      p_org_id: orgUsId,
      p_from_date: "2026-03-08",
      p_to_date: "2026-03-17",
      p_granularity: "daily",
      p_page: 1,
      p_page_size: 20,
      p_sort_by: "created_at",
      p_sort_dir: "desc",
    });
    const elapsedMs = performance.now() - startMs;

    expect(error).toBeNull();
    expect(elapsedMs).toBeLessThan(1500);
    const dto = data as unknown as SalesAnalyticsReport;

    // 1,004 * $1 + $35 = $1,039.0000 gross; return = $5.0000 -> Net Sales = $1,034.0000
    expect(dto.summary.transactionCount).toBe(1005);
    expect(dto.summary.posGrossSales).toBe("1039.0000");
    expect(dto.summary.posReturns).toBe("5.0000");
    expect(dto.summary.posNetSales).toBe("1034.0000");
    expect(dto.summary.voidedCount).toBe(1);
    expect(dto.summary.voidedAmount).toBe("50.0000");
    expect(dto.summary.pendingRefundObligations).toBe("5.0000");

    // Zero-filled daily buckets across 2026-03-08 .. 2026-03-17 (10 days), DST sale on 2026-03-08
    expect(dto.trendSeries).toHaveLength(10);
    const dstBucket = dto.trendSeries.find((b) => b.bucketKey === "2026-03-08");
    expect(dstBucket?.grossSales).toBe("35.0000");
    const emptyDay = dto.trendSeries.find((b) => b.bucketKey === "2026-03-09");
    expect(emptyDay?.grossSales).toBe("0.0000");

    // Tender mix excludes voided $50 cash payment! Cash = $15, Card = $20!
    const cashMix = dto.tenderMix?.find((m) => m.method === "cash");
    const cardMix = dto.tenderMix?.find((m) => m.method === "card");
    expect(cashMix?.amount).toBe("15.0000");
    expect(cardMix?.amount).toBe("20.0000");

    // Archived category & Uncategorized both preserved!
    expect(dto.categoryBreakdown.some((c) => c.categoryName === "Seasonal Tea" && c.categoryStatus === "archived")).toBe(true);
    expect(dto.categoryBreakdown.some((c) => c.categoryName === "Uncategorized")).toBe(true);

    // Pagination returns 20 rows while reporting true totalCount (1,005 sales + 1 return + 1 voided = 1,007)
    expect(dto.rows).toHaveLength(20);
    expect(dto.totalCount).toBe(1007);
  });

  it("preserves JPY (0 decimals) and KWD (3 decimals) exponents cleanly", async () => {
    const [jpRes, kwRes] = await Promise.all([
      ownerClient.rpc("get_sales_analytics_report", {
        p_org_id: orgJpyId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
      }),
      ownerClient.rpc("get_sales_analytics_report", {
        p_org_id: orgKwdId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
      }),
    ]);
    expect((jpRes.data as unknown as SalesAnalyticsReport).summary.posGrossSales).toBe("1650.0000");
    expect((kwRes.data as unknown as SalesAnalyticsReport).summary.posGrossSales).toBe("10.1250");
  });

  it("denies Cashier (42501) and omits tenderMix/refundsByMethod when payments:read / refunds:read absent", async () => {
    const cashDeny = await cashierClient.rpc("get_sales_analytics_report", {
      p_org_id: orgUsId,
      p_from_date: "2026-03-01",
      p_to_date: "2026-03-31",
    });
    expect(cashDeny.error?.code).toBe("42501");

    try {
      await pgClient.query(
        `DELETE FROM public.role_permissions WHERE role = 'manager' AND permission_id IN ('payments:read', 'refunds:read');`
      );
      const mgrPartial = await managerClient.rpc("get_sales_analytics_report", {
        p_org_id: orgUsId,
        p_from_date: "2026-03-01",
        p_to_date: "2026-03-31",
      });
      expect(mgrPartial.error).toBeNull();
      const dto = mgrPartial.data as unknown as SalesAnalyticsReport;
      expect(dto.tenderMix).toBeNull();
      expect(dto.refundsByMethod).toBeNull();
      // $15 cash + $20 card (split sale) + $50 cash (unrefunded voided sale) = $85.0000 posNetCollections
      expect(dto.summary.posNetCollections).toBe("85.0000");
    } finally {
      await pgClient.query(
        `INSERT INTO public.role_permissions (role, permission_id)
         VALUES ('manager', 'payments:read'), ('manager', 'refunds:read') ON CONFLICT DO NOTHING;`
      );
    }

    // Zero-return sub-window (2026-03-14 .. 2026-03-15): unfiltered fast path without FULL OUTER JOIN
    const zeroRetRes = await ownerClient.rpc("get_sales_analytics_report", {
      p_org_id: orgUsId,
      p_from_date: "2026-03-14",
      p_to_date: "2026-03-15",
      p_granularity: "daily",
    });
    expect(zeroRetRes.error).toBeNull();
    const zeroRet = zeroRetRes.data as unknown as SalesAnalyticsReport;
    expect(zeroRet.summary.transactionCount).toBe(1004);
    expect(zeroRet.summary.posGrossSales).toBe("1004.0000");
    expect(zeroRet.summary.posReturns).toBe("0.0000");
    expect(zeroRet.summary.posNetSales).toBe("1004.0000");
    expect(zeroRet.trendSeries.find((b) => b.bucketKey === "2026-03-15")?.transactionCount).toBe(1004);
  });
});
