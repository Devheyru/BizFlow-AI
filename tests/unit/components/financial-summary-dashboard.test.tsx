import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FinancialSummaryDashboard } from "@/components/financials/financial-summary-dashboard";
import { InvoicesListView } from "@/components/invoices/invoices-list-view";
import { ExpensesListView } from "@/components/expenses/expenses-list-view";
import * as summaryActions from "@/actions/financial-summary-actions";
import type { InvoicesExpensesSummary, PaginatedExpensesList } from "@/types/expenses";
import type { PaginatedInvoicesList } from "@/types/invoices";

const mockPush = vi.fn();
const mockRefresh = vi.fn();
let mockSearchParams = new URLSearchParams();

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mockPush,
    refresh: mockRefresh,
  }),
  useSearchParams: () => mockSearchParams,
}));

vi.mock("@/actions/financial-summary-actions", () => ({
  getInvoicesExpensesSummaryAction: vi.fn(),
}));

const SAMPLE_SUMMARY: InvoicesExpensesSummary = {
  currency: "USD",
  timezone: "America/New_York",
  fromDate: "2026-12-01",
  toDate: "2026-12-10",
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
    byCategory: [
      {
        categoryId: "cat-1",
        categoryName: "Rent",
        categoryStatus: "active",
        expenseCount: 1,
        totalAmount: 80,
        paidAmount: 80,
        unpaidAmount: 0,
      },
      {
        categoryId: "cat-2",
        categoryName: "Legacy Utilities",
        categoryStatus: "archived",
        expenseCount: 1,
        totalAmount: 40,
        paidAmount: 0,
        unpaidAmount: 40,
      },
    ],
  },
};

const EMPTY_INVOICES: PaginatedInvoicesList = {
  items: [],
  totalCount: 0,
  page: 1,
  pageSize: 20,
  totalPages: 1,
};

const EMPTY_EXPENSES: PaginatedExpensesList = {
  items: [],
  totalCount: 0,
  page: 1,
  pageSize: 20,
  totalPages: 1,
};

