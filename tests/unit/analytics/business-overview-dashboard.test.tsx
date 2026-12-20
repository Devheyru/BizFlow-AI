import React from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BusinessOverviewDashboard } from "@/components/dashboard/business-overview-dashboard";
import { AnalyticsQueryProvider } from "@/components/providers/analytics-query-provider";
import { resolveAnalyticsDatePresetRange } from "@/lib/validations/analytics";
import type {
  AnalyticsPeriodPreset,
  BusinessOverviewSummary,
  ExactMoneyValue,
  PeriodComparisonMetric,
} from "@/types/analytics";

const mockGetDashboardOverviewAction = vi.fn();

vi.mock("@/actions/analytics-actions", () => ({
  getDashboardOverviewAction: (...args: unknown[]) =>
    mockGetDashboardOverviewAction(...args),
}));

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

function money(amountNum: number): ExactMoneyValue {
  const formatted = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amountNum);
  return {
    exactAmount: amountNum.toFixed(4),
    amount: amountNum,
    formatted,
  };
}

function metric(curr: number, prev = 0): PeriodComparisonMetric {
  const delta = curr - prev;
  const pctChange =
    prev !== 0 ? Number((((curr - prev) / Math.abs(prev)) * 100).toFixed(1)) : null;
  return {
    current: money(curr),
    previous: money(prev),
    delta: money(delta),
    pctChange,
  };
}

function buildSummary(params: {
  preset: AnalyticsPeriodPreset;
  fromDate: string;
  toDate: string;
  combinedRevenue: number;
  posNetSales: number;
  emptyTrend?: boolean;
}): BusinessOverviewSummary {
  const hasTrend = !params.emptyTrend;
  return {
    metadata: {
      organizationName: "Remediation Test Store",
      slug: "rem-store",
      businessType: "retail",
      country: "US",
      currency: "USD",
      timezone: "UTC",
      role: "owner",
      periodPreset: params.preset,
      fromDate: params.fromDate,
      toDate: params.toDate,
      prevFromDate: "2026-01-01",
      prevToDate: "2026-01-31",
      asOfDate: "2026-12-20",
      granularity: "daily",
    },
    financialSummary: {
      combinedRevenueExTax: metric(params.combinedRevenue, params.combinedRevenue / 2),
      posNetRevenueExTax: metric(params.combinedRevenue, params.combinedRevenue / 2),
      invoicedRevenueExTax: metric(0, 0),
      invoicedGrossTotal: metric(0, 0),
      totalCashCollected: metric(params.posNetSales, 0),
      posNetCollections: metric(params.posNetSales, 0),
      invoicePaymentsCollected: metric(0, 0),
      activeExpenses: {
        total: metric(50, 0),
        paid: money(50),
        unpaid: money(0),
        net: money(50),
        tax: money(0),
      },
      receivablesSnapshot: {
        asOfDate: "2026-12-20",
        openInvoiceCount: 0,
        openBalanceTotal: money(0),
        overdueInvoiceCount: 0,
        overdueBalanceTotal: money(0),
      },
    },
    salesSummary: {
      posGrossSales: metric(params.posNetSales, 0),
      posReturns: metric(0, 0),
      posNetSales: metric(params.posNetSales, 0),
      transactionCount: { current: params.posNetSales > 0 ? 5 : 0, previous: 0, delta: 5, pctChange: null },
      averageTransactionValue: metric(params.posNetSales > 0 ? 20 : 0, 0),
      voidedCount: { current: 0, previous: 0, delta: 0, pctChange: null },
      voidedAmount: metric(0, 0),
    },
    profitabilitySummary: null,
    inventorySnapshot: {
      asOfDate: "2026-12-20",
      totalTrackedProducts: 10,
      inStockCount: 10,
      lowStockCount: 0,
      outOfStockCount: 0,
      valuation: null,
      lowStockAlerts: [],
    },
    customersSnapshot: {
      asOfDate: "2026-12-20",
      totalActiveCustomers: 3,
      newCustomersInPeriod: 1,
    },
    pendingRefundsSnapshot: null,
    trendSeries: hasTrend
      ? [
          {
            bucketKey: params.fromDate,
            bucketLabel: params.fromDate,
            posNetSales: money(params.posNetSales),
            posNetRevenueExTax: money(params.combinedRevenue),
            invoicedRevenueExTax: money(0),
            combinedRevenueExTax: money(params.combinedRevenue),
            cashCollected: money(params.posNetSales),
            activeExpenses: money(50),
          },
        ]
      : [],
    overdueInvoicesAlerts: [],
    recentSales: [],
  };
}

