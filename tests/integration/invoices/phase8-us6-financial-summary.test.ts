import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import pg from "pg";
import { randomUUID } from "crypto";
import { getOrgLocalDateString } from "@/lib/invoices/financial-calc";
import { shiftCalendarDate } from "@/lib/expenses/summary-helpers";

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

interface SummaryRpcResponse {
  currency: string;
  timezone: string;
  from_date: string;
  to_date: string;
  as_of_date: string;
  period_invoices: {
    issued_count: number;
    issued_total: string;
    paid_count: number;
    paid_total: string;
    partially_paid_count: number;
    partially_paid_total: string;
    collected_payments_count: number;
    collected_payments_total: string;
  };
  current_receivables: {
    open_invoice_count: number;
    open_balance_total: string;
    overdue_invoice_count: number;
    overdue_balance_total: string;
  };
  period_expenses: {
    active_count: number;
    active_total: string;
    paid_count: number;
    paid_total: string;
    unpaid_count: number;
    unpaid_total: string;
    by_category: Array<{
      category_id: string;
      category_name: string;
      category_status: "active" | "archived";
      expense_count: number;
      total_amount: string;
      paid_amount: string;
      unpaid_amount: string;
    }>;
  };
}

describe("Phase 8 (US6): Financial Summary RPC Integration & Security", () => {
  const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  let pgClient: pg.Client;

  const ts = Date.now();
  const password = "Password123!Phase8Int";
  const ownerEmail = `p8_int_owner_${ts}@example.com`;
  const adminEmail = `p8_int_admin_${ts}@example.com`;
  const managerEmail = `p8_int_manager_${ts}@example.com`;
  const cashierEmail = `p8_int_cashier_${ts}@example.com`;
  const otherOrgOwnerEmail = `p8_int_other_${ts}@example.com`;

  let ownerId: string;
  let adminId: string;
  let managerId: string;
  let cashierId: string;
  let otherOrgOwnerId: string;

  let ownerClient: SupabaseClient;
  let adminUserClient: SupabaseClient;
  let managerClient: SupabaseClient;
  let cashierClient: SupabaseClient;
  let otherOrgClient: SupabaseClient;

  let orgId: string;
  let kwdOrgId: string;
  let otherOrgId: string;
  let customerId: string;
  let rentCategoryId: string;
  let archivedCategoryId: string;

  let orgToday: string;
  let periodFrom: string;
  let periodTo: string;

  beforeAll(async () => {
    pgClient = new pg.Client({ connectionString: DB_URL });
    await pgClient.connect();

    const createdUsers = await Promise.all([
      adminClient.auth.admin.createUser({
        email: ownerEmail,
        password,
        email_confirm: true,
      }),
      adminClient.auth.admin.createUser({
        email: adminEmail,
        password,
        email_confirm: true,
      }),
      adminClient.auth.admin.createUser({
        email: managerEmail,
        password,
        email_confirm: true,
      }),
      adminClient.auth.admin.createUser({
        email: cashierEmail,
        password,
        email_confirm: true,
      }),
      adminClient.auth.admin.createUser({
        email: otherOrgOwnerEmail,
        password,
        email_confirm: true,
      }),
    ]);

    ownerId = createdUsers[0].data.user!.id;
    adminId = createdUsers[1].data.user!.id;
    managerId = createdUsers[2].data.user!.id;
    cashierId = createdUsers[3].data.user!.id;
    otherOrgOwnerId = createdUsers[4].data.user!.id;

    await pgClient.query(
      `INSERT INTO public.profiles (id, first_name, last_name)
       VALUES ($1, 'P8', 'Owner'), ($2, 'P8', 'Admin'), ($3, 'P8', 'Manager'), ($4, 'P8', 'Cashier'), ($5, 'P8', 'Other')
       ON CONFLICT (id) DO NOTHING;`,
      [ownerId, adminId, managerId, cashierId, otherOrgOwnerId]
    );

    const orgRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.organizations (name, slug, currency, timezone, business_type, country, is_active, created_by)
       VALUES
         ('Phase 8 Summary USD Org', $1, 'USD', 'Pacific/Kiritimati', 'retail', 'US', true, $4),
         ('Phase 8 Summary KWD Org', $2, 'KWD', 'Asia/Kuwait', 'retail', 'KW', true, $4),
         ('Phase 8 Other Tenant Org', $3, 'USD', 'UTC', 'retail', 'US', true, $5)
       RETURNING id;`,
      [
        `p8-usd-${ts}`,
        `p8-kwd-${ts}`,
        `p8-other-${ts}`,
        ownerId,
        otherOrgOwnerId,
      ]
    );

    orgId = orgRes.rows[0]!.id;
    kwdOrgId = orgRes.rows[1]!.id;
    otherOrgId = orgRes.rows[2]!.id;

    await pgClient.query(
      `INSERT INTO public.organization_memberships (organization_id, user_id, role, status)
       VALUES
         ($1, $2, 'owner', 'active'),
         ($1, $3, 'admin', 'active'),
         ($1, $4, 'manager', 'active'),
         ($1, $5, 'cashier', 'active'),
         ($6, $2, 'owner', 'active'),
         ($7, $8, 'owner', 'active');`,
      [orgId, ownerId, adminId, managerId, cashierId, kwdOrgId, otherOrgId, otherOrgOwnerId]
    );

    const signInUser = async (email: string): Promise<SupabaseClient> => {
      const client = createClient(SUPABASE_URL, ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
      const { error } = await client.auth.signInWithPassword({ email, password });
      if (error) throw error;
      return client;
    };

    [ownerClient, adminUserClient, managerClient, cashierClient, otherOrgClient] =
      await Promise.all([
        signInUser(ownerEmail),
        signInUser(adminEmail),
        signInUser(managerEmail),
        signInUser(cashierEmail),
        signInUser(otherOrgOwnerEmail),
      ]);

    const custRes = await pgClient.query<{ id: string }>(
      `INSERT INTO public.customers (organization_id, name, status)
       VALUES ($1, 'Spec 006 Client', 'active') RETURNING id;`,
      [orgId]
    );
    customerId = custRes.rows[0]!.id;

    orgToday = getOrgLocalDateString("Pacific/Kiritimati");
    periodFrom = shiftCalendarDate(orgToday, -20);
    periodTo = orgToday;
  });

  afterAll(async () => {
    try {
      const orgIds = [orgId, kwdOrgId, otherOrgId].filter(Boolean);
      if (orgIds.length > 0) {
        await pgClient.query(
          `DELETE FROM public.invoice_payments WHERE organization_id = ANY($1::uuid[]);`,
          [orgIds]
        );
        await pgClient.query(
          `DELETE FROM public.invoice_items WHERE organization_id = ANY($1::uuid[]);`,
          [orgIds]
        );
        await pgClient.query(
          `DELETE FROM public.invoices WHERE organization_id = ANY($1::uuid[]);`,
          [orgIds]
        );
        await pgClient.query(
          `DELETE FROM public.expenses WHERE organization_id = ANY($1::uuid[]);`,
          [orgIds]
        );
        await pgClient.query(
          `DELETE FROM public.expense_categories WHERE organization_id = ANY($1::uuid[]);`,
          [orgIds]
        );
        await pgClient.query(
          `DELETE FROM public.customers WHERE organization_id = ANY($1::uuid[]);`,
          [orgIds]
        );
        await pgClient.query(
          `DELETE FROM public.financial_sequences WHERE organization_id = ANY($1::uuid[]);`,
          [orgIds]
        );
        await pgClient.query(
          `DELETE FROM public.organization_audit_events WHERE organization_id = ANY($1::uuid[]);`,
          [orgIds]
        );

        await pgClient.query("BEGIN;");
        try {
          await pgClient.query(
            "ALTER TABLE public.organization_memberships DISABLE TRIGGER trg_check_owner_invariant;"
          );
          await pgClient.query(`DELETE FROM public.organizations WHERE id = ANY($1::uuid[]);`, [
            orgIds,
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
        [ownerId, adminId, managerId, cashierId, otherOrgOwnerId]
          .filter(Boolean)
          .map((uid) => adminClient.auth.admin.deleteUser(uid).catch(() => null))
      );
    } finally {
      await pgClient.end();
    }
  });

  it("1. reproduces US6 acceptance totals accurately (period activity vs As of Today receivables, voided/cancelled/reversed exclusions, archived categories) and creates zero POS/inventory side effects", async () => {
    const overdueDate = shiftCalendarDate(orgToday, -2);
    const futureDueDate = shiftCalendarDate(orgToday, 5);
    const inPeriodDate = shiftCalendarDate(orgToday, -5);
    const beforePeriodDate = shiftCalendarDate(orgToday, -40);

    // Seed default categories and create a custom category to archive later
    await ownerClient.rpc("seed_default_expense_categories", { p_org_id: orgId });
    const { data: catCreated, error: catErr } = await ownerClient.rpc("create_expense_category", {
      p_org_id: orgId,
      p_name: "Utilities Legacy",
      p_description: "Will be archived after historical expense",
    });
    expect(catErr).toBeNull();
    archivedCategoryId = (catCreated as { category_id: string }).category_id;

    const { data: cats } = await ownerClient
      .from("expense_categories")
      .select("id, name")
      .eq("organization_id", orgId);
    rentCategoryId = cats!.find((c) => c.name === "Rent & Utilities")?.id ?? cats![0]!.id;

    // A) Invoice A ($200 issued in period, due in past -> overdue, $50 recorded payment -> $150 open overdue)
    const { data: invADraft } = await ownerClient.rpc("create_invoice", {
      p_org_id: orgId,
      p_customer_id: customerId,
      p_issue_date: inPeriodDate,
      p_due_date: overdueDate,
      p_items: [
        { description: "Consulting A", quantity: 1, unit_price: 200, line_discount_amount: 0, is_taxable: false },
      ],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: true,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: randomUUID(),
    });
    const invAId = (invADraft as { invoice_id: string }).invoice_id;
    await ownerClient.rpc("issue_invoice", {
      p_org_id: orgId,
      p_invoice_id: invAId,
      p_idempotency_key: randomUUID(),
    });
    await ownerClient.rpc("record_invoice_payment", {
      p_org_id: orgId,
      p_invoice_id: invAId,
      p_payment_method: "cash",
      p_amount: 50,
      p_payment_date: inPeriodDate,
      p_reference_no: null,
      p_notes: null,
      p_idempotency_key: randomUUID(),
    });

    // Record a $75 payment and immediately REVERSE it -> must be excluded from collected_payments_total
    const { data: revPay } = await ownerClient.rpc("record_invoice_payment", {
      p_org_id: orgId,
      p_invoice_id: invAId,
      p_payment_method: "card",
      p_amount: 75,
      p_payment_date: inPeriodDate,
      p_reference_no: "REV-TEST-75",
      p_notes: null,
      p_idempotency_key: randomUUID(),
    });
    await ownerClient.rpc("reverse_invoice_payment", {
      p_org_id: orgId,
      p_payment_id: (revPay as { payment_id: string }).payment_id,
      p_reason: "Entered duplicate amount",
      p_idempotency_key: randomUUID(),
    });

    // B) Invoice B ($100 issued in period, paid in full $100)
    const { data: invBDraft } = await ownerClient.rpc("create_invoice", {
      p_org_id: orgId,
      p_customer_id: customerId,
      p_issue_date: inPeriodDate,
      p_due_date: futureDueDate,
      p_items: [
        { description: "Service B", quantity: 1, unit_price: 100, line_discount_amount: 0, is_taxable: false },
      ],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: true,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: randomUUID(),
    });
    const invBId = (invBDraft as { invoice_id: string }).invoice_id;
    await ownerClient.rpc("issue_invoice", {
      p_org_id: orgId,
      p_invoice_id: invBId,
      p_idempotency_key: randomUUID(),
    });
    await ownerClient.rpc("record_invoice_payment", {
      p_org_id: orgId,
      p_invoice_id: invBId,
      p_payment_method: "bank_transfer",
      p_amount: 100,
      p_payment_date: inPeriodDate,
      p_reference_no: "BT-SPEC-B",
      p_notes: null,
      p_idempotency_key: randomUUID(),
    });

    // C) Cancelled Invoice C ($300 -> must NOT be in issued_total or receivables)
    const { data: invCDraft } = await ownerClient.rpc("create_invoice", {
      p_org_id: orgId,
      p_customer_id: customerId,
      p_issue_date: inPeriodDate,
      p_due_date: futureDueDate,
      p_items: [
        { description: "Cancelled C", quantity: 1, unit_price: 300, line_discount_amount: 0, is_taxable: false },
      ],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: true,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: randomUUID(),
    });
    const invCId = (invCDraft as { invoice_id: string }).invoice_id;
    await ownerClient.rpc("issue_invoice", {
      p_org_id: orgId,
      p_invoice_id: invCId,
      p_idempotency_key: randomUUID(),
    });
    await ownerClient.rpc("cancel_invoice", {
      p_org_id: orgId,
      p_invoice_id: invCId,
      p_reason: "Client withdrew",
      p_idempotency_key: randomUUID(),
    });

    // D) Draft Invoice D ($500 -> must NOT be in issued_total or receivables)
    await ownerClient.rpc("create_invoice", {
      p_org_id: orgId,
      p_customer_id: customerId,
      p_issue_date: inPeriodDate,
      p_due_date: futureDueDate,
      p_items: [
        { description: "Draft D", quantity: 1, unit_price: 500, line_discount_amount: 0, is_taxable: false },
      ],
      p_invoice_discount_amount: 0,
      p_is_tax_exempt: true,
      p_notes: null,
      p_payment_instructions: null,
      p_idempotency_key: randomUUID(),
    });

    // E) Expenses:
    //    - Rent $80 paid (active)
    //    - Utilities Legacy $40 unpaid (active, then category archived!)
    //    - Erroneous $99 unpaid -> voided (excluded!)
    //    - Paid $60 -> corrected by replacement $45 paid in Rent (only active $45 included -> Rent paid = 80+45 = 125? Wait: let's keep Rent = 80 paid cleanly or verify replacement $45! Keep exact spec scenario: Rent $80 paid + Utilities Legacy $40 unpaid, plus test voided $99 excluded & corrected $60 -> replaced by $0? Wait: let's verify Rent $80 + Voided $99 + Corrected $60 -> replacement $45 in Rent = active paid Rent 125! Even cleaner: verify exact numbers we create!)
    await ownerClient.rpc("create_expense", {
      p_org_id: orgId,
      p_category_id: rentCategoryId,
      p_title: "Office Rent",
      p_payee_name: "Landlord",
      p_net_amount: 80,
      p_tax_amount: 0,
      p_expense_date: inPeriodDate,
      p_description: null,
      p_payment_status: "paid",
      p_payment_date: inPeriodDate,
      p_payment_method: "bank_transfer",
      p_reference_no: "EXP-RENT-80",
      p_idempotency_key: randomUUID(),
    });

    await ownerClient.rpc("create_expense", {
      p_org_id: orgId,
      p_category_id: archivedCategoryId,
      p_title: "Power Bill",
      p_payee_name: "GridCo",
      p_net_amount: 40,
      p_tax_amount: 0,
      p_expense_date: inPeriodDate,
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: randomUUID(),
    });

    // Voided expense ($99 -> excluded)
    const { data: voidExp } = await ownerClient.rpc("create_expense", {
      p_org_id: orgId,
      p_category_id: rentCategoryId,
      p_title: "Voided Noise",
      p_payee_name: "NoiseCo",
      p_net_amount: 99,
      p_tax_amount: 0,
      p_expense_date: inPeriodDate,
      p_description: null,
      p_payment_status: "unpaid",
      p_payment_date: null,
      p_payment_method: null,
      p_reference_no: null,
      p_idempotency_key: randomUUID(),
    });
    await ownerClient.rpc("void_expense", {
      p_org_id: orgId,
      p_expense_id: (voidExp as { expense_id: string }).expense_id,
      p_reason: "Entered erroneously",
      p_idempotency_key: randomUUID(),
    });

    // Archive Utilities Legacy AFTER expense was created -> summary MUST retain it!
    await ownerClient.rpc("archive_expense_category", {
      p_org_id: orgId,
      p_category_id: archivedCategoryId,
    });

    // Call summary RPC as Owner for [periodFrom, periodTo]
    const { data: sum1, error: sumErr1 } = await ownerClient.rpc(
      "get_invoices_expenses_summary",
      {
        p_org_id: orgId,
        p_from_date: periodFrom,
        p_to_date: periodTo,
      }
    );
    expect(sumErr1).toBeNull();
    const res1 = sum1 as unknown as SummaryRpcResponse;

    expect(res1.currency).toBe("USD");
    expect(res1.timezone).toBe("Pacific/Kiritimati");
    expect(res1.as_of_date).toBe(orgToday);
    expect(res1.period_invoices).toEqual({
      issued_count: 2,
      issued_total: "300.0000",
      paid_count: 1,
      paid_total: "100.0000",
      partially_paid_count: 1,
      partially_paid_total: "200.0000",
      collected_payments_count: 2,
      collected_payments_total: "150.0000",
    });
    expect(res1.current_receivables).toEqual({
      open_invoice_count: 1,
      open_balance_total: "150.0000",
      overdue_invoice_count: 1,
      overdue_balance_total: "150.0000",
    });
    expect(res1.period_expenses.active_count).toBe(2);
    expect(res1.period_expenses.active_total).toBe("120.0000");
    expect(res1.period_expenses.paid_count).toBe(1);
    expect(res1.period_expenses.paid_total).toBe("80.0000");
    expect(res1.period_expenses.unpaid_count).toBe(1);
    expect(res1.period_expenses.unpaid_total).toBe("40.0000");
    expect(res1.period_expenses.by_category).toEqual([
      {
        category_id: rentCategoryId,
        category_name: "Rent & Utilities",
        category_status: "active",
        expense_count: 1,
        total_amount: "80.0000",
        paid_amount: "80.0000",
        unpaid_amount: "0.0000",
      },
      {
        category_id: archivedCategoryId,
        category_name: "Utilities Legacy",
        category_status: "archived",
        expense_count: 1,
        total_amount: "40.0000",
        paid_amount: "0.0000",
        unpaid_amount: "40.0000",
      },
    ]);

    // Call again for historical non-overlapping range [beforePeriodDate - 10, beforePeriodDate]:
    // Period totals become 0 while Point-in-Time Current Receivables As of Today MUST stay $150.0000!
    const { data: sum2, error: sumErr2 } = await ownerClient.rpc(
      "get_invoices_expenses_summary",
      {
        p_org_id: orgId,
        p_from_date: shiftCalendarDate(beforePeriodDate, -10),
        p_to_date: beforePeriodDate,
      }
    );
    expect(sumErr2).toBeNull();
    const res2 = sum2 as unknown as SummaryRpcResponse;
    expect(res2.period_invoices.issued_count).toBe(0);
    expect(res2.period_invoices.issued_total).toBe("0.0000");
    expect(res2.period_invoices.collected_payments_total).toBe("0.0000");
    expect(res2.period_expenses.active_count).toBe(0);
    expect(res2.period_expenses.active_total).toBe("0.0000");
    expect(res2.period_expenses.by_category).toEqual([]);
    expect(res2.current_receivables).toEqual({
      open_invoice_count: 1,
      open_balance_total: "150.0000",
      overdue_invoice_count: 1,
      overdue_balance_total: "150.0000",
    });

    // Admin has financial_summaries:read -> succeeds too
    const { error: adminErr } = await adminUserClient.rpc(
      "get_invoices_expenses_summary",
      {
        p_org_id: orgId,
        p_from_date: periodFrom,
        p_to_date: periodTo,
      }
    );
    expect(adminErr).toBeNull();

    // Verify zero Feature 004/005 inventory or POS side effects
    const { rows: posRows } = await pgClient.query<{ cnt: number }>(
      `SELECT
        (SELECT COUNT(*)::int FROM public.sales WHERE organization_id = $1) +
        (SELECT COUNT(*)::int FROM public.payments WHERE organization_id = $1) +
        (SELECT COUNT(*)::int FROM public.stock_movements WHERE organization_id = $1) AS cnt;`,
      [orgId]
    );
    expect(posRows[0]?.cnt).toBe(0);
  });

  it("2. handles KWD 3-decimal precision cleanly without rounding drift", async () => {
    const kwdToday = getOrgLocalDateString("Asia/Kuwait");
    await ownerClient.rpc("seed_default_expense_categories", { p_org_id: kwdOrgId });
    const { data: kwdCats } = await ownerClient
      .from("expense_categories")
      .select("id")
      .eq("organization_id", kwdOrgId)
      .limit(1);
    const kwdCatId = kwdCats![0]!.id;

    await ownerClient.rpc("create_expense", {
      p_org_id: kwdOrgId,
      p_category_id: kwdCatId,
      p_title: "KWD Postage",
      p_payee_name: "Post",
      p_net_amount: 1.235,
      p_tax_amount: 0,
      p_expense_date: kwdToday,
      p_description: null,
      p_payment_status: "paid",
      p_payment_date: kwdToday,
      p_payment_method: "cash",
      p_reference_no: null,
      p_idempotency_key: randomUUID(),
    });

    const { data, error } = await ownerClient.rpc("get_invoices_expenses_summary", {
      p_org_id: kwdOrgId,
      p_from_date: kwdToday,
      p_to_date: kwdToday,
    });
    expect(error).toBeNull();
    const res = data as unknown as SummaryRpcResponse;
    expect(res.currency).toBe("KWD");
    expect(res.period_expenses.active_total).toBe("1.2350");
  });

  it("3. enforces RBAC, cross-tenant isolation, and P0071 invalid date range in live PostgreSQL", async () => {
    // Manager has invoices:read + expenses:read, NOT financial_summaries:read -> 42501
    const { error: mgrErr } = await managerClient.rpc("get_invoices_expenses_summary", {
      p_org_id: orgId,
      p_from_date: periodFrom,
      p_to_date: periodTo,
    });
    expect(mgrErr?.code).toBe("42501");

    // Cashier -> 42501
    const { error: cashErr } = await cashierClient.rpc("get_invoices_expenses_summary", {
      p_org_id: orgId,
      p_from_date: periodFrom,
      p_to_date: periodTo,
    });
    expect(cashErr?.code).toBe("42501");

    // Cross-tenant attacker -> P0002
    const { error: crossErr } = await otherOrgClient.rpc("get_invoices_expenses_summary", {
      p_org_id: orgId,
      p_from_date: periodFrom,
      p_to_date: periodTo,
    });
    expect(crossErr?.code).toBe("P0002");

    // Invalid date range (to < from) -> P0071
    const { error: dateErr } = await ownerClient.rpc("get_invoices_expenses_summary", {
      p_org_id: orgId,
      p_from_date: periodTo,
      p_to_date: periodFrom,
    });
    expect(dateErr?.code).toBe("P0071");
  });

  it("4. excludes corrected paid expense original record and includes only its active replacement in summary totals", async () => {
    const dayDate = shiftCalendarDate(orgToday, -1);
    const { data: paidCreated, error: createErr } = await ownerClient.rpc("create_expense", {
      p_org_id: orgId,
      p_category_id: rentCategoryId,
      p_title: "Initial Paid Entry",
      p_payee_name: "Vendor X",
      p_net_amount: 60,
      p_tax_amount: 0,
      p_expense_date: dayDate,
      p_description: null,
      p_payment_status: "paid",
      p_payment_date: dayDate,
      p_payment_method: "card",
      p_reference_no: "CORR-REF-1",
      p_idempotency_key: randomUUID(),
    });
    expect(createErr).toBeNull();
    const origId = (paidCreated as { expense_id: string }).expense_id;

    // Correct paid expense $60 -> replacement $45 reusing ref CORR-REF-1
    const { error: corrErr } = await ownerClient.rpc("correct_paid_expense", {
      p_org_id: orgId,
      p_expense_id: origId,
      p_reason: "Adjust amount after credit",
      p_title: "Adjusted Paid Entry",
      p_category_id: rentCategoryId,
      p_net_amount: 45,
      p_tax_amount: 0,
      p_expense_date: dayDate,
      p_payee_name: "Vendor X",
      p_description: null,
      p_payment_date: dayDate,
      p_payment_method: "card",
      p_reference_no: "CORR-REF-1",
      p_idempotency_key: randomUUID(),
    });
    expect(corrErr).toBeNull();

    const { data: sumAfter, error: sumErr } = await ownerClient.rpc(
      "get_invoices_expenses_summary",
      {
        p_org_id: orgId,
        p_from_date: dayDate,
        p_to_date: dayDate,
      }
    );
    expect(sumErr).toBeNull();
    const res = sumAfter as unknown as SummaryRpcResponse;
    expect(res.period_expenses.active_count).toBe(1);
    expect(res.period_expenses.active_total).toBe("45.0000");
    expect(res.period_expenses.paid_count).toBe(1);
    expect(res.period_expenses.paid_total).toBe("45.0000");
  });
});
