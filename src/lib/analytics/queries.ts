import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { assertResolvedTenantContext } from "@/lib/auth/context";
import { hasPermission } from "@/lib/auth/permissions";
import {
  getAuthoritativeCurrencyExponent,
  validateAuthoritativeCurrency,
} from "@/lib/invoices/financial-calc";
import {
  scaledBigIntToDecimalString,
  validateAndScaleBigInt,
} from "@/lib/invoices/print-formatters";
import { extractTrustedOrganizationFromTenantContext } from "@/lib/validations/invoices";
import { mapAnalyticsError } from "@/lib/analytics/error-codes";
import {
  buildCountComparison,
  buildMoneyComparisonMetric,
  parseExactMoneyValue,
  parseOptionalPercentage,
  projectDecimalForCharting,
} from "@/lib/analytics/formatters";
import type {
  AnalyticsGranularity,
  AnalyticsPeriodPreset,
  AnalyticsReportKey,
  BusinessOverviewSummary,
  CustomerAnalyticsReport,
  DashboardCustomersSnapshot,
  DashboardInventorySnapshot,
  DashboardMetadata,
  DashboardPendingRefundsSnapshot,
  DashboardProfitabilitySummary,
  DashboardSalesSummary,
  DashboardTrendPoint,
  ExactMoneyValue,
  ExpenseAnalyticsReport,
  ExportColumnDefinition,
  ExportReportDataset,
  InventoryAnalyticsReport,
  OverdueAgingBucketItem,
  OverdueInvoiceAlertItem,
  PaymentMethodKind,
  PeriodComparisonMetric,
  PosProfitabilityReport,
  RecentSaleItem,
  RevenueReceivablesReport,
  SalesAnalyticsReport,
} from "@/types/analytics";
import type { AppRole, TenantContext } from "@/types/auth";
import type { Database, Json } from "@/types/database";

export class AnalyticsQueryError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number = 500
  ) {
    super(message);
    this.name = "AnalyticsQueryError";
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecordArray(value: unknown, label: string): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) {
    throw new AnalyticsQueryError(
      "INVALID_ANALYTICS_PAYLOAD",
      `Expected array for ${label}.`,
      500
    );
  }
  return value.map((item, idx) => {
    if (!isPlainRecord(item)) {
      throw new AnalyticsQueryError(
        "INVALID_ANALYTICS_PAYLOAD",
        `Invalid object element at ${label}[${idx}].`,
        500
      );
    }
    return item;
  });
}

function reqString(rec: Record<string, unknown>, key: string, label: string): string {
  const val = rec[key];
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new AnalyticsQueryError(
      "INVALID_ANALYTICS_PAYLOAD",
      `Missing string field ${label}.${key}.`,
      500
    );
  }
  return val;
}

function optString(rec: Record<string, unknown>, key: string): string | null {
  const val = rec[key];
  return typeof val === "string" && val.length > 0 ? val : null;
}

function reqInt(rec: Record<string, unknown>, key: string, label: string): number {
  const val = rec[key];
  if (typeof val !== "number" || !Number.isInteger(val)) {
    throw new AnalyticsQueryError(
      "INVALID_ANALYTICS_PAYLOAD",
      `Expected integer for ${label}.${key}.`,
      500
    );
  }
  return val;
}

function optBool(rec: Record<string, unknown>, key: string): boolean {
  return rec[key] === true;
}

function parsePaymentMethod(val: unknown): PaymentMethodKind {
  if (
    val === "cash" ||
    val === "card" ||
    val === "bank_transfer" ||
    val === "other"
  ) {
    return val;
  }
  return "other";
}

function parseComparisonMetricFromJson(
  rawObj: unknown,
  currency: string,
  label: string
) {
  if (!isPlainRecord(rawObj)) {
    throw new AnalyticsQueryError(
      "INVALID_ANALYTICS_PAYLOAD",
      `Expected comparison object for ${label}.`,
      500
    );
  }
  return buildMoneyComparisonMetric(
    rawObj.current,
    rawObj.previous,
    currency,
    rawObj.pctChange,
    label
  );
}

function parseCountCmpFromJson(rawObj: unknown, label: string) {
  if (!isPlainRecord(rawObj)) {
    throw new AnalyticsQueryError(
      "INVALID_ANALYTICS_PAYLOAD",
      `Expected count comparison object for ${label}.`,
      500
    );
  }
  return buildCountComparison(
    reqInt(rawObj, "current", label),
    reqInt(rawObj, "previous", label),
    rawObj.pctChange
  );
}

function parseOptMoney(
  val: unknown,
  currency: string,
  label: string
): ExactMoneyValue | null {
  if (val === null || val === undefined) {
    return null;
  }
  return parseExactMoneyValue(val, currency, label);
}

function throwMappedRpcError(error: unknown): never {
  const mapped = mapAnalyticsError(error);
  throw new AnalyticsQueryError(mapped.code, mapped.message, mapped.status);
}

function verifyTrustedOrgCurrency(
  context: TenantContext,
  payloadCurrency: unknown
): { organizationId: string; currency: string } {
  assertResolvedTenantContext(context);
  const trusted = extractTrustedOrganizationFromTenantContext(context);
  const normalizedPayloadCurrency = validateAuthoritativeCurrency(
    typeof payloadCurrency === "string" ? payloadCurrency : ""
  );
  if (normalizedPayloadCurrency !== trusted.currency) {
    throw new AnalyticsQueryError(
      "INVALID_CURRENCY",
      "Organization currency mismatch in analytics payload.",
      500
    );
  }
  return { organizationId: trusted.id, currency: trusted.currency };
}

/**
 * SEC-005 Defensive Permission Stripper for `BusinessOverviewSummary`.
 * Ensures restricted aggregates, cost/valuation metrics, invoices, and trend series
 * are cleanly `null`/omitted before RSC or JSON serialization even if a caller
 * passes pre-constructed DTOs.
 */
export function sanitizeOverviewByPermissions(
  dto: BusinessOverviewSummary,
  context: TenantContext
): BusinessOverviewSummary {
  const canFin = hasPermission(context, "financial_summaries:read");
  const canReports = hasPermission(context, "reports:read");
  const canSales = hasPermission(context, "sales:read");
  const canProf =
    hasPermission(context, "analytics:profitability") &&
    hasPermission(context, "inventory:read_valuation") &&
    hasPermission(context, "products:read_cost") &&
    canSales;
  const canInv = hasPermission(context, "inventory:read");
  const canInvVal =
    canInv &&
    hasPermission(context, "inventory:read_valuation") &&
    hasPermission(context, "products:read_cost");
  const canCust = hasPermission(context, "customers:read");
  const canRefunds = canReports && hasPermission(context, "refunds:read");
  const canInvoices = hasPermission(context, "invoices:read");

  const sanitizedInventory =
    canInv && dto.inventorySnapshot
      ? {
          ...dto.inventorySnapshot,
          valuation: canInvVal ? dto.inventorySnapshot.valuation : null,
        }
      : null;

  const canAnyTrend = canReports && (canSales || canFin);
  const sanitizedTrend: DashboardTrendPoint[] | null =
    canAnyTrend && dto.trendSeries
      ? dto.trendSeries.map((pt) => ({
          bucketKey: pt.bucketKey,
          bucketLabel: pt.bucketLabel,
          posNetSales: canSales ? pt.posNetSales : null,
          posNetRevenueExTax: canFin ? pt.posNetRevenueExTax : null,
          invoicedRevenueExTax: canFin ? pt.invoicedRevenueExTax : null,
          combinedRevenueExTax: canFin ? pt.combinedRevenueExTax : null,
          cashCollected: canFin ? pt.cashCollected : null,
          activeExpenses: canFin ? pt.activeExpenses : null,
        }))
      : null;

  return {
    metadata: dto.metadata,
    financialSummary: canFin ? dto.financialSummary : null,
    salesSummary: canReports && canSales ? dto.salesSummary : null,
    profitabilitySummary: canProf ? dto.profitabilitySummary : null,
    inventorySnapshot: sanitizedInventory,
    customersSnapshot: canCust ? dto.customersSnapshot : null,
    pendingRefundsSnapshot: canRefunds ? dto.pendingRefundsSnapshot : null,
    trendSeries: sanitizedTrend,
    overdueInvoicesAlerts: canInvoices ? dto.overdueInvoicesAlerts : null,
    recentSales: canSales ? dto.recentSales : null,
  };
}

function sumComparisonMetricsExact(
  a: PeriodComparisonMetric,
  b: PeriodComparisonMetric,
  currency: string,
  fieldLabel: string
): PeriodComparisonMetric {
  const exponent = getAuthoritativeCurrencyExponent(currency);
  const aCurr = validateAndScaleBigInt(a.current.exactAmount, exponent, `${fieldLabel}.aCurr`);
  const bCurr = validateAndScaleBigInt(b.current.exactAmount, exponent, `${fieldLabel}.bCurr`);
  const aPrev = validateAndScaleBigInt(a.previous.exactAmount, exponent, `${fieldLabel}.aPrev`);
  const bPrev = validateAndScaleBigInt(b.previous.exactAmount, exponent, `${fieldLabel}.bPrev`);

  const currScaled = aCurr + bCurr;
  const prevScaled = aPrev + bPrev;
  const currStr = scaledBigIntToDecimalString(currScaled, exponent);
  const prevStr = scaledBigIntToDecimalString(prevScaled, exponent);

  let pctChange: number | null = null;
  if (prevScaled !== BigInt(0)) {
    const deltaScaled = currScaled - prevScaled;
    const absPrev = prevScaled < BigInt(0) ? -prevScaled : prevScaled;
    const numerator = deltaScaled * BigInt(1000);
    const absNum = numerator < BigInt(0) ? -numerator : numerator;
    const q = absNum / absPrev;
    const r = absNum % absPrev;
    const roundedTenths = r * BigInt(2) >= absPrev ? q + BigInt(1) : q;
    const signedTenths = numerator < BigInt(0) ? -roundedTenths : roundedTenths;
    pctChange = projectDecimalForCharting(
      scaledBigIntToDecimalString(signedTenths, 1),
      `${fieldLabel}.pctChange`
    );
  }

  return buildMoneyComparisonMetric(currStr, prevStr, currency, pctChange, fieldLabel);
}

