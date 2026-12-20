"use client";

import React, { useMemo } from "react";
import Link from "next/link";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { ArrowUpDown, ChevronLeft, ChevronRight, CreditCard, RefreshCcw, ShoppingBag } from "lucide-react";
import { AccessibleChartWrapper } from "@/components/reports/accessible-chart-wrapper";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { formatAnalyticsQuantity } from "@/lib/analytics/formatters";
import { formatExactCurrency } from "@/lib/invoices/print-formatters";
import type { SalesAnalyticsReport } from "@/types/analytics";

export interface SalesReportTabProps {
  slug: string;
  report: SalesAnalyticsReport | null;
  isLoading: boolean;
  errorMessage: string | null;
  onRetry: () => void;
  sortBy: string;
  sortDir: "asc" | "desc";
  onSortChange: (col: "created_at" | "amount" | "number" | "status") => void;
  onPageChange: (nextPage: number) => void;
  paymentMethodFilter?: string;
  statusFilter?: string;
  onFilterChange: (patch: { paymentMethod?: string; status?: string }) => void;
}

const METHOD_LABELS: Record<string, string> = {
  cash: "Cash",
  card: "Card",
  bank_transfer: "Bank Transfer",
  other: "Other",
};

/**
 * T025 (US2): POS Sales Analytics report tab (`FM-01`–`FM-08`, zero-filled org-tz trend,
 * permission-gated `payments:read` tenders & `refunds:read` refunds, Top Products & Categories,
 * and paginated sortable sales/returns ledger).
 */
