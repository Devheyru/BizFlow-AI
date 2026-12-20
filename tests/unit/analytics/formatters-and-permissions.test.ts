import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";

vi.mock("server-only", () => ({}));

let mockPathname = "/acme/dashboard";
const mockRouterPush = vi.fn();
const mockRouterRefresh = vi.fn();

vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
  useRouter: () => ({
    push: mockRouterPush,
    refresh: mockRouterRefresh,
    replace: vi.fn(),
  }),
}));

const mockSwitchOrganizationAction = vi.fn();
vi.mock("@/actions/organization-actions", () => ({
  switchOrganizationAction: (...args: unknown[]) => mockSwitchOrganizationAction(...args),
}));

const mockAuthStateListeners: Array<(event: string) => void> = [];
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    auth: {
      onAuthStateChange: (cb: (event: string) => void) => {
        mockAuthStateListeners.push(cb);
        return {
          data: {
            subscription: {
              unsubscribe: vi.fn(),
            },
          },
        };
      },
    },
  }),
}));

import { mapAnalyticsError } from "@/lib/analytics/error-codes";
import {
  buildCountComparison,
  buildMoneyComparisonMetric,
  formatAnalyticsQuantity,
  formatPctChangeBadge,
  formatSafePctDisplay,
  parseExactMoneyValue,
} from "@/lib/analytics/formatters";
import { sanitizeOverviewByPermissions } from "@/lib/analytics/queries";
import {
  ROLE_PERMISSIONS,
  SYSTEM_PERMISSIONS,
  hasPermission,
} from "@/lib/auth/permissions";
import {
  AnalyticsQueryProvider,
  buildAnalyticsQueryKey,
  computePermissionFingerprint,
  useInvalidateAnalyticsQueries,
} from "@/components/providers/analytics-query-provider";
import { TenantNav } from "@/components/layout/tenant-nav";
import { OrganizationSwitcher } from "@/components/layout/OrganizationSwitcher";
import { SignOutButton } from "@/components/layout/sign-out-button";
import { usePosCheckout } from "@/components/pos/checkout-handler";
import type { BusinessOverviewSummary } from "@/types/analytics";
import type { AppRole, Organization, OrganizationMembership, PermissionKey, TenantContext } from "@/types/auth";
import type { User } from "@supabase/supabase-js";

vi.mock("@/lib/sales/canonical-hash", () => ({
  computeCanonicalSalePayloadHash: async () => "canonical-hash-test",
}));

const mockExecuteSaleAction = vi.fn();
vi.mock("@/actions/sales-actions", () => ({
  executeSaleAction: (...args: unknown[]) => mockExecuteSaleAction(...args),
}));

function buildTenantContext(
  role: AppRole,
  permissions: readonly PermissionKey[],
  status: "active" | "suspended" = "active",
  orgId = "11111111-1111-4111-8111-111111111111"
): TenantContext {
  return {
    user: { id: "user-1", email: "user@example.com" } as unknown as User,
    organization: {
      id: orgId,
      name: "Acme Retail",
      slug: "acme",
      business_type: "retail",
      country: "US",
      currency: "USD",
      timezone: "America/New_York",
      is_active: true,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    } as unknown as Organization,
    membership: {
      id: "mem-1",
      organization_id: orgId,
      user_id: "user-1",
      role,
      status,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    } as unknown as OrganizationMembership,
    role,
    activeOrganizations: [],
    permissions: [...permissions],
  };
}