function sumHighPrecisionDecimalsToMoney(
  rawA: unknown,
  rawB: unknown,
  currency: string,
  label: string
): ExactMoneyValue {
  const a10 = validateAndScaleBigInt(rawA, 10, `${label}.a`);
  const b10 = validateAndScaleBigInt(rawB, 10, `${label}.b`);
  const sumStr = scaledBigIntToDecimalString(a10 + b10, 10);
  return parseExactMoneyValue(sumStr, currency, label);
}

function parseDashboardMetadata(
  meta: Record<string, unknown>,
  currency: string,
  periodPreset: AnalyticsPeriodPreset | undefined
): DashboardMetadata {
  return {
    organizationName: reqString(meta, "organizationName", "metadata"),
    slug: reqString(meta, "slug", "metadata"),
    businessType: reqString(meta, "businessType", "metadata"),
    country: reqString(meta, "country", "metadata"),
    currency,
    timezone: reqString(meta, "timezone", "metadata"),
    role: reqString(meta, "role", "metadata") as AppRole,
    periodPreset: periodPreset ?? "this_month",
    fromDate: reqString(meta, "fromDate", "metadata"),
    toDate: reqString(meta, "toDate", "metadata"),
    prevFromDate: reqString(meta, "prevFromDate", "metadata"),
    prevToDate: reqString(meta, "prevToDate", "metadata"),
    asOfDate: reqString(meta, "asOfDate", "metadata"),
    granularity: (meta.granularity === "weekly" || meta.granularity === "monthly"
      ? meta.granularity
      : "daily") as AnalyticsGranularity,
  };
}

function parseActiveExpensesSection(
  rawActiveExpenses: unknown,
  currency: string
) {
  const ae = isPlainRecord(rawActiveExpenses) ? rawActiveExpenses : {};
  return {
    total: parseComparisonMetricFromJson(
      ae.total,
      currency,
      "financialSummary.activeExpenses.total"
    ),
    paid: parseExactMoneyValue(ae.paid, currency, "financialSummary.activeExpenses.paid"),
    unpaid: parseExactMoneyValue(ae.unpaid, currency, "financialSummary.activeExpenses.unpaid"),
    net: parseExactMoneyValue(ae.net, currency, "financialSummary.activeExpenses.net"),
    tax: parseExactMoneyValue(ae.tax, currency, "financialSummary.activeExpenses.tax"),
  };
}

function parseReceivablesSnapshotSection(
  rawReceivables: unknown,
  currency: string
) {
  const rs = isPlainRecord(rawReceivables) ? rawReceivables : {};
  return {
    asOfDate: reqString(rs, "asOfDate", "receivablesSnapshot"),
    openInvoiceCount: reqInt(rs, "openInvoiceCount", "receivablesSnapshot"),
    openBalanceTotal: parseExactMoneyValue(
      rs.openBalanceTotal,
      currency,
      "receivablesSnapshot.openBalanceTotal"
    ),
    overdueInvoiceCount: reqInt(rs, "overdueInvoiceCount", "receivablesSnapshot"),
    overdueBalanceTotal: parseExactMoneyValue(
      rs.overdueBalanceTotal,
      currency,
      "receivablesSnapshot.overdueBalanceTotal"
    ),
  };
}

function parseSalesSummary(
  salesRaw: Record<string, unknown> | null,
  currency: string
): DashboardSalesSummary | null {
  if (!salesRaw) return null;
  return {
    posGrossSales: parseComparisonMetricFromJson(
      salesRaw.posGrossSales,
      currency,
      "salesSummary.posGrossSales"
    ),
    posReturns: parseComparisonMetricFromJson(
      salesRaw.posReturns,
      currency,
      "salesSummary.posReturns"
    ),
    posNetSales: parseComparisonMetricFromJson(
      salesRaw.posNetSales,
      currency,
      "salesSummary.posNetSales"
    ),
    transactionCount: parseCountCmpFromJson(
      salesRaw.transactionCount,
      "salesSummary.transactionCount"
    ),
    averageTransactionValue: parseComparisonMetricFromJson(
      salesRaw.averageTransactionValue,
      currency,
      "salesSummary.averageTransactionValue"
    ),
    voidedCount: parseCountCmpFromJson(
      salesRaw.voidedCount,
      "salesSummary.voidedCount"
    ),
    voidedAmount: parseComparisonMetricFromJson(
      salesRaw.voidedAmount,
      currency,
      "salesSummary.voidedAmount"
    ),
  };
}

function parseProfitabilitySummary(
  profRaw: Record<string, unknown> | null,
  currency: string
): DashboardProfitabilitySummary | null {
  if (!profRaw) return null;
  return {
    costedPosNetRevenueExTax: parseComparisonMetricFromJson(
      profRaw.costedPosNetRevenueExTax,
      currency,
      "profitabilitySummary.costedPosNetRevenueExTax"
    ),
    posCogs: parseComparisonMetricFromJson(
      profRaw.posCogs,
      currency,
      "profitabilitySummary.posCogs"
    ),
    posGrossProfit: parseComparisonMetricFromJson(
      profRaw.posGrossProfit,
      currency,
      "profitabilitySummary.posGrossProfit"
    ),
    posGrossMarginPct: parseOptionalPercentage(profRaw.posGrossMarginPct),
    uncostedSalesCount: reqInt(
      profRaw,
      "uncostedSalesCount",
      "profitabilitySummary"
    ),
    uncostedReturnsCount: reqInt(
      profRaw,
      "uncostedReturnsCount",
      "profitabilitySummary"
    ),
    uncostedRevenue: parseExactMoneyValue(
      profRaw.uncostedRevenue,
      currency,
      "profitabilitySummary.uncostedRevenue"
    ),
  };
}

function parseInventorySnapshot(
  invRaw: Record<string, unknown> | null,
  currency: string
): DashboardInventorySnapshot | null {
  if (!invRaw) return null;
  return {
    asOfDate: reqString(invRaw, "asOfDate", "inventorySnapshot"),
    totalTrackedProducts: reqInt(
      invRaw,
      "totalTrackedProducts",
      "inventorySnapshot"
    ),
    inStockCount: reqInt(invRaw, "inStockCount", "inventorySnapshot"),
    lowStockCount: reqInt(invRaw, "lowStockCount", "inventorySnapshot"),
    outOfStockCount: reqInt(invRaw, "outOfStockCount", "inventorySnapshot"),
    valuation: isPlainRecord(invRaw.valuation)
      ? {
          totalValuation: parseExactMoneyValue(
            invRaw.valuation.totalValuation,
            currency,
            "inventorySnapshot.valuation.totalValuation"
          ),
          valuedProductsCount: reqInt(
            invRaw.valuation,
            "valuedProductsCount",
            "inventorySnapshot.valuation"
          ),
          unvaluedProductsCount: reqInt(
            invRaw.valuation,
            "unvaluedProductsCount",
            "inventorySnapshot.valuation"
          ),
        }
      : null,
    lowStockAlerts: asRecordArray(
      invRaw.lowStockAlerts,
      "inventorySnapshot.lowStockAlerts"
    ).map((item) => ({
      productId: reqString(item, "productId", "lowStockAlert"),
      name: reqString(item, "name", "lowStockAlert"),
      sku: reqString(item, "sku", "lowStockAlert"),
      unitOfMeasure: reqString(item, "unitOfMeasure", "lowStockAlert"),
      quantity: reqString(item, "quantity", "lowStockAlert"),
      reorderPoint: optString(item, "reorderPoint"),
      stockStatus:
        item.stockStatus === "out_of_stock"
          ? ("out_of_stock" as const)
          : ("low_stock" as const),
    })),
  };
}

function parseCustomersSnapshot(
  custRaw: Record<string, unknown> | null
): DashboardCustomersSnapshot | null {
  if (!custRaw) return null;
  return {
    asOfDate: reqString(custRaw, "asOfDate", "customersSnapshot"),
    totalActiveCustomers: reqInt(
      custRaw,
      "totalActiveCustomers",
      "customersSnapshot"
    ),
    newCustomersInPeriod: reqInt(
      custRaw,
      "newCustomersInPeriod",
      "customersSnapshot"
    ),
  };
}

function parsePendingRefundsSnapshot(
  pendRaw: Record<string, unknown> | null,
  currency: string
): DashboardPendingRefundsSnapshot | null {
  if (!pendRaw) return null;
  return {
    asOfDate: reqString(pendRaw, "asOfDate", "pendingRefundsSnapshot"),
    pendingRefundCount: reqInt(
      pendRaw,
      "pendingRefundCount",
      "pendingRefundsSnapshot"
    ),
    pendingRefundAmount: parseExactMoneyValue(
      pendRaw.pendingRefundAmount,
      currency,
      "pendingRefundsSnapshot.pendingRefundAmount"
    ),
  };
}