export function SalesReportTab({
  slug,
  report,
  isLoading,
  errorMessage,
  onRetry,
  sortBy,
  sortDir,
  onSortChange,
  onPageChange,
  paymentMethodFilter = "",
  statusFilter = "",
  onFilterChange,
}: SalesReportTabProps) {
  const chartData = useMemo(
    () =>
      (report?.trendSeries ?? []).map((pt) => ({
        bucketLabel: pt.bucketLabel,
        grossSales: pt.grossSales.amount,
        returns: pt.returns.amount,
        netSales: pt.netSales.amount,
      })),
    [report]
  );

  const tableRows = useMemo(
    () =>
      (report?.trendSeries ?? []).map((pt) => ({
        bucketLabel: pt.bucketLabel,
        grossSales: pt.grossSales.formatted,
        returns: pt.returns.formatted,
        netSales: pt.netSales.formatted,
        transactionCount: pt.transactionCount,
      })),
    [report]
  );

  if (!report && isLoading) {
    return (
      <div className="p-8 text-center text-sm text-gray-500" data-testid="sales-report-loading">
        Loading POS Sales analytics...
      </div>
    );
  }

  if (!report) {
    return (
      <div className="p-6 rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-sm text-rose-800 dark:text-rose-200 flex items-center justify-between">
        <span>{errorMessage ?? "Unable to load Sales report."}</span>
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  }

  const { summary, currency, timezone } = report;
  const totalPages = Math.max(1, Math.ceil(report.totalCount / report.pageSize));

  return (
    <div className="space-y-6" data-testid="sales-report-tab">
      {/* FM-01..FM-08 Summary Strip */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900">
          <CardHeader className="pb-1">
            <CardDescription className="text-xs">POS Gross Sales (FM-01)</CardDescription>
            <CardTitle className="text-xl font-bold" data-testid="sales-kpi-gross">
              {summary.posGrossSales.formatted}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-gray-500 dark:text-gray-400">
            Returns: {summary.posReturns.formatted} • Net Sales:{" "}
            <strong className="text-gray-900 dark:text-gray-100" data-testid="sales-kpi-net">
              {summary.posNetSales.formatted}
            </strong>
          </CardContent>
        </Card>

        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900">
          <CardHeader className="pb-1">
            <CardDescription className="text-xs">POS Net Revenue Ex-Tax (FM-04)</CardDescription>
            <CardTitle className="text-xl font-bold" data-testid="sales-kpi-ex-tax">
              {summary.posNetRevenueExTax.formatted}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-gray-500 dark:text-gray-400">
            Net Cash Collections (FM-07): <strong>{summary.posNetCollections.formatted}</strong>
          </CardContent>
        </Card>

        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900">
          <CardHeader className="pb-1">
            <CardDescription className="text-xs">Transactions & ATV (FM-05/06)</CardDescription>
            <CardTitle className="text-xl font-bold" data-testid="sales-kpi-tx-count">
              {summary.transactionCount}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-gray-500 dark:text-gray-400">
            Average Ticket: <strong>{summary.averageTransactionValue.formatted}</strong>
          </CardContent>
        </Card>

        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900">
          <CardHeader className="pb-1">
            <CardDescription className="text-xs">Voided & Pending Refunds</CardDescription>
            <CardTitle className="text-xl font-bold" data-testid="sales-kpi-voided">
              {summary.voidedCount} ({summary.voidedAmount.formatted})
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-amber-700 dark:text-amber-400">
            Pending Refund Obligations (FM-08): <strong>{summary.pendingRefundObligations.formatted}</strong>
          </CardContent>
        </Card>
      </div>

      {/* Zero-filled Sales Trend Chart */}
      <AccessibleChartWrapper
        testId="sales-trend-chart"
        title="POS Sales & Returns Trend"
        subtitle={`Zero-filled in ${timezone}`}
        badge={report.granularity.toUpperCase()}
        isLoading={isLoading}
        errorMessage={errorMessage}
        onRetry={onRetry}
        isEmpty={chartData.length === 0}
        columns={[
          { key: "bucketLabel", label: "Period", align: "left" },
          { key: "grossSales", label: "Gross Sales", align: "right" },
          { key: "returns", label: "Returns", align: "right" },
          { key: "netSales", label: "Net Sales", align: "right" },
          { key: "transactionCount", label: "Transactions", align: "right" },
        ]}
        rows={tableRows}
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
            <Bar dataKey="grossSales" name="Gross Sales" fill="#2563eb" radius={[3, 3, 0, 0]} />
            <Bar dataKey="returns" name="Returns" fill="#f97316" radius={[3, 3, 0, 0]} />
            <Bar dataKey="netSales" name="Net Sales" fill="#059669" radius={[3, 3, 0, 0]} />
          </BarChart>
        )}
      />

      {/* Tender Mix (`payments:read`) & Refunds (`refunds:read`) */}
      {(report.tenderMix !== null || report.refundsByMethod !== null) && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {report.tenderMix !== null && (
            <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="sales-tender-mix">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-semibold flex items-center gap-2">
                  <CreditCard className="h-4 w-4 text-blue-600" aria-hidden="true" />
                  <span>Active Tender Mix (Excl. Voided Sales)</span>
                </CardTitle>
              </CardHeader>
              <CardContent>
                {report.tenderMix.length === 0 ? (
                  <p className="text-xs text-gray-500 py-3">No POS payments in this period.</p>
                ) : (
                  <ul className="divide-y divide-gray-100 dark:divide-gray-800 text-xs">
                    {report.tenderMix.map((t) => (
                      <li key={t.method} className="py-2 flex items-center justify-between">
                        <span className="font-medium">
                          {METHOD_LABELS[t.method] ?? t.method} ({t.paymentCount})
                        </span>
                        <span className="font-semibold">{t.amount.formatted}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>
          )}

          {report.refundsByMethod !== null && (
            <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="sales-refunds-breakdown">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-semibold flex items-center gap-2">
                  <RefreshCcw className="h-4 w-4 text-amber-600" aria-hidden="true" />
                  <span>Refunds by Method (Completed vs. Pending)</span>
                </CardTitle>
              </CardHeader>
              <CardContent>
                {report.refundsByMethod.length === 0 ? (
                  <p className="text-xs text-gray-500 py-3">No refunds recorded in this period.</p>
                ) : (
                  <ul className="divide-y divide-gray-100 dark:divide-gray-800 text-xs">
                    {report.refundsByMethod.map((r) => (
                      <li key={r.method} className="py-2 flex items-center justify-between gap-2">
                        <span className="font-medium">{METHOD_LABELS[r.method] ?? r.method}</span>
                        <span className="text-right">
                          Completed ({r.completedCount}): <strong>{r.completedAmount.formatted}</strong> • Pending ({r.pendingCount}):{" "}
                          <strong className="text-amber-700 dark:text-amber-400">{r.pendingAmount.formatted}</strong>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>
          )}
        </div>
      )}

      {/* Top Products & Category Breakdown */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="sales-top-products">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold flex items-center gap-2">
              <ShoppingBag className="h-4 w-4 text-blue-600" aria-hidden="true" />
              <span>Top-Selling Products (Net)</span>
            </CardTitle>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            {report.topProducts.length === 0 ? (
              <p className="text-xs text-gray-500 py-3">No product sales in period.</p>
            ) : (
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-gray-200 dark:border-gray-800 text-gray-500">
                    <th className="py-2 text-left">Product</th>
                    <th className="py-2 text-right">Net Qty</th>
                    <th className="py-2 text-right">Net Sales</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                  {report.topProducts.map((p) => (
                    <tr key={p.productId}>
                      <td className="py-2 pr-2">
                        <div className="font-medium flex items-center gap-1.5">
                          <span>{p.name}</span>
                          {p.productStatus === "archived" && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                              Archived
                            </span>
                          )}
                        </div>
                        <div className="text-gray-500 font-mono">{p.sku} • {p.categoryName}</div>
                      </td>
                      <td className="py-2 text-right tabular-nums">{formatAnalyticsQuantity(p.netQuantity)}</td>
                      <td className="py-2 text-right font-semibold tabular-nums">{p.netSales.formatted}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardContent>
        </Card>

        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="sales-category-breakdown">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold">Sales by Category</CardTitle>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            {report.categoryBreakdown.length === 0 ? (
              <p className="text-xs text-gray-500 py-3">No category sales in period.</p>
            ) : (
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-gray-200 dark:border-gray-800 text-gray-500">
                    <th className="py-2 text-left">Category</th>
                    <th className="py-2 text-right">Net Qty</th>
                    <th className="py-2 text-right">Net Sales</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                  {report.categoryBreakdown.map((c) => (
                    <tr key={c.categoryId}>
                      <td className="py-2 pr-2 font-medium flex items-center gap-1.5">
                        <span>{c.categoryName}</span>
                        {c.categoryStatus === "archived" && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                            Archived
                          </span>
                        )}
                      </td>
                      <td className="py-2 text-right tabular-nums">{formatAnalyticsQuantity(c.netQuantity)}</td>
                      <td className="py-2 text-right font-semibold tabular-nums">{c.netSales.formatted}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Paginated Sales & Returns Ledger */}
      <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="sales-ledger-table">
        <CardHeader className="pb-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <CardTitle className="text-sm font-semibold">Sales & Returns Ledger</CardTitle>
            <CardDescription className="text-xs">
              Showing {report.rows.length} of {report.totalCount} records
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select
              aria-label="Filter by payment method"
              value={paymentMethodFilter}
              onChange={(e) => onFilterChange({ paymentMethod: e.target.value || undefined })}
              className="h-8 rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-950 px-2"
            >
              <option value="">All Payment Methods</option>
              <option value="cash">Cash</option>
              <option value="card">Card</option>
              <option value="bank_transfer">Bank Transfer</option>
              <option value="other">Other</option>
            </select>
            <select
              aria-label="Filter by sale status"
              value={statusFilter}
              onChange={(e) => onFilterChange({ status: e.target.value || undefined })}
              className="h-8 rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-950 px-2"
            >
              <option value="">All Statuses</option>
              <option value="completed">Completed</option>
              <option value="partially_returned">Partially Returned</option>
              <option value="returned">Returned</option>
              <option value="voided">Voided</option>
            </select>
          </div>
        </CardHeader>
        <CardContent className="overflow-x-auto space-y-3">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-gray-200 dark:border-gray-800 text-gray-500">
                <th className="py-2 text-left">
                  <button type="button" onClick={() => onSortChange("number")} className="inline-flex items-center gap-1 font-semibold">
                    Document # <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                <th className="py-2 text-left">Type</th>
                <th className="py-2 text-left">Customer</th>
                <th className="py-2 text-left">
                  <button type="button" onClick={() => onSortChange("created_at")} className="inline-flex items-center gap-1 font-semibold">
                    Timestamp {sortBy === "created_at" ? `(${sortDir})` : ""} <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                <th className="py-2 text-left">
                  <button type="button" onClick={() => onSortChange("status")} className="inline-flex items-center gap-1 font-semibold">
                    Status <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                <th className="py-2 text-right">
                  <button type="button" onClick={() => onSortChange("amount")} className="inline-flex items-center gap-1 font-semibold">
                    Amount <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {report.rows.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-6 text-center text-gray-500">
                    No matching sales or return entries.
                  </td>
                </tr>
              ) : (
                report.rows.map((row) => (
                  <tr key={`${row.rowType}-${row.id}`}>
                    <td className="py-2 font-mono font-medium">
                      {row.rowType === "sale" ? (
                        <Link href={`/${slug}/sales/${row.id}`} className="text-blue-600 dark:text-blue-400 hover:underline">
                          {row.documentNumber}
                        </Link>
                      ) : (
                        row.documentNumber
                      )}
                    </td>
                    <td className="py-2 capitalize">{row.rowType}</td>
                    <td className="py-2">{row.customerName}</td>
                    <td className="py-2 text-gray-500">{row.createdAt}</td>
                    <td className="py-2 capitalize">{row.status.replace("_", " ")}</td>
                    <td className="py-2 text-right font-semibold tabular-nums">{row.amount.formatted}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>

          <div className="flex items-center justify-between pt-2 text-xs">
            <span className="text-gray-500">
              Page {report.page} of {totalPages}
            </span>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={report.page <= 1}
                onClick={() => onPageChange(report.page - 1)}
              >
                <ChevronLeft className="h-3.5 w-3.5" /> Prev
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={report.page >= totalPages}
                onClick={() => onPageChange(report.page + 1)}
              >
                Next <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
