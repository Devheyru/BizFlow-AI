"use client";

import React from "react";
import Link from "next/link";
import {
  AlertCircle,
  ArrowRight,
  BarChart3,
  FileWarning,
  PackageMinus,
  ShoppingCart,
  Store,
} from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { BusinessOverviewSummary } from "@/types/analytics";

export interface DashboardOperationalPanelsProps {
  slug: string;
  summary: BusinessOverviewSummary;
  canCreateSale?: boolean;
  canViewReports?: boolean;
}

/**
 * T020 (US1): Read-only Store Identity & Operational Panels:
 * - Store info & POS/Reports navigation shortcuts
 * - Low/Out-of-Stock alert links (`inventory:read`, zero costs/valuation)
 * - Overdue Invoices individual alert rows (`invoices:read`, zero org-wide aggregate totals)
 * - Recent POS Sales (`sales:read`, per-sale `totalAmount` only, zero unit costs/profit/store totals)
 */
export function DashboardOperationalPanels({
  slug,
  summary,
  canCreateSale = false,
  canViewReports = false,
}: DashboardOperationalPanelsProps) {
  const { metadata, inventorySnapshot, overdueInvoicesAlerts, recentSales } = summary;

  return (
    <div className="space-y-6" data-testid="dashboard-operational-panels">
      {/* Store Identity & Quick Operational Shortcuts */}
      <Card className="border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm">
        <CardContent className="py-4 px-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="p-2 rounded-lg bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300">
              <Store className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-gray-900 dark:text-gray-100">{metadata.organizationName}</span>
                <span className="text-xs px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 capitalize">
                  {metadata.role}
                </span>
              </div>
              <p className="text-xs text-gray-600 dark:text-gray-400 mt-0.5">
                <span>{metadata.businessType}</span> • <span>{metadata.country}</span> • Currency:{" "}
                <span className="font-mono font-medium">{metadata.currency}</span> • Timezone:{" "}
                <span className="font-mono">{metadata.timezone}</span>
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canCreateSale && (
              <Link
                href={`/${slug}/pos`}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium bg-blue-600 text-white hover:bg-blue-700 transition-colors"
              >
                <ShoppingCart className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Open POS Checkout</span>
              </Link>
            )}
            {canViewReports && (
              <Link
                href={`/${slug}/reports`}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium border border-gray-300 dark:border-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
              >
                <BarChart3 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Detailed Reports</span>
              </Link>
            )}
          </div>
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Low & Out-of-Stock Alerts (`inventory:read`, cost-free) */}
        {inventorySnapshot && (
          <Card className="border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm" data-testid="panel-low-stock-alerts">
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between gap-2">
                <CardTitle className="text-sm font-semibold flex items-center gap-2">
                  <PackageMinus className="h-4 w-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                  <span>Low & Out-of-Stock Alerts</span>
                </CardTitle>
                <Link
                  href={`/${slug}/inventory`}
                  className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline inline-flex items-center gap-1"
                >
                  <span>Inventory</span>
                  <ArrowRight className="h-3 w-3" aria-hidden="true" />
                </Link>
              </div>
              <CardDescription className="text-xs">
                As of Today ({inventorySnapshot.asOfDate})
              </CardDescription>
            </CardHeader>
            <CardContent>
              {inventorySnapshot.lowStockAlerts.length === 0 ? (
                <p className="text-xs text-gray-500 dark:text-gray-400 py-4 text-center">
                  All tracked products are above reorder thresholds.
                </p>
              ) : (
                <ul className="divide-y divide-gray-100 dark:divide-gray-800 text-xs">
                  {inventorySnapshot.lowStockAlerts.map((item) => (
                    <li key={item.productId} className="py-2 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <Link
                          href={`/${slug}/products/${item.productId}`}
                          className="font-medium text-gray-900 dark:text-gray-100 hover:underline block truncate"
                        >
                          {item.name}
                        </Link>
                        <span className="text-gray-500 dark:text-gray-400 font-mono">
                          {item.sku} • Reorder: {item.reorderPoint ?? "—"}
                        </span>
                      </div>
                      <span
                        className={`shrink-0 px-2 py-0.5 rounded font-medium ${
                          item.stockStatus === "out_of_stock"
                            ? "bg-rose-50 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300"
                            : "bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300"
                        }`}
                      >
                        {item.quantity} {item.unitOfMeasure}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        )}

        {/* Individual Overdue Invoices (`invoices:read` only, zero org-wide aggregate totals) */}
        {overdueInvoicesAlerts !== null && (
          <Card className="border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm" data-testid="panel-overdue-invoices">
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between gap-2">
                <CardTitle className="text-sm font-semibold flex items-center gap-2">
                  <FileWarning className="h-4 w-4 text-rose-600 dark:text-rose-400" aria-hidden="true" />
                  <span>Overdue Invoices Alert</span>
                </CardTitle>
                <Link
                  href={`/${slug}/invoices`}
                  className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline inline-flex items-center gap-1"
                >
                  <span>Invoices</span>
                  <ArrowRight className="h-3 w-3" aria-hidden="true" />
                </Link>
              </div>
              <CardDescription className="text-xs">
                Individual overdue invoices (top 10 by days overdue)
              </CardDescription>
            </CardHeader>
            <CardContent>
              {overdueInvoicesAlerts.length === 0 ? (
                <p className="text-xs text-gray-500 dark:text-gray-400 py-4 text-center">
                  No overdue invoices as of {metadata.asOfDate}.
                </p>
              ) : (
                <ul className="divide-y divide-gray-100 dark:divide-gray-800 text-xs">
                  {overdueInvoicesAlerts.map((inv) => (
                    <li key={inv.id} className="py-2 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <Link
                          href={`/${slug}/invoices/${inv.id}`}
                          className="font-medium text-gray-900 dark:text-gray-100 hover:underline block truncate"
                        >
                          {inv.invoiceNumber} — {inv.customerName}
                        </Link>
                        <span className="text-gray-500 dark:text-gray-400">
                          Due {inv.dueDate} ({inv.daysOverdue}d overdue) • Total {inv.totalAmount.formatted}
                        </span>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="font-semibold text-rose-700 dark:text-rose-400">
                          {inv.outstandingBalance.formatted}
                        </div>
                        <div className="text-[11px] text-gray-500 dark:text-gray-400">
                          Paid {inv.paidAmount.formatted}
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        )}

        {/* Recent POS Sales (`sales:read` only, per-sale totalAmount only) */}
        {recentSales !== null && (
          <Card className="border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-sm" data-testid="panel-recent-sales">
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between gap-2">
                <CardTitle className="text-sm font-semibold flex items-center gap-2">
                  <AlertCircle className="h-4 w-4 text-blue-600 dark:text-blue-400" aria-hidden="true" />
                  <span>Recent POS Sales</span>
                </CardTitle>
                <Link
                  href={`/${slug}/sales`}
                  className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline inline-flex items-center gap-1"
                >
                  <span>Sales</span>
                  <ArrowRight className="h-3 w-3" aria-hidden="true" />
                </Link>
              </div>
              <CardDescription className="text-xs">
                Latest POS receipts (individual transaction totals)
              </CardDescription>
            </CardHeader>
            <CardContent>
              {recentSales.length === 0 ? (
                <p className="text-xs text-gray-500 dark:text-gray-400 py-4 text-center">
                  No recent POS sales recorded.
                </p>
              ) : (
                <ul className="divide-y divide-gray-100 dark:divide-gray-800 text-xs">
                  {recentSales.map((sale) => (
                    <li key={sale.id} className="py-2 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <Link
                          href={`/${slug}/sales/${sale.id}`}
                          className="font-medium text-gray-900 dark:text-gray-100 hover:underline block truncate"
                        >
                          {sale.saleNumber} — {sale.customerName}
                        </Link>
                        <span className="text-gray-500 dark:text-gray-400 capitalize">
                          {sale.status.replace("_", " ")}
                        </span>
                      </div>
                      <span className="font-semibold text-gray-900 dark:text-gray-100 shrink-0">
                        {sale.totalAmount.formatted}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