function parseOverdueAlerts(
  rawAlerts: unknown,
  currency: string
): OverdueInvoiceAlertItem[] | null {
  if (!Array.isArray(rawAlerts)) return null;
  return asRecordArray(rawAlerts, "overdueInvoicesAlerts").map((inv) => ({
    id: reqString(inv, "id", "overdueInvoiceAlert"),
    invoiceNumber: reqString(inv, "invoiceNumber", "overdueInvoiceAlert"),
    customerName: reqString(inv, "customerName", "overdueInvoiceAlert"),
    dueDate: reqString(inv, "dueDate", "overdueInvoiceAlert"),
    daysOverdue: reqInt(inv, "daysOverdue", "overdueInvoiceAlert"),
    status: (inv.status === "partially_paid" ? "partially_paid" : "issued") as
      | "issued"
      | "partially_paid",
    currency: reqString(inv, "currency", "overdueInvoiceAlert"),
    totalAmount: parseExactMoneyValue(
      inv.totalAmount,
      currency,
      "overdueInvoiceAlert.totalAmount"
    ),
    paidAmount: parseExactMoneyValue(
      inv.paidAmount,
      currency,
      "overdueInvoiceAlert.paidAmount"
    ),
    outstandingBalance: parseExactMoneyValue(
      inv.outstandingBalance,
      currency,
      "overdueInvoiceAlert.outstandingBalance"
    ),
  }));
}

function parseRecentSalesList(
  rawRecent: unknown,
  currency: string
): RecentSaleItem[] | null {
  if (!Array.isArray(rawRecent)) return null;
  return asRecordArray(rawRecent, "recentSales").map((sale) => ({
    id: reqString(sale, "id", "recentSale"),
    saleNumber: reqString(sale, "saleNumber", "recentSale"),
    createdAt: reqString(sale, "createdAt", "recentSale"),
    customerName: reqString(sale, "customerName", "recentSale"),
    totalAmount: parseExactMoneyValue(
      sale.totalAmount,
      currency,
      "recentSale.totalAmount"
    ),
    status: (typeof sale.status === "string" ? sale.status : "completed") as
      | "completed"
      | "voided"
      | "partially_returned"
      | "returned",
  }));
}

/**
 * Fetches dashboard overview via the parallel card-group RPCs (`Promise.all`) so all authorized
 * dashboard content settles concurrently while remaining bit-for-bit identical to `get_dashboard_overview`.
 */
export async function fetchDashboardOverview(
  supabase: SupabaseClient<Database>,
  context: TenantContext,
  params: {
    fromDate: string;
    toDate: string;
    periodPreset?: AnalyticsPeriodPreset;
  }
): Promise<BusinessOverviewSummary> {
  assertResolvedTenantContext(context);
  const trusted = extractTrustedOrganizationFromTenantContext(context);

  if (!hasPermission(context, "dashboard:read")) {
    throw new AnalyticsQueryError(
      "INSUFFICIENT_PERMISSIONS",
      "Insufficient permissions to view dashboard overview.",
      403
    );
  }

  const canPosProfGroup =
    hasPermission(context, "financial_summaries:read") ||
    (hasPermission(context, "analytics:profitability") &&
      hasPermission(context, "inventory:read_valuation") &&
      hasPermission(context, "products:read_cost") &&
      hasPermission(context, "sales:read"));
  const canFinGroup =
    hasPermission(context, "financial_summaries:read") ||
    hasPermission(context, "invoices:read");
  const canOpsGroup =
    hasPermission(context, "inventory:read") ||
    hasPermission(context, "customers:read") ||
    (hasPermission(context, "reports:read") && hasPermission(context, "refunds:read"));

  const rpcArgs = {
    p_org_id: trusted.id,
    p_from_date: params.fromDate,
    p_to_date: params.toDate,
  };

  const [posSalesRes, posProfRes, finRes, opsRes] = await Promise.all([
    supabase.rpc("get_dashboard_pos_sales_card_group", rpcArgs),
    canPosProfGroup
      ? supabase.rpc("get_dashboard_pos_prof_card_group", rpcArgs)
      : Promise.resolve({ data: null, error: null }),
    canFinGroup
      ? supabase.rpc("get_dashboard_financial_card_group", rpcArgs)
      : Promise.resolve({ data: null, error: null }),
    canOpsGroup
      ? supabase.rpc("get_dashboard_operations_card_group", rpcArgs)
      : Promise.resolve({ data: null, error: null }),
  ]);

  if (posSalesRes.error) throwMappedRpcError(posSalesRes.error);
  if (posProfRes.error) throwMappedRpcError(posProfRes.error);
  if (finRes.error) throwMappedRpcError(finRes.error);
  if (opsRes.error) throwMappedRpcError(opsRes.error);

  const posData = posSalesRes.data;
  if (!isPlainRecord(posData) || !isPlainRecord(posData.metadata)) {
    throw new AnalyticsQueryError(
      "INVALID_ANALYTICS_PAYLOAD",
      "Invalid dashboard POS sales card group payload.",
      500
    );
  }

  const meta = posData.metadata;
  const { currency } = verifyTrustedOrgCurrency(context, meta.currency);

  const posProfData = isPlainRecord(posProfRes.data) ? posProfRes.data : null;
  const finData = isPlainRecord(finRes.data) ? finRes.data : null;
  const opsData = isPlainRecord(opsRes.data) ? opsRes.data : null;

  const posFinParts =
    posProfData && isPlainRecord(posProfData.posFinanceParts)
      ? posProfData.posFinanceParts
      : null;
  const finParts =
    finData && isPlainRecord(finData.financialParts)
      ? finData.financialParts
      : null;

  let financialSummary: BusinessOverviewSummary["financialSummary"] = null;
  if (posFinParts && finParts) {
    const posNetRevenueExTax = parseComparisonMetricFromJson(
      posFinParts.posNetRevenueExTax,
      currency,
      "financialSummary.posNetRevenueExTax"
    );
    const invoicedRevenueExTax = parseComparisonMetricFromJson(
      finParts.invoicedRevenueExTax,
      currency,
      "financialSummary.invoicedRevenueExTax"
    );
    const posNetCollections = parseComparisonMetricFromJson(
      finParts.posNetCollections,
      currency,
      "financialSummary.posNetCollections"
    );
    const invoicePaymentsCollected = parseComparisonMetricFromJson(
      finParts.invoicePaymentsCollected,
      currency,
      "financialSummary.invoicePaymentsCollected"
    );

    financialSummary = {
      combinedRevenueExTax: sumComparisonMetricsExact(
        posNetRevenueExTax,
        invoicedRevenueExTax,
        currency,
        "financialSummary.combinedRevenueExTax"
      ),
      posNetRevenueExTax,
      invoicedRevenueExTax,
      invoicedGrossTotal: parseComparisonMetricFromJson(
        finParts.invoicedGrossTotal,
        currency,
        "financialSummary.invoicedGrossTotal"
      ),
      totalCashCollected: sumComparisonMetricsExact(
        posNetCollections,
        invoicePaymentsCollected,
        currency,
        "financialSummary.totalCashCollected"
      ),
      posNetCollections,
      invoicePaymentsCollected,
      activeExpenses: parseActiveExpensesSection(finParts.activeExpenses, currency),
      receivablesSnapshot: parseReceivablesSnapshotSection(
        finParts.receivablesSnapshot,
        currency
      ),
    };
  }

  const posTrend = Array.isArray(posData.posSalesTrendBuckets)
    ? asRecordArray(posData.posSalesTrendBuckets, "posSalesTrendBuckets")
    : null;
  const posExTrend =
    posProfData && Array.isArray(posProfData.posExTrendBuckets)
      ? asRecordArray(posProfData.posExTrendBuckets, "posExTrendBuckets")
      : null;
  const finTrend =
    finData && Array.isArray(finData.financeTrendBuckets)
      ? asRecordArray(finData.financeTrendBuckets, "financeTrendBuckets")
      : null;

  let trendSeries: DashboardTrendPoint[] | null = null;
  if (posTrend) {
    const posExByKey = new Map<string, Record<string, unknown>>();
    if (posExTrend) {
      for (const pet of posExTrend) {
        posExByKey.set(reqString(pet, "bucketKey", "posExTrendBucket"), pet);
      }
    }
    const finByKey = new Map<string, Record<string, unknown>>();
    if (finTrend) {
      for (const ft of finTrend) {
        finByKey.set(reqString(ft, "bucketKey", "financeTrendBucket"), ft);
      }
    }

    trendSeries = posTrend.map((pt) => {
      const bucketKey = reqString(pt, "bucketKey", "posTrendBucket");
      const pet = posExByKey.get(bucketKey) ?? null;
      const ft = finByKey.get(bucketKey) ?? null;
      return {
        bucketKey,
        bucketLabel: reqString(pt, "bucketLabel", "posTrendBucket"),
        posNetSales: parseOptMoney(pt.posNetSales, currency, "trendPoint.posNetSales"),
        posNetRevenueExTax: pet
          ? parseOptMoney(
              pet.posNetRevenueExTax,
              currency,
              "trendPoint.posNetRevenueExTax"
            )
          : null,
        invoicedRevenueExTax: ft
          ? parseOptMoney(
              ft.invoicedRevenueExTax,
              currency,
              "trendPoint.invoicedRevenueExTax"
            )
          : null,
        combinedRevenueExTax:
          ft && pet && pet.rawPosNetRev !== null && pet.rawPosNetRev !== undefined
            ? sumHighPrecisionDecimalsToMoney(
                pet.rawPosNetRev,
                ft.rawInvEx,
                currency,
                "trendPoint.combinedRevenueExTax"
              )
            : null,
        cashCollected: ft
          ? parseOptMoney(ft.cashCollected, currency, "trendPoint.cashCollected")
          : null,
        activeExpenses: ft
          ? parseOptMoney(ft.activeExpenses, currency, "trendPoint.activeExpenses")
          : null,
      };
    });
  }

  const rawDto: BusinessOverviewSummary = {
    metadata: parseDashboardMetadata(meta, currency, params.periodPreset),
    financialSummary,
    salesSummary: parseSalesSummary(
      isPlainRecord(posData.salesSummary) ? posData.salesSummary : null,
      currency
    ),
    profitabilitySummary: parseProfitabilitySummary(
      posProfData && isPlainRecord(posProfData.profitabilitySummary)
        ? posProfData.profitabilitySummary
        : null,
      currency
    ),
    inventorySnapshot: opsData
      ? parseInventorySnapshot(
          isPlainRecord(opsData.inventorySnapshot) ? opsData.inventorySnapshot : null,
          currency
        )
      : null,
    customersSnapshot: opsData
      ? parseCustomersSnapshot(
          isPlainRecord(opsData.customersSnapshot) ? opsData.customersSnapshot : null
        )
      : null,
    pendingRefundsSnapshot: opsData
      ? parsePendingRefundsSnapshot(
          isPlainRecord(opsData.pendingRefundsSnapshot)
            ? opsData.pendingRefundsSnapshot
            : null,
          currency
        )
      : null,
    trendSeries,
    overdueInvoicesAlerts: finData
      ? parseOverdueAlerts(finData.overdueInvoicesAlerts, currency)
      : null,
    recentSales: parseRecentSalesList(posData.recentSales, currency),
  };

  return sanitizeOverviewByPermissions(rawDto, context);
}

