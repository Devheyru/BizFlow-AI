"use client";

import React from "react";
import Link from "next/link";
import { ArrowUpDown, ChevronLeft, ChevronRight, ShoppingBag, UserCheck, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { CustomerAnalyticsReport } from "@/types/analytics";

export interface CustomersReportTabProps {
  slug: string;
  report: CustomerAnalyticsReport | null;
  isLoading: boolean;
  errorMessage: string | null;
  onRetry: () => void;
  sortBy: string;
  sortDir: "asc" | "desc";
  onSortChange: (col: "net_spend" | "order_count" | "last_purchase_at" | "name") => void;
  onPageChange: (nextPage: number) => void;
}

/**
 * T039 (US5): Customer & Purchase Frequency Analytics report tab (`FM-19`).
 * Separates named customers from isolated `"Walk-in / Unassigned"` summary,
 * preserves historical orders for archived customers with `"Archived"` badges,
 * and shows optional `Invoiced Billed Total` column only when `financial_summaries:read` holds.
 */
export function CustomersReportTab({
  slug,
  report,
  isLoading,
  errorMessage,
  onRetry,
  sortBy,
  sortDir,
  onSortChange,
  onPageChange,
}: CustomersReportTabProps) {
  if (!report && isLoading) {
    return (
      <div className="p-8 text-center text-sm text-gray-500" data-testid="customers-report-loading">
        Loading Customer analytics...
      </div>
    );
  }

  if (!report) {
    return (
      <div className="p-6 rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-sm text-rose-800 dark:text-rose-200 flex items-center justify-between">
        <span>{errorMessage ?? "Unable to load Customers report."}</span>
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  }

  const { summary } = report;
  const totalPages = Math.max(1, Math.ceil(report.totalCount / report.pageSize));
  const showInvoicedColumn = report.rows.some((r) => r.invoicedBilledTotal !== null);

  return (
    <div className="space-y-6" data-testid="customers-report-tab">
      {/* FM-19 Summary & Walk-in Isolation */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="cust-kpi-active">
          <CardHeader className="pb-1">
            <CardDescription className="text-xs flex items-center gap-1.5">
              <Users className="h-3.5 w-3.5 text-blue-600" />
              <span>Total Active Customers (Excl. Archived)</span>
            </CardDescription>
            <CardTitle className="text-2xl font-bold">{summary.totalActiveCustomers}</CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-gray-600 dark:text-gray-400">
            New Customers in Period: <strong>{summary.newCustomers}</strong>
          </CardContent>
        </Card>

        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="cust-kpi-buying">
          <CardHeader className="pb-1">
            <CardDescription className="text-xs flex items-center gap-1.5">
              <UserCheck className="h-3.5 w-3.5 text-emerald-600" />
              <span>Active Buying Customers (Period)</span>
            </CardDescription>
            <CardTitle className="text-2xl font-bold">{summary.activeBuyingCustomers}</CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-gray-600 dark:text-gray-400">
            Transactions: <strong>{summary.customerTransactionCount}</strong> • Avg Frequency:{" "}
            <strong>{summary.avgOrdersPerBuyingCustomer.toFixed(2)}</strong> orders/customer
          </CardContent>
        </Card>

        <Card className="border-gray-200 dark:border-gray-800 bg-slate-50 dark:bg-slate-900/60" data-testid="cust-walkin-summary">
          <CardHeader className="pb-1">
            <CardDescription className="text-xs flex items-center gap-1.5">
              <ShoppingBag className="h-3.5 w-3.5 text-slate-600" />
              <span>Walk-in / Unassigned POS Summary</span>
            </CardDescription>
            <CardTitle className="text-2xl font-bold">{summary.walkInSummary.netPosSpend.formatted}</CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-gray-600 dark:text-gray-400">
            Orders: <strong>{summary.walkInSummary.transactionCount}</strong> • Gross:{" "}
            {summary.walkInSummary.grossSales.formatted} • Returns: {summary.walkInSummary.returnsAmount.formatted}
          </CardContent>
        </Card>
      </div>

      {/* Top Customers Leaderboard */}
      <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="cust-leaderboard-table">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-semibold">Top Customers Leaderboard</CardTitle>
          <CardDescription className="text-xs">
            Showing {report.rows.length} of {report.totalCount} assigned customers (Archived profiles retain historical sales with badge)
          </CardDescription>
        </CardHeader>
        <CardContent className="overflow-x-auto space-y-3">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-gray-200 dark:border-gray-800 text-gray-500">
                <th className="py-2 text-left">
                  <button type="button" onClick={() => onSortChange("name")} className="inline-flex items-center gap-1 font-semibold">
                    Customer <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                <th className="py-2 text-right">
                  <button type="button" onClick={() => onSortChange("order_count")} className="inline-flex items-center gap-1 font-semibold">
                    Orders <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                <th className="py-2 text-right">Gross POS Spend</th>
                <th className="py-2 text-right">Returns</th>
                <th className="py-2 text-right">
                  <button type="button" onClick={() => onSortChange("net_spend")} className="inline-flex items-center gap-1 font-semibold">
                    Net POS Spend {sortBy === "net_spend" ? `(${sortDir})` : ""} <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                <th className="py-2 text-right">Avg Order</th>
                {showInvoicedColumn && <th className="py-2 text-right">Invoiced Billed</th>}
                <th className="py-2 text-right">
                  <button type="button" onClick={() => onSortChange("last_purchase_at")} className="inline-flex items-center gap-1 font-semibold">
                    Last Purchase <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {report.rows.length === 0 ? (
                <tr>
                  <td colSpan={showInvoicedColumn ? 8 : 7} className="py-6 text-center text-gray-500">
                    No customer POS activity recorded in period.
                  </td>
                </tr>
              ) : (
                report.rows.map((r) => (
                  <tr key={r.customerId}>
                    <td className="py-2">
                      <div className="font-medium flex items-center gap-1.5">
                        <Link href={`/${slug}/customers/${r.customerId}`} className="text-blue-600 dark:text-blue-400 hover:underline">
                          {r.name}
                        </Link>
                        {r.status === "archived" && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                            Archived
                          </span>
                        )}
                      </div>
                      <div className="text-gray-500">{r.email ?? r.phone ?? "—"}</div>
                    </td>
                    <td className="py-2 text-right">{r.orderCount}</td>
                    <td className="py-2 text-right tabular-nums">{r.grossSpend.formatted}</td>
                    <td className="py-2 text-right tabular-nums">{r.returnsAmount.formatted}</td>
                    <td className="py-2 text-right font-semibold tabular-nums">{r.netPosSpend.formatted}</td>
                    <td className="py-2 text-right tabular-nums">{r.averageOrderValue.formatted}</td>
                    {showInvoicedColumn && (
                      <td className="py-2 text-right tabular-nums">{r.invoicedBilledTotal?.formatted ?? "—"}</td>
                    )}
                    <td className="py-2 text-right text-gray-500">{r.lastPurchaseAt ?? "—"}</td>
                  </tr>
                ))
              )}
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
