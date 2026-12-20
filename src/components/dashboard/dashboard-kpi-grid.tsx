"use client";

import React from "react";
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Banknote,
  CalendarClock,
  CreditCard,
  Minus,
  Package,
  Receipt,
  RefreshCcw,
  ShoppingBag,
  TrendingUp,
  Users,
  Wallet,
} from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { formatPctChangeBadge, formatSafePctDisplay } from "@/lib/analytics/formatters";
import type { BusinessOverviewSummary, PeriodComparisonMetric } from "@/types/analytics";

export interface DashboardKpiGridProps {
  summary: BusinessOverviewSummary;
}

function ComparisonDeltaBadge({ pctChange, deltaFormatted }: { pctChange: number | null; deltaFormatted: string }) {
  const badgeText = formatPctChangeBadge(pctChange);
  const isUp = pctChange !== null && pctChange > 0;
  const isDown = pctChange !== null && pctChange < 0;

  return (
    <div className="flex items-center gap-2 text-xs">
      <span
        className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded font-medium ${
          isUp
            ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300"
            : isDown
              ? "bg-rose-50 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300"
              : "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300"
        }`}
      >
        {isUp ? (
          <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
        ) : isDown ? (
          <ArrowDownRight className="h-3 w-3" aria-hidden="true" />
        ) : (
          <Minus className="h-3 w-3" aria-hidden="true" />
        )}
        <span>{badgeText}</span>
      </span>
      <span className="text-gray-500 dark:text-gray-400">vs prior ({deltaFormatted})</span>
    </div>
  );
}

function PeriodMetricCard({
  title,
  metric,
  icon: Icon,
  badge,
  sublines,
  testId,
}: {
  title: string;
  metric: PeriodComparisonMetric;
  icon: React.ComponentType<{ className?: string }>;
  badge?: string;
  sublines?: Array<{ label: string; value: string }>;
  testId: string;
}) {
  return (
    <Card className="border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm" data-testid={testId}>
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between gap-2">
          <CardTitle className="text-sm font-medium text-gray-600 dark:text-gray-400">{title}</CardTitle>
          <Icon className="h-4 w-4 text-blue-600 dark:text-blue-400 shrink-0" aria-hidden="true" />
        </div>
        {badge && (
          <span className="inline-block w-fit px-2 py-0.5 text-[11px] font-medium rounded bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300">
            {badge}
          </span>
        )}
      </CardHeader>
      <CardContent className="space-y-2">
        <div className="text-2xl font-bold tracking-tight text-gray-900 dark:text-gray-100">
          {metric.current.formatted}
        </div>
        <ComparisonDeltaBadge pctChange={metric.pctChange} deltaFormatted={metric.delta.formatted} />
        {sublines && sublines.length > 0 && (
          <div className="pt-2 border-t border-gray-100 dark:border-gray-800 space-y-1 text-xs">
            {sublines.map((line) => (
              <div key={line.label} className="flex justify-between text-gray-600 dark:text-gray-400">
                <span>{line.label}</span>
                <span className="font-medium text-gray-900 dark:text-gray-200">{line.value}</span>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * T018 (US1): Role-scoped Period KPIs & `As of Today` point-in-time balance cards.
 * Only renders non-null server-authorized sections (never uses CSS hiding for access control).
 */
export function DashboardKpiGrid({ summary }: DashboardKpiGridProps) {
  const {
    metadata,
    financialSummary,
    salesSummary,
    profitabilitySummary,
    inventorySnapshot,
    customersSnapshot,
    pendingRefundsSnapshot,
  } = summary;

  const hasAnyPeriodKpi = Boolean(financialSummary || salesSummary || profitabilitySummary);
  const hasAnyPointInTime = Boolean(
    financialSummary?.receivablesSnapshot ||
      inventorySnapshot ||
      customersSnapshot ||
      pendingRefundsSnapshot
  );

  const showUncostedNotice =
    profitabilitySummary !== null &&
    (profitabilitySummary.uncostedSalesCount > 0 ||
      profitabilitySummary.uncostedReturnsCount > 0 ||
      profitabilitySummary.uncostedRevenue.amount > 0);

  return (
    <div className="space-y-6" data-testid="dashboard-kpi-grid">
      {hasAnyPeriodKpi && (
        <section aria-labelledby="period-kpis-heading" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="period-kpis-heading" className="text-base font-semibold text-gray-900 dark:text-gray-100">
              Period Performance ({metadata.fromDate} – {metadata.toDate})
            </h2>
            <span className="text-xs text-gray-500 dark:text-gray-400">
              Prior comparison: {metadata.prevFromDate} – {metadata.prevToDate} ({metadata.timezone})
            </span>
          </div>

          {showUncostedNotice && profitabilitySummary && (
            <div
              role="status"
              data-testid="dashboard-uncosted-warning"
              className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-4 py-3 text-xs sm:text-sm text-amber-900 dark:text-amber-200 flex items-start gap-2.5"
            >
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              <div>
                <span className="font-semibold">Partial Cost Coverage: </span>
                <span>
                  {profitabilitySummary.uncostedSalesCount} uncosted sale(s) and{" "}
                  {profitabilitySummary.uncostedReturnsCount} uncosted return(s) totaling{" "}
                  <strong>{profitabilitySummary.uncostedRevenue.formatted}</strong> (ex-tax revenue) lack{" "}
                  <code className="font-mono text-xs">unit_cost</code> and are excluded from POS Gross Profit
                  (never treated as zero cost).
                </span>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            {financialSummary && (
              <>
                <PeriodMetricCard
                  testId="kpi-combined-revenue"
                  title="Combined Revenue (Ex-Tax)"
                  badge="Accrual • Excludes Tax"
                  icon={TrendingUp}
                  metric={financialSummary.combinedRevenueExTax}
                  sublines={[
                    { label: "POS Net Revenue (ex-tax)", value: financialSummary.posNetRevenueExTax.current.formatted },
                    { label: "Invoiced Revenue (ex-tax)", value: financialSummary.invoicedRevenueExTax.current.formatted },
                  ]}
                />
                <PeriodMetricCard
                  testId="kpi-total-cash-collected"
                  title="Total Cash Collected (Net)"
                  badge="Cash Basis • Excl. Unpaid Invoices"
                  icon={Banknote}
                  metric={financialSummary.totalCashCollected}
                  sublines={[
                    { label: "POS Net Collections", value: financialSummary.posNetCollections.current.formatted },
                    { label: "Invoice Payments Collected", value: financialSummary.invoicePaymentsCollected.current.formatted },
                  ]}
                />
                <PeriodMetricCard
                  testId="kpi-active-expenses"
                  title="Active Operating Expenses"
                  badge="Tracked Separately"
                  icon={Receipt}
                  metric={financialSummary.activeExpenses.total}
                  sublines={[
                    { label: "Paid", value: financialSummary.activeExpenses.paid.formatted },
                    { label: "Unpaid", value: financialSummary.activeExpenses.unpaid.formatted },
                  ]}
                />
              </>
            )}

            {salesSummary && (
              <PeriodMetricCard
                testId="kpi-pos-net-sales"
                title="POS Net Sales (Tax-Incl.)"
                badge="Store POS"
                icon={ShoppingBag}
                metric={salesSummary.posNetSales}
                sublines={[
                  { label: "POS Gross Sales", value: salesSummary.posGrossSales.current.formatted },
                  { label: "Returns", value: salesSummary.posReturns.current.formatted },
                  {
                    label: `Transactions (${salesSummary.transactionCount.current})`,
                    value: `Avg ${salesSummary.averageTransactionValue.current.formatted}`,
                  },
                ]}
              />
            )}

            {profitabilitySummary && (
              <PeriodMetricCard
                testId="kpi-pos-gross-profit"
                title="POS Gross Profit (Costed)"
                badge={`Margin ${formatSafePctDisplay(profitabilitySummary.posGrossMarginPct)} • Not Net Profit`}
                icon={Wallet}
                metric={profitabilitySummary.posGrossProfit}
                sublines={[
                  { label: "Costed POS Revenue (ex-tax)", value: profitabilitySummary.costedPosNetRevenueExTax.current.formatted },
                  { label: "Costed POS COGS", value: profitabilitySummary.posCogs.current.formatted },
                ]}
              />
            )}
          </div>
        </section>
      )}

      {hasAnyPointInTime && (
        <section aria-labelledby="as-of-today-heading" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="as-of-today-heading" className="text-base font-semibold text-gray-900 dark:text-gray-100">
              Current Balances & Operational Health
            </h2>
            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 border border-blue-200 dark:border-blue-800">
              <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
              <span>As of Today ({metadata.asOfDate})</span>
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            {financialSummary?.receivablesSnapshot && (
              <Card className="border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm" data-testid="kpi-receivables-snapshot">
                <CardHeader className="pb-2">
                  <div className="flex items-center justify-between gap-2">
                    <CardTitle className="text-sm font-medium text-gray-600 dark:text-gray-400">
                      Open & Overdue Receivables
                    </CardTitle>
                    <CreditCard className="h-4 w-4 text-blue-600 dark:text-blue-400" aria-hidden="true" />
                  </div>
                  <CardDescription className="text-[11px]">As of Today ({financialSummary.receivablesSnapshot.asOfDate})</CardDescription>
                </CardHeader>
                <CardContent className="space-y-2">
                  <div className="text-2xl font-bold text-gray-900 dark:text-gray-100">
                    {financialSummary.receivablesSnapshot.openBalanceTotal.formatted}
                  </div>
                  <div className="text-xs text-gray-600 dark:text-gray-400 space-y-1 pt-1 border-t border-gray-100 dark:border-gray-800">
                    <div className="flex justify-between">
                      <span>Open Invoices</span>
                      <span className="font-medium text-gray-900 dark:text-gray-200">
                        {financialSummary.receivablesSnapshot.openInvoiceCount}
                      </span>
                    </div>
                    <div className="flex justify-between text-rose-700 dark:text-rose-400">
                      <span>Overdue ({financialSummary.receivablesSnapshot.overdueInvoiceCount})</span>
                      <span className="font-semibold">
                        {financialSummary.receivablesSnapshot.overdueBalanceTotal.formatted}
                      </span>
                    </div>
                  </div>
                </CardContent>
              </Card>
            )}

            {inventorySnapshot && (
              <Card className="border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm" data-testid="kpi-inventory-health">
                <CardHeader className="pb-2">
                  <div className="flex items-center justify-between gap-2">
                    <CardTitle className="text-sm font-medium text-gray-600 dark:text-gray-400">
                      Inventory Health
                    </CardTitle>
                    <Package className="h-4 w-4 text-blue-600 dark:text-blue-400" aria-hidden="true" />
                  </div>
                  <CardDescription className="text-[11px]">As of Today ({inventorySnapshot.asOfDate})</CardDescription>
                </CardHeader>
                <CardContent className="space-y-2">
                  <div className="text-2xl font-bold text-gray-900 dark:text-gray-100">
                    {inventorySnapshot.totalTrackedProducts} Tracked
                  </div>
                  <div className="text-xs text-gray-600 dark:text-gray-400 space-y-1 pt-1 border-t border-gray-100 dark:border-gray-800">
                    <div className="flex justify-between">
                      <span>In Stock</span>
                      <span className="font-medium text-emerald-700 dark:text-emerald-400">
                        {inventorySnapshot.inStockCount}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>Low Stock / Out</span>
                      <span className="font-semibold text-amber-700 dark:text-amber-400">
                        {inventorySnapshot.lowStockCount} / {inventorySnapshot.outOfStockCount}
                      </span>
                    </div>
                    {inventorySnapshot.valuation && (
                      <div className="flex justify-between pt-1 border-t border-gray-100 dark:border-gray-800" data-testid="kpi-inventory-valuation">
                        <span>Asset Valuation ({inventorySnapshot.valuation.valuedProductsCount} valued, {inventorySnapshot.valuation.unvaluedProductsCount} unvalued)</span>
                        <span className="font-semibold text-gray-900 dark:text-gray-100">
                          {inventorySnapshot.valuation.totalValuation.formatted}
                        </span>
                      </div>
                    )}
                  </div>
                </CardContent>
              </Card>
            )}

            {customersSnapshot && (
              <Card className="border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm" data-testid="kpi-customers-snapshot">
                <CardHeader className="pb-2">
                  <div className="flex items-center justify-between gap-2">
                    <CardTitle className="text-sm font-medium text-gray-600 dark:text-gray-400">
                      Active Customers
                    </CardTitle>
                    <Users className="h-4 w-4 text-blue-600 dark:text-blue-400" aria-hidden="true" />
                  </div>
                  <CardDescription className="text-[11px]">As of Today ({customersSnapshot.asOfDate})</CardDescription>
                </CardHeader>
                <CardContent className="space-y-2">
                  <div className="text-2xl font-bold text-gray-900 dark:text-gray-100">
                    {customersSnapshot.totalActiveCustomers}
                  </div>
                  <div className="text-xs text-gray-600 dark:text-gray-400 pt-1 border-t border-gray-100 dark:border-gray-800 flex justify-between">
                    <span>New in Period</span>
                    <span className="font-medium text-gray-900 dark:text-gray-200">
                      {customersSnapshot.newCustomersInPeriod}
                    </span>
                  </div>
                </CardContent>
              </Card>
            )}

            {pendingRefundsSnapshot && (
              <Card className="border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm" data-testid="kpi-pending-refunds">
                <CardHeader className="pb-2">
                  <div className="flex items-center justify-between gap-2">
                    <CardTitle className="text-sm font-medium text-gray-600 dark:text-gray-400">
                      Pending POS Refund Obligations
                    </CardTitle>
                    <RefreshCcw className="h-4 w-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                  </div>
                  <CardDescription className="text-[11px]">As of Today ({pendingRefundsSnapshot.asOfDate})</CardDescription>
                </CardHeader>
                <CardContent className="space-y-2">
                  <div className="text-2xl font-bold text-gray-900 dark:text-gray-100">
                    {pendingRefundsSnapshot.pendingRefundAmount.formatted}
                  </div>
                  <div className="text-xs text-gray-600 dark:text-gray-400 pt-1 border-t border-gray-100 dark:border-gray-800 flex justify-between">
                    <span>Open Refund Records</span>
                    <span className="font-semibold text-amber-700 dark:text-amber-400">
                      {pendingRefundsSnapshot.pendingRefundCount}
                    </span>
                  </div>
                </CardContent>
              </Card>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
