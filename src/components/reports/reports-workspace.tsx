"use client";

import React, { useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { AlertCircle, BarChart3, Calendar, Download, FileText, Loader2, RefreshCw } from "lucide-react";
import {
  getCustomerAnalyticsReportAction,
  getExpenseAnalyticsReportAction,
  getInventoryAnalyticsReportAction,
  getPosProfitabilityReportAction,
  getRevenueReceivablesReportAction,
  getSalesAnalyticsReportAction,
} from "@/actions/analytics-actions";
import {
  buildAnalyticsQueryKey,
  useInvalidateAnalyticsQueries,
} from "@/components/providers/analytics-query-provider";
import { CustomersReportTab } from "@/components/reports/customers-report-tab";
import { ExpensesReportTab } from "@/components/reports/expenses-report-tab";
import { InventoryReportTab } from "@/components/reports/inventory-report-tab";
import { ProfitabilityReportTab } from "@/components/reports/profitability-report-tab";
import { RevenueReceivablesTab } from "@/components/reports/revenue-receivables-tab";
import { SalesReportTab } from "@/components/reports/sales-report-tab";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  analyticsDateRangeSchema,
  resolveAnalyticsDatePresetRange,
  resolveAutoGranularity,
} from "@/lib/validations/analytics";
import type {
  AnalyticsGranularity,
  AnalyticsPeriodPreset,
  CustomerAnalyticsReport,
  ExpenseAnalyticsReport,
  InventoryAnalyticsReport,
  PosProfitabilityReport,
  RevenueReceivablesReport,
  SalesAnalyticsReport,
} from "@/types/analytics";
import type { AppRole } from "@/types/auth";

export type ReportTabKey =
  | "sales"
  | "revenue"
  | "expenses"
  | "profitability"
  | "inventory"
  | "customers";

export interface AuthorizedReportTabMeta {
  key: ReportTabKey;
  label: string;
}

export interface ReportsWorkspaceProps {
  slug: string;
  organizationId: string;
  organizationName: string;
  role: AppRole;
  timezone: string;
  currency: string;
  canExport?: boolean;
  authorizedTabs: readonly AuthorizedReportTabMeta[];
  initialTab: ReportTabKey;
  initialFromDate: string;
  initialToDate: string;
  initialGranularity: AnalyticsGranularity;
  initialSalesReport?: SalesAnalyticsReport | null;
  initialRevenueReport?: RevenueReceivablesReport | null;
  initialExpenseReport?: ExpenseAnalyticsReport | null;
  initialProfitabilityReport?: PosProfitabilityReport | null;
  initialInventoryReport?: InventoryAnalyticsReport | null;
  initialCustomerReport?: CustomerAnalyticsReport | null;
}

const PRESETS: ReadonlyArray<{ key: Exclude<AnalyticsPeriodPreset, "custom">; label: string }> = [
  { key: "today", label: "Today" },
  { key: "last_7_days", label: "Last 7 Days" },
  { key: "this_month", label: "This Month" },
  { key: "last_30_days", label: "Last 30 Days" },
  { key: "this_year", label: "This Year" },
];

/**
 * T026 (US2): Unified `/[slug]/reports` workspace shell with URL-synced filters/tabs,
 * tenant/role/permission-isolated TanStack Query caching, and strictly authorized tabs.
 */