function buildFullOverviewSample(): BusinessOverviewSummary {
  const usd100 = parseExactMoneyValue("100.0000", "USD", "usd100");
  const usd25 = parseExactMoneyValue("25.0000", "USD", "usd25");
  const cmp100 = buildMoneyComparisonMetric("100.0000", "50.0000", "USD", "100.0", "cmp100");
  const cnt10 = buildCountComparison(10, 5, "100.0");

  return {
    metadata: {
      organizationName: "Acme Retail",
      slug: "acme",
      businessType: "retail",
      country: "US",
      currency: "USD",
      timezone: "America/New_York",
      role: "owner",
      periodPreset: "this_month",
      fromDate: "2026-03-01",
      toDate: "2026-03-31",
      prevFromDate: "2026-02-01",
      prevToDate: "2026-02-28",
      asOfDate: "2026-03-31",
      granularity: "daily",
    },
    financialSummary: {
      combinedRevenueExTax: cmp100,
      posNetRevenueExTax: cmp100,
      invoicedRevenueExTax: cmp100,
      invoicedGrossTotal: cmp100,
      totalCashCollected: cmp100,
      posNetCollections: cmp100,
      invoicePaymentsCollected: cmp100,
      activeExpenses: {
        total: cmp100,
        paid: usd25,
        unpaid: usd25,
        net: usd25,
        tax: usd25,
      },
      receivablesSnapshot: {
        asOfDate: "2026-03-31",
        openInvoiceCount: 3,
        openBalanceTotal: usd100,
        overdueInvoiceCount: 1,
        overdueBalanceTotal: usd25,
      },
    },
    salesSummary: {
      posGrossSales: cmp100,
      posReturns: cmp100,
      posNetSales: cmp100,
      transactionCount: cnt10,
      averageTransactionValue: cmp100,
      voidedCount: cnt10,
      voidedAmount: cmp100,
    },
    profitabilitySummary: {
      costedPosNetRevenueExTax: cmp100,
      posCogs: cmp100,
      posGrossProfit: cmp100,
      posGrossMarginPct: 45.2,
      uncostedSalesCount: 1,
      uncostedReturnsCount: 0,
      uncostedRevenue: usd25,
    },
    inventorySnapshot: {
      asOfDate: "2026-03-31",
      totalTrackedProducts: 12,
      inStockCount: 10,
      lowStockCount: 1,
      outOfStockCount: 1,
      valuation: {
        totalValuation: usd100,
        valuedProductsCount: 11,
        unvaluedProductsCount: 1,
      },
      lowStockAlerts: [
        {
          productId: "prod-1",
          name: "Coffee",
          sku: "CF-01",
          unitOfMeasure: "bag",
          quantity: "2",
          reorderPoint: "5",
          stockStatus: "low_stock",
        },
      ],
    },
    customersSnapshot: {
      asOfDate: "2026-03-31",
      totalActiveCustomers: 42,
      newCustomersInPeriod: 4,
    },
    pendingRefundsSnapshot: {
      asOfDate: "2026-03-31",
      pendingRefundCount: 1,
      pendingRefundAmount: usd25,
    },
    trendSeries: [
      {
        bucketKey: "2026-03-01",
        bucketLabel: "2026-03-01",
        posNetSales: usd100,
        posNetRevenueExTax: usd100,
        invoicedRevenueExTax: usd25,
        combinedRevenueExTax: usd100,
        cashCollected: usd100,
        activeExpenses: usd25,
      },
    ],
    overdueInvoicesAlerts: [
      {
        id: "inv-1",
        invoiceNumber: "INV-2026-0001",
        customerName: "Jane Doe",
        dueDate: "2026-03-10",
        daysOverdue: 21,
        status: "issued",
        currency: "USD",
        totalAmount: usd100,
        paidAmount: usd25,
        outstandingBalance: usd25,
      },
    ],
    recentSales: [
      {
        id: "sale-1",
        saleNumber: "SAL-2026-0001",
        createdAt: "2026-03-31T10:00:00Z",
        customerName: "Walk-in / Unassigned",
        totalAmount: usd100,
        status: "completed",
      },
    ],
  };
}

