import React from "react";
import { AlertCircle } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { getTenantContext } from "@/lib/auth/context";
import { hasPermission } from "@/lib/auth/permissions";
import {
  AnalyticsQueryError,
  fetchDashboardOverview,
} from "@/lib/analytics/queries";
import { resolveAnalyticsDatePresetRange } from "@/lib/validations/analytics";
import { BusinessOverviewDashboard } from "@/components/dashboard/business-overview-dashboard";

interface TenantDashboardPageProps {
  params: Promise<{ slug: string }>;
}

/**
 * T022 (US1): Server-rendered Business Overview Dashboard (`/ [slug] / dashboard`).
 * Resolves tenant identity via `getTenantContext(slug)`, enforces `dashboard:read`,
 * prefetches strict organization-timezone summary via `fetchDashboardOverview`,
 * and passes server-authorized DTOs to `BusinessOverviewDashboard`.
 */
export default async function TenantDashboardPage({
  params,
}: TenantDashboardPageProps) {
  const { slug } = await params;
  const context = await getTenantContext(slug);

  if (!hasPermission(context, "dashboard:read")) {
    return (
      <div
        role="alert"
        className="rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 p-6 text-sm text-rose-800 dark:text-rose-200 flex items-center gap-3"
      >
        <AlertCircle className="h-5 w-5 shrink-0" aria-hidden="true" />
        <div>
          <p className="font-semibold">Dashboard Access Denied</p>
          <p className="text-xs mt-0.5">
            Your active membership does not hold <code className="font-mono">dashboard:read</code> access.
          </p>
        </div>
      </div>
    );
  }

  const defaultRange = resolveAnalyticsDatePresetRange(
    "this_month",
    context.organization.timezone
  );

  try {
    const supabase = await createClient();
    const initialSummary = await fetchDashboardOverview(supabase, context, {
      fromDate: defaultRange.fromDate,
      toDate: defaultRange.toDate,
      periodPreset: "this_month",
    });

    const canCreateSale = hasPermission(context, "sales:create");
    const canViewReports = hasPermission(context, "reports:read");

    return (
      <BusinessOverviewDashboard
        slug={slug}
        organizationId={context.organization.id}
        initialSummary={initialSummary}
        canCreateSale={canCreateSale}
        canViewReports={canViewReports}
      />
    );
  } catch (err: unknown) {
    const message =
      err instanceof AnalyticsQueryError
        ? err.message
        : "Unable to load business dashboard metrics. Please try again.";
    return (
      <div
        role="alert"
        className="rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 p-6 text-sm text-rose-800 dark:text-rose-200 flex items-center gap-3"
      >
        <AlertCircle className="h-5 w-5 shrink-0" aria-hidden="true" />
        <div>
          <p className="font-semibold">Dashboard Unavailable</p>
          <p className="text-xs mt-0.5">{message}</p>
        </div>
      </div>
    );
  }
}
