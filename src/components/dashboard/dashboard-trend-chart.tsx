"use client";

import React, { useMemo } from "react";
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  AccessibleChartWrapper,
  type AccessibleChartColumn,
} from "@/components/reports/accessible-chart-wrapper";
import { formatExactCurrency } from "@/lib/invoices/print-formatters";
import type { BusinessOverviewSummary, ExactMoneyValue } from "@/types/analytics";

export interface DashboardTrendChartProps {
  summary: BusinessOverviewSummary;
  isLoading?: boolean;
  errorMessage?: string | null;
  onRetry?: () => void;
}

interface SeriesConfig {
  key: "combinedRevenueExTax" | "cashCollected" | "activeExpenses" | "posNetSales";
  label: string;
  color: string;
}

const ALL_SERIES: readonly SeriesConfig[] = [
  { key: "combinedRevenueExTax", label: "Combined Revenue (Ex-Tax)", color: "#2563eb" },
  { key: "cashCollected", label: "Cash Collected (Net)", color: "#059669" },
  { key: "activeExpenses", label: "Active Expenses", color: "#dc2626" },
  { key: "posNetSales", label: "POS Net Sales (Tax-Incl.)", color: "#7c3aed" },
] as const;

const GRANULARITY_LABELS = {
  daily: "Daily Buckets (<= 31d)",
  weekly: "ISO-Weekly Buckets (32–180d)",
  monthly: "Monthly Buckets (> 180d)",
} as const;

function pickSeriesAmount(val: ExactMoneyValue | null): number | null {
  return val ? val.amount : null;
}

/**
 * T019 (US1): Multi-series permission-scoped trend chart with accessible HTML table fallback.
 * Strictly renders only non-null authorized trend series from PostgreSQL/SEC-005 mapper.
 */
export function DashboardTrendChart({
  summary,
  isLoading = false,
  errorMessage = null,
  onRetry,
}: DashboardTrendChartProps) {
  const { metadata, trendSeries } = summary;

  const activeSeries = useMemo(() => {
    if (!trendSeries || trendSeries.length === 0) return [];
    return ALL_SERIES.filter((series) =>
      trendSeries.some((pt) => pt[series.key] !== null)
    );
  }, [trendSeries]);

  const chartData = useMemo(() => {
    if (!trendSeries) return [];
    return trendSeries.map((pt) => ({
      bucketLabel: pt.bucketLabel,
      combinedRevenueExTax: pickSeriesAmount(pt.combinedRevenueExTax),
      cashCollected: pickSeriesAmount(pt.cashCollected),
      activeExpenses: pickSeriesAmount(pt.activeExpenses),
      posNetSales: pickSeriesAmount(pt.posNetSales),
    }));
  }, [trendSeries]);

  const tableColumns: AccessibleChartColumn[] = useMemo(
    () => [
      { key: "bucketLabel", label: "Period", align: "left" },
      ...activeSeries.map((s) => ({ key: s.key, label: s.label, align: "right" as const })),
    ],
    [activeSeries]
  );

  const tableRows = useMemo(() => {
    if (!trendSeries) return [];
    return trendSeries.map((pt) => {
      const row: Record<string, string | number> = { bucketLabel: pt.bucketLabel };
      for (const series of activeSeries) {
        row[series.key] = pt[series.key]?.formatted ?? "—";
      }
      return row;
    });
  }, [trendSeries, activeSeries]);

  // Completely omit component if caller holds neither sales nor financial trend access
  if (trendSeries === null) {
    return null;
  }

  return (
    <AccessibleChartWrapper
      testId="dashboard-trend-chart"
      title="Revenue, Cash, Sales & Expense Trend"
      subtitle={`Anchored to organization timezone (${metadata.timezone})`}
      badge={GRANULARITY_LABELS[metadata.granularity]}
      isLoading={isLoading}
      errorMessage={errorMessage}
      onRetry={onRetry}
      isEmpty={activeSeries.length === 0 || chartData.length === 0}
      emptyMessage="No authorized financial or sales activity in the selected period."
      columns={tableColumns}
      rows={tableRows}
      renderChart={() => (
        <LineChart data={chartData} margin={{ top: 8, right: 16, left: 4, bottom: 8 }}>
          <CartesianGrid strokeDasharray="3 3" className="stroke-gray-200 dark:stroke-gray-800" />
          <XAxis
            dataKey="bucketLabel"
            tick={{ fontSize: 11 }}
            className="text-gray-600 dark:text-gray-400"
          />
          <YAxis
            tick={{ fontSize: 11 }}
            className="text-gray-600 dark:text-gray-400"
          />
          <Tooltip
            formatter={(value: unknown, name: unknown) => {
              const numVal = typeof value === "number" ? value : Number(value ?? 0);
              try {
                return [formatExactCurrency(numVal, metadata.currency), String(name)];
              } catch {
                return [String(value ?? "—"), String(name)];
              }
            }}
          />
          <Legend />
          {activeSeries.map((series) => (
            <Line
              key={series.key}
              type="monotone"
              dataKey={series.key}
              name={series.label}
              stroke={series.color}
              strokeWidth={2}
              dot={chartData.length <= 35}
              activeDot={{ r: 4 }}
            />
          ))}
        </LineChart>
      )}
    />
  );
}