/**
 * Legacy monolithic `get_dashboard_overview` RPC loader kept for equivalence verification.
 */
export async function fetchDashboardOverviewMonolithic(
  supabase: SupabaseClient<Database>,
  context: TenantContext,
  params: {
    fromDate: string;
    toDate: string;
    periodPreset?: AnalyticsPeriodPreset;
  }
): Promise<BusinessOverviewSummary> {
  assertResolvedTenantContext(context);
  const trusted = extractTrustedOrganizationFromTenantContext(context);

  if (!hasPermission(context, "dashboard:read")) {
    throw new AnalyticsQueryError(
      "INSUFFICIENT_PERMISSIONS",
      "Insufficient permissions to view dashboard overview.",
      403
    );
  }

  const { data, error } = await supabase.rpc("get_dashboard_overview", {
    p_org_id: trusted.id,
    p_from_date: params.fromDate,
    p_to_date: params.toDate,
  });
  if (error) {
    throwMappedRpcError(error);
  }
  if (!isPlainRecord(data) || !isPlainRecord(data.metadata)) {
    throw new AnalyticsQueryError(
      "INVALID_ANALYTICS_PAYLOAD",
      "Invalid dashboard overview payload.",
      500
    );
  }

  const meta = data.metadata;
  const { currency } = verifyTrustedOrgCurrency(context, meta.currency);

  const finRaw = isPlainRecord(data.financialSummary) ? data.financialSummary : null;
  const financialSummary = finRaw
    ? {
        combinedRevenueExTax: parseComparisonMetricFromJson(
          finRaw.combinedRevenueExTax,
          currency,
          "financialSummary.combinedRevenueExTax"
        ),
        posNetRevenueExTax: parseComparisonMetricFromJson(
          finRaw.posNetRevenueExTax,
          currency,
          "financialSummary.posNetRevenueExTax"
        ),
        invoicedRevenueExTax: parseComparisonMetricFromJson(
          finRaw.invoicedRevenueExTax,
          currency,
          "financialSummary.invoicedRevenueExTax"
        ),
        invoicedGrossTotal: parseComparisonMetricFromJson(
          finRaw.invoicedGrossTotal,
          currency,
          "financialSummary.invoicedGrossTotal"
        ),
        totalCashCollected: parseComparisonMetricFromJson(
          finRaw.totalCashCollected,
          currency,
          "financialSummary.totalCashCollected"
        ),
        posNetCollections: parseComparisonMetricFromJson(
          finRaw.posNetCollections,
          currency,
          "financialSummary.posNetCollections"
        ),
        invoicePaymentsCollected: parseComparisonMetricFromJson(
          finRaw.invoicePaymentsCollected,
          currency,
          "financialSummary.invoicePaymentsCollected"
        ),
        activeExpenses: parseActiveExpensesSection(finRaw.activeExpenses, currency),
        receivablesSnapshot: parseReceivablesSnapshotSection(
          finRaw.receivablesSnapshot,
          currency
        ),
      }
    : null;

  const trendSeries = Array.isArray(data.trendSeries)
    ? asRecordArray(data.trendSeries, "trendSeries").map((pt) => ({
        bucketKey: reqString(pt, "bucketKey", "trendPoint"),
        bucketLabel: reqString(pt, "bucketLabel", "trendPoint"),
        posNetSales: parseOptMoney(pt.posNetSales, currency, "trendPoint.posNetSales"),
        posNetRevenueExTax: parseOptMoney(
          pt.posNetRevenueExTax,
          currency,
          "trendPoint.posNetRevenueExTax"
        ),
        invoicedRevenueExTax: parseOptMoney(
          pt.invoicedRevenueExTax,
          currency,
          "trendPoint.invoicedRevenueExTax"
        ),
        combinedRevenueExTax: parseOptMoney(
          pt.combinedRevenueExTax,
          currency,
          "trendPoint.combinedRevenueExTax"
        ),
        cashCollected: parseOptMoney(
          pt.cashCollected,
          currency,
          "trendPoint.cashCollected"
        ),
        activeExpenses: parseOptMoney(
          pt.activeExpenses,
          currency,
          "trendPoint.activeExpenses"
        ),
      }))
    : null;

  const rawDto: BusinessOverviewSummary = {
    metadata: parseDashboardMetadata(meta, currency, params.periodPreset),
    financialSummary,
    salesSummary: parseSalesSummary(
      isPlainRecord(data.salesSummary) ? data.salesSummary : null,
      currency
    ),
    profitabilitySummary: parseProfitabilitySummary(
      isPlainRecord(data.profitabilitySummary) ? data.profitabilitySummary : null,
      currency
    ),
    inventorySnapshot: parseInventorySnapshot(
      isPlainRecord(data.inventorySnapshot) ? data.inventorySnapshot : null,
      currency
    ),
    customersSnapshot: parseCustomersSnapshot(
      isPlainRecord(data.customersSnapshot) ? data.customersSnapshot : null
    ),
    pendingRefundsSnapshot: parsePendingRefundsSnapshot(
      isPlainRecord(data.pendingRefundsSnapshot) ? data.pendingRefundsSnapshot : null,
      currency
    ),
    trendSeries,
    overdueInvoicesAlerts: parseOverdueAlerts(data.overdueInvoicesAlerts, currency),
    recentSales: parseRecentSalesList(data.recentSales, currency),
  };

  return sanitizeOverviewByPermissions(rawDto, context);
}

