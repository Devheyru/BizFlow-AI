"use client";

import React, { useMemo } from "react";
import Link from "next/link";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { ArrowUpDown, Banknote, ChevronLeft, ChevronRight, CreditCard, TrendingUp } from "lucide-react";
import { AccessibleChartWrapper } from "@/components/reports/accessible-chart-wrapper";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { formatExactCurrency } from "@/lib/invoices/print-formatters";
import type { RevenueReceivablesReport } from "@/types/analytics";

export interface RevenueReceivablesTabProps {
  slug: string;
  report: RevenueReceivablesReport | null;
  isLoading: boolean;
  errorMessage: string | null;
  onRetry: () => void;
  sortBy: string;
  sortDir: "asc" | "desc";
  onSortChange: (
    col: "due_date" | "issue_date" | "outstanding_balance" | "total_amount" | "invoice_number"
  ) => void;
  onPageChange: (nextPage: number) => void;
}

const METHOD_LABELS: Record<string, string> = {
  cash: "Cash",
  card: "Card",
  bank_transfer: "Bank Transfer",
  other: "Other",
};

/**
 * T029 (US3): Revenue & Receivables report tab enforcing C1 accrual ex-tax separation
 * (`FM-04` + `FM-09` = `FM-10`) from net cash collected (`FM-07` + `FM-11` = `FM-12`),
 * Invoice Payments by Method (`FM-11`), `As of Today` Receivables & Aging (`FM-13`).
 */
