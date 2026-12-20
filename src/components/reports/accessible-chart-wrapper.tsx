"use client";

import React, { useState } from "react";
import { BarChart3, Table as TableIcon, RefreshCw, AlertCircle } from "lucide-react";
import { ResponsiveContainer } from "recharts";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";

export interface AccessibleChartColumn {
  key: string;
  label: string;
  align?: "left" | "right";
}

export interface AccessibleChartWrapperProps {
  title: string;
  subtitle?: string;
  badge?: string;
  isLoading?: boolean;
  errorMessage?: string | null;
  onRetry?: () => void;
  isEmpty?: boolean;
  emptyMessage?: string;
  columns: readonly AccessibleChartColumn[];
  rows: ReadonlyArray<Record<string, string | number>>;
  chartHeight?: number;
  renderChart: () => React.ReactNode;
  testId?: string;
}

/**
 * Accessible Recharts container with explicit Loading, Empty, Error, and Success states,
 * high-contrast light/dark styling, and an interactive HTML `<table>` fallback (`NFR-006`).
 */
export function AccessibleChartWrapper({
  title,
  subtitle,
  badge,
  isLoading = false,
  errorMessage = null,
  onRetry,
  isEmpty = false,
  emptyMessage = "No activity recorded for the selected date range.",
  columns,
  rows,
  chartHeight = 300,
  renderChart,
  testId,
}: AccessibleChartWrapperProps) {
  const [viewMode, setViewMode] = useState<"chart" | "table">("chart");

  return (
    <Card
      className="border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm"
      data-testid={testId}
    >
      <CardHeader className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 pb-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2 flex-wrap">
            <CardTitle className="text-base font-semibold text-gray-900 dark:text-gray-100">
              {title}
            </CardTitle>
            {badge && (
              <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-700">
                {badge}
              </span>
            )}
          </div>
          {subtitle && (
            <CardDescription className="text-xs sm:text-sm text-gray-600 dark:text-gray-400">
              {subtitle}
            </CardDescription>
          )}
        </div>

        <div className="flex items-center gap-1 self-start" role="group" aria-label={`${title} display mode`}>
          <Button
            type="button"
            variant={viewMode === "chart" ? "default" : "outline"}
            size="sm"
            aria-pressed={viewMode === "chart"}
            onClick={() => setViewMode("chart")}
            className="gap-1.5 h-8 text-xs"
          >
            <BarChart3 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Chart</span>
          </Button>
          <Button
            type="button"
            variant={viewMode === "table" ? "default" : "outline"}
            size="sm"
            aria-pressed={viewMode === "table"}
            onClick={() => setViewMode("table")}
            className="gap-1.5 h-8 text-xs"
          >
            <TableIcon className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Table</span>
          </Button>
        </div>
      </CardHeader>

      <CardContent>
        {isLoading ? (
          <div
            className="w-full rounded-md bg-gray-100 dark:bg-gray-800 animate-pulse flex items-center justify-center text-sm text-gray-500 dark:text-gray-400"
            style={{ height: chartHeight }}
            aria-busy="true"
            aria-label={`Loading ${title}`}
          >
            Loading visualization…
          </div>
        ) : errorMessage ? (
          <div
            role="alert"
            className="rounded-md border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
          >
            <div className="flex items-start gap-2.5 text-sm text-red-800 dark:text-red-200">
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{errorMessage}</span>
            </div>
            {onRetry && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onRetry}
                className="gap-1.5 shrink-0"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Retry</span>
              </Button>
            )}
          </div>
        ) : isEmpty || rows.length === 0 ? (
          <div
            className="w-full rounded-md border border-dashed border-gray-300 dark:border-gray-700 flex items-center justify-center p-6 text-center text-sm text-gray-600 dark:text-gray-400"
            style={{ minHeight: Math.min(chartHeight, 220) }}
          >
            {emptyMessage}
          </div>
        ) : viewMode === "chart" ? (
          <div className="space-y-2">
            <div style={{ width: "100%", height: chartHeight }} role="img" aria-label={title}>
              <ResponsiveContainer width="100%" height="100%">
                {renderChart() as React.ReactElement}
              </ResponsiveContainer>
            </div>
            <p className="sr-only">
              {title} contains {rows.length} data periods. Activate the Table button for tabular values.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto max-h-80 border border-gray-200 dark:border-gray-800 rounded-md">
            <table className="w-full text-sm text-left border-collapse">
              <caption className="sr-only">{title} tabular data</caption>
              <thead className="bg-gray-50 dark:bg-gray-800/80 text-gray-700 dark:text-gray-200 sticky top-0">
                <tr>
                  {columns.map((col) => (
                    <th
                      key={col.key}
                      scope="col"
                      className={`px-3 py-2 font-semibold border-b border-gray-200 dark:border-gray-700 ${
                        col.align === "right" ? "text-right" : "text-left"
                      }`}
                    >
                      {col.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                {rows.map((row, idx) => (
                  <tr
                    key={idx}
                    className="hover:bg-gray-50 dark:hover:bg-gray-800/40 text-gray-900 dark:text-gray-100"
                  >
                    {columns.map((col) => (
                      <td
                        key={col.key}
                        className={`px-3 py-2 whitespace-nowrap ${
                          col.align === "right" ? "text-right font-mono" : "text-left"
                        }`}
                      >
                        {String(row[col.key] ?? "")}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
