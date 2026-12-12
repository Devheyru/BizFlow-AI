import { describe, it, expect, vi, beforeEach } from "vitest";
import { getTenantContext } from "@/lib/auth/context";
import * as permissions from "@/lib/auth/permissions";
import * as invoiceActions from "@/actions/invoice-actions";
import * as expenseActions from "@/actions/expense-actions";
import * as summaryActions from "@/actions/financial-summary-actions";
import InvoicesPage from "@/app/[slug]/invoices/page";
import ExpensesPage from "@/app/[slug]/expenses/page";
import type { TenantContext } from "@/types/auth";
import type { InvoicesExpensesSummary } from "@/types/expenses";

vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
}));

vi.mock("@/lib/auth/context", () => ({
  getTenantContext: vi.fn(),
}));

vi.mock("@/lib/auth/permissions", () => ({
  hasPermission: vi.fn(),
}));

vi.mock("@/actions/invoice-actions", () => ({
  getInvoicesAction: vi.fn(),
}));

vi.mock("@/actions/expense-actions", () => ({
  getExpensesAction: vi.fn(),
  getExpenseCategoriesAction: vi.fn(),
}));

vi.mock("@/actions/financial-summary-actions", () => ({
  getInvoicesExpensesSummaryAction: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(),
}));

const MOCK_SUMMARY: InvoicesExpensesSummary = {
  currency: "USD",
  timezone: "America/New_York",
  fromDate: "2026-12-01",
  toDate: "2026-12-11",
  asOfDate: "2026-12-11",
  periodInvoices: {
    issuedCount: 2,
    issuedTotal: 300,
    paidCount: 1,
    paidTotal: 100,
    partiallyPaidCount: 1,
    partiallyPaidTotal: 200,
    collectedPaymentsCount: 2,
    collectedPaymentsTotal: 150,
  },
  currentReceivables: {
    openInvoiceCount: 1,
    openBalanceTotal: 150,
    overdueInvoiceCount: 1,
    overdueBalanceTotal: 150,
  },
  periodExpenses: {
    activeCount: 2,
    activeTotal: 120,
    paidCount: 1,
    paidTotal: 80,
    unpaidCount: 1,
    unpaidTotal: 40,
    byCategory: [],
  },
};

describe("RSC Financial Summary Authorization Gate (T063, SEC-005)", () => {
  const mockContext: TenantContext = {
    user: {
      id: "user-1",
      email: "user@acme.com",
      app_metadata: {},
      user_metadata: {},
      aud: "authenticated",
      created_at: "2026-11-01T00:00:00Z",
    },
    organization: {
      id: "org-1",
      name: "Acme",
      slug: "acme",
      address: null,
      phone: null,
      email: null,
      tax_id: null,
      business_type: "retail",
      country: "US",
      currency: "USD",
      timezone: "America/New_York",
      is_active: true,
      client_mutation_id: null,
      closed_at: null,
      closed_by: null,
      created_by: "user-1",
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-11-01T00:00:00Z",
    },
    membership: {
      id: "mem-1",
      organization_id: "org-1",
      user_id: "user-1",
      role: "manager",
      status: "active",
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-11-01T00:00:00Z",
    },
    role: "manager",
    activeOrganizations: [],
    permissions: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getTenantContext).mockResolvedValue(mockContext);
    vi.mocked(invoiceActions.getInvoicesAction).mockResolvedValue({
      success: true,
      data: { items: [], totalCount: 0, page: 1, pageSize: 20, totalPages: 1 },
    });
    vi.mocked(expenseActions.getExpensesAction).mockResolvedValue({
      success: true,
      data: { items: [], totalCount: 0, page: 1, pageSize: 20, totalPages: 1 },
    });
    vi.mocked(expenseActions.getExpenseCategoriesAction).mockResolvedValue({
      success: true,
      data: [],
    });
    vi.mocked(summaryActions.getInvoicesExpensesSummaryAction).mockResolvedValue({
      success: true,
      data: MOCK_SUMMARY,
    });
  });

  it("never calls getInvoicesExpensesSummaryAction or serializes summary props on /invoices when financial_summaries:read is denied", async () => {
    vi.mocked(permissions.hasPermission).mockImplementation(
      (_ctx, perm) => perm === "invoices:read"
    );

    const element = await InvoicesPage({
      params: Promise.resolve({ slug: "acme" }),
      searchParams: Promise.resolve({
        summaryFrom: "2026-12-01",
        summaryTo: "2026-12-10",
      }),
    });

    expect(summaryActions.getInvoicesExpensesSummaryAction).not.toHaveBeenCalled();
    expect(element.props.children.props.canViewFinancialSummary).toBe(false);
    expect(element.props.children.props.initialSummary).toBeNull();
    expect(element.props.children.props.summaryError).toBeNull();
  });

  it("loads and serializes summary props on /invoices when financial_summaries:read is granted", async () => {
    vi.mocked(permissions.hasPermission).mockImplementation(
      (_ctx, perm) => perm === "invoices:read" || perm === "financial_summaries:read"
    );

    const element = await InvoicesPage({
      params: Promise.resolve({ slug: "acme" }),
      searchParams: Promise.resolve({
        summaryFrom: "2026-12-01",
        summaryTo: "2026-12-10",
      }),
    });

    expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenCalledWith(
      "acme",
      "2026-12-01",
      "2026-12-10"
    );
    expect(element.props.children.props.canViewFinancialSummary).toBe(true);
    expect(element.props.children.props.initialSummary).toEqual(MOCK_SUMMARY);
  });

  it("never calls getInvoicesExpensesSummaryAction or serializes summary props on /expenses when financial_summaries:read is denied", async () => {
    vi.mocked(permissions.hasPermission).mockImplementation(
      (_ctx, perm) => perm === "expenses:read"
    );

    const element = await ExpensesPage({
      params: Promise.resolve({ slug: "acme" }),
      searchParams: Promise.resolve({
        summaryFrom: "2026-12-01",
        summaryTo: "2026-12-10",
      }),
    });

    expect(summaryActions.getInvoicesExpensesSummaryAction).not.toHaveBeenCalled();
    expect(element.props.children.props.canViewFinancialSummary).toBe(false);
    expect(element.props.children.props.initialSummary).toBeNull();
    expect(element.props.children.props.summaryError).toBeNull();
  });

  it("loads and serializes summary props on /expenses when financial_summaries:read is granted", async () => {
    vi.mocked(permissions.hasPermission).mockImplementation(
      (_ctx, perm) => perm === "expenses:read" || perm === "financial_summaries:read"
    );

    const element = await ExpensesPage({
      params: Promise.resolve({ slug: "acme" }),
      searchParams: Promise.resolve({
        summaryFrom: "2026-12-01",
        summaryTo: "2026-12-10",
      }),
    });

    expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenCalledWith(
      "acme",
      "2026-12-01",
      "2026-12-10"
    );
    expect(element.props.children.props.canViewFinancialSummary).toBe(true);
    expect(element.props.children.props.initialSummary).toEqual(MOCK_SUMMARY);
  });
});
