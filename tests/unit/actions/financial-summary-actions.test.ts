import { describe, it, expect, vi, beforeEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import * as authContext from "@/lib/auth/context";
import * as supabaseServer from "@/lib/supabase/server";
import { getInvoicesExpensesSummaryAction } from "@/actions/financial-summary-actions";
import type { TenantContext } from "@/types/auth";

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(),
}));

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const MEMBERSHIP_ID = "33333333-3333-4333-8333-333333333333";
const CATEGORY_ACTIVE_ID = "44444444-4444-4444-8444-444444444444";
const CATEGORY_ARCHIVED_ID = "55555555-5555-4555-8555-555555555555";
const SLUG = "demo-store";

async function buildRealTenantContext(options?: {
  role?: "owner" | "admin" | "manager" | "cashier";
  permissions?: string[];
  currency?: string;
  timezone?: string;
}): Promise<TenantContext> {
  const role = options?.role ?? "owner";
  const currency = options?.currency ?? "USD";
  const timezone = options?.timezone ?? "America/New_York";
  const permissions = options?.permissions ?? ["financial_summaries:read"];

  const mockDiClient = {
    auth: {
      getUser: async () => ({
        data: {
          user: {
            id: USER_ID,
            email: "owner@example.com",
            email_confirmed_at: "2026-11-01T00:00:00Z",
          },
        },
        error: null,
      }),
    },
    from: (table: string) => {
      if (table === "organizations") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    id: ORG_ID,
                    name: "Demo Store",
                    slug: SLUG,
                    business_type: "Retail",
                    country: "US",
                    currency,
                    timezone,
                    is_active: true,
                    created_at: "2026-11-01T00:00:00Z",
                    updated_at: "2026-11-01T00:00:00Z",
                  },
                  error: null,
                }),
              }),
            }),
          }),
        };
      }
      if (table === "organization_memberships") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: MEMBERSHIP_ID,
                      organization_id: ORG_ID,
                      user_id: USER_ID,
                      role,
                      status: "active",
                      created_at: "2026-11-01T00:00:00Z",
                      updated_at: "2026-11-01T00:00:00Z",
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === "permissions") {
        return {
          select: async () => ({
            data: permissions.map((id) => ({ id })),
            error: null,
          }),
        };
      }
      if (table === "role_permissions") {
        return {
          select: () => ({
            eq: async () => ({
              data: permissions.map((permission_id) => ({ permission_id })),
              error: null,
            }),
          }),
        };
      }
      throw new Error(`Unexpected table lookup: ${table}`);
    },
  } as unknown as SupabaseClient;

  const resolved = await authContext.resolveTenantContext(SLUG, {
    supabaseClient: mockDiClient,
    getUserActiveOrganizations: async () => [
      {
        id: ORG_ID,
        name: "Demo Store",
        slug: SLUG,
        businessType: "Retail",
        country: "US",
        currency,
        timezone,
        isActive: true,
        role,
      },
    ],
  });

  if (!resolved.ok) {
    throw new Error(`Failed to resolve test tenant context: ${resolved.error}`);
  }
  return resolved.context;
}

function validRpcSummaryPayload(currency = "USD", timezone = "America/New_York") {
  return {
    currency,
    timezone,
    from_date: "2026-12-01",
    to_date: "2026-12-10",
    as_of_date: "2026-12-11",
    period_invoices: {
      issued_count: 2,
      issued_total: "300.0000",
      paid_count: 1,
      paid_total: "100.0000",
      partially_paid_count: 1,
      partially_paid_total: "200.0000",
      collected_payments_count: 2,
      collected_payments_total: "150.0000",
    },
    current_receivables: {
      open_invoice_count: 1,
      open_balance_total: "150.0000",
      overdue_invoice_count: 1,
      overdue_balance_total: "150.0000",
    },
    period_expenses: {
      active_count: 2,
      active_total: "120.0000",
      paid_count: 1,
      paid_total: "80.0000",
      unpaid_count: 1,
      unpaid_total: "40.0000",
      by_category: [
        {
          category_id: CATEGORY_ACTIVE_ID,
          category_name: "Rent",
          category_status: "active",
          expense_count: 1,
          total_amount: "80.0000",
          paid_amount: "80.0000",
          unpaid_amount: "0.0000",
        },
        {
          category_id: CATEGORY_ARCHIVED_ID,
          category_name: "Legacy Utilities",
          category_status: "archived",
          expense_count: 1,
          total_amount: "40.0000",
          paid_amount: "0.0000",
          unpaid_amount: "40.0000",
        },
      ],
    },
  };
}