export async function fetchSalesAnalyticsReport(
  supabase: SupabaseClient<Database>,
  context: TenantContext,
  params: {
    fromDate: string;
    toDate: string;
    granularity: AnalyticsGranularity;
    filters?: Record<string, unknown>;
    sortBy: string;
    sortDir: "asc" | "desc";
    page: number;
    pageSize: number;
  }
): Promise<SalesAnalyticsReport> {
  assertResolvedTenantContext(context);
  const trusted = extractTrustedOrganizationFromTenantContext(context);

  if (
    !hasPermission(context, "reports:read") ||
    !hasPermission(context, "sales:read")
  ) {
    throw new AnalyticsQueryError(
      "INSUFFICIENT_PERMISSIONS",
      "Insufficient permissions to view Sales Analytics.",
      403
    );
  }

  const { data, error } = await supabase.rpc("get_sales_analytics_report", {
    p_org_id: trusted.id,
    p_from_date: params.fromDate,
    p_to_date: params.toDate,
    p_granularity: params.granularity,
    p_filters: (params.filters ?? {}) as Json,
    p_sort_by: params.sortBy,
    p_sort_dir: params.sortDir,
    p_page: params.page,
    p_page_size: params.pageSize,
  });
  if (error) throwMappedRpcError(error);
  if (!isPlainRecord(data) || !isPlainRecord(data.summary)) {
    throw new AnalyticsQueryError(
      "INVALID_ANALYTICS_PAYLOAD",
      "Invalid sales analytics response.",
      500
    );
  }

  const { currency } = verifyTrustedOrgCurrency(context, data.currency);
  const sum = data.summary;
  const canPayments = hasPermission(context, "payments:read");
  const canRefunds = hasPermission(context, "refunds:read");

  return {
    currency,
    timezone: reqString(data, "timezone", "salesReport"),
    fromDate: reqString(data, "fromDate", "salesReport"),
    toDate: reqString(data, "toDate", "salesReport"),
    granularity: (data.granularity === "weekly" || data.granularity === "monthly"
      ? data.granularity
      : "daily") as AnalyticsGranularity,
    summary: {
      posGrossSales: parseExactMoneyValue(sum.posGrossSales, currency, "sales.posGrossSales"),
      posReturns: parseExactMoneyValue(sum.posReturns, currency, "sales.posReturns"),
      posNetSales: parseExactMoneyValue(sum.posNetSales, currency, "sales.posNetSales"),
      posNetRevenueExTax: parseExactMoneyValue(sum.posNetRevenueExTax, currency, "sales.posNetRevenueExTax"),
      voidedCount: reqInt(sum, "voidedCount", "sales.summary"),
      voidedAmount: parseExactMoneyValue(sum.voidedAmount, currency, "sales.voidedAmount"),
      transactionCount: reqInt(sum, "transactionCount", "sales.summary"),
      averageTransactionValue: parseExactMoneyValue(sum.averageTransactionValue, currency, "sales.atv"),
      posNetCollections: parseExactMoneyValue(sum.posNetCollections, currency, "sales.posNetCollections"),
      pendingRefundObligations: parseExactMoneyValue(sum.pendingRefundObligations, currency, "sales.pendingRefunds"),
    },
    trendSeries: asRecordArray(data.trendSeries, "sales.trendSeries").map((pt) => ({
      bucketKey: reqString(pt, "bucketKey", "sales.trend"),
      bucketLabel: reqString(pt, "bucketLabel", "sales.trend"),
      grossSales: parseExactMoneyValue(pt.grossSales, currency, "sales.trend.grossSales"),
      returns: parseExactMoneyValue(pt.returns, currency, "sales.trend.returns"),
      netSales: parseExactMoneyValue(pt.netSales, currency, "sales.trend.netSales"),
      transactionCount: reqInt(pt, "transactionCount", "sales.trend"),
    })),
    tenderMix:
      canPayments && Array.isArray(data.tenderMix)
        ? asRecordArray(data.tenderMix, "sales.tenderMix").map((t) => ({
            method: parsePaymentMethod(t.method),
            paymentCount: reqInt(t, "paymentCount", "tenderMix"),
            amount: parseExactMoneyValue(t.amount, currency, "tenderMix.amount"),
          }))
        : null,
    refundsByMethod:
      canRefunds && Array.isArray(data.refundsByMethod)
        ? asRecordArray(data.refundsByMethod, "sales.refundsByMethod").map((r) => ({
            method: parsePaymentMethod(r.method),
            completedCount: reqInt(r, "completedCount", "refundsByMethod"),
            completedAmount: parseExactMoneyValue(r.completedAmount, currency, "refunds.completedAmount"),
            pendingCount: reqInt(r, "pendingCount", "refundsByMethod"),
            pendingAmount: parseExactMoneyValue(r.pendingAmount, currency, "refunds.pendingAmount"),
          }))
        : null,
    topProducts: asRecordArray(data.topProducts, "sales.topProducts").map((p) => ({
      productId: reqString(p, "productId", "topProducts"),
      name: reqString(p, "name", "topProducts"),
      sku: reqString(p, "sku", "topProducts"),
      productStatus: (p.productStatus === "archived" || p.productStatus === "inactive"
        ? p.productStatus
        : "active") as "active" | "inactive" | "archived",
      categoryName: reqString(p, "categoryName", "topProducts"),
      netQuantity: reqString(p, "netQuantity", "topProducts"),
      grossSales: parseExactMoneyValue(p.grossSales, currency, "topProducts.grossSales"),
      returnsAmount: parseExactMoneyValue(p.returnsAmount, currency, "topProducts.returnsAmount"),
      netSales: parseExactMoneyValue(p.netSales, currency, "topProducts.netSales"),
      netRevenueExTax: parseExactMoneyValue(p.netRevenueExTax, currency, "topProducts.netRevenueExTax"),
    })),
    categoryBreakdown: asRecordArray(data.categoryBreakdown, "sales.categoryBreakdown").map((c) => ({
      categoryId: reqString(c, "categoryId", "categoryBreakdown"),
      categoryName: reqString(c, "categoryName", "categoryBreakdown"),
      categoryStatus: (c.categoryStatus === "archived" ? "archived" : "active") as
        | "active"
        | "archived",
      netQuantity: reqString(c, "netQuantity", "categoryBreakdown"),
      grossSales: parseExactMoneyValue(c.grossSales, currency, "cat.grossSales"),
      returnsAmount: parseExactMoneyValue(c.returnsAmount, currency, "cat.returnsAmount"),
      netSales: parseExactMoneyValue(c.netSales, currency, "cat.netSales"),
      netRevenueExTax: parseExactMoneyValue(c.netRevenueExTax, currency, "cat.netRevenueExTax"),
    })),
    rows: asRecordArray(data.rows, "sales.rows").map((r) => ({
      id: reqString(r, "id", "sales.row"),
      rowType: r.rowType === "return" ? "return" : "sale",
      documentNumber: reqString(r, "documentNumber", "sales.row"),
      createdAt: reqString(r, "createdAt", "sales.row"),
      customerName: reqString(r, "customerName", "sales.row"),
      status: reqString(r, "status", "sales.row"),
      amount: parseExactMoneyValue(r.amount, currency, "sales.row.amount"),
    })),
    totalCount: reqInt(data, "totalCount", "salesReport"),
    page: reqInt(data, "page", "salesReport"),
    pageSize: reqInt(data, "pageSize", "salesReport"),
  };
}

export async function fetchRevenueReceivablesReport(
  supabase: SupabaseClient<Database>,
  context: TenantContext,
  params: {
    fromDate: string;
    toDate: string;
    granularity: AnalyticsGranularity;
    sortBy: string;
    sortDir: "asc" | "desc";
    page: number;
    pageSize: number;
  }
): Promise<RevenueReceivablesReport> {
  assertResolvedTenantContext(context);
  const trusted = extractTrustedOrganizationFromTenantContext(context);

  if (
    !hasPermission(context, "reports:read") ||
    !hasPermission(context, "financial_summaries:read")
  ) {
    throw new AnalyticsQueryError(
      "INSUFFICIENT_PERMISSIONS",
      "Insufficient permissions to view Revenue & Receivables Analytics.",
      403
    );
  }

  const { data, error } = await supabase.rpc("get_revenue_receivables_report", {
    p_org_id: trusted.id,
    p_from_date: params.fromDate,
    p_to_date: params.toDate,
    p_granularity: params.granularity,
    p_sort_by: params.sortBy,
    p_sort_dir: params.sortDir,
    p_page: params.page,
    p_page_size: params.pageSize,
  });
  if (error) throwMappedRpcError(error);
  if (!isPlainRecord(data) || !isPlainRecord(data.summary)) {
    throw new AnalyticsQueryError(
      "INVALID_ANALYTICS_PAYLOAD",
      "Invalid revenue receivables response.",
      500
    );
  }

  const { currency } = verifyTrustedOrgCurrency(context, data.currency);
  const sum = data.summary;

  return {
    currency,
    timezone: reqString(data, "timezone", "revenueReport"),
    fromDate: reqString(data, "fromDate", "revenueReport"),
    toDate: reqString(data, "toDate", "revenueReport"),
    asOfDate: reqString(data, "asOfDate", "revenueReport"),
    granularity: (data.granularity === "weekly" || data.granularity === "monthly"
      ? data.granularity
      : "daily") as AnalyticsGranularity,
    summary: {
      posNetRevenueExTax: parseExactMoneyValue(sum.posNetRevenueExTax, currency, "rev.posNetRevenueExTax"),
      invoicedRevenueExTax: parseExactMoneyValue(sum.invoicedRevenueExTax, currency, "rev.invoicedRevenueExTax"),
      invoicedGrossTotal: parseExactMoneyValue(sum.invoicedGrossTotal, currency, "rev.invoicedGrossTotal"),
      issuedInvoiceCount: reqInt(sum, "issuedInvoiceCount", "rev.summary"),
      paidInvoiceCount: reqInt(sum, "paidInvoiceCount", "rev.summary"),
      partiallyPaidInvoiceCount: reqInt(sum, "partiallyPaidInvoiceCount", "rev.summary"),
      combinedRevenueExTax: parseExactMoneyValue(sum.combinedRevenueExTax, currency, "rev.combinedRevenueExTax"),
      posNetCollections: parseExactMoneyValue(sum.posNetCollections, currency, "rev.posNetCollections"),
      invoicePaymentsCollected: parseExactMoneyValue(sum.invoicePaymentsCollected, currency, "rev.invoicePaymentsCollected"),
      invoicePaymentsCount: reqInt(sum, "invoicePaymentsCount", "rev.summary"),
      totalCashCollected: parseExactMoneyValue(sum.totalCashCollected, currency, "rev.totalCashCollected"),
      openInvoiceCount: reqInt(sum, "openInvoiceCount", "rev.summary"),
      openBalanceTotal: parseExactMoneyValue(sum.openBalanceTotal, currency, "rev.openBalanceTotal"),
      overdueInvoiceCount: reqInt(sum, "overdueInvoiceCount", "rev.summary"),
      overdueBalanceTotal: parseExactMoneyValue(sum.overdueBalanceTotal, currency, "rev.overdueBalanceTotal"),
    },
    trendSeries: asRecordArray(data.trendSeries, "rev.trendSeries").map((pt) => ({
      bucketKey: reqString(pt, "bucketKey", "rev.trend"),
      bucketLabel: reqString(pt, "bucketLabel", "rev.trend"),
      posNetRevenueExTax: parseExactMoneyValue(pt.posNetRevenueExTax, currency, "rev.trend.posExTax"),
      invoicedRevenueExTax: parseExactMoneyValue(pt.invoicedRevenueExTax, currency, "rev.trend.invExTax"),
      combinedRevenueExTax: parseExactMoneyValue(pt.combinedRevenueExTax, currency, "rev.trend.combExTax"),
      posNetCollections: parseExactMoneyValue(pt.posNetCollections, currency, "rev.trend.posColl"),
      invoicePaymentsCollected: parseExactMoneyValue(pt.invoicePaymentsCollected, currency, "rev.trend.invPay"),
      totalCashCollected: parseExactMoneyValue(pt.totalCashCollected, currency, "rev.trend.cash"),
    })),
    invoicePaymentMethods: asRecordArray(
      data.invoicePaymentMethods,
      "rev.invoicePaymentMethods"
    ).map((m) => ({
      method: parsePaymentMethod(m.method),
      paymentCount: reqInt(m, "paymentCount", "invPayMethod"),
      amount: parseExactMoneyValue(m.amount, currency, "invPayMethod.amount"),
    })),
    overdueAgingBuckets: asRecordArray(
      data.overdueAgingBuckets,
      "rev.overdueAgingBuckets"
    ).map((b) => ({
      bucket: (typeof b.bucket === "string" ? b.bucket : "1_30") as OverdueAgingBucketItem["bucket"],
      label: reqString(b, "label", "agingBucket"),
      invoiceCount: reqInt(b, "invoiceCount", "agingBucket"),
      outstandingBalance: parseExactMoneyValue(b.outstandingBalance, currency, "agingBucket.balance"),
    })),
    rows: asRecordArray(data.rows, "rev.rows").map((r) => ({
      id: reqString(r, "id", "rev.row"),
      invoiceNumber: reqString(r, "invoiceNumber", "rev.row"),
      customerName: reqString(r, "customerName", "rev.row"),
      issueDate: reqString(r, "issueDate", "rev.row"),
      dueDate: reqString(r, "dueDate", "rev.row"),
      status: (r.status === "paid" || r.status === "partially_paid"
        ? r.status
        : "issued") as "issued" | "partially_paid" | "paid",
      isOverdue: optBool(r, "isOverdue"),
      daysOverdue: reqInt(r, "daysOverdue", "rev.row"),
      exTaxTotal: parseExactMoneyValue(r.exTaxTotal, currency, "rev.row.exTaxTotal"),
      taxAmount: parseExactMoneyValue(r.taxAmount, currency, "rev.row.taxAmount"),
      totalAmount: parseExactMoneyValue(r.totalAmount, currency, "rev.row.totalAmount"),
      paidAmount: parseExactMoneyValue(r.paidAmount, currency, "rev.row.paidAmount"),
      outstandingBalance: parseExactMoneyValue(r.outstandingBalance, currency, "rev.row.outstanding"),
    })),
    totalCount: reqInt(data, "totalCount", "revenueReport"),
    page: reqInt(data, "page", "revenueReport"),
    pageSize: reqInt(data, "pageSize", "revenueReport"),
  };
}