export function ReportsWorkspace({
  slug,
  organizationId,
  organizationName,
  role,
  timezone,
  canExport = false,
  authorizedTabs,
  initialTab,
  initialFromDate,
  initialToDate,
  initialGranularity,
  initialSalesReport = null,
  initialRevenueReport = null,
  initialExpenseReport = null,
  initialProfitabilityReport = null,
  initialInventoryReport = null,
  initialCustomerReport = null,
}: ReportsWorkspaceProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { permissionFingerprint } = useInvalidateAnalyticsQueries();

  const [activeTab, setActiveTab] = useState<ReportTabKey>(initialTab);
  const [fromDate, setFromDate] = useState<string>(initialFromDate);
  const [toDate, setToDate] = useState<string>(initialToDate);
  const [draftFrom, setDraftFrom] = useState<string>(initialFromDate);
  const [draftTo, setDraftTo] = useState<string>(initialToDate);
  const [granularity, setGranularity] = useState<AnalyticsGranularity>(initialGranularity);
  const [dateError, setDateError] = useState<string | null>(null);

  // Per-tab sort & pagination state
  const [page, setPage] = useState<number>(1);
  const [salesSortBy, setSalesSortBy] = useState<"created_at" | "amount" | "number" | "status">("created_at");
  const [salesSortDir, setSalesSortDir] = useState<"asc" | "desc">("desc");
  const [salesFilters, setSalesFilters] = useState<{ paymentMethod?: string; status?: string }>({});

  const [revSortBy, setRevSortBy] = useState<"due_date" | "issue_date" | "outstanding_balance" | "total_amount" | "invoice_number">("due_date");
  const [revSortDir, setRevSortDir] = useState<"asc" | "desc">("asc");

  const [expSortBy, setExpSortBy] = useState<"expense_date" | "total_amount" | "expense_number" | "payment_status">("expense_date");
  const [expSortDir, setExpSortDir] = useState<"asc" | "desc">("desc");
  const [expPaymentStatus, setExpPaymentStatus] = useState<string>("");

  const [profSortBy, setProfSortBy] = useState<"gross_profit" | "costed_revenue" | "pos_cogs" | "name">("gross_profit");
  const [profSortDir, setProfSortDir] = useState<"asc" | "desc">("desc");

  const [invSortBy, setInvSortBy] = useState<"quantity" | "name" | "line_valuation" | "stock_status">("quantity");
  const [invSortDir, setInvSortDir] = useState<"asc" | "desc">("asc");
  const [invIncludeArchived, setInvIncludeArchived] = useState<boolean>(false);
  const [invStockStatus, setInvStockStatus] = useState<string>("");

  const [custSortBy, setCustSortBy] = useState<"net_spend" | "order_count" | "last_purchase_at" | "name">("net_spend");
  const [custSortDir, setCustSortDir] = useState<"asc" | "desc">("desc");
  const [exportingFormat, setExportingFormat] = useState<"csv" | "pdf" | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const syncUrlParams = (patch: Record<string, string | number | undefined>) => {
    const params = new URLSearchParams(searchParams?.toString() ?? "");
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === "") {
        params.delete(k);
      } else {
        params.set(k, String(v));
      }
    }
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };

  const handleSelectTab = (nextTab: ReportTabKey) => {
    setActiveTab(nextTab);
    setPage(1);
    syncUrlParams({ tab: nextTab, page: 1 });
  };

  const handlePreset = (preset: Exclude<AnalyticsPeriodPreset, "custom">) => {
    setDateError(null);
    const range = resolveAnalyticsDatePresetRange(preset, timezone);
    const nextGran = resolveAutoGranularity(range.fromDate, range.toDate);
    setDraftFrom(range.fromDate);
    setDraftTo(range.toDate);
    setFromDate(range.fromDate);
    setToDate(range.toDate);
    setGranularity(nextGran);
    setPage(1);
    syncUrlParams({
      fromDate: range.fromDate,
      toDate: range.toDate,
      granularity: nextGran,
      page: 1,
    });
  };

  const handleApplyRange = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = analyticsDateRangeSchema.safeParse({ fromDate: draftFrom, toDate: draftTo });
    if (!parsed.success) {
      setDateError(parsed.error.issues[0]?.message ?? "Invalid report date range.");
      return;
    }
    setDateError(null);
    const nextGran = resolveAutoGranularity(parsed.data.fromDate, parsed.data.toDate);
    setFromDate(parsed.data.fromDate);
    setToDate(parsed.data.toDate);
    setGranularity(nextGran);
    setPage(1);
    syncUrlParams({
      fromDate: parsed.data.fromDate,
      toDate: parsed.data.toDate,
      granularity: nextGran,
      page: 1,
    });
  };

  const salesInitialMatch =
    Boolean(initialSalesReport) &&
    fromDate === initialFromDate &&
    toDate === initialToDate &&
    granularity === initialGranularity &&
    page === 1 &&
    salesSortBy === "created_at" &&
    salesSortDir === "desc" &&
    !salesFilters.paymentMethod &&
    !salesFilters.status;

  const salesQueryKey = useMemo(
    () =>
      buildAnalyticsQueryKey({
        organizationId,
        role,
        permissionFingerprint,
        surfaceKey: "report-sales",
        fromDate,
        toDate,
        filters: {
          granularity,
          page,
          sortBy: salesSortBy,
          sortDir: salesSortDir,
          ...salesFilters,
        },
      }),
    [organizationId, role, permissionFingerprint, fromDate, toDate, granularity, page, salesSortBy, salesSortDir, salesFilters]
  );

  const salesQuery = useQuery<SalesAnalyticsReport>({
    queryKey: salesQueryKey,
    enabled: activeTab === "sales" && authorizedTabs.some((t) => t.key === "sales"),
    queryFn: async () => {
      const res = await getSalesAnalyticsReportAction(slug, {
        fromDate,
        toDate,
        granularity,
        page,
        pageSize: 20,
        sortBy: salesSortBy,
        sortDir: salesSortDir,
        ...salesFilters,
      });
      if (!res.success) {
        throw new Error(res.error.message);
      }
      return res.data;
    },
    initialData: salesInitialMatch && initialSalesReport ? initialSalesReport : undefined,
    staleTime: 60 * 1000,
  });

  const revInitialMatch =
    Boolean(initialRevenueReport) &&
    fromDate === initialFromDate &&
    toDate === initialToDate &&
    granularity === initialGranularity &&
    page === 1 &&
    revSortBy === "due_date" &&
    revSortDir === "asc";

  const revenueQueryKey = useMemo(
    () =>
      buildAnalyticsQueryKey({
        organizationId,
        role,
        permissionFingerprint,
        surfaceKey: "report-revenue",
        fromDate,
        toDate,
        filters: { granularity, page, sortBy: revSortBy, sortDir: revSortDir },
      }),
    [organizationId, role, permissionFingerprint, fromDate, toDate, granularity, page, revSortBy, revSortDir]
  );

  const revenueQuery = useQuery<RevenueReceivablesReport>({
    queryKey: revenueQueryKey,
    enabled: activeTab === "revenue" && authorizedTabs.some((t) => t.key === "revenue"),
    queryFn: async () => {
      const res = await getRevenueReceivablesReportAction(slug, {
        fromDate,
        toDate,
        granularity,
        page,
        pageSize: 20,
        sortBy: revSortBy,
        sortDir: revSortDir,
      });
      if (!res.success) throw new Error(res.error.message);
      return res.data;
    },
    initialData: revInitialMatch && initialRevenueReport ? initialRevenueReport : undefined,
    staleTime: 60 * 1000,
  });

  const expInitialMatch =
    Boolean(initialExpenseReport) &&
    fromDate === initialFromDate &&
    toDate === initialToDate &&
    granularity === initialGranularity &&
    page === 1 &&
    expSortBy === "expense_date" &&
    expSortDir === "desc" &&
    !expPaymentStatus;

  const expenseQueryKey = useMemo(
    () =>
      buildAnalyticsQueryKey({
        organizationId,
        role,
        permissionFingerprint,
        surfaceKey: "report-expenses",
        fromDate,
        toDate,
        filters: { granularity, page, sortBy: expSortBy, sortDir: expSortDir, paymentStatus: expPaymentStatus },
      }),
    [organizationId, role, permissionFingerprint, fromDate, toDate, granularity, page, expSortBy, expSortDir, expPaymentStatus]
  );

  const expenseQuery = useQuery<ExpenseAnalyticsReport>({
    queryKey: expenseQueryKey,
    enabled: activeTab === "expenses" && authorizedTabs.some((t) => t.key === "expenses"),
    queryFn: async () => {
      const res = await getExpenseAnalyticsReportAction(slug, {
        fromDate,
        toDate,
        granularity,
        page,
        pageSize: 20,
        sortBy: expSortBy,
        sortDir: expSortDir,
        paymentStatus: expPaymentStatus ? (expPaymentStatus as "paid" | "unpaid") : undefined,
      });
      if (!res.success) throw new Error(res.error.message);
      return res.data;
    },
    initialData: expInitialMatch && initialExpenseReport ? initialExpenseReport : undefined,
    staleTime: 60 * 1000,
  });

  const profInitialMatch =
    Boolean(initialProfitabilityReport) &&
    fromDate === initialFromDate &&
    toDate === initialToDate &&
    granularity === initialGranularity &&
    page === 1 &&
    profSortBy === "gross_profit" &&
    profSortDir === "desc";

  const profitabilityQueryKey = useMemo(
    () =>
      buildAnalyticsQueryKey({
        organizationId,
        role,
        permissionFingerprint,
        surfaceKey: "report-profitability",
        fromDate,
        toDate,
        filters: { granularity, page, sortBy: profSortBy, sortDir: profSortDir },
      }),
    [organizationId, role, permissionFingerprint, fromDate, toDate, granularity, page, profSortBy, profSortDir]
  );

  const profitabilityQuery = useQuery<PosProfitabilityReport>({
    queryKey: profitabilityQueryKey,
    enabled: activeTab === "profitability" && authorizedTabs.some((t) => t.key === "profitability"),
    queryFn: async () => {
      const res = await getPosProfitabilityReportAction(slug, {
        fromDate,
        toDate,
        granularity,
        page,
        pageSize: 20,
        sortBy: profSortBy,
        sortDir: profSortDir,
      });
      if (!res.success) throw new Error(res.error.message);
      return res.data;
    },
    initialData:
      profInitialMatch && initialProfitabilityReport ? initialProfitabilityReport : undefined,
    staleTime: 60 * 1000,
  });

  const invInitialMatch =
    Boolean(initialInventoryReport) &&
    fromDate === initialFromDate &&
    toDate === initialToDate &&
    granularity === initialGranularity &&
    page === 1 &&
    invSortBy === "quantity" &&
    invSortDir === "asc" &&
    !invIncludeArchived &&
    !invStockStatus;

  const inventoryQueryKey = useMemo(
    () =>
      buildAnalyticsQueryKey({
        organizationId,
        role,
        permissionFingerprint,
        surfaceKey: "report-inventory",
        fromDate,
        toDate,
        filters: {
          granularity,
          page,
          sortBy: invSortBy,
          sortDir: invSortDir,
          includeArchived: invIncludeArchived,
          stockStatus: invStockStatus,
        },
      }),
    [organizationId, role, permissionFingerprint, fromDate, toDate, granularity, page, invSortBy, invSortDir, invIncludeArchived, invStockStatus]
  );

  const inventoryQuery = useQuery<InventoryAnalyticsReport>({
    queryKey: inventoryQueryKey,
    enabled: activeTab === "inventory" && authorizedTabs.some((t) => t.key === "inventory"),
    queryFn: async () => {
      const res = await getInventoryAnalyticsReportAction(slug, {
        fromDate,
        toDate,
        granularity,
        includeArchived: invIncludeArchived,
        stockStatus: invStockStatus ? (invStockStatus as "in_stock" | "low_stock" | "out_of_stock") : undefined,
        page,
        pageSize: 20,
        sortBy: invSortBy,
        sortDir: invSortDir,
      });
      if (!res.success) throw new Error(res.error.message);
      return res.data;
    },
    initialData: invInitialMatch && initialInventoryReport ? initialInventoryReport : undefined,
    staleTime: 60 * 1000,
  });

  const custInitialMatch =
    Boolean(initialCustomerReport) &&
    fromDate === initialFromDate &&
    toDate === initialToDate &&
    page === 1 &&
    custSortBy === "net_spend" &&
    custSortDir === "desc";

  const customersQueryKey = useMemo(
    () =>
      buildAnalyticsQueryKey({
        organizationId,
        role,
        permissionFingerprint,
        surfaceKey: "report-customers",
        fromDate,
        toDate,
        filters: { page, sortBy: custSortBy, sortDir: custSortDir },
      }),
    [organizationId, role, permissionFingerprint, fromDate, toDate, page, custSortBy, custSortDir]
  );

  const customersQuery = useQuery<CustomerAnalyticsReport>({
    queryKey: customersQueryKey,
    enabled: activeTab === "customers" && authorizedTabs.some((t) => t.key === "customers"),
    queryFn: async () => {
      const res = await getCustomerAnalyticsReportAction(slug, {
        fromDate,
        toDate,
        page,
        pageSize: 20,
        sortBy: custSortBy,
        sortDir: custSortDir,
      });
      if (!res.success) throw new Error(res.error.message);
      return res.data;
    },
    initialData: custInitialMatch && initialCustomerReport ? initialCustomerReport : undefined,
    staleTime: 60 * 1000,
  });

  const isCurrentTabFetching =
    (activeTab === "sales" && salesQuery.isFetching) ||
    (activeTab === "revenue" && revenueQuery.isFetching) ||
    (activeTab === "expenses" && expenseQuery.isFetching) ||
    (activeTab === "profitability" && profitabilityQuery.isFetching) ||
    (activeTab === "inventory" && inventoryQuery.isFetching) ||
    (activeTab === "customers" && customersQuery.isFetching);

  const handleRefreshActiveTab = () => {
    if (activeTab === "sales") void salesQuery.refetch();
    else if (activeTab === "revenue") void revenueQuery.refetch();
    else if (activeTab === "expenses") void expenseQuery.refetch();
    else if (activeTab === "profitability") void profitabilityQuery.refetch();
    else if (activeTab === "inventory") void inventoryQuery.refetch();
    else if (activeTab === "customers") void customersQuery.refetch();
  };

  const handleExport = async (format: "csv" | "pdf") => {
    if (!canExport || exportingFormat) return;
    setExportError(null);
    setExportingFormat(format);
    try {
      const qs = new URLSearchParams({
        reportKey: activeTab,
        fromDate,
        toDate,
        granularity,
      });
      if (activeTab === "sales") {
        qs.set("sortBy", salesSortBy);
        qs.set("sortDir", salesSortDir);
        if (salesFilters.paymentMethod) qs.set("paymentMethod", salesFilters.paymentMethod);
        if (salesFilters.status) qs.set("status", salesFilters.status);
      } else if (activeTab === "revenue") {
        qs.set("sortBy", revSortBy);
        qs.set("sortDir", revSortDir);
      } else if (activeTab === "expenses") {
        qs.set("sortBy", expSortBy);
        qs.set("sortDir", expSortDir);
        if (expPaymentStatus) qs.set("paymentStatus", expPaymentStatus);
      } else if (activeTab === "profitability") {
        qs.set("sortBy", profSortBy);
        qs.set("sortDir", profSortDir);
      } else if (activeTab === "inventory") {
        qs.set("sortBy", invSortBy);
        qs.set("sortDir", invSortDir);
        qs.set("includeArchived", String(invIncludeArchived));
        if (invStockStatus) qs.set("stockStatus", invStockStatus);
      } else if (activeTab === "customers") {
        qs.set("sortBy", custSortBy);
        qs.set("sortDir", custSortDir);
      }

      const response = await fetch(`/${slug}/reports/export/${format}?${qs.toString()}`, {
        method: "GET",
        cache: "no-store",
      });

      if (!response.ok) {
        let safeMsg = "Unable to export report. Please try again.";
        try {
          const payload = (await response.json()) as { error?: { message?: string } };
          if (payload?.error?.message) safeMsg = payload.error.message;
        } catch {
          // Fallback to default sanitized error
        }
        setExportError(safeMsg);
        return;
      }

      const blob = await response.blob();
      const disp = response.headers.get("Content-Disposition") ?? "";
      const match = /filename="([^"]+)"/i.exec(disp);
      const filename =
        match?.[1] ?? `bizflow-${slug}-${activeTab}-${fromDate}-to-${toDate}.${format}`;
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(objectUrl);
    } catch {
      setExportError("Network error while exporting report. Please try again.");
    } finally {
      setExportingFormat(null);
    }
  };

  if (authorizedTabs.length === 0) {
    return (
      <div
        role="alert"
        data-testid="reports-no-domain-tabs"
        className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-6 text-sm text-amber-900 dark:text-amber-200"
      >
        Your role does not hold read access to any underlying report domains.
      </div>
    );
  }

  return (
    <div className="space-y-6" data-testid="reports-workspace">
      {/* Header & Controls */}
      <div className="flex flex-col gap-4 border-b border-gray-200 dark:border-gray-800 pb-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2 text-gray-900 dark:text-gray-100">
              <BarChart3 className="h-6 w-6 text-blue-600 dark:text-blue-400" aria-hidden="true" />
              <span>{organizationName} Reports</span>
            </h1>
            <p className="text-xs sm:text-sm text-gray-600 dark:text-gray-400 mt-1">
              Timezone: <span className="font-mono font-medium">{timezone}</span> • Period:{" "}
              <span className="font-medium text-gray-900 dark:text-gray-200">
                {fromDate} – {toDate}
              </span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 self-start">
            {canExport && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleExport("csv")}
                  disabled={exportingFormat !== null}
                  data-testid="export-csv-btn"
                  className="gap-1.5"
                >
                  {exportingFormat === "csv" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>Export CSV</span>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleExport("pdf")}
                  disabled={exportingFormat !== null}
                  data-testid="export-pdf-btn"
                  className="gap-1.5"
                >
                  {exportingFormat === "pdf" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>Export PDF Summary</span>
                </Button>
              </>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleRefreshActiveTab}
              disabled={isCurrentTabFetching}
              className="gap-1.5"
            >
              {isCurrentTabFetching ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>Refresh</span>
            </Button>
          </div>
        </div>

        {/* Date Presets, Custom Filter & Granularity */}
        <div className="flex flex-col xl:flex-row xl:items-center xl:justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {PRESETS.map((item) => (
              <Button
                key={item.key}
                type="button"
                size="sm"
                variant="outline"
                onClick={() => handlePreset(item.key)}
                className="text-xs h-8"
              >
                {item.label}
              </Button>
            ))}
          </div>

          <form onSubmit={handleApplyRange} className="flex flex-wrap items-center gap-2">
            <Calendar className="h-4 w-4 text-gray-500 hidden sm:block" aria-hidden="true" />
            <Input
              type="date"
              aria-label="Report from date"
              value={draftFrom}
              onChange={(e) => setDraftFrom(e.target.value)}
              className="h-8 w-36 text-xs"
            />
            <span className="text-xs text-gray-500">to</span>
            <Input
              type="date"
              aria-label="Report to date"
              value={draftTo}
              onChange={(e) => setDraftTo(e.target.value)}
              className="h-8 w-36 text-xs"
            />
            <select
              aria-label="Report granularity"
              value={granularity}
              onChange={(e) => {
                const next = e.target.value as AnalyticsGranularity;
                setGranularity(next);
                syncUrlParams({ granularity: next });
              }}
              className="h-8 rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-950 px-2 text-xs"
            >
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
              <option value="monthly">Monthly</option>
            </select>
            <Button type="submit" size="sm" variant="secondary" className="h-8 text-xs">
              Apply
            </Button>
          </form>
        </div>

        {(dateError || exportError) && (
          <div
            role="alert"
            data-testid={exportError ? "reports-export-error" : "reports-date-error"}
            className="rounded-md border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-800 dark:text-rose-200 flex items-center gap-2"
          >
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{exportError ?? dateError}</span>
          </div>
        )}

        {/* Authorized Report Tabs */}
        <nav aria-label="Report tabs" className="flex flex-wrap gap-2">
          {authorizedTabs.map((tab) => (
            <Button
              key={tab.key}
              type="button"
              size="sm"
              variant={activeTab === tab.key ? "default" : "outline"}
              onClick={() => handleSelectTab(tab.key)}
              data-testid={`report-tab-btn-${tab.key}`}
            >
              {tab.label}
            </Button>
          ))}
        </nav>
      </div>

      {/* Active Report Content */}
      {activeTab === "sales" && (
        <SalesReportTab
          slug={slug}
          report={salesQuery.data ?? null}
          isLoading={salesQuery.isFetching}
          errorMessage={salesQuery.error instanceof Error ? salesQuery.error.message : null}
          onRetry={() => void salesQuery.refetch()}
          sortBy={salesSortBy}
          sortDir={salesSortDir}
          onSortChange={(col) => {
            if (salesSortBy === col) {
              setSalesSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
            } else {
              setSalesSortBy(col);
              setSalesSortDir("desc");
            }
            setPage(1);
          }}
          onPageChange={setPage}
          paymentMethodFilter={salesFilters.paymentMethod ?? ""}
          statusFilter={salesFilters.status ?? ""}
          onFilterChange={(patch) => {
            setSalesFilters((prev) => ({ ...prev, ...patch }));
            setPage(1);
          }}
        />
      )}

      {activeTab === "revenue" && (
        <RevenueReceivablesTab
          slug={slug}
          report={revenueQuery.data ?? null}
          isLoading={revenueQuery.isFetching}
          errorMessage={revenueQuery.error instanceof Error ? revenueQuery.error.message : null}
          onRetry={() => void revenueQuery.refetch()}
          sortBy={revSortBy}
          sortDir={revSortDir}
          onSortChange={(col) => {
            if (revSortBy === col) {
              setRevSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
            } else {
              setRevSortBy(col);
              setRevSortDir("asc");
            }
            setPage(1);
          }}
          onPageChange={setPage}
        />
      )}

      {activeTab === "expenses" && (
        <ExpensesReportTab
          slug={slug}
          report={expenseQuery.data ?? null}
          isLoading={expenseQuery.isFetching}
          errorMessage={expenseQuery.error instanceof Error ? expenseQuery.error.message : null}
          onRetry={() => void expenseQuery.refetch()}
          sortBy={expSortBy}
          sortDir={expSortDir}
          onSortChange={(col) => {
            if (expSortBy === col) {
              setExpSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
            } else {
              setExpSortBy(col);
              setExpSortDir("desc");
            }
            setPage(1);
          }}
          onPageChange={setPage}
          paymentStatusFilter={expPaymentStatus}
          onPaymentStatusChange={(status) => {
            setExpPaymentStatus(status);
            setPage(1);
          }}
        />
      )}

      {activeTab === "profitability" && (
        <ProfitabilityReportTab
          report={profitabilityQuery.data ?? null}
          isLoading={profitabilityQuery.isFetching}
          errorMessage={profitabilityQuery.error instanceof Error ? profitabilityQuery.error.message : null}
          onRetry={() => void profitabilityQuery.refetch()}
          sortBy={profSortBy}
          sortDir={profSortDir}
          onSortChange={(col) => {
            if (profSortBy === col) {
              setProfSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
            } else {
              setProfSortBy(col);
              setProfSortDir("desc");
            }
            setPage(1);
          }}
          onPageChange={setPage}
        />
      )}

      {activeTab === "inventory" && (
        <InventoryReportTab
          slug={slug}
          report={inventoryQuery.data ?? null}
          isLoading={inventoryQuery.isFetching}
          errorMessage={inventoryQuery.error instanceof Error ? inventoryQuery.error.message : null}
          onRetry={() => void inventoryQuery.refetch()}
          includeArchived={invIncludeArchived}
          onIncludeArchivedChange={(next) => {
            setInvIncludeArchived(next);
            setPage(1);
          }}
          stockStatusFilter={invStockStatus}
          onStockStatusChange={(status) => {
            setInvStockStatus(status);
            setPage(1);
          }}
          sortBy={invSortBy}
          sortDir={invSortDir}
          onSortChange={(col) => {
            if (invSortBy === col) {
              setInvSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
            } else {
              setInvSortBy(col);
              setInvSortDir("asc");
            }
            setPage(1);
          }}
          onPageChange={setPage}
        />
      )}

      {activeTab === "customers" && (
        <CustomersReportTab
          slug={slug}
          report={customersQuery.data ?? null}
          isLoading={customersQuery.isFetching}
          errorMessage={customersQuery.error instanceof Error ? customersQuery.error.message : null}
          onRetry={() => void customersQuery.refetch()}
          sortBy={custSortBy}
          sortDir={custSortDir}
          onSortChange={(col) => {
            if (custSortBy === col) {
              setCustSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
            } else {
              setCustSortBy(col);
              setCustSortDir("desc");
            }
            setPage(1);
          }}
          onPageChange={setPage}
        />
      )}
    </div>
  );
}
