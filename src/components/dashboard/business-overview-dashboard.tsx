"use client";

import React, { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  Calendar,
  CheckCircle2,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { getDashboardOverviewAction } from "@/actions/analytics-actions";
import { DashboardKpiGrid } from "@/components/dashboard/dashboard-kpi-grid";
import { DashboardOperationalPanels } from "@/components/dashboard/dashboard-operational-panels";
import { DashboardTrendChart } from "@/components/dashboard/dashboard-trend-chart";
import {
  buildAnalyticsQueryKey,
  useInvalidateAnalyticsQueries,
} from "@/components/providers/analytics-query-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  dashboardOverviewQuerySchema,
  resolveAnalyticsDatePresetRange,
} from "@/lib/validations/analytics";
import type {
  AnalyticsPeriodPreset,
  BusinessOverviewSummary,
} from "@/types/analytics";

export interface BusinessOverviewDashboardProps {
  slug: string;
  organizationId: string;
  initialSummary: BusinessOverviewSummary;
  canCreateSale?: boolean;
  canViewReports?: boolean;
}

const PRESETS: ReadonlyArray<{ key: Exclude<AnalyticsPeriodPreset, "custom">; label: string }> = [
  { key: "today", label: "Today" },
  { key: "last_7_days", label: "Last 7 Days" },
  { key: "this_month", label: "This Month" },
  { key: "last_30_days", label: "Last 30 Days" },
  { key: "this_year", label: "This Year" },
];

/**
 * T021 (US1): Unified Business Overview Dashboard workspace with org-timezone presets,
 * custom `[fromDate, toDate]` filter (`<= 731d`), tenant/role/permission-isolated TanStack Query cache,
 * and strict server-authorized projection rendering.
 */