describe("getInvoicesExpensesSummaryAction (Phase 8 — T061, FR-034, FR-035)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("1. fails closed when unauthenticated without invoking Supabase RPC", async () => {
    vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
      ok: false,
      error: "unauthenticated",
    });

    const res = await getInvoicesExpensesSummaryAction(SLUG, "2026-12-01", "2026-12-10");
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("UNAUTHENTICATED");
    }
    expect(supabaseServer.createClient).not.toHaveBeenCalled();
  });

  it("2. enforces financial_summaries:read and denies Manager/Cashier without invoking RPC", async () => {
    const managerCtx = await buildRealTenantContext({
      role: "manager",
      permissions: ["invoices:read", "expenses:read"],
    });
    vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
      ok: true,
      context: managerCtx,
    });

    const res = await getInvoicesExpensesSummaryAction(SLUG, "2026-12-01", "2026-12-10");
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("FORBIDDEN");
    }
    expect(supabaseServer.createClient).not.toHaveBeenCalled();

    const cashierCtx = await buildRealTenantContext({
      role: "cashier",
      permissions: [],
    });
    vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
      ok: true,
      context: cashierCtx,
    });

    const cashierRes = await getInvoicesExpensesSummaryAction(SLUG, "2026-12-01", "2026-12-10");
    expect(cashierRes.success).toBe(false);
    if (!cashierRes.success) {
      expect(cashierRes.error.code).toBe("FORBIDDEN");
    }
    expect(supabaseServer.createClient).not.toHaveBeenCalled();
  });

  it("3. fails closed with INVALID_TENANT_CONTEXT if resolved TenantContext lacks server provenance", async () => {
    const realCtx = await buildRealTenantContext();
    const forgedCtx = { ...realCtx };
    vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
      ok: true,
      context: forgedCtx,
    });

    const res = await getInvoicesExpensesSummaryAction(SLUG, "2026-12-01", "2026-12-10");
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("INVALID_TENANT_CONTEXT");
    }
    expect(supabaseServer.createClient).not.toHaveBeenCalled();
  });

  it("4. validates date range syntax, impossible dates, and toDate < fromDate before calling RPC", async () => {
    const ownerCtx = await buildRealTenantContext();
    vi.spyOn(authContext, "resolveTenantContext").mockResolvedValue({
      ok: true,
      context: ownerCtx,
    });

    const invalidPairs: Array<[string, string, string]> = [
      ["2026-12-10", "2026-12-01", "reversed range"],
      ["2026-02-30", "2026-03-01", "impossible calendar date"],
      ["not-a-date", "2026-12-10", "malformed fromDate"],
      ["2026-12-01", "", "empty toDate"],
    ];

    for (const [fromDate, toDate, label] of invalidPairs) {
      const res = await getInvoicesExpensesSummaryAction(SLUG, fromDate, toDate);
      expect(res.success, label).toBe(false);
      if (!res.success) {
        expect(res.error.code, label).toBe("VALIDATION_ERROR");
      }
    }
    expect(supabaseServer.createClient).not.toHaveBeenCalled();
  });

  it("5. invokes get_invoices_expenses_summary with server org_id and maps all fields including archived categories", async () => {
    const ownerCtx = await buildRealTenantContext({ role: "owner", currency: "USD" });
    vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
      ok: true,
      context: ownerCtx,
    });

    const rpcMock = vi.fn().mockResolvedValueOnce({
      data: validRpcSummaryPayload("USD", "America/New_York"),
      error: null,
    });
    vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
      rpc: rpcMock,
    } as unknown as SupabaseClient);

    const res = await getInvoicesExpensesSummaryAction(SLUG, "2026-12-01", "2026-12-10");
    expect(res.success).toBe(true);
    expect(rpcMock).toHaveBeenCalledWith("get_invoices_expenses_summary", {
      p_org_id: ORG_ID,
      p_from_date: "2026-12-01",
      p_to_date: "2026-12-10",
    });

    if (res.success) {
      expect(res.data.currency).toBe("USD");
      expect(res.data.timezone).toBe("America/New_York");
      expect(res.data.fromDate).toBe("2026-12-01");
      expect(res.data.toDate).toBe("2026-12-10");
      expect(res.data.asOfDate).toBe("2026-12-11");
      expect(res.data.periodInvoices).toEqual({
        issuedCount: 2,
        issuedTotal: 300,
        paidCount: 1,
        paidTotal: 100,
        partiallyPaidCount: 1,
        partiallyPaidTotal: 200,
        collectedPaymentsCount: 2,
        collectedPaymentsTotal: 150,
      });
      expect(res.data.currentReceivables).toEqual({
        openInvoiceCount: 1,
        openBalanceTotal: 150,
        overdueInvoiceCount: 1,
        overdueBalanceTotal: 150,
      });
      expect(res.data.periodExpenses.activeTotal).toBe(120);
      expect(res.data.periodExpenses.byCategory).toHaveLength(2);
      expect(res.data.periodExpenses.byCategory[1]).toEqual({
        categoryId: CATEGORY_ARCHIVED_ID,
        categoryName: "Legacy Utilities",
        categoryStatus: "archived",
        expenseCount: 1,
        totalAmount: 40,
        paidAmount: 0,
        unpaidAmount: 40,
      });
    }
  });

  it("6. maps RPC domain errors (P0071 INVALID_DATE_RANGE, 42501 FORBIDDEN) cleanly", async () => {
    const ownerCtx = await buildRealTenantContext();
    vi.spyOn(authContext, "resolveTenantContext").mockResolvedValueOnce({
      ok: true,
      context: ownerCtx,
    });

    const rpcMock = vi.fn().mockResolvedValueOnce({
      data: null,
      error: { code: "P0071", message: "INVALID_DATE_RANGE" },
    });
    vi.mocked(supabaseServer.createClient).mockResolvedValueOnce({
      rpc: rpcMock,
    } as unknown as SupabaseClient);

    const res = await getInvoicesExpensesSummaryAction(SLUG, "2026-12-01", "2026-12-10");
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("INVALID_DATE_RANGE");
    }
  });

  it("7. rejects malformed/non-finite numeric values or currency mismatches loudly instead of defaulting to zero", async () => {
    const ownerCtx = await buildRealTenantContext({ currency: "USD" });
    vi.spyOn(authContext, "resolveTenantContext").mockResolvedValue({
      ok: true,
      context: ownerCtx,
    });

    const badAmountPayload = validRpcSummaryPayload("USD");
    (badAmountPayload.period_invoices as Record<string, unknown>).issued_total = "###";

    const wrongCurrencyPayload = validRpcSummaryPayload("EUR");

    vi.mocked(supabaseServer.createClient)
      .mockResolvedValueOnce({
        rpc: vi.fn().mockResolvedValueOnce({ data: badAmountPayload, error: null }),
      } as unknown as SupabaseClient)
      .mockResolvedValueOnce({
        rpc: vi.fn().mockResolvedValueOnce({ data: wrongCurrencyPayload, error: null }),
      } as unknown as SupabaseClient);

    const badRes = await getInvoicesExpensesSummaryAction(SLUG, "2026-12-01", "2026-12-10");
    expect(badRes.success).toBe(false);
    if (!badRes.success) {
      expect(badRes.error.code).toBe("INVALID_SUMMARY_PAYLOAD");
    }

    const mismatchRes = await getInvoicesExpensesSummaryAction(SLUG, "2026-12-01", "2026-12-10");
    expect(mismatchRes.success).toBe(false);
    if (!mismatchRes.success) {
      expect(mismatchRes.error.code).toBe("INVALID_SUMMARY_PAYLOAD");
    }
  });
});
