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
import {
  AlertTriangle,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  Layers,
  Package,
  Warehouse,
} from "lucide-react";
import { AccessibleChartWrapper } from "@/components/reports/accessible-chart-wrapper";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { formatAnalyticsQuantity } from "@/lib/analytics/formatters";
import type { InventoryAnalyticsReport } from "@/types/analytics";

export interface InventoryReportTabProps {
  slug: string;
  report: InventoryAnalyticsReport | null;
  isLoading: boolean;
  errorMessage: string | null;
  onRetry: () => void;
  includeArchived: boolean;
  onIncludeArchivedChange: (next: boolean) => void;
  stockStatusFilter?: string;
  onStockStatusChange: (status: string) => void;
  sortBy: string;
  sortDir: "asc" | "desc";
  onSortChange: (col: "quantity" | "name" | "line_valuation" | "stock_status") => void;
  onPageChange: (nextPage: number) => void;
}

const MOVEMENT_TYPE_LABELS: Record<string, string> = {
  initial: "Opening Stock",
  restock: "Restock",
  adjustment: "Adjustment",
  damage: "Damage",
  loss: "Loss",
  internal_use: "Internal Use",
  sale: "POS Sale",
  return: "POS Return",
};

/**
 * T038 (US5): Inventory & Stock Movement Analytics report tab (`FM-17`, `FM-18`).
 * Valuation strictly gated on `inventory:read + inventory:read_valuation + products:read_cost`;
 * movement history gated on `inventory:history`.
 */