export async function fetchExpenseAnalyticsReport(
  supabase: SupabaseClient<Database>,
  context: TenantContext,
  params: {
    fromDate: string;
    toDate: string;
    granularity: AnalyticsGranularity;
    filters?: Record<string, unknown>;
    sortBy: string;
    sortDir: "asc" | "desc";
    page: number;
    pageSize: number;
  }
): Promise<ExpenseAnalyticsReport> {
  assertResolvedTenantContext(context);
  const trusted = extractTrustedOrganizationFromTenantContext(context);

  if (
    !hasPermission(context, "reports:read") ||
    !hasPermission(context, "financial_summaries:read")
  ) {
    throw new AnalyticsQueryError(
      "INSUFFICIENT_PERMISSIONS",
      "Insufficient permissions to view Expense Analytics.",
      403
    );
  }

  const { data, error } = await supabase.rpc("get_expense_analytics_report", {
    p_org_id: trusted.id,
    p_from_date: params.fromDate,
    p_to_date: params.toDate,
    p_granularity: params.granularity,
    p_filters: (params.filters ?? {}) as Json,
    p_sort_by: params.sortBy,
    p_sort_dir: params.sortDir,
    p_page: params.page,
    p_page_size: params.pageSize,
  });
  if (error) throwMappedRpcError(error);
  if (!isPlainRecord(data) || !isPlainRecord(data.summary)) {
    throw new AnalyticsQueryError(
      "INVALID_ANALYTICS_PAYLOAD",
      "Invalid expense analytics response.",
      500
    );
  }

  const { currency } = verifyTrustedOrgCurrency(context, data.currency);
  const sum = data.summary;

  return {
    currency,
    timezone: reqString(data, "timezone", "expenseReport"),
    fromDate: reqString(data, "fromDate", "expenseReport"),
    toDate: reqString(data, "toDate", "expenseReport"),
    granularity: (data.granularity === "weekly" || data.granularity === "monthly"
      ? data.granularity
      : "daily") as AnalyticsGranularity,
    summary: {
      activeCount: reqInt(sum, "activeCount", "expense.summary"),
      paidCount: reqInt(sum, "paidCount", "expense.summary"),
      unpaidCount: reqInt(sum, "unpaidCount", "expense.summary"),
      netTotal: parseExactMoneyValue(sum.netTotal, currency, "expense.netTotal"),
      taxTotal: parseExactMoneyValue(sum.taxTotal, currency, "expense.taxTotal"),
      activeTotal: parseComparisonMetricFromJson(sum.activeTotal, currency, "expense.activeTotal"),
      paidTotal: parseComparisonMetricFromJson(sum.paidTotal, currency, "expense.paidTotal"),
      unpaidTotal: parseComparisonMetricFromJson(sum.unpaidTotal, currency, "expense.unpaidTotal"),
    },
    trendSeries: asRecordArray(data.trendSeries, "expense.trendSeries").map((pt) => ({
      bucketKey: reqString(pt, "bucketKey", "expense.trend"),
      bucketLabel: reqString(pt, "bucketLabel", "expense.trend"),
      activeTotal: parseExactMoneyValue(pt.activeTotal, currency, "expense.trend.activeTotal"),
      paidTotal: parseExactMoneyValue(pt.paidTotal, currency, "expense.trend.paidTotal"),
      unpaidTotal: parseExactMoneyValue(pt.unpaidTotal, currency, "expense.trend.unpaidTotal"),
      expenseCount: reqInt(pt, "expenseCount", "expense.trend"),
    })),
    categoryBreakdown: asRecordArray(data.categoryBreakdown, "expense.categoryBreakdown").map(
      (c) => ({
        categoryId: reqString(c, "categoryId", "expenseCat"),
        categoryName: reqString(c, "categoryName", "expenseCat"),
        categoryStatus: c.categoryStatus === "archived" ? "archived" : "active",
        expenseCount: reqInt(c, "expenseCount", "expenseCat"),
        netTotal: parseExactMoneyValue(c.netTotal, currency, "expenseCat.netTotal"),
        taxTotal: parseExactMoneyValue(c.taxTotal, currency, "expenseCat.taxTotal"),
        totalAmount: parseExactMoneyValue(c.totalAmount, currency, "expenseCat.totalAmount"),
        paidAmount: parseExactMoneyValue(c.paidAmount, currency, "expenseCat.paidAmount"),
        unpaidAmount: parseExactMoneyValue(c.unpaidAmount, currency, "expenseCat.unpaidAmount"),
      })
    ),
    rows: asRecordArray(data.rows, "expense.rows").map((r) => ({
      id: reqString(r, "id", "expense.row"),
      expenseNumber: reqString(r, "expenseNumber", "expense.row"),
      expenseDate: reqString(r, "expenseDate", "expense.row"),
      title: reqString(r, "title", "expense.row"),
      payeeName: optString(r, "payeeName"),
      categoryId: reqString(r, "categoryId", "expense.row"),
      categoryName: reqString(r, "categoryName", "expense.row"),
      categoryStatus: r.categoryStatus === "archived" ? "archived" : "active",
      paymentStatus: r.paymentStatus === "paid" ? "paid" : "unpaid",
      paymentMethod: r.paymentMethod ? parsePaymentMethod(r.paymentMethod) : null,
      netAmount: parseExactMoneyValue(r.netAmount, currency, "expense.row.netAmount"),
      taxAmount: parseExactMoneyValue(r.taxAmount, currency, "expense.row.taxAmount"),
      totalAmount: parseExactMoneyValue(r.totalAmount, currency, "expense.row.totalAmount"),
      isReplacementCorrection: optBool(r, "isReplacementCorrection"),
    })),
    totalCount: reqInt(data, "totalCount", "expenseReport"),
    page: reqInt(data, "page", "expenseReport"),
    pageSize: reqInt(data, "pageSize", "expenseReport"),
  };
}

