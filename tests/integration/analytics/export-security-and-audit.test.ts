import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { NextRequest } from "next/server";
import pg from "pg";
import { randomUUID } from "crypto";
import {
  cleanupIsolatedPhase9Data,
  resolveLocalTestEnvironment,
  type LocalTestEnvironment,
} from "../../helpers/local-test-env";
import type { Database } from "@/types/database";

const mockCreateServerSupabase = vi.fn();

vi.mock("@/lib/supabase/server", () => ({
  createClient: () => mockCreateServerSupabase(),
}));

import { handleReportExportGet } from "@/lib/analytics/export-route-handler";
import * as analyticsQueries from "@/lib/analytics/queries";

describe("T047 (US6): Report Export RPC Security, 10k Guard, <5s Timing & Fail-Closed Audit Tests", () => {
  let env!: LocalTestEnvironment;
  let adminClient!: SupabaseClient<Database>;
  let pgClient!: pg.Client;

  const ts = Date.now();
  const password = "Password123!F007Exp";
  const ownerEmail = `f007_exp_owner_${ts}@example.com`;
  const managerEmail = `f007_exp_mgr_${ts}@example.com`;
  const cashierEmail = `f007_exp_cash_${ts}@example.com`;
  const outsiderEmail = `f007_exp_out_${ts}@example.com`;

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
  const orgSlug = `f007-exp-${ts}`;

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
       VALUES ($1, 'Exp', 'Owner'), ($2, 'Exp', 'Manager'), ($3, 'Exp', 'Cashier'), ($4, 'Exp', 'Outsider')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerId, managerId, cashierId, outsiderId]
    );

    const o1 = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Export Test Store', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [orgSlug, ownerId]
    );
    orgId = o1.rows[0]!.id;

    const o2 = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES ('Export Outsider Store', $1, 'USD', 'UTC', 'retail', 'US', true, $2) RETURNING id;`,
      [`f007-exp-other-${ts}`, outsiderId]
    );
    otherOrgId = o2.rows[0]!.id;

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

    // Seed formula-injection customer + sale row in March 2026
    const custId = randomUUID();
    await pgClient.query(
      `INSERT INTO public.customers (id, organization_id, name, status) VALUES ($1, $2, '=SUM(A1:A2)', 'active');`,
      [custId, orgId]
    );
    await pgClient.query(
      `INSERT INTO public.sales (id, organization_id, sale_number, customer_id, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash, created_at)
       VALUES (gen_random_uuid(), $1, 'EXP-S1', $2, $3, 100.0000, 10.0000, 110.0000, 'USD', 'completed', 'paid', gen_random_uuid(), 'es1', '2026-03-15T10:00:00Z');`,
      [orgId, custId, ownerId]
    );

    // Seed 10,001 rows inside Feb 2026 exclusively for P0090 10k-row guard test!
    await pgClient.query(
      `INSERT INTO public.sales (id, organization_id, sale_number, created_by, subtotal, tax_amount, total_amount, currency, status, payment_status, idempotency_key, idempotency_hash, created_at)
       SELECT gen_random_uuid(), $1, 'LIM-' || gs::text, $2, 1.0000, 0.0000, 1.0000, 'USD', 'completed', 'paid', gen_random_uuid(), 'lim-' || gs::text, '2026-02-10T10:00:00Z'
       FROM generate_series(1, 10001) AS gs;`,
      [orgId, ownerId]
    );
  });

  afterAll(async () => {
    try {
      if (orgId || otherOrgId) {
        await pgClient.query(`DELETE FROM public.payments WHERE organization_id = ANY($1::uuid[]);`, [[orgId, otherOrgId].filter(Boolean)]);
        await pgClient.query(`DELETE FROM public.sales WHERE organization_id = ANY($1::uuid[]);`, [[orgId, otherOrgId].filter(Boolean)]);
        await cleanupIsolatedPhase9Data({
          pgClient,
          adminClient,
          orgIds: [orgId, otherOrgId].filter(Boolean),
          nonOwnerUserIds: [managerId, cashierId],
        });
      }
      await Promise.all(
        [outsiderId].filter(Boolean).map((id) => adminClient.auth.admin.deleteUser(id).catch(() => null))
      );
    } finally {
      await pgClient?.end().catch(() => null);
    }
  });

  it("streams CSV BOM + '=formula neutralization + PDF bytes (<5s) and writes 'report.exported' audit event", async () => {
    mockCreateServerSupabase.mockResolvedValue(ownerClient);

    const startCsv = performance.now();
    const csvRes = await handleReportExportGet(
      new NextRequest(`http://localhost:3000/${orgSlug}/reports/export/csv?reportKey=sales&fromDate=2026-03-01&toDate=2026-03-31`),
      orgSlug,
      "csv"
    );
    const csvMs = performance.now() - startCsv;

    expect(csvRes.status).toBe(200);
    expect(csvMs).toBeLessThan(5000);
    expect(csvRes.headers.get("Cache-Control")).toBe("private, no-store");
    expect(csvRes.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const csvBuf = Buffer.from(await csvRes.arrayBuffer());
    expect(csvBuf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
    expect(csvBuf.toString("utf8")).toContain("'=SUM(A1:A2)");

    const pdfRes = await handleReportExportGet(
      new NextRequest(`http://localhost:3000/${orgSlug}/reports/export/pdf?reportKey=sales&fromDate=2026-03-01&toDate=2026-03-31`),
      orgSlug,
      "pdf"
    );
    expect(pdfRes.status).toBe(200);
    const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
    expect(pdfBuf.toString("latin1").startsWith("%PDF-1.4\n")).toBe(true);

    const auditRows = await pgClient.query<{ event_type: string; metadata: Record<string, unknown> }>(
      `SELECT event_type, metadata FROM public.organization_audit_events WHERE organization_id = $1 AND event_type = 'report.exported';`,
      [orgId]
    );
    expect(auditRows.rows.length).toBe(2);
  });

  it("rejects Manager, Cashier, Unauthenticated, Cross-Tenant, and 10,001-row exports (P0090) cleanly", async () => {
    // 1. Manager lacks reports:export -> 403 JSON zero bytes
    mockCreateServerSupabase.mockResolvedValue(managerClient);
    const mgrRes = await handleReportExportGet(
      new NextRequest(`http://localhost:3000/${orgSlug}/reports/export/csv?reportKey=sales&fromDate=2026-03-01&toDate=2026-03-31`),
      orgSlug,
      "csv"
    );
    expect(mgrRes.status).toBe(403);
    expect(await mgrRes.json()).toMatchObject({ error: { code: "FORBIDDEN" } });

    // 2. Cashier -> 403 JSON
    mockCreateServerSupabase.mockResolvedValue(cashierClient);
    const cashRes = await handleReportExportGet(
      new NextRequest(`http://localhost:3000/${orgSlug}/reports/export/pdf?reportKey=sales&fromDate=2026-03-01&toDate=2026-03-31`),
      orgSlug,
      "pdf"
    );
    expect(cashRes.status).toBe(403);

    // 3. Unauthenticated -> 401 JSON (and RPC level denies anon)
    mockCreateServerSupabase.mockResolvedValue(anonClient);
    const unauthRes = await handleReportExportGet(
      new NextRequest(`http://localhost:3000/${orgSlug}/reports/export/csv?reportKey=sales&fromDate=2026-03-01&toDate=2026-03-31`),
      orgSlug,
      "csv"
    );
    expect(unauthRes.status).toBe(401);
    const rpcAnon = await anonClient.rpc("log_report_export", {
      p_org_id: orgId,
      p_report_key: "sales",
      p_format: "csv",
      p_from_date: "2026-03-01",
      p_to_date: "2026-03-31",
      p_row_count: 1,
    });
    expect(["42501", "08001"]).toContain(rpcAnon.error?.code);

    // 4. Cross-tenant -> 404 JSON + DB P0002 rejection
    mockCreateServerSupabase.mockResolvedValue(outsiderClient);
    const crossRes = await handleReportExportGet(
      new NextRequest(`http://localhost:3000/${orgSlug}/reports/export/csv?reportKey=sales&fromDate=2026-03-01&toDate=2026-03-31`),
      orgSlug,
      "csv"
    );
    expect(crossRes.status).toBe(404);
    const rpcCross = await outsiderClient.rpc("get_report_export_rows", {
      p_org_id: orgId,
      p_report_key: "sales",
      p_from_date: "2026-03-01",
      p_to_date: "2026-03-31",
    });
    expect(rpcCross.error?.code).toBe("P0002");

    // 5. >10,000 rows in Feb 2026 -> P0090 -> HTTP 422 EXPORT_ROW_LIMIT_EXCEEDED
    mockCreateServerSupabase.mockResolvedValue(ownerClient);
    const limitRes = await handleReportExportGet(
      new NextRequest(`http://localhost:3000/${orgSlug}/reports/export/csv?reportKey=sales&fromDate=2026-02-01&toDate=2026-02-28`),
      orgSlug,
      "csv"
    );
    expect(limitRes.status).toBe(422);
    expect(await limitRes.json()).toMatchObject({ error: { code: "EXPORT_ROW_LIMIT_EXCEEDED" } });
  });

  it("enforces fail-closed SEC-006 audit logging: aborts 500 EXPORT_AUDIT_FAILED with ZERO bytes, zero leaks, and zero false audit rows when log_report_export fails", async () => {
    const auditBefore = await pgClient.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.organization_audit_events WHERE organization_id = $1 AND event_type = 'report.exported';`,
      [orgId]
    );

    mockCreateServerSupabase.mockResolvedValue(ownerClient);

    const auditSpy = vi
      .spyOn(analyticsQueries, "recordReportExportAudit")
      .mockRejectedValueOnce(
        new analyticsQueries.AnalyticsQueryError(
          "EXPORT_AUDIT_FAILED",
          "Unable to complete export audit logging. Please try again.",
          500
        )
      );

    const res = await handleReportExportGet(
      new NextRequest(`http://localhost:3000/${orgSlug}/reports/export/csv?reportKey=sales&fromDate=2026-03-01&toDate=2026-03-31`),
      orgSlug,
      "csv"
    );
    auditSpy.mockRestore();

    expect(res.status).toBe(500);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Disposition")).toBeNull();

    const bodyText = await res.text();
    const parsed = JSON.parse(bodyText);
    expect(parsed).toEqual({
      error: {
        code: "EXPORT_AUDIT_FAILED",
        message: "Unable to complete export audit logging. Please try again.",
      },
    });
    expect(bodyText).not.toContain("EXP-S1");
    expect(bodyText).not.toContain("=SUM");
    expect(bodyText).not.toContain(orgId);
    expect(bodyText).not.toContain("SQL");

    const auditAfter = await pgClient.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.organization_audit_events WHERE organization_id = $1 AND event_type = 'report.exported';`,
      [orgId]
    );
    expect(auditAfter.rows[0]?.cnt).toBe(auditBefore.rows[0]?.cnt);
  });
});