export function InventoryReportTab({
  slug,
  report,
  isLoading,
  errorMessage,
  onRetry,
  includeArchived,
  onIncludeArchivedChange,
  stockStatusFilter = "",
  onStockStatusChange,
  sortBy,
  sortDir,
  onSortChange,
  onPageChange,
}: InventoryReportTabProps) {
  const movementChartData = useMemo(
    () =>
      (report?.movementSummary?.trendSeries ?? []).map((pt) => ({
        bucketLabel: pt.bucketLabel,
        stockInUnits: Number.parseFloat(pt.stockInUnits),
        stockOutUnits: Number.parseFloat(pt.stockOutUnits),
      })),
    [report]
  );

  if (!report && isLoading) {
    return (
      <div className="p-8 text-center text-sm text-gray-500" data-testid="inventory-report-loading">
        Loading Inventory analytics...
      </div>
    );
  }

  if (!report) {
    return (
      <div className="p-6 rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-sm text-rose-800 dark:text-rose-200 flex items-center justify-between">
        <span>{errorMessage ?? "Unable to load Inventory report."}</span>
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  }

  const { snapshot, movementSummary, timezone } = report;
  const totalPages = Math.max(1, Math.ceil(report.totalCount / report.pageSize));
  const hasValuation = snapshot.valuation !== null;

  return (
    <div className="space-y-6" data-testid="inventory-report-tab">
      {/* FM-17 Point-in-Time Snapshot */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="inv-kpi-counts">
          <CardHeader className="pb-1">
            <CardDescription className="text-xs flex items-center gap-1.5">
              <Package className="h-3.5 w-3.5 text-blue-600" />
              <span>Stock Health (As of {snapshot.asOfDate})</span>
            </CardDescription>
            <CardTitle className="text-xl font-bold">
              {snapshot.totalTrackedProducts} Tracked ({formatAnalyticsQuantity(snapshot.totalOnHandUnits)} units)
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-gray-600 dark:text-gray-400 flex gap-3">
            <span className="text-emerald-700 dark:text-emerald-400">In Stock: {snapshot.inStockCount}</span>
            <span className="text-amber-700 dark:text-amber-400">Low: {snapshot.lowStockCount}</span>
            <span className="text-rose-700 dark:text-rose-400">Out: {snapshot.outOfStockCount}</span>
          </CardContent>
        </Card>

        {snapshot.valuation !== null && (
          <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="inv-kpi-valuation">
            <CardHeader className="pb-1">
              <CardDescription className="text-xs flex items-center gap-1.5">
                <Warehouse className="h-3.5 w-3.5 text-emerald-600" />
                <span>Asset Valuation (FM-17)</span>
              </CardDescription>
              <CardTitle className="text-xl font-bold">{snapshot.valuation.totalValuation.formatted}</CardTitle>
            </CardHeader>
            <CardContent className="text-xs text-gray-600 dark:text-gray-400">
              Valued SKUs: <strong>{snapshot.valuation.valuedProductsCount}</strong> • Unvalued SKUs:{" "}
              <strong data-testid="inv-unvalued-count">{snapshot.valuation.unvaluedProductsCount}</strong>
            </CardContent>
          </Card>
        )}

        {movementSummary !== null && (
          <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="inv-kpi-movements">
            <CardHeader className="pb-1">
              <CardDescription className="text-xs flex items-center gap-1.5">
                <Layers className="h-3.5 w-3.5 text-indigo-600" />
                <span>Period Stock Movements (FM-18)</span>
              </CardDescription>
              <CardTitle className="text-xl font-bold">{movementSummary.movementCount} Movements</CardTitle>
            </CardHeader>
            <CardContent className="text-xs text-gray-600 dark:text-gray-400">
              In: <strong className="text-emerald-700 dark:text-emerald-400">+{formatAnalyticsQuantity(movementSummary.stockInUnits)}</strong> • Out:{" "}
              <strong className="text-rose-700 dark:text-rose-400">-{formatAnalyticsQuantity(movementSummary.stockOutUnits)}</strong>
            </CardContent>
          </Card>
        )}
      </div>

      {/* Stock Movement Trend & 8-Type Breakdown (`inventory:history`) */}
      {movementSummary !== null && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2">
            <AccessibleChartWrapper
              testId="inv-movement-trend-chart"
              title="Stock-In vs. Stock-Out Movement Trend"
              subtitle={`Unit quantities in ${timezone}`}
              badge={report.granularity.toUpperCase()}
              isLoading={isLoading}
              errorMessage={errorMessage}
              onRetry={onRetry}
              isEmpty={movementChartData.length === 0}
              columns={[
                { key: "bucketLabel", label: "Period", align: "left" },
                { key: "movementCount", label: "Count", align: "right" },
                { key: "stockInUnits", label: "Stock In", align: "right" },
                { key: "stockOutUnits", label: "Stock Out", align: "right" },
              ]}
              rows={movementSummary.trendSeries.map((pt) => ({
                bucketLabel: pt.bucketLabel,
                movementCount: pt.movementCount,
                stockInUnits: formatAnalyticsQuantity(pt.stockInUnits),
                stockOutUnits: formatAnalyticsQuantity(pt.stockOutUnits),
              }))}
              renderChart={() => (
                <BarChart data={movementChartData} margin={{ top: 8, right: 16, left: 4, bottom: 8 }}>
                  <CartesianGrid strokeDasharray="3 3" className="stroke-gray-200 dark:stroke-gray-800" />
                  <XAxis dataKey="bucketLabel" tick={{ fontSize: 11 }} />
                  <YAxis tick={{ fontSize: 11 }} />
                  <Tooltip />
                  <Legend />
                  <Bar dataKey="stockInUnits" name="Stock In (Units)" fill="#059669" />
                  <Bar dataKey="stockOutUnits" name="Stock Out (Units)" fill="#dc2626" />
                </BarChart>
              )}
            />
          </div>

          <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="inv-movement-by-type">
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-semibold">8-Type Movement Breakdown</CardTitle>
            </CardHeader>
            <CardContent>
              {movementSummary.byType.length === 0 ? (
                <p className="text-xs text-gray-500 py-4">No movements recorded in period.</p>
              ) : (
                <ul className="divide-y divide-gray-100 dark:divide-gray-800 text-xs">
                  {movementSummary.byType.map((m) => (
                    <li key={m.movementType} className="py-2 flex items-center justify-between gap-2">
                      <span className="font-medium">
                        {MOVEMENT_TYPE_LABELS[m.movementType] ?? m.movementType} ({m.movementCount})
                      </span>
                      <span className="tabular-nums text-right">
                        +{formatAnalyticsQuantity(m.stockInUnits)} / -{formatAnalyticsQuantity(m.stockOutUnits)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {/* Low/Out Priority List */}
      <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="inv-priority-alerts">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-semibold flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-600" aria-hidden="true" />
            <span>Priority Low & Out-of-Stock Products</span>
          </CardTitle>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          {report.lowStockPriorityRows.length === 0 ? (
            <p className="text-xs text-gray-500 py-3">No low-stock or out-of-stock alerts.</p>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-gray-200 dark:border-gray-800 text-gray-500">
                  <th className="py-2 text-left">Product / SKU</th>
                  <th className="py-2 text-right">On Hand</th>
                  <th className="py-2 text-right">Reorder Point</th>
                  <th className="py-2 text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                {report.lowStockPriorityRows.map((p) => (
                  <tr key={p.productId}>
                    <td className="py-2">
                      <Link href={`/${slug}/products/${p.productId}`} className="font-medium text-blue-600 dark:text-blue-400 hover:underline">
                        {p.name}
                      </Link>{" "}
                      <span className="font-mono text-gray-500">({p.sku})</span>
                    </td>
                    <td className="py-2 text-right tabular-nums">
                      {formatAnalyticsQuantity(p.quantity)} {p.unitOfMeasure}
                    </td>
                    <td className="py-2 text-right tabular-nums">
                      {p.reorderPoint ? formatAnalyticsQuantity(p.reorderPoint) : "—"}
                    </td>
                    <td className="py-2 text-right font-semibold">
                      {p.stockStatus === "out_of_stock" ? "Out of Stock" : "Low Stock"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>

      {/* Paginated Product Stock & Valuation Table */}
      <Card className="border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900" data-testid="inv-valuation-table">
        <CardHeader className="pb-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <CardTitle className="text-sm font-semibold">
              {hasValuation ? "Inventory Quantities & Cost Valuation" : "Inventory Stock Quantities"}
            </CardTitle>
            <CardDescription className="text-xs">
              Showing {report.valuationRows.length} of {report.totalCount} products
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={includeArchived}
                onChange={(e) => onIncludeArchivedChange(e.target.checked)}
              />
              <span>Include archived</span>
            </label>
            <select
              aria-label="Filter inventory stock status"
              value={stockStatusFilter}
              onChange={(e) => onStockStatusChange(e.target.value)}
              className="h-8 rounded border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-950 px-2"
            >
              <option value="">All Stock Statuses</option>
              <option value="in_stock">In Stock</option>
              <option value="low_stock">Low Stock</option>
              <option value="out_of_stock">Out of Stock</option>
            </select>
          </div>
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
                <th className="py-2 text-left">Category</th>
                <th className="py-2 text-left">
                  <button type="button" onClick={() => onSortChange("stock_status")} className="inline-flex items-center gap-1 font-semibold">
                    Status <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                <th className="py-2 text-right">
                  <button type="button" onClick={() => onSortChange("quantity")} className="inline-flex items-center gap-1 font-semibold">
                    On Hand {sortBy === "quantity" ? `(${sortDir})` : ""} <ArrowUpDown className="h-3 w-3" />
                  </button>
                </th>
                {hasValuation && <th className="py-2 text-right">Unit Cost</th>}
                {hasValuation && (
                  <th className="py-2 text-right">
                    <button type="button" onClick={() => onSortChange("line_valuation")} className="inline-flex items-center gap-1 font-semibold">
                      Valuation <ArrowUpDown className="h-3 w-3" />
                    </button>
                  </th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {report.valuationRows.map((row) => (
                <tr key={row.productId}>
                  <td className="py-2">
                    <div className="font-medium flex items-center gap-1.5">
                      <span>{row.name}</span>
                      {row.productStatus === "archived" && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                          Archived
                        </span>
                      )}
                    </div>
                    <div className="text-gray-500 font-mono">{row.sku}</div>
                  </td>
                  <td className="py-2">{row.categoryName}</td>
                  <td className="py-2 capitalize">{row.stockStatus.replace("_", " ")}</td>
                  <td className="py-2 text-right tabular-nums">
                    {formatAnalyticsQuantity(row.quantity)} {row.unitOfMeasure}
                  </td>
                  {hasValuation && (
                    <td className="py-2 text-right tabular-nums">{row.costPrice?.formatted ?? "Unvalued"}</td>
                  )}
                  {hasValuation && (
                    <td className="py-2 text-right font-semibold tabular-nums">
                      {row.lineValuation?.formatted ?? "Unvalued"}
                    </td>
                  )}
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