export function BusinessOverviewDashboard({
  slug,
  organizationId,
  initialSummary,
  canCreateSale = false,
  canViewReports = false,
}: BusinessOverviewDashboardProps) {
  const { permissionFingerprint } = useInvalidateAnalyticsQueries();
  const [preset, setPreset] = useState<AnalyticsPeriodPreset>(
    initialSummary.metadata.periodPreset
  );
  const [appliedFrom, setAppliedFrom] = useState<string>(
    initialSummary.metadata.fromDate
  );
  const [appliedTo, setAppliedTo] = useState<string>(
    initialSummary.metadata.toDate
  );
  const [draftFrom, setDraftFrom] = useState<string>(
    initialSummary.metadata.fromDate
  );
  const [draftTo, setDraftTo] = useState<string>(
    initialSummary.metadata.toDate
  );
  const [validationError, setValidationError] = useState<string | null>(null);

  const isInitialMatch =
    preset === initialSummary.metadata.periodPreset &&
    appliedFrom === initialSummary.metadata.fromDate &&
    appliedTo === initialSummary.metadata.toDate;

  const queryKey = useMemo(
    () =>
      buildAnalyticsQueryKey({
        organizationId,
        role: initialSummary.metadata.role,
        permissionFingerprint,
        surfaceKey: "dashboard-overview",
        fromDate: appliedFrom,
        toDate: appliedTo,
        filters: { preset },
      }),
    [
      organizationId,
      initialSummary.metadata.role,
      permissionFingerprint,
      appliedFrom,
      appliedTo,
      preset,
    ]
  );

  const overviewQuery = useQuery<BusinessOverviewSummary>({
    queryKey,
    queryFn: async () => {
      const res = await getDashboardOverviewAction(slug, {
        fromDate: appliedFrom,
        toDate: appliedTo,
        periodPreset: preset,
      });
      if (!res.success) {
        throw new Error(res.error.message);
      }
      return res.data;
    },
    initialData: isInitialMatch ? initialSummary : undefined,
    staleTime: 60 * 1000,
  });

  // Never substitute initialSummary when a newly selected period/range has no fetched/cached data
  const activeSummary = overviewQuery.data ?? null;
  const headerMeta = activeSummary?.metadata ?? initialSummary.metadata;
  const displayedFromDate = activeSummary ? activeSummary.metadata.fromDate : appliedFrom;
  const displayedToDate = activeSummary ? activeSummary.metadata.toDate : appliedTo;

  const handleSelectPreset = (nextPreset: Exclude<AnalyticsPeriodPreset, "custom">) => {
    setValidationError(null);
    const range = resolveAnalyticsDatePresetRange(
      nextPreset,
      headerMeta.timezone
    );
    setPreset(nextPreset);
    setDraftFrom(range.fromDate);
    setDraftTo(range.toDate);
    setAppliedFrom(range.fromDate);
    setAppliedTo(range.toDate);
  };

  const handleApplyCustom = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = dashboardOverviewQuerySchema.safeParse({
      fromDate: draftFrom,
      toDate: draftTo,
      periodPreset: "custom",
    });
    if (!parsed.success) {
      setValidationError(
        parsed.error.issues[0]?.message ?? "Invalid custom date range."
      );
      return;
    }
    setValidationError(null);
    setPreset("custom");
    setAppliedFrom(parsed.data.fromDate);
    setAppliedTo(parsed.data.toDate);
  };

  const queryErrorMessage = overviewQuery.error
    ? overviewQuery.error instanceof Error
      ? overviewQuery.error.message
      : "Failed to refresh dashboard data."
    : null;
  const isPeriodLoading =
    activeSummary === null && !overviewQuery.isError && (overviewQuery.isPending || overviewQuery.isFetching);

  return (
    <div className="space-y-6" data-testid="business-overview-dashboard">
      {/* Header & Period Controls */}
      <div className="flex flex-col gap-4 border-b border-gray-200 dark:border-gray-800 pb-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-gray-900 dark:text-gray-100">
                {headerMeta.organizationName} Dashboard
              </h1>
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Store Active</span>
              </span>
            </div>
            <p className="text-xs sm:text-sm text-gray-600 dark:text-gray-400 mt-1">
              Business overview anchored to{" "}
              <span className="font-mono font-medium">{headerMeta.timezone}</span> • Period:{" "}
              <span className="font-medium text-gray-900 dark:text-gray-200" data-testid="dashboard-period-range">
                {displayedFromDate} – {displayedToDate}
              </span>
            </p>
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void overviewQuery.refetch()}
            disabled={overviewQuery.isFetching}
            className="gap-1.5 self-start"
          >
            {overviewQuery.isFetching ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>Refresh</span>
          </Button>
        </div>

        {/* Preset Buttons & Custom Date Range */}
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Dashboard date presets">
            {PRESETS.map((item) => (
              <Button
                key={item.key}
                type="button"
                size="sm"
                variant={preset === item.key ? "default" : "outline"}
                onClick={() => handleSelectPreset(item.key)}
                className="text-xs h-8"
              >
                {item.label}
              </Button>
            ))}
          </div>

          <form onSubmit={handleApplyCustom} className="flex flex-wrap items-center gap-2">
            <Calendar className="h-4 w-4 text-gray-500 hidden sm:block" aria-hidden="true" />
            <Input
              type="date"
              aria-label="Dashboard from date"
              value={draftFrom}
              onChange={(e) => setDraftFrom(e.target.value)}
              className="h-8 w-36 text-xs"
            />
            <span className="text-xs text-gray-500">to</span>
            <Input
              type="date"
              aria-label="Dashboard to date"
              value={draftTo}
              onChange={(e) => setDraftTo(e.target.value)}
              className="h-8 w-36 text-xs"
            />
            <Button type="submit" size="sm" variant="secondary" className="h-8 text-xs">
              Apply Range
            </Button>
          </form>
        </div>

        {(validationError || queryErrorMessage) && (
          <div
            role="alert"
            className="rounded-md border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-800 dark:text-rose-200 flex items-center justify-between gap-3"
          >
            <span className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{validationError ?? queryErrorMessage}</span>
            </span>
            {queryErrorMessage && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void overviewQuery.refetch()}
                className="h-7 text-xs"
              >
                Retry
              </Button>
            )}
          </div>
        )}
      </div>

      {activeSummary ? (
        <>
          {/* Role-scoped KPI Grid */}
          <DashboardKpiGrid summary={activeSummary} />

          {/* Role-scoped Trend Chart (returns null cleanly when caller has zero authorized trend series) */}
          <DashboardTrendChart
            summary={activeSummary}
            isLoading={overviewQuery.isFetching && !overviewQuery.data}
            errorMessage={queryErrorMessage}
            onRetry={() => void overviewQuery.refetch()}
          />

          {/* Store Info, POS/Report Shortcuts & Operational Panels */}
          <DashboardOperationalPanels
            slug={slug}
            summary={activeSummary}
            canCreateSale={canCreateSale}
            canViewReports={canViewReports}
          />
        </>
      ) : isPeriodLoading ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="dashboard-period-loading"
          className="rounded-lg border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-8 text-center text-sm text-gray-600 dark:text-gray-400 flex flex-col items-center justify-center gap-2"
        >
          <Loader2 className="h-5 w-5 animate-spin text-blue-600 dark:text-blue-400" aria-hidden="true" />
          <span>Loading dashboard metrics for {displayedFromDate} – {displayedToDate}…</span>
        </div>
      ) : (
        <div
          role="status"
          data-testid="dashboard-period-error-state"
          className="rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50/60 dark:bg-rose-950/20 p-6 text-sm text-rose-900 dark:text-rose-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4"
        >
          <div className="space-y-1">
            <p className="font-semibold">
              Unable to load dashboard metrics for {displayedFromDate} – {displayedToDate}
            </p>
            <p className="text-xs text-rose-800/90 dark:text-rose-300/90">
              {queryErrorMessage ?? "Request failed."} Previous-period metrics are hidden to avoid displaying stale data.
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void overviewQuery.refetch()}
            disabled={overviewQuery.isFetching}
            className="gap-1.5 self-start sm:self-center shrink-0"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Retry Selected Period</span>
          </Button>
        </div>
      )}
    </div>
  );
}