function renderWithProvider(initialSummary: BusinessOverviewSummary) {
  return render(
    <AnalyticsQueryProvider
      organizationId="11111111-1111-1111-1111-111111111111"
      role="owner"
      permissions={["dashboard:read", "reports:read", "financial_summaries:read", "sales:read"]}
    >
      <BusinessOverviewDashboard
        slug="rem-store"
        organizationId="11111111-1111-1111-1111-111111111111"
        initialSummary={initialSummary}
        canCreateSale={true}
        canViewReports={true}
      />
    </AnalyticsQueryProvider>
  );
}

describe("Defect B Regression: BusinessOverviewDashboard Stale Data Prevention", () => {
  const initialRange = resolveAnalyticsDatePresetRange("this_month", "UTC");
  const todayRange = resolveAnalyticsDatePresetRange("today", "UTC");
  const last7Range = resolveAnalyticsDatePresetRange("last_7_days", "UTC");

  let initialSummary!: BusinessOverviewSummary;

  beforeEach(() => {
    vi.clearAllMocks();
    initialSummary = buildSummary({
      preset: "this_month",
      fromDate: initialRange.fromDate,
      toDate: initialRange.toDate,
      combinedRevenue: 1250,
      posNetSales: 1375,
    });
  });

  it("1-3. renders initial SSR summary, supports preset changes, and supports custom date ranges", async () => {
    renderWithProvider(initialSummary);

    // 1. Initial render displays matching initialSummary without redundant action call
    expect(screen.getByTestId("kpi-combined-revenue")).toHaveTextContent("$1,250.00");
    expect(screen.getByTestId("dashboard-period-range")).toHaveTextContent(
      `${initialRange.fromDate} – ${initialRange.toDate}`
    );
    expect(mockGetDashboardOverviewAction).not.toHaveBeenCalled();

    // 2. Successful preset change ("Today")
    const todayDto = buildSummary({
      preset: "today",
      fromDate: todayRange.fromDate,
      toDate: todayRange.toDate,
      combinedRevenue: 99,
      posNetSales: 110,
    });
    mockGetDashboardOverviewAction.mockResolvedValueOnce({
      success: true,
      data: todayDto,
    });

    fireEvent.click(screen.getByRole("button", { name: "Today" }));
    await waitFor(() => {
      expect(screen.getByTestId("kpi-combined-revenue")).toHaveTextContent("$99.00");
    });
    expect(screen.getByTestId("dashboard-period-range")).toHaveTextContent(
      `${todayRange.fromDate} – ${todayRange.toDate}`
    );

    // 3. Successful custom date-range selection
    const customDto = buildSummary({
      preset: "custom",
      fromDate: "2026-02-01",
      toDate: "2026-02-28",
      combinedRevenue: 420,
      posNetSales: 460,
    });
    mockGetDashboardOverviewAction.mockResolvedValueOnce({
      success: true,
      data: customDto,
    });

    fireEvent.change(screen.getByLabelText("Dashboard from date"), {
      target: { value: "2026-02-01" },
    });
    fireEvent.change(screen.getByLabelText("Dashboard to date"), {
      target: { value: "2026-02-28" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply Range" }));

    await waitFor(() => {
      expect(screen.getByTestId("kpi-combined-revenue")).toHaveTextContent("$420.00");
    });
    expect(screen.getByTestId("dashboard-period-range")).toHaveTextContent(
      "2026-02-01 – 2026-02-28"
    );
  });

  it("4-8. hides stale previous-period KPIs on failed refetch, keeps error alert, recovers on Retry, and preserves cached period metadata", async () => {
    renderWithProvider(initialSummary);

    // Fail initial + 1 automatic retry in AnalyticsQueryProvider
    mockGetDashboardOverviewAction.mockResolvedValue({
      success: false,
      error: { code: "ANALYTICS_ERROR", message: "Backend analytics timeout." },
    });

    fireEvent.click(screen.getByRole("button", { name: "Last 7 Days" }));

    // 7/9 (loading before retry completes): never shows initialSummary KPIs while pending
    expect(screen.queryByTestId("kpi-combined-revenue")).not.toBeInTheDocument();
    expect(screen.getByTestId("dashboard-period-loading")).toHaveTextContent(
      `${last7Range.fromDate} – ${last7Range.toDate}`
    );

    // Wait for automatic retry to settle into error state
    await waitFor(
      () => {
        expect(screen.getByRole("alert")).toHaveTextContent("Backend analytics timeout.");
      },
      { timeout: 5000 }
    );

    // Regression assertions that would FAIL under previous `overviewQuery.data ?? initialSummary`:
    // Previous-period KPI card values ($1,250.00 / $1,375.00) and panels MUST NOT be rendered!
    expect(screen.queryByTestId("kpi-combined-revenue")).not.toBeInTheDocument();
    expect(screen.queryByTestId("dashboard-kpi-grid")).not.toBeInTheDocument();
    expect(screen.queryByTestId("dashboard-trend-chart")).not.toBeInTheDocument();
    expect(screen.queryByTestId("dashboard-operational-panels")).not.toBeInTheDocument();
    expect(screen.queryByText("$1,250.00")).not.toBeInTheDocument();

    // Explicit failed-period state & header metadata both show selected Last 7 Days range
    expect(screen.getByTestId("dashboard-period-error-state")).toHaveTextContent(
      `${last7Range.fromDate} – ${last7Range.toDate}`
    );
    expect(screen.getByTestId("dashboard-period-range")).toHaveTextContent(
      `${last7Range.fromDate} – ${last7Range.toDate}`
    );

    // 7. Retry recovers cleanly with selected period's KPIs
    const retryDto = buildSummary({
      preset: "last_7_days",
      fromDate: last7Range.fromDate,
      toDate: last7Range.toDate,
      combinedRevenue: 310,
      posNetSales: 341,
    });
    mockGetDashboardOverviewAction.mockResolvedValueOnce({
      success: true,
      data: retryDto,
    });

    fireEvent.click(screen.getByRole("button", { name: "Retry Selected Period" }));

    await waitFor(() => {
      expect(screen.getByTestId("kpi-combined-revenue")).toHaveTextContent("$310.00");
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByTestId("dashboard-period-error-state")).not.toBeInTheDocument();
    expect(screen.getByTestId("dashboard-period-range")).toHaveTextContent(
      `${last7Range.fromDate} – ${last7Range.toDate}`
    );

    // 8. Returning to valid cached period ("This Month") restores cached KPIs & matching metadata
    const callCountBeforeReturn = mockGetDashboardOverviewAction.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "This Month" }));

    expect(screen.getByTestId("kpi-combined-revenue")).toHaveTextContent("$1,250.00");
    expect(screen.getByTestId("dashboard-period-range")).toHaveTextContent(
      `${initialRange.fromDate} – ${initialRange.toDate}`
    );
    expect(mockGetDashboardOverviewAction.mock.calls.length).toBe(callCountBeforeReturn);
  });

  it("9. renders explicit loading state while pending and empty-state visualization when new period has zero activity", async () => {
    renderWithProvider(initialSummary);

    let resolvePending!: (val: { success: true; data: BusinessOverviewSummary }) => void;
    const pendingPromise = new Promise<{ success: true; data: BusinessOverviewSummary }>(
      (resolve) => {
        resolvePending = resolve;
      }
    );
    mockGetDashboardOverviewAction.mockReturnValueOnce(pendingPromise);

    fireEvent.click(screen.getByRole("button", { name: "Today" }));

    expect(screen.getByTestId("dashboard-period-loading")).toHaveTextContent(
      `${todayRange.fromDate} – ${todayRange.toDate}`
    );
    expect(screen.queryByTestId("dashboard-kpi-grid")).not.toBeInTheDocument();

    resolvePending({
      success: true,
      data: buildSummary({
        preset: "today",
        fromDate: todayRange.fromDate,
        toDate: todayRange.toDate,
        combinedRevenue: 0,
        posNetSales: 0,
        emptyTrend: true,
      }),
    });

    await waitFor(() => {
      expect(screen.getByTestId("kpi-combined-revenue")).toHaveTextContent("$0.00");
    });
    expect(
      screen.getByText("No authorized financial or sales activity in the selected period.")
    ).toBeInTheDocument();
  });
});
