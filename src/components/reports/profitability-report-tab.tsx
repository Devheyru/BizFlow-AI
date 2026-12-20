"use client";

import React, { useMemo } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { AlertTriangle, ArrowUpDown, ChevronLeft, ChevronRight, Receipt, Wallet } from "lucide-react";
import { AccessibleChartWrapper } from "@/components/reports/accessible-chart-wrapper";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { formatAnalyticsQuantity, formatSafePctDisplay } from "@/lib/analytics/formatters";
import { formatExactCurrency } from "@/lib/invoices/print-formatters";
import type { PosProfitabilityReport } from "@/types/analytics";

export interface ProfitabilityReportTabProps {
  report: PosProfitabilityReport | null;
  isLoading: boolean;
  errorMessage: string | null;
  onRetry: () => void;
  sortBy: string;
  sortDir: "asc" | "desc";
  onSortChange: (col: "gross_profit" | "costed_revenue" | "pos_cogs" | "name") => void;
  onPageChange: (nextPage: number) => void;
}

/**
 * T034 (US4): Costed POS Gross Profit & COGS report tab (`FM-15`).
 * Explicitly discloses uncosted sales/returns/revenue without defaulting missing `unit_cost` to 0,
 * omits Accounting Net Profit (`FM-16`), and keeps Operating Expenses visually separate when authorized.
 */