describe("FinancialSummaryDashboard & Workspace Integration (T063, US6)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSearchParams = new URLSearchParams();
  });

  it("1. renders period activity separately from current As of Today receivables in Invoices workspace", () => {
    render(
      <InvoicesListView
        slug="acme"
        initialData={EMPTY_INVOICES}
        currency="USD"
        canCreate={true}
        canUpdate={true}
        canViewFinancialSummary={true}
        initialSummary={SAMPLE_SUMMARY}
        initialSummaryFrom="2026-12-01"
        initialSummaryTo="2026-12-10"
        orgTimezone="America/New_York"
      />
    );

    const dashboard = screen.getByTestId("financial-summary-dashboard");
    expect(dashboard).toBeInTheDocument();
    expect(screen.getByTestId("summary-period-activity")).toBeInTheDocument();
    expect(screen.getByTestId("summary-current-receivables")).toBeInTheDocument();
    expect(screen.getByTestId("kpi-period-issued-total")).toHaveTextContent("$300.00");
    expect(screen.getByTestId("kpi-period-collected-total")).toHaveTextContent("$150.00");
    expect(screen.getByTestId("kpi-period-expenses-total")).toHaveTextContent("$120.00");
    expect(screen.getByTestId("kpi-open-receivables-total")).toHaveTextContent("$150.00");
    expect(screen.getByTestId("kpi-overdue-receivables-total")).toHaveTextContent("$150.00");
    expect(dashboard).toHaveTextContent("Independent of period dates");
  });

  it("2. hides financial summary completely when canViewFinancialSummary is false (Manager role isolation)", () => {
    render(
      <InvoicesListView
        slug="acme"
        initialData={EMPTY_INVOICES}
        currency="USD"
        canCreate={true}
        canUpdate={true}
        canViewFinancialSummary={false}
        initialSummary={null}
      />
    );
    expect(screen.queryByTestId("financial-summary-dashboard")).not.toBeInTheDocument();

    render(
      <ExpensesListView
        slug="acme"
        initialData={EMPTY_EXPENSES}
        initialCategories={[]}
        currency="USD"
        defaultExpenseDate="2026-12-11"
        canCreate={true}
        canUpdate={true}
        canPay={true}
        canVoid={false}
        canViewCategories={true}
        canManageCategories={false}
        canViewFinancialSummary={false}
        initialSummary={null}
      />
    );
    expect(screen.queryByTestId("financial-summary-dashboard")).not.toBeInTheDocument();
  });

  it("3. renders Expenses totals and preserves archived categories in Expenses category breakdown", () => {
    render(
      <ExpensesListView
        slug="acme"
        initialData={EMPTY_EXPENSES}
        initialCategories={[]}
        currency="USD"
        defaultExpenseDate="2026-12-11"
        canCreate={true}
        canUpdate={true}
        canPay={true}
        canVoid={true}
        canViewCategories={true}
        canManageCategories={true}
        canViewFinancialSummary={true}
        initialSummary={SAMPLE_SUMMARY}
        initialSummaryFrom="2026-12-01"
        initialSummaryTo="2026-12-10"
        orgTimezone="America/New_York"
      />
    );

    expect(screen.getByTestId("kpi-expenses-active-total")).toHaveTextContent("$120.00");
    expect(screen.getByTestId("kpi-expenses-paid-total")).toHaveTextContent("$80.00");
    expect(screen.getByTestId("kpi-expenses-unpaid-total")).toHaveTextContent("$40.00");
    const catSection = screen.getByTestId("summary-expense-categories");
    expect(catSection).toHaveTextContent("Rent");
    expect(catSection).toHaveTextContent("Legacy Utilities");
    expect(catSection).toHaveTextContent("Archived");
  });

  it("4. rejects reversed date ranges locally before calling server action and fetches updated period when valid", async () => {
    const novemberSummary: InvoicesExpensesSummary = {
      ...SAMPLE_SUMMARY,
      fromDate: "2026-11-01",
      toDate: "2026-11-30",
      periodInvoices: {
        ...SAMPLE_SUMMARY.periodInvoices,
        issuedCount: 1,
        issuedTotal: 999,
      },
    };
    vi.mocked(summaryActions.getInvoicesExpensesSummaryAction).mockResolvedValueOnce({
      success: true,
      data: novemberSummary,
    });

    render(
      <FinancialSummaryDashboard
        slug="acme"
        workspace="invoices"
        initialSummary={SAMPLE_SUMMARY}
        initialFromDate="2026-12-01"
        initialToDate="2026-12-10"
        orgTimezone="America/New_York"
      />
    );

    fireEvent.change(screen.getByLabelText("Summary From"), { target: { value: "2026-12-15" } });
    fireEvent.change(screen.getByLabelText("Summary To"), { target: { value: "2026-12-01" } });
    fireEvent.click(screen.getByRole("button", { name: /apply period/i }));

    expect(screen.getByTestId("summary-error-banner")).toHaveTextContent(
      /end date must be on or after start date/i
    );
    expect(summaryActions.getInvoicesExpensesSummaryAction).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Summary From"), { target: { value: "2026-11-01" } });
    fireEvent.change(screen.getByLabelText("Summary To"), { target: { value: "2026-11-30" } });
    fireEvent.click(screen.getByRole("button", { name: /apply period/i }));

    await waitFor(() => {
      expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenCalledWith(
        "acme",
        "2026-11-01",
        "2026-11-30"
      );
    });
    expect(screen.getByTestId("kpi-period-issued-total")).toHaveTextContent("$999.00");
  });

  it("5. preserves currency exponent precision (JPY 0-dec, KWD 3-dec) using BigInt rounding", () => {
    const jpySummary: InvoicesExpensesSummary = {
      ...SAMPLE_SUMMARY,
      currency: "JPY",
      periodInvoices: {
        ...SAMPLE_SUMMARY.periodInvoices,
        issuedTotal: 1234.5,
      },
    };

    const { rerender } = render(
      <FinancialSummaryDashboard
        slug="acme"
        workspace="invoices"
        initialSummary={jpySummary}
        initialFromDate="2026-12-01"
        initialToDate="2026-12-10"
        orgTimezone="Asia/Tokyo"
      />
    );
    expect(screen.getByTestId("kpi-period-issued-total")).toHaveTextContent("¥1,235");

    rerender(
      <FinancialSummaryDashboard
        slug="acme"
        workspace="invoices"
        initialSummary={{
          ...SAMPLE_SUMMARY,
          currency: "KWD",
          periodInvoices: {
            ...SAMPLE_SUMMARY.periodInvoices,
            issuedTotal: 1.2345,
          },
        }}
        initialFromDate="2026-12-01"
        initialToDate="2026-12-10"
        orgTimezone="Asia/Kuwait"
      />
    );
    expect(screen.getByTestId("kpi-period-issued-total")).toHaveTextContent("KWD 1.235");
  });

  it("6. invokes summary action once per refreshTrigger increment without duplicate fetches across prop updates or subsequent range changes", async () => {
    const updatedDecSummary: InvoicesExpensesSummary = {
      ...SAMPLE_SUMMARY,
      fromDate: "2026-12-01",
      toDate: "2026-12-10",
      periodExpenses: {
        ...SAMPLE_SUMMARY.periodExpenses,
        activeTotal: 250,
      },
    };
    const octSummary: InvoicesExpensesSummary = {
      ...SAMPLE_SUMMARY,
      fromDate: "2026-10-01",
      toDate: "2026-10-31",
      periodExpenses: {
        ...SAMPLE_SUMMARY.periodExpenses,
        activeTotal: 75,
      },
    };

    vi.mocked(summaryActions.getInvoicesExpensesSummaryAction)
      .mockResolvedValueOnce({ success: true, data: updatedDecSummary })
      .mockResolvedValueOnce({ success: true, data: octSummary });

    const { rerender } = render(
      <FinancialSummaryDashboard
        slug="acme"
        workspace="expenses"
        initialSummary={SAMPLE_SUMMARY}
        initialFromDate="2026-12-01"
        initialToDate="2026-12-10"
        orgTimezone="America/New_York"
        refreshTrigger={0}
      />
    );

    expect(summaryActions.getInvoicesExpensesSummaryAction).not.toHaveBeenCalled();

    // Increment refreshTrigger -> single refresh call
    rerender(
      <FinancialSummaryDashboard
        slug="acme"
        workspace="expenses"
        initialSummary={{ ...SAMPLE_SUMMARY }}
        initialFromDate="2026-12-01"
        initialToDate="2026-12-10"
        orgTimezone="America/New_York"
        refreshTrigger={1}
      />
    );

    await waitFor(() => {
      expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId("kpi-expenses-active-total")).toHaveTextContent("$250.00");

    // Simulated router.refresh() prop reference update with same trigger -> zero extra calls
    rerender(
      <FinancialSummaryDashboard
        slug="acme"
        workspace="expenses"
        initialSummary={updatedDecSummary}
        initialFromDate="2026-12-01"
        initialToDate="2026-12-10"
        orgTimezone="America/New_York"
        refreshTrigger={1}
      />
    );
    expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenCalledTimes(1);

    // Changing to a new date range after refreshTrigger >= 1 -> called ONCE for October (zero duplicate effect call!)
    fireEvent.change(screen.getByLabelText("Summary From"), { target: { value: "2026-10-01" } });
    fireEvent.change(screen.getByLabelText("Summary To"), { target: { value: "2026-10-31" } });
    fireEvent.click(screen.getByRole("button", { name: /apply period/i }));

    await waitFor(() => {
      expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenCalledTimes(2);
    });
    expect(summaryActions.getInvoicesExpensesSummaryAction).toHaveBeenNthCalledWith(
      2,
      "acme",
      "2026-10-01",
      "2026-10-31"
    );
    expect(screen.getByTestId("kpi-expenses-active-total")).toHaveTextContent("$75.00");
  });
});