export async function fetchInventoryAnalyticsReport(
  supabase: SupabaseClient<Database>,
  context: TenantContext,
  params: {
    fromDate: string;
    toDate: string;
    granularity: AnalyticsGranularity;
    includeArchived: boolean;
    filters?: Record<string, unknown>;
    sortBy: string;
    sortDir: "asc" | "desc";
    page: number;
    pageSize: number;
  }
): Promise<InventoryAnalyticsReport> {
  assertResolvedTenantContext(context);
  const trusted = extractTrustedOrganizationFromTenantContext(context);

  if (
    !hasPermission(context, "reports:read") ||
    !hasPermission(context, "inventory:read")
  ) {
    throw new AnalyticsQueryError(
      "INSUFFICIENT_PERMISSIONS",
      "Insufficient permissions to view Inventory Analytics.",
      403
    );
  }

  const canHistory = hasPermission(context, "inventory:history");
  const canValuation =
    hasPermission(context, "inventory:read") &&
    hasPermission(context, "inventory:read_valuation") &&
    hasPermission(context, "products:read_cost");

  const { data, error } = await supabase.rpc("get_inventory_analytics_report", {
    p_org_id: trusted.id,
    p_from_date: params.fromDate,
    p_to_date: params.toDate,
    p_granularity: params.granularity,
    p_include_archived: params.includeArchived,
    p_filters: (params.filters ?? {}) as Json,
    p_sort_by: params.sortBy,
    p_sort_dir: params.sortDir,
    p_page: params.page,
    p_page_size: params.pageSize,
  });
  if (error) throwMappedRpcError(error);
  if (!isPlainRecord(data) || !isPlainRecord(data.snapshot)) {
    throw new AnalyticsQueryError(
      "INVALID_ANALYTICS_PAYLOAD",
      "Invalid inventory analytics response.",
      500
    );
  }

  const { currency } = verifyTrustedOrgCurrency(context, data.currency);
  const snap = data.snapshot;
  const valRaw =
    canValuation && isPlainRecord(snap.valuation) ? snap.valuation : null;

  const movRaw =
    canHistory && isPlainRecord(data.movementSummary)
      ? data.movementSummary
      : null;

  return {
    currency,
    timezone: reqString(data, "timezone", "inventoryReport"),
    fromDate: reqString(data, "fromDate", "inventoryReport"),
    toDate: reqString(data, "toDate", "inventoryReport"),
    granularity: (data.granularity === "weekly" || data.granularity === "monthly"
      ? data.granularity
      : "daily") as AnalyticsGranularity,
    snapshot: {
      asOfDate: reqString(snap, "asOfDate", "inventory.snapshot"),
      totalTrackedProducts: reqInt(snap, "totalTrackedProducts", "inventory.snapshot"),
      inStockCount: reqInt(snap, "inStockCount", "inventory.snapshot"),
      lowStockCount: reqInt(snap, "lowStockCount", "inventory.snapshot"),
      outOfStockCount: reqInt(snap, "outOfStockCount", "inventory.snapshot"),
      totalOnHandUnits: reqString(snap, "totalOnHandUnits", "inventory.snapshot"),
      valuation: valRaw
        ? {
            totalValuation: parseExactMoneyValue(valRaw.totalValuation, currency, "inv.totalValuation"),
            valuedProductsCount: reqInt(valRaw, "valuedProductsCount", "inv.valuation"),
            unvaluedProductsCount: reqInt(valRaw, "unvaluedProductsCount", "inv.valuation"),
          }
        : null,
    },
    movementSummary: movRaw
      ? {
          movementCount: reqInt(movRaw, "movementCount", "inv.movementSummary"),
          stockInUnits: reqString(movRaw, "stockInUnits", "inv.movementSummary"),
          stockOutUnits: reqString(movRaw, "stockOutUnits", "inv.movementSummary"),
          byType: asRecordArray(movRaw.byType, "inv.movementByType").map((m) => ({
            movementType: reqString(m, "movementType", "inv.mvt") as
              | "initial"
              | "restock"
              | "adjustment"
              | "damage"
              | "loss"
              | "internal_use"
              | "sale"
              | "return",
            movementCount: reqInt(m, "movementCount", "inv.mvt"),
            stockInUnits: reqString(m, "stockInUnits", "inv.mvt"),
            stockOutUnits: reqString(m, "stockOutUnits", "inv.mvt"),
          })),
          trendSeries: asRecordArray(movRaw.trendSeries, "inv.movementTrend").map(
            (pt) => ({
              bucketKey: reqString(pt, "bucketKey", "inv.trend"),
              bucketLabel: reqString(pt, "bucketLabel", "inv.trend"),
              movementCount: reqInt(pt, "movementCount", "inv.trend"),
              stockInUnits: reqString(pt, "stockInUnits", "inv.trend"),
              stockOutUnits: reqString(pt, "stockOutUnits", "inv.trend"),
            })
          ),
        }
      : null,
    lowStockPriorityRows: asRecordArray(
      data.lowStockPriorityRows,
      "inv.lowStockPriorityRows"
    ).map((item) => ({
      productId: reqString(item, "productId", "lowStockPriority"),
      name: reqString(item, "name", "lowStockPriority"),
      sku: reqString(item, "sku", "lowStockPriority"),
      unitOfMeasure: reqString(item, "unitOfMeasure", "lowStockPriority"),
      quantity: reqString(item, "quantity", "lowStockPriority"),
      reorderPoint: optString(item, "reorderPoint"),
      stockStatus:
        item.stockStatus === "out_of_stock" ? "out_of_stock" : "low_stock",
    })),
    valuationRows: asRecordArray(data.valuationRows, "inv.valuationRows").map(
      (row) => ({
        productId: reqString(row, "productId", "inv.row"),
        name: reqString(row, "name", "inv.row"),
        sku: reqString(row, "sku", "inv.row"),
        productStatus: (row.productStatus === "archived" ||
        row.productStatus === "inactive"
          ? row.productStatus
          : "active") as "active" | "inactive" | "archived",
        categoryName: reqString(row, "categoryName", "inv.row"),
        unitOfMeasure: reqString(row, "unitOfMeasure", "inv.row"),
        quantity: reqString(row, "quantity", "inv.row"),
        reorderPoint: optString(row, "reorderPoint"),
        stockStatus: (row.stockStatus === "out_of_stock" ||
        row.stockStatus === "low_stock"
          ? row.stockStatus
          : "in_stock") as "in_stock" | "low_stock" | "out_of_stock",
        costPrice: canValuation
          ? parseOptMoney(row.costPrice, currency, "inv.row.costPrice")
          : null,
        lineValuation: canValuation
          ? parseOptMoney(row.lineValuation, currency, "inv.row.lineValuation")
          : null,
      })
    ),
    totalCount: reqInt(data, "totalCount", "inventoryReport"),
    page: reqInt(data, "page", "inventoryReport"),
    pageSize: reqInt(data, "pageSize", "inventoryReport"),
  };
}

export async function fetchCustomerAnalyticsReport(
  supabase: SupabaseClient<Database>,
  context: TenantContext,
  params: {
    fromDate: string;
    toDate: string;
    sortBy: string;
    sortDir: "asc" | "desc";
    page: number;
    pageSize: number;
  }
): Promise<CustomerAnalyticsReport> {
  assertResolvedTenantContext(context);
  const trusted = extractTrustedOrganizationFromTenantContext(context);

  if (
    !hasPermission(context, "reports:read") ||
    !hasPermission(context, "customers:read") ||
    !hasPermission(context, "sales:read")
  ) {
    throw new AnalyticsQueryError(
      "INSUFFICIENT_PERMISSIONS",
      "Insufficient permissions to view Customer Analytics.",
      403
    );
  }

  const canFin = hasPermission(context, "financial_summaries:read");

  const { data, error } = await supabase.rpc("get_customer_analytics_report", {
    p_org_id: trusted.id,
    p_from_date: params.fromDate,
    p_to_date: params.toDate,
    p_sort_by: params.sortBy,
    p_sort_dir: params.sortDir,
    p_page: params.page,
    p_page_size: params.pageSize,
  });
  if (error) throwMappedRpcError(error);
  if (
    !isPlainRecord(data) ||
    !isPlainRecord(data.summary) ||
    !isPlainRecord(data.summary.walkInSummary)
  ) {
    throw new AnalyticsQueryError(
      "INVALID_ANALYTICS_PAYLOAD",
      "Invalid customer analytics response.",
      500
    );
  }

  const { currency } = verifyTrustedOrgCurrency(context, data.currency);
  const sum = data.summary;
  const walk = data.summary.walkInSummary;

  return {
    currency,
    timezone: reqString(data, "timezone", "customerReport"),
    fromDate: reqString(data, "fromDate", "customerReport"),
    toDate: reqString(data, "toDate", "customerReport"),
    summary: {
      totalActiveCustomers: reqInt(sum, "totalActiveCustomers", "cust.summary"),
      newCustomers: reqInt(sum, "newCustomers", "cust.summary"),
      activeBuyingCustomers: reqInt(sum, "activeBuyingCustomers", "cust.summary"),
      customerTransactionCount: reqInt(sum, "customerTransactionCount", "cust.summary"),
      avgOrdersPerBuyingCustomer:
        typeof sum.avgOrdersPerBuyingCustomer === "number"
          ? sum.avgOrdersPerBuyingCustomer
          : 0,
      walkInSummary: {
        transactionCount: reqInt(walk, "transactionCount", "cust.walkIn"),
        grossSales: parseExactMoneyValue(walk.grossSales, currency, "cust.walkIn.gross"),
        returnsAmount: parseExactMoneyValue(walk.returnsAmount, currency, "cust.walkIn.returns"),
        netPosSpend: parseExactMoneyValue(walk.netPosSpend, currency, "cust.walkIn.net"),
      },
    },
    rows: asRecordArray(data.rows, "cust.rows").map((r) => ({
      customerId: reqString(r, "customerId", "cust.row"),
      name: reqString(r, "name", "cust.row"),
      email: optString(r, "email"),
      phone: optString(r, "phone"),
      status: r.status === "archived" ? "archived" : "active",
      orderCount: reqInt(r, "orderCount", "cust.row"),
      grossSpend: parseExactMoneyValue(r.grossSpend, currency, "cust.row.gross"),
      returnsAmount: parseExactMoneyValue(r.returnsAmount, currency, "cust.row.returns"),
      netPosSpend: parseExactMoneyValue(r.netPosSpend, currency, "cust.row.net"),
      averageOrderValue: parseExactMoneyValue(r.averageOrderValue, currency, "cust.row.atv"),
      lastPurchaseAt: optString(r, "lastPurchaseAt"),
      invoicedBilledTotal: canFin
        ? parseOptMoney(r.invoicedBilledTotal, currency, "cust.row.invoicedBilledTotal")
        : null,
    })),
    totalCount: reqInt(data, "totalCount", "customerReport"),
    page: reqInt(data, "page", "customerReport"),
    pageSize: reqInt(data, "pageSize", "customerReport"),
  };
}