export function RevenueReceivablesTab({
  slug,
  report,
  isLoading,
  errorMessage,
  onRetry,
  sortBy,
  sortDir,
  onSortChange,
  onPageChange,
}: RevenueReceivablesTabProps) {
  const trendChartData = useMemo(
    () =>
      (report?.trendSeries ?? []).map((pt) => ({
        bucketLabel: pt.bucketLabel,
        combinedRevenueExTax: pt.combinedRevenueExTax.amount,
        posNetRevenueExTax: pt.posNetRevenueExTax.amount,
        invoicedRevenueExTax: pt.invoicedRevenueExTax.amount,
        totalCashCollected: pt.totalCashCollected.amount,
      })),
    [report]
  );

  const agingChartData = useMemo(
    () =>
      (report?.overdueAgingBuckets ?? []).map((b) => ({
        label: b.label,
        outstandingBalance: b.outstandingBalance.amount,
        invoiceCount: b.invoiceCount,
      })),
    [report]
  );

  if (!report && isLoading) {
    return (
      <div className="p-8 text-center text-sm text-gray-500" data-testid="revenue-report-loading">
        Loading Revenue & Receivables analytics...
      </div>
    );
  }

  if (!report) {
    return (
      <div className="p-6 rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-sm text-rose-800 dark:text-rose-200 flex items-center justify-between">
        <span>{errorMessage ?? "Unable to load Revenue & Receivables report."}</span>
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  }

  const { summary, currency, timezone, asOfDate } = report;
  const totalPages = Math.max(1, Math.ceil(report.totalCount / report.pageSize));

  return (
    <div className="space-y-6" data-testid="revenue-receivables-tab">
      {/* C1 Accrual Ex-Tax vs. Cash Collected Separation */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="rev-kpi-accrual">
          <CardHeader className="pb-1">
            <CardDescription className="text-xs flex items-center gap-1.5">
              <TrendingUp className="h-3.5 w-3.5 text-blue-600" />
              <span>Combined Revenue (Ex-Tax) (FM-10)</span>
            </CardDescription>
            <CardTitle className="text-2xl font-bold">{summary.combinedRevenueExTax.formatted}</CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-gray-600 dark:text-gray-400 space-y-1">
            <div className="flex justify-between">
              <span>POS Net Revenue (Ex-Tax, FM-04)</span>
              <strong>{summary.posNetRevenueExTax.formatted}</strong>
            </div>
            <div className="flex justify-between">
              <span>Invoiced Revenue (Ex-Tax, FM-09)</span>
              <strong>{summary.invoicedRevenueExTax.formatted}</strong>
            </div>
            <div className="flex justify-between text-gray-500">
              <span>Issued Invoices ({summary.issuedInvoiceCount}, tax-incl.)</span>
              <span>{summary.invoicedGrossTotal.formatted}</span>
            </div>
          </CardContent>
        </Card>

        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="rev-kpi-cash">
          <CardHeader className="pb-1">
            <CardDescription className="text-xs flex items-center gap-1.5">
              <Banknote className="h-3.5 w-3.5 text-emerald-600" />
              <span>Total Cash Collected (Net) (FM-12)</span>
            </CardDescription>
            <CardTitle className="text-2xl font-bold">{summary.totalCashCollected.formatted}</CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-gray-600 dark:text-gray-400 space-y-1">
            <div className="flex justify-between">
              <span>POS Net Collections (FM-07)</span>
              <strong>{summary.posNetCollections.formatted}</strong>
            </div>
            <div className="flex justify-between">
              <span>Invoice Payments ({summary.invoicePaymentsCount}, FM-11)</span>
              <strong>{summary.invoicePaymentsCollected.formatted}</strong>
            </div>
            <p className="text-[11px] text-gray-500 pt-1">
              Unpaid invoices never count as collected cash.
            </p>
          </CardContent>
        </Card>

        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="rev-kpi-receivables">
          <CardHeader className="pb-1">
            <CardDescription className="text-xs flex items-center gap-1.5">
              <CreditCard className="h-3.5 w-3.5 text-rose-600" />
              <span>Receivables As of Today ({asOfDate}) (FM-13)</span>
            </CardDescription>
            <CardTitle className="text-2xl font-bold">{summary.openBalanceTotal.formatted}</CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-gray-600 dark:text-gray-400 space-y-1">
            <div className="flex justify-between">
              <span>Open Invoices</span>
              <strong>{summary.openInvoiceCount}</strong>
            </div>
            <div className="flex justify-between text-rose-700 dark:text-rose-400">
              <span>Overdue ({summary.overdueInvoiceCount})</span>
              <strong>{summary.overdueBalanceTotal.formatted}</strong>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Revenue vs Cash Trend */}
      <AccessibleChartWrapper
        testId="revenue-cash-trend-chart"
        title="Accrual Revenue (Ex-Tax) vs. Cash Collected"
        subtitle={`Invoiced revenue plotted on issue_date; payments plotted on payment_date (${timezone})`}
        badge={report.granularity.toUpperCase()}
        isLoading={isLoading}
        errorMessage={errorMessage}
        onRetry={onRetry}
        isEmpty={trendChartData.length === 0}
        columns={[
          { key: "bucketLabel", label: "Period", align: "left" },
          { key: "combinedRevenueExTax", label: "Combined Revenue (Ex-Tax)", align: "right" },
          { key: "totalCashCollected", label: "Cash Collected (Net)", align: "right" },
        ]}
        rows={(report.trendSeries ?? []).map((pt) => ({
          bucketLabel: pt.bucketLabel,
          combinedRevenueExTax: pt.combinedRevenueExTax.formatted,
          totalCashCollected: pt.totalCashCollected.formatted,
        }))}
        renderChart={() => (
          <LineChart data={trendChartData} margin={{ top: 8, right: 16, left: 4, bottom: 8 }}>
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
            <Line type="monotone" dataKey="combinedRevenueExTax" name="Combined Revenue (Ex-Tax)" stroke="#2563eb" strokeWidth={2} />
            <Line type="monotone" dataKey="totalCashCollected" name="Cash Collected (Net)" stroke="#059669" strokeWidth={2} />
          </LineChart>
        )}
      />

      {/* Invoice Payments by Method (`FM-11`) & Overdue Aging (`1-30`/`31-60`/`61-90`/`90+`) */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="rev-invoice-payment-methods">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold">Invoice Payments by Method (FM-11)</CardTitle>
            <CardDescription className="text-xs">Excludes reversed payments cleanly</CardDescription>
          </CardHeader>
          <CardContent>
            {report.invoicePaymentMethods.length === 0 ? (
              <p className="text-xs text-gray-500 py-4">No recorded invoice payments in period.</p>
            ) : (
              <ul className="divide-y divide-gray-100 dark:divide-gray-800 text-xs">
                {report.invoicePaymentMethods.map((m) => (
                  <li key={m.method} className="py-2 flex items-center justify-between">
                    <span className="font-medium">
                      {METHOD_LABELS[m.method] ?? m.method} ({m.paymentCount})
                    </span>
                    <span className="font-semibold tabular-nums">{m.amount.formatted}</span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <AccessibleChartWrapper
          testId="rev-overdue-aging-chart"
          title={`Overdue Receivables Aging (As of ${asOfDate})`}
          subtitle="Grouped into 1–30, 31–60, 61–90, and 90+ days overdue"
          chartHeight={220}
          isEmpty={agingChartData.every((a) => a.outstandingBalance === 0)}
          emptyMessage="No overdue receivables as of today."
          columns={[
            { key: "label", label: "Bucket", align: "left" },
            { key: "invoiceCount", label: "Invoices", align: "right" },
            { key: "outstandingBalance", label: "Overdue Balance", align: "right" },
          ]}
          rows={report.overdueAgingBuckets.map((b) => ({
            label: b.label,
            invoiceCount: b.invoiceCount,
            outstandingBalance: b.outstandingBalance.formatted,
          }))}
          renderChart={() => (
            <BarChart data={agingChartData} margin={{ top: 8, right: 16, left: 4, bottom: 8 }}>
              <CartesianGrid strokeDasharray="3 3" className="stroke-gray-200 dark:stroke-gray-800" />
              <XAxis dataKey="label" tick={{ fontSize: 11 }} />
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
              <Bar dataKey="outstandingBalance" name="Overdue Balance" fill="#dc2626" radius={[3, 3, 0, 0]} />
            </BarChart>
          )}
        />
      </div>

      {/* Paginated Receivables / Issued Invoices Table */}
      <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="rev-invoices-table">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-semibold">Qualifying Issued Invoices & Receivables</CardTitle>
          <CardDescription className="text-xs">
            Showing {report.rows.length} of {report.totalCount} qualifying invoices
          </CardDescription>
        </CardHeader>
        <CardContent className="overflow-x-auto space-y-3">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-gray-200 dark:border-gray-800 text-gray-500">
                <th className="py-2 text-left">
                  <button type="button" onClick={() => onSortChange("invoice_number")} className="inline-flex items-center gap-1 font-semibold">
                    Invoice # <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                <th className="py-2 text-left">Customer</th>
                <th className="py-2 text-left">
                  <button type="button" onClick={() => onSortChange("issue_date")} className="inline-flex items-center gap-1 font-semibold">
                    Issue Date <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                <th className="py-2 text-left">
                  <button type="button" onClick={() => onSortChange("due_date")} className="inline-flex items-center gap-1 font-semibold">
                    Due Date {sortBy === "due_date" ? `(${sortDir})` : ""} <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                <th className="py-2 text-right">Ex-Tax</th>
                <th className="py-2 text-right">
                  <button type="button" onClick={() => onSortChange("total_amount")} className="inline-flex items-center gap-1 font-semibold">
                    Total <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                <th className="py-2 text-right">Paid</th>
                <th className="py-2 text-right">
                  <button type="button" onClick={() => onSortChange("outstanding_balance")} className="inline-flex items-center gap-1 font-semibold">
                    Balance <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {report.rows.map((r) => (
                <tr key={r.id}>
                  <td className="py-2 font-mono font-medium">
                    <Link href={`/${slug}/invoices/${r.id}`} className="text-blue-600 dark:text-blue-400 hover:underline">
                      {r.invoiceNumber}
                    </Link>
                  </td>
                  <td className="py-2">{r.customerName}</td>
                  <td className="py-2">{r.issueDate}</td>
                  <td className="py-2">
                    {r.dueDate}{" "}
                    {r.isOverdue && (
                      <span className="text-rose-600 font-semibold">({r.daysOverdue}d overdue)</span>
                    )}
                  </td>
                  <td className="py-2 text-right tabular-nums">{r.exTaxTotal.formatted}</td>
                  <td className="py-2 text-right tabular-nums">{r.totalAmount.formatted}</td>
                  <td className="py-2 text-right tabular-nums">{r.paidAmount.formatted}</td>
                  <td className="py-2 text-right font-semibold tabular-nums">{r.outstandingBalance.formatted}</td>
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