export function ProfitabilityReportTab({
  report,
  isLoading,
  errorMessage,
  onRetry,
  sortBy,
  sortDir,
  onSortChange,
  onPageChange,
}: ProfitabilityReportTabProps) {
  const chartData = useMemo(
    () =>
      (report?.trendSeries ?? []).map((pt) => ({
        bucketLabel: pt.bucketLabel,
        costedRevenueExTax: pt.costedRevenueExTax.amount,
        posCogs: pt.posCogs.amount,
        posGrossProfit: pt.posGrossProfit.amount,
      })),
    [report]
  );

  if (!report && isLoading) {
    return (
      <div className="p-8 text-center text-sm text-gray-500" data-testid="profitability-report-loading">
        Loading POS Profitability analytics...
      </div>
    );
  }

  if (!report) {
    return (
      <div className="p-6 rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-sm text-rose-800 dark:text-rose-200 flex items-center justify-between">
        <span>{errorMessage ?? "Unable to load POS Profitability report."}</span>
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  }

  const { summary, currency, timezone, separateOperatingExpensesTotal } = report;
  const totalPages = Math.max(1, Math.ceil(report.totalCount / report.pageSize));
  const hasUncosted =
    summary.uncostedSalesCount > 0 ||
    summary.uncostedReturnsCount > 0 ||
    summary.uncostedRevenue.amount > 0;

  return (
    <div className="space-y-6" data-testid="profitability-report-tab">
      {/* Uncosted Cost-Coverage Disclosure Alert (`C2` Option A) */}
      {hasUncosted && (
        <div
          role="status"
          data-testid="prof-uncosted-alert"
          className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-4 py-3 text-xs sm:text-sm text-amber-900 dark:text-amber-200 flex items-start gap-2.5"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-600" aria-hidden="true" />
          <div>
            <p className="font-semibold">Uncosted POS Line Disclosure</p>
            <p className="mt-0.5">
              Excluded from costed calculations (missing <code className="font-mono">unit_cost</code>, never treated as zero):{" "}
              <strong data-testid="prof-uncosted-sales-count">{summary.uncostedSalesCount}</strong> uncosted sale(s),{" "}
              <strong data-testid="prof-uncosted-returns-count">{summary.uncostedReturnsCount}</strong> uncosted return(s), totaling{" "}
              <strong data-testid="prof-uncosted-revenue">{summary.uncostedRevenue.formatted}</strong> ex-tax revenue.
            </p>
          </div>
        </div>
      )}

      {/* FM-15 Summary Strip (Zero Accounting Net Profit) */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="prof-kpi-costed-rev">
          <CardHeader className="pb-1">
            <CardDescription className="text-xs">Costed POS Net Revenue (Ex-Tax)</CardDescription>
            <CardTitle className="text-xl font-bold">{summary.costedPosNetRevenueExTax.formatted}</CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-gray-500">
            Excludes uncosted POS lines & invoices
          </CardContent>
        </Card>

        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="prof-kpi-cogs">
          <CardHeader className="pb-1">
            <CardDescription className="text-xs">POS Cost of Goods Sold (COGS)</CardDescription>
            <CardTitle className="text-xl font-bold">{summary.posCogs.formatted}</CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-gray-500">
            Net of restocked returns only
          </CardContent>
        </Card>

        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="prof-kpi-gross-profit">
          <CardHeader className="pb-1">
            <CardDescription className="text-xs flex items-center gap-1.5">
              <Wallet className="h-3.5 w-3.5 text-emerald-600" />
              <span>POS Gross Profit (FM-15)</span>
            </CardDescription>
            <CardTitle className="text-xl font-bold text-emerald-700 dark:text-emerald-400">
              {summary.posGrossProfit.formatted}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-gray-600 dark:text-gray-400">
            Costed Margin: <strong>{formatSafePctDisplay(summary.posGrossMarginPct)}</strong>
          </CardContent>
        </Card>

        {separateOperatingExpensesTotal !== null && (
          <Card className="border-gray-200 dark:border-gray-800 bg-slate-50 dark:bg-slate-900/60" data-testid="prof-kpi-separate-expenses">
            <CardHeader className="pb-1">
              <CardDescription className="text-xs flex items-center gap-1.5">
                <Receipt className="h-3.5 w-3.5 text-slate-600" />
                <span>Active Operating Expenses (Reference)</span>
              </CardDescription>
              <CardTitle className="text-xl font-bold">{separateOperatingExpensesTotal.formatted}</CardTitle>
            </CardHeader>
            <CardContent className="text-[11px] text-gray-500">
              Shown separately; POS Gross Profit minus Expenses is NOT complete Accounting Net Profit.
            </CardContent>
          </Card>
        )}
      </div>

      {/* Profitability Trend Chart */}
      <AccessibleChartWrapper
        testId="prof-trend-chart"
        title="Costed POS Revenue, COGS & Gross Profit Trend"
        subtitle={`Ex-tax costed lines only (${timezone})`}
        badge={report.granularity.toUpperCase()}
        isLoading={isLoading}
        errorMessage={errorMessage}
        onRetry={onRetry}
        isEmpty={chartData.length === 0}
        columns={[
          { key: "bucketLabel", label: "Period", align: "left" },
          { key: "costedRevenueExTax", label: "Costed Revenue", align: "right" },
          { key: "posCogs", label: "POS COGS", align: "right" },
          { key: "posGrossProfit", label: "POS Gross Profit", align: "right" },
        ]}
        rows={(report.trendSeries ?? []).map((pt) => ({
          bucketLabel: pt.bucketLabel,
          costedRevenueExTax: pt.costedRevenueExTax.formatted,
          posCogs: pt.posCogs.formatted,
          posGrossProfit: pt.posGrossProfit.formatted,
        }))}
        renderChart={() => (
          <BarChart data={chartData} margin={{ top: 8, right: 16, left: 4, bottom: 8 }}>
            <CartesianGrid strokeDasharray="3 3" className="stroke-gray-200 dark:stroke-gray-800" />
            <XAxis dataKey="bucketLabel" tick={{ fontSize: 11 }} />
            <YAxis tick={{ fontSize: 11 }} />
            <Tooltip
              formatter={(value: unknown, name: unknown) => {
                try {
                  return [formatExactCurrency(Number(value ?? 0), currency), String(name)];
                } catch {
                  return [String(value ?? "—"), String(name)];
                }
              }}
            />
            <Legend />
            <Bar dataKey="costedRevenueExTax" name="Costed Revenue" fill="#2563eb" />
            <Bar dataKey="posCogs" name="POS COGS" fill="#f97316" />
            <Bar dataKey="posGrossProfit" name="POS Gross Profit" fill="#059669" />
          </BarChart>
        )}
      />

      {/* Category & Product Margin Tables */}
      <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="prof-category-table">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-semibold">Category Costed Margin Breakdown</CardTitle>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-gray-200 dark:border-gray-800 text-gray-500">
                <th className="py-2 text-left">Category</th>
                <th className="py-2 text-right">Costed Revenue</th>
                <th className="py-2 text-right">POS COGS</th>
                <th className="py-2 text-right">Gross Profit</th>
                <th className="py-2 text-right">Margin</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {report.categoryBreakdown.map((c) => (
                <tr key={c.categoryId}>
                  <td className="py-2 font-medium">{c.categoryName}</td>
                  <td className="py-2 text-right tabular-nums">{c.costedRevenueExTax.formatted}</td>
                  <td className="py-2 text-right tabular-nums">{c.posCogs.formatted}</td>
                  <td className="py-2 text-right font-semibold tabular-nums">{c.posGrossProfit.formatted}</td>
                  <td className="py-2 text-right tabular-nums">{formatSafePctDisplay(c.grossMarginPct)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </CardContent>
      </Card>

      <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="prof-product-table">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-semibold">Product Costed Margin Breakdown</CardTitle>
          <CardDescription className="text-xs">
            Showing {report.rows.length} of {report.totalCount} products
          </CardDescription>
        </CardHeader>
        <CardContent className="overflow-x-auto space-y-3">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-gray-200 dark:border-gray-800 text-gray-500">
                <th className="py-2 text-left">
                  <button type="button" onClick={() => onSortChange("name")} className="inline-flex items-center gap-1 font-semibold">
                    Product <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                <th className="py-2 text-right">Costed Qty</th>
                <th className="py-2 text-right">
                  <button type="button" onClick={() => onSortChange("costed_revenue")} className="inline-flex items-center gap-1 font-semibold">
                    Costed Rev <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                <th className="py-2 text-right">
                  <button type="button" onClick={() => onSortChange("pos_cogs")} className="inline-flex items-center gap-1 font-semibold">
                    COGS <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                <th className="py-2 text-right">
                  <button type="button" onClick={() => onSortChange("gross_profit")} className="inline-flex items-center gap-1 font-semibold">
                    Gross Profit {sortBy === "gross_profit" ? `(${sortDir})` : ""} <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                <th className="py-2 text-right">Margin</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {report.rows.map((r) => (
                <tr key={r.productId}>
                  <td className="py-2">
                    <div className="font-medium">{r.name}</div>
                    <div className="text-gray-500 font-mono">{r.sku} • {r.categoryName}</div>
                  </td>
                  <td className="py-2 text-right tabular-nums">{formatAnalyticsQuantity(r.costedNetQuantity)}</td>
                  <td className="py-2 text-right tabular-nums">{r.costedRevenueExTax.formatted}</td>
                  <td className="py-2 text-right tabular-nums">{r.posCogs.formatted}</td>
                  <td className="py-2 text-right font-semibold tabular-nums">{r.posGrossProfit.formatted}</td>
                  <td className="py-2 text-right tabular-nums">{formatSafePctDisplay(r.grossMarginPct)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex items-center justify-between pt-2 text-xs">
            <span className="text-gray-500">Page {report.page} of {totalPages}</span>
            <div className="flex items-center gap-1">
              <Button type="button" variant="outline" size="sm" disabled={report.page <= 1} onClick={() => onPageChange(report.page - 1)}>
                <ChevronLeft className="h-3.5 w-3.5" /> Prev
              </Button>
              <Button type="button" variant="outline" size="sm" disabled={report.page >= totalPages} onClick={() => onPageChange(report.page + 1)}>
                Next <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
