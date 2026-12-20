import React from "react";
import { AlertCircle } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { getTenantContext } from "@/lib/auth/context";
import { hasPermission } from "@/lib/auth/permissions";
import {
  fetchCustomerAnalyticsReport,
  fetchExpenseAnalyticsReport,
  fetchInventoryAnalyticsReport,
  fetchPosProfitabilityReport,
  fetchRevenueReceivablesReport,
  fetchSalesAnalyticsReport,
} from "@/lib/analytics/queries";
import {
  analyticsDateRangeSchema,
  granularitySchema,
  resolveAnalyticsDatePresetRange,
  resolveAutoGranularity,
} from "@/lib/validations/analytics";
import {
  ReportsWorkspace,
  type AuthorizedReportTabMeta,
  type ReportTabKey,
} from "@/components/reports/reports-workspace";

interface TenantReportsPageProps {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function readSearchParam(
  sp: Record<string, string | string[] | undefined>,
  key: string
): string | undefined {
  const val = sp[key];
  return typeof val === "string" ? val : Array.isArray(val) ? val[0] : undefined;
}

/**
 * T026 (US2): Server-rendered `/[slug]/reports` workspace entry point (`reports:read`).
 */
export default async function TenantReportsPage({
  params,
  searchParams,
}: TenantReportsPageProps) {
  const { slug } = await params;
  const sp = await searchParams;
  const context = await getTenantContext(slug);

  if (!hasPermission(context, "reports:read")) {
    return (
      <div
        role="alert"
        data-testid="reports-access-denied"
        className="rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 p-6 text-sm text-rose-800 dark:text-rose-200 flex items-center gap-3"
      >
        <AlertCircle className="h-5 w-5 shrink-0" aria-hidden="true" />
        <div>
          <p className="font-semibold">Reports Access Denied</p>
          <p className="text-xs mt-0.5">
            Viewing detailed reports requires <code className="font-mono">reports:read</code> permission.
          </p>
        </div>
      </div>
    );
  }

  const authorizedTabs: AuthorizedReportTabMeta[] = [];
  if (hasPermission(context, "sales:read")) {
    authorizedTabs.push({ key: "sales", label: "Sales Analytics" });
  }
  if (hasPermission(context, "financial_summaries:read")) {
    authorizedTabs.push({ key: "revenue", label: "Revenue & Receivables" });
    authorizedTabs.push({ key: "expenses", label: "Expenses" });
  }
  if (
    hasPermission(context, "analytics:profitability") &&
    hasPermission(context, "inventory:read_valuation") &&
    hasPermission(context, "products:read_cost") &&
    hasPermission(context, "sales:read")
  ) {
    authorizedTabs.push({ key: "profitability", label: "POS Profitability" });
  }
  if (hasPermission(context, "inventory:read")) {
    authorizedTabs.push({ key: "inventory", label: "Inventory" });
  }
  if (
    hasPermission(context, "customers:read") &&
    hasPermission(context, "sales:read")
  ) {
    authorizedTabs.push({ key: "customers", label: "Customers" });
  }

  const defaultRange = resolveAnalyticsDatePresetRange(
    "this_month",
    context.organization.timezone
  );
  const rawFrom = readSearchParam(sp, "fromDate");
  const rawTo = readSearchParam(sp, "toDate");
  const parsedRange = analyticsDateRangeSchema.safeParse({
    fromDate: rawFrom ?? defaultRange.fromDate,
    toDate: rawTo ?? defaultRange.toDate,
  });
  const fromDate = parsedRange.success ? parsedRange.data.fromDate : defaultRange.fromDate;
  const toDate = parsedRange.success ? parsedRange.data.toDate : defaultRange.toDate;

  const rawGran = readSearchParam(sp, "granularity");
  const parsedGran = granularitySchema.safeParse(rawGran);
  const granularity = parsedGran.success
    ? parsedGran.data
    : resolveAutoGranularity(fromDate, toDate);

  const requestedTab = readSearchParam(sp, "tab") as ReportTabKey | undefined;
  const initialTab: ReportTabKey =
    requestedTab && authorizedTabs.some((t) => t.key === requestedTab)
      ? requestedTab
      : authorizedTabs[0]?.key ?? "sales";

  const supabase = await createClient();
  let initialSalesReport = null;
  let initialRevenueReport = null;
  let initialExpenseReport = null;
  let initialProfitabilityReport = null;
  let initialInventoryReport = null;
  let initialCustomerReport = null;

  try {
    if (initialTab === "sales" && authorizedTabs.some((t) => t.key === "sales")) {
      initialSalesReport = await fetchSalesAnalyticsReport(supabase, context, {
        fromDate,
        toDate,
        granularity,
        sortBy: "created_at",
        sortDir: "desc",
        page: 1,
        pageSize: 20,
      });
    } else if (
      initialTab === "revenue" &&
      authorizedTabs.some((t) => t.key === "revenue")
    ) {
      initialRevenueReport = await fetchRevenueReceivablesReport(supabase, context, {
        fromDate,
        toDate,
        granularity,
        sortBy: "due_date",
        sortDir: "asc",
        page: 1,
        pageSize: 20,
      });
    } else if (
      initialTab === "expenses" &&
      authorizedTabs.some((t) => t.key === "expenses")
    ) {
      initialExpenseReport = await fetchExpenseAnalyticsReport(supabase, context, {
        fromDate,
        toDate,
        granularity,
        sortBy: "expense_date",
        sortDir: "desc",
        page: 1,
        pageSize: 20,
      });
    } else if (
      initialTab === "profitability" &&
      authorizedTabs.some((t) => t.key === "profitability")
    ) {
      initialProfitabilityReport = await fetchPosProfitabilityReport(supabase, context, {
        fromDate,
        toDate,
        granularity,
        sortBy: "gross_profit",
        sortDir: "desc",
        page: 1,
        pageSize: 20,
      });
    } else if (
      initialTab === "inventory" &&
      authorizedTabs.some((t) => t.key === "inventory")
    ) {
      initialInventoryReport = await fetchInventoryAnalyticsReport(supabase, context, {
        fromDate,
        toDate,
        granularity,
        includeArchived: false,
        sortBy: "quantity",
        sortDir: "asc",
        page: 1,
        pageSize: 20,
      });
    } else if (
      initialTab === "customers" &&
      authorizedTabs.some((t) => t.key === "customers")
    ) {
      initialCustomerReport = await fetchCustomerAnalyticsReport(supabase, context, {
        fromDate,
        toDate,
        sortBy: "net_spend",
        sortDir: "desc",
        page: 1,
        pageSize: 20,
      });
    }
  } catch {
    initialSalesReport = null;
    initialRevenueReport = null;
    initialExpenseReport = null;
    initialProfitabilityReport = null;
    initialInventoryReport = null;
    initialCustomerReport = null;
  }

  const canExport = hasPermission(context, "reports:export");

  return (
    <ReportsWorkspace
      slug={slug}
      organizationId={context.organization.id}
      organizationName={context.organization.name}
      role={context.role}
      timezone={context.organization.timezone}
      currency={context.organization.currency}
      canExport={canExport}
      authorizedTabs={authorizedTabs}
      initialTab={initialTab}
      initialFromDate={fromDate}
      initialToDate={toDate}
      initialGranularity={granularity}
      initialSalesReport={initialSalesReport}
      initialRevenueReport={initialRevenueReport}
      initialExpenseReport={initialExpenseReport}
      initialProfitabilityReport={initialProfitabilityReport}
      initialInventoryReport={initialInventoryReport}
      initialCustomerReport={initialCustomerReport}
    />
  );
}