export async function fetchPosProfitabilityReport(
  supabase: SupabaseClient<Database>,
  context: TenantContext,
  params: {
    fromDate: string;
    toDate: string;
    granularity: AnalyticsGranularity;
    filters?: Record<string, unknown>;
    sortBy: string;
    sortDir: "asc" | "desc";
    page: number;
    pageSize: number;
  }
): Promise<PosProfitabilityReport> {
  assertResolvedTenantContext(context);
  const trusted = extractTrustedOrganizationFromTenantContext(context);

  if (
    !hasPermission(context, "reports:read") ||
    !hasPermission(context, "analytics:profitability") ||
    !hasPermission(context, "inventory:read_valuation") ||
    !hasPermission(context, "products:read_cost") ||
    !hasPermission(context, "sales:read")
  ) {
    throw new AnalyticsQueryError(
      "INSUFFICIENT_PERMISSIONS",
      "Insufficient permissions to view POS Profitability Analytics.",
      403
    );
  }

  const canFin = hasPermission(context, "financial_summaries:read");

  const { data, error } = await supabase.rpc("get_pos_profitability_report", {
    p_org_id: trusted.id,
    p_from_date: params.fromDate,
    p_to_date: params.toDate,
    p_granularity: params.granularity,
    p_filters: (params.filters ?? {}) as Json,
    p_sort_by: params.sortBy,
    p_sort_dir: params.sortDir,
    p_page: params.page,
    p_page_size: params.pageSize,
  });
  if (error) throwMappedRpcError(error);
  if (!isPlainRecord(data) || !isPlainRecord(data.summary)) {
    throw new AnalyticsQueryError(
      "INVALID_ANALYTICS_PAYLOAD",
      "Invalid POS profitability response.",
      500
    );
  }

  const { currency } = verifyTrustedOrgCurrency(context, data.currency);
  const sum = data.summary;

  return {
    currency,
    timezone: reqString(data, "timezone", "profReport"),
    fromDate: reqString(data, "fromDate", "profReport"),
    toDate: reqString(data, "toDate", "profReport"),
    granularity: (data.granularity === "weekly" || data.granularity === "monthly"
      ? data.granularity
      : "daily") as AnalyticsGranularity,
    summary: {
      costedPosNetRevenueExTax: parseExactMoneyValue(
        sum.costedPosNetRevenueExTax,
        currency,
        "prof.costedRev"
      ),
      posCogs: parseExactMoneyValue(sum.posCogs, currency, "prof.posCogs"),
      posGrossProfit: parseExactMoneyValue(
        sum.posGrossProfit,
        currency,
        "prof.posGrossProfit"
      ),
      posGrossMarginPct: parseOptionalPercentage(sum.posGrossMarginPct),
      uncostedSalesCount: reqInt(sum, "uncostedSalesCount", "prof.summary"),
      uncostedReturnsCount: reqInt(sum, "uncostedReturnsCount", "prof.summary"),
      uncostedRevenue: parseExactMoneyValue(
        sum.uncostedRevenue,
        currency,
        "prof.uncostedRevenue"
      ),
    },
    separateOperatingExpensesTotal: canFin
      ? parseOptMoney(
          data.separateOperatingExpensesTotal,
          currency,
          "prof.separateOperatingExpensesTotal"
        )
      : null,
    trendSeries: asRecordArray(data.trendSeries, "prof.trendSeries").map((pt) => ({
      bucketKey: reqString(pt, "bucketKey", "prof.trend"),
      bucketLabel: reqString(pt, "bucketLabel", "prof.trend"),
      costedRevenueExTax: parseExactMoneyValue(pt.costedRevenueExTax, currency, "prof.trend.rev"),
      posCogs: parseExactMoneyValue(pt.posCogs, currency, "prof.trend.cogs"),
      posGrossProfit: parseExactMoneyValue(pt.posGrossProfit, currency, "prof.trend.gp"),
    })),
    categoryBreakdown: asRecordArray(
      data.categoryBreakdown,
      "prof.categoryBreakdown"
    ).map((c) => ({
      categoryId: reqString(c, "categoryId", "prof.cat"),
      categoryName: reqString(c, "categoryName", "prof.cat"),
      categoryStatus: c.categoryStatus === "archived" ? "archived" : "active",
      costedRevenueExTax: parseExactMoneyValue(c.costedRevenueExTax, currency, "prof.cat.rev"),
      posCogs: parseExactMoneyValue(c.posCogs, currency, "prof.cat.cogs"),
      posGrossProfit: parseExactMoneyValue(c.posGrossProfit, currency, "prof.cat.gp"),
      grossMarginPct: parseOptionalPercentage(c.grossMarginPct),
    })),
    rows: asRecordArray(data.rows, "prof.rows").map((r) => ({
      productId: reqString(r, "productId", "prof.row"),
      name: reqString(r, "name", "prof.row"),
      sku: reqString(r, "sku", "prof.row"),
      productStatus: (r.productStatus === "archived" ||
      r.productStatus === "inactive"
        ? r.productStatus
        : "active") as "active" | "inactive" | "archived",
      categoryName: reqString(r, "categoryName", "prof.row"),
      costedNetQuantity: reqString(r, "costedNetQuantity", "prof.row"),
      costedRevenueExTax: parseExactMoneyValue(r.costedRevenueExTax, currency, "prof.row.rev"),
      posCogs: parseExactMoneyValue(r.posCogs, currency, "prof.row.cogs"),
      posGrossProfit: parseExactMoneyValue(r.posGrossProfit, currency, "prof.row.gp"),
      grossMarginPct: parseOptionalPercentage(r.grossMarginPct),
      uncostedLineCount: reqInt(r, "uncostedLineCount", "prof.row"),
    })),
    totalCount: reqInt(data, "totalCount", "profReport"),
    page: reqInt(data, "page", "profReport"),
    pageSize: reqInt(data, "pageSize", "profReport"),
  };
}

export async function fetchReportExportDataset(
  supabase: SupabaseClient<Database>,
  context: TenantContext,
  params: {
    reportKey: AnalyticsReportKey;
    fromDate: string;
    toDate: string;
    filters?: Record<string, unknown>;
    sortBy?: string;
    sortDir?: "asc" | "desc";
  }
): Promise<ExportReportDataset> {
  assertResolvedTenantContext(context);
  const trusted = extractTrustedOrganizationFromTenantContext(context);

  const { data, error } = await supabase.rpc("get_report_export_rows", {
    p_org_id: trusted.id,
    p_report_key: params.reportKey,
    p_from_date: params.fromDate,
    p_to_date: params.toDate,
    p_filters: (params.filters ?? {}) as Json,
    p_sort_by: params.sortBy ?? "",
    p_sort_dir: params.sortDir ?? "desc",
  });
  if (error) throwMappedRpcError(error);
  if (!isPlainRecord(data)) {
    throw new AnalyticsQueryError(
      "INVALID_ANALYTICS_PAYLOAD",
      "Invalid export dataset payload.",
      500
    );
  }

  const { currency } = verifyTrustedOrgCurrency(context, data.currency);

  const columns: ExportColumnDefinition[] = asRecordArray(
    data.columns,
    "export.columns"
  ).map((col) => ({
    key: reqString(col, "key", "export.column"),
    label: reqString(col, "label", "export.column"),
    type: (col.type === "money" ||
    col.type === "quantity" ||
    col.type === "number" ||
    col.type === "date" ||
    col.type === "percent"
      ? col.type
      : "text") as ExportColumnDefinition["type"],
  }));

  const rows = asRecordArray(data.rows, "export.rows");
  const summaryTotals = isPlainRecord(data.summaryTotals) ? data.summaryTotals : {};

  return {
    reportKey: reqString(data, "reportKey", "export") as AnalyticsReportKey,
    organizationName: reqString(data, "organizationName", "export"),
    currency,
    timezone: reqString(data, "timezone", "export"),
    fromDate: reqString(data, "fromDate", "export"),
    toDate: reqString(data, "toDate", "export"),
    asOfDate: reqString(data, "asOfDate", "export"),
    totalCount: reqInt(data, "totalCount", "export"),
    columns,
    summaryTotals,
    rows,
  };
}

/**
 * SEC-006 Fail-Closed Export Audit Logger:
 * Inserts `'report.exported'` inside `public.log_report_export` and guarantees
 * a non-empty UUID is returned, throwing `EXPORT_AUDIT_FAILED` otherwise.
 */
export async function recordReportExportAudit(
  supabase: SupabaseClient<Database>,
  context: TenantContext,
  params: {
    reportKey: AnalyticsReportKey;
    format: "csv" | "pdf";
    fromDate: string;
    toDate: string;
    rowCount: number;
    filters?: Record<string, unknown>;
  }
): Promise<string> {
  assertResolvedTenantContext(context);
  const trusted = extractTrustedOrganizationFromTenantContext(context);

  const { data, error } = await supabase.rpc("log_report_export", {
    p_org_id: trusted.id,
    p_report_key: params.reportKey,
    p_format: params.format,
    p_from_date: params.fromDate,
    p_to_date: params.toDate,
    p_row_count: params.rowCount,
    p_filters: (params.filters ?? {}) as Json,
  });

  if (error || typeof data !== "string" || data.trim().length === 0) {
    throw new AnalyticsQueryError(
      "EXPORT_AUDIT_FAILED",
      "Unable to complete export audit logging. Please try again.",
      500
    );
  }

  return data.trim();
}