describe("Feature 007 Formatters, Error Mapping, RBAC, Permission Stripper & Cache Isolation (T016)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPathname = "/acme/dashboard";
    mockAuthStateListeners.length = 0;
  });

  describe("SQLSTATE Error Mapping & Exact Decimal Formatters", () => {
    it("maps PostgreSQL SQLSTATE codes and sanitized fallbacks without leaking SQL details", () => {
      expect(mapAnalyticsError({ code: "08001" })).toMatchObject({ code: "UNAUTHENTICATED", status: 401 });
      expect(mapAnalyticsError({ code: "42501" })).toMatchObject({ code: "INSUFFICIENT_PERMISSIONS", status: 403 });
      expect(mapAnalyticsError({ code: "P0001" })).toMatchObject({ code: "ORGANIZATION_INACTIVE", status: 403 });
      expect(mapAnalyticsError({ code: "P0002" })).toMatchObject({ code: "MEMBERSHIP_INACTIVE", status: 403 });
      expect(mapAnalyticsError({ code: "P0009" })).toMatchObject({ code: "INVALID_CURRENCY", status: 422 });
      expect(mapAnalyticsError({ code: "P0071" })).toMatchObject({ code: "INVALID_DATE_RANGE", status: 422 });
      expect(mapAnalyticsError({ code: "P0090" })).toMatchObject({ code: "EXPORT_ROW_LIMIT_EXCEEDED", status: 422 });
      expect(mapAnalyticsError({ code: "EXPORT_AUDIT_FAILED" })).toMatchObject({
        code: "EXPORT_AUDIT_FAILED",
        status: 500,
      });

      const unknown = mapAnalyticsError({
        code: "42703",
        message: "column secrets.org_id does not exist",
      });
      expect(unknown).toEqual({
        code: "ANALYTICS_ERROR",
        message: "Unable to process analytics request. Please try again.",
        status: 500,
      });
      expect(unknown.message).not.toContain("secrets");
    });

    it("formats BigInt monetary deltas & currency exponents (USD=2, JPY=0, KWD=3) cleanly", () => {
      const usdMetric = buildMoneyComparisonMetric("120.5000", "245.7500", "USD", "-51.0");
      expect(usdMetric.delta.exactAmount).toBe("-125.2500");
      expect(usdMetric.delta.formatted).toBe("-$125.25");
      expect(formatPctChangeBadge(usdMetric.pctChange)).toBe("-51.0%");

      const jpy = parseExactMoneyValue("1500.0000", "JPY");
      expect(jpy.exactAmount).toBe("1500.0000");
      expect(jpy.formatted).toBe("¥1,500");

      const kwd = parseExactMoneyValue("12.3450", "KWD");
      expect(kwd.exactAmount).toBe("12.3450");
      expect(kwd.formatted.replace(/\u00a0/g, " ")).toBe("KWD 12.345");
    });

    it("displays em-dash '—' when prior period = 0 (pctChange is null) and formats quantities/pcts", () => {
      const zeroPrior = buildMoneyComparisonMetric("50.0000", "0.0000", "USD", null);
      expect(zeroPrior.pctChange).toBeNull();
      expect(formatPctChangeBadge(zeroPrior.pctChange)).toBe("—");
      expect(formatPctChangeBadge(12.4)).toBe("+12.4%");
      expect(formatPctChangeBadge(0)).toBe("0.0%");
      expect(formatSafePctDisplay(null)).toBe("—");
      expect(formatSafePctDisplay(33.3)).toBe("33.3%");
      expect(formatAnalyticsQuantity("12.5000")).toBe("12.5");
    });
  });

  describe("53-Permission RBAC & SEC-005 Permission Stripper", () => {
    it("enforces exact Feature 007 role grants and fail-closed unknown key rule even for Owner", () => {
      expect(Object.keys(SYSTEM_PERMISSIONS)).toHaveLength(53);

      const ownerCtx = buildTenantContext("owner", ROLE_PERMISSIONS.owner);
      const adminCtx = buildTenantContext("admin", ROLE_PERMISSIONS.admin);
      const managerCtx = buildTenantContext("manager", ROLE_PERMISSIONS.manager);
      const cashierCtx = buildTenantContext("cashier", ROLE_PERMISSIONS.cashier);

      expect(hasPermission(ownerCtx, "dashboard:read")).toBe(true);
      expect(hasPermission(ownerCtx, "reports:read")).toBe(true);
      expect(hasPermission(ownerCtx, "analytics:profitability")).toBe(true);
      expect(hasPermission(ownerCtx, "reports:export")).toBe(true);
      expect(hasPermission(ownerCtx, "unknown:permission" as PermissionKey)).toBe(false);

      expect(hasPermission(adminCtx, "reports:export")).toBe(true);
      expect(hasPermission(managerCtx, "dashboard:read")).toBe(true);
      expect(hasPermission(managerCtx, "reports:read")).toBe(true);
      expect(hasPermission(managerCtx, "analytics:profitability")).toBe(true);
      expect(hasPermission(managerCtx, "reports:export")).toBe(false);
      expect(hasPermission(managerCtx, "financial_summaries:read")).toBe(false);

      expect(hasPermission(cashierCtx, "dashboard:read")).toBe(true);
      expect(hasPermission(cashierCtx, "sales:read")).toBe(true);
      expect(hasPermission(cashierCtx, "reports:read")).toBe(false);
      expect(hasPermission(cashierCtx, "analytics:profitability")).toBe(false);
      expect(hasPermission(cashierCtx, "reports:export")).toBe(false);
      expect(hasPermission(cashierCtx, "financial_summaries:read")).toBe(false);

      const suspendedOwner = buildTenantContext("owner", ROLE_PERMISSIONS.owner, "suspended");
      expect(hasPermission(suspendedOwner, "dashboard:read")).toBe(false);
    });

    it("strips unauthorized sections via SEC-005 while keeping Cashier Recent POS Sales & Manager Overdue Invoice rows", () => {
      const fullDto = buildFullOverviewSample();

      // Cashier: retains operational stock/customers/recentSales per F002-005 grants,
      // but ZERO aggregate revenue, salesSummary, trendSeries, expenses, receivables, profitability, valuation, or invoices.
      const cashierCtx = buildTenantContext("cashier", ROLE_PERMISSIONS.cashier);
      const cashierClean = sanitizeOverviewByPermissions(fullDto, cashierCtx);
      expect(cashierClean.financialSummary).toBeNull();
      expect(cashierClean.salesSummary).toBeNull();
      expect(cashierClean.profitabilitySummary).toBeNull();
      expect(cashierClean.pendingRefundsSnapshot).toBeNull();
      expect(cashierClean.trendSeries).toBeNull();
      expect(cashierClean.overdueInvoicesAlerts).toBeNull();
      expect(cashierClean.inventorySnapshot).not.toBeNull();
      expect(cashierClean.inventorySnapshot?.valuation).toBeNull();
      expect(cashierClean.customersSnapshot?.totalActiveCustomers).toBe(42);
      expect(cashierClean.recentSales?.[0]?.totalAmount.exactAmount).toBe("100.0000");

      // Manager: sees salesSummary, profitabilitySummary, valuation, pending refunds,
      // and individual overdueInvoicesAlerts (invoices:read), while financialSummary
      // (including receivablesSnapshot) and financial trend lines remain null!
      const managerCtx = buildTenantContext("manager", ROLE_PERMISSIONS.manager);
      const managerClean = sanitizeOverviewByPermissions(fullDto, managerCtx);
      expect(managerClean.financialSummary).toBeNull();
      expect(managerClean.salesSummary).not.toBeNull();
      expect(managerClean.profitabilitySummary).not.toBeNull();
      expect(managerClean.inventorySnapshot?.valuation).not.toBeNull();
      expect(managerClean.pendingRefundsSnapshot).not.toBeNull();
      expect(managerClean.overdueInvoicesAlerts).toHaveLength(1);
      expect(managerClean.trendSeries?.[0]?.posNetSales?.exactAmount).toBe("100.0000");
      expect(managerClean.trendSeries?.[0]?.combinedRevenueExTax).toBeNull();
      expect(managerClean.trendSeries?.[0]?.cashCollected).toBeNull();

      // Partial role: analytics:profitability WITHOUT products:read_cost -> stripped!
      const missingCostCtx = buildTenantContext(
        "manager",
        ROLE_PERMISSIONS.manager.filter((p) => p !== "products:read_cost")
      );
      const missingCostClean = sanitizeOverviewByPermissions(fullDto, missingCostCtx);
      expect(missingCostClean.profitabilitySummary).toBeNull();
      expect(missingCostClean.inventorySnapshot?.valuation).toBeNull();
    });
  });

  describe("Navigation Gating (canViewReports) & Cache Isolation / Invalidation", () => {
    it("gates Reports nav link strictly on canViewReports === true", () => {
      const { unmount } = render(
        React.createElement(TenantNav, { slug: "acme", role: "owner" })
      );
      expect(screen.queryByRole("link", { name: /^reports$/i })).not.toBeInTheDocument();
      unmount();

      render(
        React.createElement(TenantNav, {
          slug: "acme",
          role: "cashier",
          canViewReports: null as unknown as boolean,
        })
      );
      expect(screen.queryByRole("link", { name: /^reports$/i })).not.toBeInTheDocument();
    });

    it("renders Reports nav link with active styling on /reports subpath when canViewReports is true", () => {
      mockPathname = "/acme/reports/sales";
      render(
        React.createElement(TenantNav, {
          slug: "acme",
          role: "manager",
          canViewReports: true,
        })
      );
      const link = screen.getByRole("link", { name: /^reports$/i });
      expect(link).toHaveAttribute("href", "/acme/reports");
      expect(link.className).toContain("bg-blue-50");
    });

    it("produces distinct query keys across organization, role, permission fingerprint, and filters", () => {
      const fpOwner = computePermissionFingerprint(["dashboard:read", "reports:read"]);
      const fpManager = computePermissionFingerprint(["dashboard:read"]);
      const k1 = buildAnalyticsQueryKey({
        organizationId: "org-a",
        role: "owner",
        permissionFingerprint: fpOwner,
        surfaceKey: "overview",
        fromDate: "2026-03-01",
        toDate: "2026-03-31",
      });
      const k2 = buildAnalyticsQueryKey({
        organizationId: "org-b",
        role: "owner",
        permissionFingerprint: fpOwner,
        surfaceKey: "overview",
        fromDate: "2026-03-01",
        toDate: "2026-03-31",
      });
      const k3 = buildAnalyticsQueryKey({
        organizationId: "org-a",
        role: "manager",
        permissionFingerprint: fpManager,
        surfaceKey: "overview",
        fromDate: "2026-03-01",
        toDate: "2026-03-31",
      });

      expect(k1).not.toEqual(k2);
      expect(k1).not.toEqual(k3);
    });

    it("clears cache on org switch, role/permission change, Sign Out, and invalidates on client mutation success", async () => {
      const clearSpy = vi.spyOn(QueryClient.prototype, "clear");
      const invalidateSpy = vi.spyOn(QueryClient.prototype, "invalidateQueries");

      mockExecuteSaleAction.mockResolvedValue({
        success: true,
        data: { success: true, isReplay: false, saleId: "sale-1", saleNumber: "S-1", totalAmount: 10 },
      });
      mockSwitchOrganizationAction.mockResolvedValue({
        success: true,
        data: { redirectUrl: "/org-b/dashboard" },
      });

      function ProbeComponent() {
        const cacheCtrl = useInvalidateAnalyticsQueries();
        const checkout = usePosCheckout({ slug: "acme" });
        return React.createElement(
          "div",
          null,
          React.createElement("span", { "data-testid": "fingerprint" }, cacheCtrl.permissionFingerprint),
          React.createElement(
            "button",
            {
              type: "button",
              onClick: () =>
                void checkout.submitCheckout({
                  items: [{ productId: "p-1", quantity: 1, lineDiscountAmount: 0 }],
                  payments: [{ paymentMethod: "cash", amount: 10 }],
                  orderDiscountAmount: 0,
                }),
            },
            "Complete Sale"
          )
        );
      }

      const activeOrgs = [
        {
          id: "org-a",
          name: "Org A",
          slug: "org-a",
          businessType: "retail",
          country: "US",
          currency: "USD",
          timezone: "America/New_York",
          isActive: true,
          role: "owner" as AppRole,
        },
        {
          id: "org-b",
          name: "Org B",
          slug: "org-b",
          businessType: "retail",
          country: "US",
          currency: "USD",
          timezone: "America/New_York",
          isActive: true,
          role: "manager" as AppRole,
        },
      ];

      const { rerender } = render(
        React.createElement(
          AnalyticsQueryProvider,
          {
            organizationId: "org-a",
            role: "owner",
            permissions: ["dashboard:read", "reports:read"],
            children: null,
          },
          React.createElement(OrganizationSwitcher, {
            currentOrganization: { id: "org-a", name: "Org A", slug: "org-a" },
            currentRole: "owner",
            activeOrganizations: activeOrgs,
          }),
          React.createElement(SignOutButton),
          React.createElement(ProbeComponent)
        )
      );

      expect(screen.getByTestId("fingerprint").textContent).toBe("dashboard:read|reports:read");
      expect(clearSpy).not.toHaveBeenCalled();

      // Re-rendering with modified permissions swaps fingerprint & clears QueryClient cache
      rerender(
        React.createElement(
          AnalyticsQueryProvider,
          {
            organizationId: "org-a",
            role: "cashier",
            permissions: ["dashboard:read"],
            children: null,
          },
          React.createElement(SignOutButton),
          React.createElement(ProbeComponent)
        )
      );
      expect(screen.getByTestId("fingerprint").textContent).toBe("dashboard:read");
      expect(clearSpy).toHaveBeenCalledTimes(1);

      // Client mutation success invokes invalidateQueries scoped to active org
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /complete sale/i }));
        await Promise.resolve();
      });
      expect(mockExecuteSaleAction).toHaveBeenCalledTimes(1);
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["f007", "org-a"] });

      // Organization switch clears entire QueryClient cache so Org A data never leaks to Org B
      rerender(
        React.createElement(
          AnalyticsQueryProvider,
          {
            organizationId: "org-b",
            role: "manager",
            permissions: ["dashboard:read", "reports:read"],
            children: null,
          },
          React.createElement(SignOutButton),
          React.createElement(ProbeComponent)
        )
      );
      expect(clearSpy).toHaveBeenCalledTimes(2);

      // SignOut button invokes QueryClient.clear
      fireEvent.click(screen.getByRole("button", { name: /sign out of account/i }));
      expect(clearSpy).toHaveBeenCalledTimes(3);

      // Supabase SIGNED_OUT listener clears QueryClient cache
      act(() => {
        for (const listener of mockAuthStateListeners) {
          listener("SIGNED_OUT");
        }
      });
      expect(clearSpy).toHaveBeenCalledTimes(4);

      clearSpy.mockRestore();
      invalidateSpy.mockRestore();
    });
  });
});
