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
import { ArrowUpDown, ChevronLeft, ChevronRight, Receipt } from "lucide-react";
import { AccessibleChartWrapper } from "@/components/reports/accessible-chart-wrapper";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { formatExactCurrency } from "@/lib/invoices/print-formatters";
import type { ExpenseAnalyticsReport } from "@/types/analytics";

export interface ExpensesReportTabProps {
  slug: string;
  report: ExpenseAnalyticsReport | null;
  isLoading: boolean;
  errorMessage: string | null;
  onRetry: () => void;
  sortBy: string;
  sortDir: "asc" | "desc";
  onSortChange: (col: "expense_date" | "total_amount" | "expense_number" | "payment_status") => void;
  onPageChange: (nextPage: number) => void;
  paymentStatusFilter?: string;
  onPaymentStatusChange: (status: string) => void;
}

/**
 * T030 (US3): Active Expense Analytics report tab (`FM-14` active-only lifecycle filtering,
 * net/tax/total & paid/unpaid breakdown, archived category preservation, zero attachment URLs).
 */
export function ExpensesReportTab({
  slug,
  report,
  isLoading,
  errorMessage,
  onRetry,
  sortBy,
  sortDir,
  onSortChange,
  onPageChange,
  paymentStatusFilter = "",
  onPaymentStatusChange,
}: ExpensesReportTabProps) {
  const chartData = useMemo(
    () =>
      (report?.trendSeries ?? []).map((pt) => ({
        bucketLabel: pt.bucketLabel,
        paidTotal: pt.paidTotal.amount,
        unpaidTotal: pt.unpaidTotal.amount,
      })),
    [report]
  );

  if (!report && isLoading) {
    return (
      <div className="p-8 text-center text-sm text-gray-500" data-testid="expenses-report-loading">
        Loading Expense analytics...
      </div>
    );
  }

  if (!report) {
    return (
      <div className="p-6 rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-sm text-rose-800 dark:text-rose-200 flex items-center justify-between">
        <span>{errorMessage ?? "Unable to load Expenses report."}</span>
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  }

  const { summary, currency, timezone } = report;
  const totalPages = Math.max(1, Math.ceil(report.totalCount / report.pageSize));

  return (
    <div className="space-y-6" data-testid="expenses-report-tab">
      {/* FM-14 Summary Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="exp-kpi-active-total">
          <CardHeader className="pb-1">
            <CardDescription className="text-xs flex items-center gap-1.5">
              <Receipt className="h-3.5 w-3.5 text-blue-600" />
              <span>Active Operating Expenses ({summary.activeCount})</span>
            </CardDescription>
            <CardTitle className="text-2xl font-bold">{summary.activeTotal.current.formatted}</CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-gray-600 dark:text-gray-400">
            Net: <strong>{summary.netTotal.formatted}</strong> • Tax: <strong>{summary.taxTotal.formatted}</strong>
          </CardContent>
        </Card>

        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="exp-kpi-paid">
          <CardHeader className="pb-1">
            <CardDescription className="text-xs">Paid Expenses ({summary.paidCount})</CardDescription>
            <CardTitle className="text-2xl font-bold text-emerald-700 dark:text-emerald-400">
              {summary.paidTotal.current.formatted}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-gray-500">
            Excludes voided & superseded records
          </CardContent>
        </Card>

        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="exp-kpi-unpaid">
          <CardHeader className="pb-1">
            <CardDescription className="text-xs">Unpaid Expenses ({summary.unpaidCount})</CardDescription>
            <CardTitle className="text-2xl font-bold text-amber-700 dark:text-amber-400">
              {summary.unpaidTotal.current.formatted}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-gray-500">
            Pending settlement in active records
          </CardContent>
        </Card>
      </div>

      {/* Expense Trend */}
      <AccessibleChartWrapper
        testId="expenses-trend-chart"
        title="Active Operating Expenses Trend (Paid vs. Unpaid)"
        subtitle={`Grouped by expense_date (${timezone})`}
        badge={report.granularity.toUpperCase()}
        isLoading={isLoading}
        errorMessage={errorMessage}
        onRetry={onRetry}
        isEmpty={chartData.length === 0}
        columns={[
          { key: "bucketLabel", label: "Period", align: "left" },
          { key: "paidTotal", label: "Paid", align: "right" },
          { key: "unpaidTotal", label: "Unpaid", align: "right" },
          { key: "activeTotal", label: "Total Active", align: "right" },
        ]}
        rows={(report.trendSeries ?? []).map((pt) => ({
          bucketLabel: pt.bucketLabel,
          paidTotal: pt.paidTotal.formatted,
          unpaidTotal: pt.unpaidTotal.formatted,
          activeTotal: pt.activeTotal.formatted,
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
            <Bar dataKey="paidTotal" name="Paid" stackId="exp" fill="#059669" />
            <Bar dataKey="unpaidTotal" name="Unpaid" stackId="exp" fill="#f59e0b" />
          </BarChart>
        )}
      />

      {/* Category Breakdown */}
      <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="exp-category-breakdown">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-semibold">Expenses by Category</CardTitle>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          {report.categoryBreakdown.length === 0 ? (
            <p className="text-xs text-gray-500 py-3">No active expenses in period.</p>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-gray-200 dark:border-gray-800 text-gray-500">
                  <th className="py-2 text-left">Category</th>
                  <th className="py-2 text-right">Count</th>
                  <th className="py-2 text-right">Net</th>
                  <th className="py-2 text-right">Tax</th>
                  <th className="py-2 text-right">Paid</th>
                  <th className="py-2 text-right">Unpaid</th>
                  <th className="py-2 text-right">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                {report.categoryBreakdown.map((c) => (
                  <tr key={c.categoryId}>
                    <td className="py-2 font-medium flex items-center gap-1.5">
                      <span>{c.categoryName}</span>
                      {c.categoryStatus === "archived" && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                          Archived
                        </span>
                      )}
                    </td>
                    <td className="py-2 text-right">{c.expenseCount}</td>
                    <td className="py-2 text-right tabular-nums">{c.netTotal.formatted}</td>
                    <td className="py-2 text-right tabular-nums">{c.taxTotal.formatted}</td>
                    <td className="py-2 text-right tabular-nums">{c.paidAmount.formatted}</td>
                    <td className="py-2 text-right tabular-nums">{c.unpaidAmount.formatted}</td>
                    <td className="py-2 text-right font-semibold tabular-nums">{c.totalAmount.formatted}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>

      {/* Paginated Active Expenses Table (zero private attachment URLs) */}
      <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="exp-ledger-table">
        <CardHeader className="pb-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <CardTitle className="text-sm font-semibold">Active Expense Ledger</CardTitle>
            <CardDescription className="text-xs">
              Showing {report.rows.length} of {report.totalCount} active expenses
            </CardDescription>
          </div>
          <select
            aria-label="Filter expenses by payment status"
            value={paymentStatusFilter}
            onChange={(e) => onPaymentStatusChange(e.target.value)}
            className="h-8 rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-950 px-2 text-xs"
          >
            <option value="">All Payment Statuses</option>
            <option value="paid">Paid</option>
            <option value="unpaid">Unpaid</option>
          </select>
        </CardHeader>
        <CardContent className="overflow-x-auto space-y-3">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-gray-200 dark:border-gray-800 text-gray-500">
                <th className="py-2 text-left">
                  <button type="button" onClick={() => onSortChange("expense_number")} className="inline-flex items-center gap-1 font-semibold">
                    Expense # <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                <th className="py-2 text-left">Title / Payee</th>
                <th className="py-2 text-left">Category</th>
                <th className="py-2 text-left">
                  <button type="button" onClick={() => onSortChange("expense_date")} className="inline-flex items-center gap-1 font-semibold">
                    Date {sortBy === "expense_date" ? `(${sortDir})` : ""} <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                <th className="py-2 text-left">
                  <button type="button" onClick={() => onSortChange("payment_status")} className="inline-flex items-center gap-1 font-semibold">
                    Payment <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                <th className="py-2 text-right">
                  <button type="button" onClick={() => onSortChange("total_amount")} className="inline-flex items-center gap-1 font-semibold">
                    Total <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {report.rows.map((r) => (
                <tr key={r.id}>
                  <td className="py-2 font-mono font-medium">
                    <Link href={`/${slug}/expenses`} className="text-blue-600 dark:text-blue-400 hover:underline">
                      {r.expenseNumber}
                    </Link>
                  </td>
                  <td className="py-2">
                    <span className="font-medium">{r.title}</span>
                    {r.payeeName && <span className="text-gray-500"> • {r.payeeName}</span>}
                  </td>
                  <td className="py-2">{r.categoryName}</td>
                  <td className="py-2">{r.expenseDate}</td>
                  <td className="py-2 capitalize">{r.paymentStatus}</td>
                  <td className="py-2 text-right font-semibold tabular-nums">{r.totalAmount.formatted}</td>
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
