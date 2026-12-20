import type { AppRole } from "@/types/auth";

export type AnalyticsPeriodPreset =
  | "today"
  | "last_7_days"
  | "this_month"
  | "last_30_days"
  | "this_year"
  | "custom";

export type AnalyticsGranularity = "daily" | "weekly" | "monthly";

export type AnalyticsReportKey =
  | "sales"
  | "revenue"
  | "expenses"
  | "inventory"
  | "customers"
  | "profitability"
  | "executive_summary";

export type AnalyticsExportFormat = "csv" | "pdf";

export type PaymentMethodKind = "cash" | "card" | "bank_transfer" | "other";

export interface ExactMoneyValue {
  /** Authoritative canonical decimal string returned by PostgreSQL (`'FM9999999990.0000'`). */
  exactAmount: string;
  /** Finite numeric projection strictly for charting or client sorting, never for authoritative arithmetic. */
  amount: number;
  /** Formatted currency string matching `get_currency_exponent(org.currency)`. */
  formatted: string;
}

export interface PeriodComparisonMetric {
  current: ExactMoneyValue;
  previous: ExactMoneyValue;
  delta: ExactMoneyValue;
  /** Percentage change rounded to 1 decimal place; `null` when prior = 0 (`"—"`). */
  pctChange: number | null;
}

export interface PeriodCountComparison {
  current: number;
  previous: number;
  delta: number;
  pctChange: number | null;
}

export interface DashboardMetadata {
  organizationName: string;
  slug: string;
  businessType: string;
  country: string;
  currency: string;
  timezone: string;
  role: AppRole;
  periodPreset: AnalyticsPeriodPreset;
  fromDate: string;
  toDate: string;
  prevFromDate: string;
  prevToDate: string;
  asOfDate: string;
  granularity: AnalyticsGranularity;
}

export interface DashboardReceivablesSnapshot {
  asOfDate: string;
  openInvoiceCount: number;
  openBalanceTotal: ExactMoneyValue;
  overdueInvoiceCount: number;
  overdueBalanceTotal: ExactMoneyValue;
}

export interface DashboardFinancialSummary {
  combinedRevenueExTax: PeriodComparisonMetric;
  posNetRevenueExTax: PeriodComparisonMetric;
  invoicedRevenueExTax: PeriodComparisonMetric;
  invoicedGrossTotal: PeriodComparisonMetric;
  totalCashCollected: PeriodComparisonMetric;
  posNetCollections: PeriodComparisonMetric;
  invoicePaymentsCollected: PeriodComparisonMetric;
  activeExpenses: {
    total: PeriodComparisonMetric;
    paid: ExactMoneyValue;
    unpaid: ExactMoneyValue;
    net: ExactMoneyValue;
    tax: ExactMoneyValue;
  };
  receivablesSnapshot: DashboardReceivablesSnapshot;
}

export interface DashboardSalesSummary {
  posGrossSales: PeriodComparisonMetric;
  posReturns: PeriodComparisonMetric;
  posNetSales: PeriodComparisonMetric;
  transactionCount: PeriodCountComparison;
  averageTransactionValue: PeriodComparisonMetric;
  voidedCount: PeriodCountComparison;
  voidedAmount: PeriodComparisonMetric;
}

export interface DashboardProfitabilitySummary {
  costedPosNetRevenueExTax: PeriodComparisonMetric;
  posCogs: PeriodComparisonMetric;
  posGrossProfit: PeriodComparisonMetric;
  posGrossMarginPct: number | null;
  uncostedSalesCount: number;
  uncostedReturnsCount: number;
  uncostedRevenue: ExactMoneyValue;
}

export interface LowStockAlertItem {
  productId: string;
  name: string;
  sku: string;
  unitOfMeasure: string;
  quantity: string;
  reorderPoint: string | null;
  stockStatus: "low_stock" | "out_of_stock";
}

export interface DashboardInventoryValuation {
  totalValuation: ExactMoneyValue;
  valuedProductsCount: number;
  unvaluedProductsCount: number;
}

export interface DashboardInventorySnapshot {
  asOfDate: string;
  totalTrackedProducts: number;
  inStockCount: number;
  lowStockCount: number;
  outOfStockCount: number;
  valuation: DashboardInventoryValuation | null;
  lowStockAlerts: LowStockAlertItem[];
}

export interface DashboardCustomersSnapshot {
  asOfDate: string;
  totalActiveCustomers: number;
  newCustomersInPeriod: number;
}

export interface DashboardPendingRefundsSnapshot {
  asOfDate: string;
  pendingRefundCount: number;
  pendingRefundAmount: ExactMoneyValue;
}

export interface DashboardTrendPoint {
  bucketKey: string;
  bucketLabel: string;
  posNetSales: ExactMoneyValue | null;
  posNetRevenueExTax: ExactMoneyValue | null;
  invoicedRevenueExTax: ExactMoneyValue | null;
  combinedRevenueExTax: ExactMoneyValue | null;
  cashCollected: ExactMoneyValue | null;
  activeExpenses: ExactMoneyValue | null;
}

export interface OverdueInvoiceAlertItem {
  id: string;
  invoiceNumber: string;
  customerName: string;
  dueDate: string;
  daysOverdue: number;
  status: "issued" | "partially_paid";
  currency: string;
  totalAmount: ExactMoneyValue;
  paidAmount: ExactMoneyValue;
  outstandingBalance: ExactMoneyValue;
}

export interface RecentSaleItem {
  id: string;
  saleNumber: string;
  createdAt: string;
  customerName: string;
  totalAmount: ExactMoneyValue;
  status: "completed" | "voided" | "partially_returned" | "returned";
}

export interface BusinessOverviewSummary {
  metadata: DashboardMetadata;
  financialSummary: DashboardFinancialSummary | null;
  salesSummary: DashboardSalesSummary | null;
  profitabilitySummary: DashboardProfitabilitySummary | null;
  inventorySnapshot: DashboardInventorySnapshot | null;
  customersSnapshot: DashboardCustomersSnapshot | null;
  pendingRefundsSnapshot: DashboardPendingRefundsSnapshot | null;
  trendSeries: DashboardTrendPoint[] | null;
  overdueInvoicesAlerts: OverdueInvoiceAlertItem[] | null;
  recentSales: RecentSaleItem[] | null;
}

export interface SalesReportSummary {
  posGrossSales: ExactMoneyValue;
  posReturns: ExactMoneyValue;
  posNetSales: ExactMoneyValue;
  posNetRevenueExTax: ExactMoneyValue;
  voidedCount: number;
  voidedAmount: ExactMoneyValue;
  transactionCount: number;
  averageTransactionValue: ExactMoneyValue;
  posNetCollections: ExactMoneyValue;
  pendingRefundObligations: ExactMoneyValue;
}

export interface SalesTrendPoint {
  bucketKey: string;
  bucketLabel: string;
  grossSales: ExactMoneyValue;
  returns: ExactMoneyValue;
  netSales: ExactMoneyValue;
  transactionCount: number;
}

export interface TenderMixItem {
  method: PaymentMethodKind;
  paymentCount: number;
  amount: ExactMoneyValue;
}

export interface RefundBreakdownItem {
  method: PaymentMethodKind;
  completedCount: number;
  completedAmount: ExactMoneyValue;
  pendingCount: number;
  pendingAmount: ExactMoneyValue;
}

export interface TopProductPerformanceItem {
  productId: string;
  name: string;
  sku: string;
  productStatus: "active" | "inactive" | "archived";
  categoryName: string;
  netQuantity: string;
  grossSales: ExactMoneyValue;
  returnsAmount: ExactMoneyValue;
  netSales: ExactMoneyValue;
  netRevenueExTax: ExactMoneyValue;
}

export interface SalesCategoryBreakdownItem {
  categoryId: string;
  categoryName: string;
  categoryStatus: "active" | "archived";
  netQuantity: string;
  grossSales: ExactMoneyValue;
  returnsAmount: ExactMoneyValue;
  netSales: ExactMoneyValue;
  netRevenueExTax: ExactMoneyValue;
}

export interface SalesLedgerRow {
  id: string;
  rowType: "sale" | "return";
  documentNumber: string;
  createdAt: string;
  customerName: string;
  status: string;
  amount: ExactMoneyValue;
}

export interface SalesAnalyticsReport {
  currency: string;
  timezone: string;
  fromDate: string;
  toDate: string;
  granularity: AnalyticsGranularity;
  summary: SalesReportSummary;
  trendSeries: SalesTrendPoint[];
  tenderMix: TenderMixItem[] | null;
  refundsByMethod: RefundBreakdownItem[] | null;
  topProducts: TopProductPerformanceItem[];
  categoryBreakdown: SalesCategoryBreakdownItem[];
  rows: SalesLedgerRow[];
  totalCount: number;
  page: number;
  pageSize: number;
}

export interface RevenueReceivablesSummary {
  posNetRevenueExTax: ExactMoneyValue;
  invoicedRevenueExTax: ExactMoneyValue;
  invoicedGrossTotal: ExactMoneyValue;
  issuedInvoiceCount: number;
  paidInvoiceCount: number;
  partiallyPaidInvoiceCount: number;
  combinedRevenueExTax: ExactMoneyValue;
  posNetCollections: ExactMoneyValue;
  invoicePaymentsCollected: ExactMoneyValue;
  invoicePaymentsCount: number;
  totalCashCollected: ExactMoneyValue;
  openInvoiceCount: number;
  openBalanceTotal: ExactMoneyValue;
  overdueInvoiceCount: number;
  overdueBalanceTotal: ExactMoneyValue;
}

export interface RevenueCashTrendPoint {
  bucketKey: string;
  bucketLabel: string;
  posNetRevenueExTax: ExactMoneyValue;
  invoicedRevenueExTax: ExactMoneyValue;
  combinedRevenueExTax: ExactMoneyValue;
  posNetCollections: ExactMoneyValue;
  invoicePaymentsCollected: ExactMoneyValue;
  totalCashCollected: ExactMoneyValue;
}

export interface InvoicePaymentMethodBreakdownItem {
  method: PaymentMethodKind;
  paymentCount: number;
  amount: ExactMoneyValue;
}

export interface OverdueAgingBucketItem {
  bucket: "1_30" | "31_60" | "61_90" | "90_plus";
  label: string;
  invoiceCount: number;
  outstandingBalance: ExactMoneyValue;
}

export interface ReceivableInvoiceRow {
  id: string;
  invoiceNumber: string;
  customerName: string;
  issueDate: string;
  dueDate: string;
  status: "issued" | "partially_paid" | "paid";
  isOverdue: boolean;
  daysOverdue: number;
  exTaxTotal: ExactMoneyValue;
  taxAmount: ExactMoneyValue;
  totalAmount: ExactMoneyValue;
  paidAmount: ExactMoneyValue;
  outstandingBalance: ExactMoneyValue;
}

export interface RevenueReceivablesReport {
  currency: string;
  timezone: string;
  fromDate: string;
  toDate: string;
  asOfDate: string;
  granularity: AnalyticsGranularity;
  summary: RevenueReceivablesSummary;
  trendSeries: RevenueCashTrendPoint[];
  invoicePaymentMethods: InvoicePaymentMethodBreakdownItem[];
  overdueAgingBuckets: OverdueAgingBucketItem[];
  rows: ReceivableInvoiceRow[];
  totalCount: number;
  page: number;
  pageSize: number;
}

export interface ExpenseAnalyticsSummary {
  activeCount: number;
  paidCount: number;
  unpaidCount: number;
  netTotal: ExactMoneyValue;
  taxTotal: ExactMoneyValue;
  activeTotal: PeriodComparisonMetric;
  paidTotal: PeriodComparisonMetric;
  unpaidTotal: PeriodComparisonMetric;
}

export interface ExpenseTrendPoint {
  bucketKey: string;
  bucketLabel: string;
  activeTotal: ExactMoneyValue;
  paidTotal: ExactMoneyValue;
  unpaidTotal: ExactMoneyValue;
  expenseCount: number;
}

export interface ExpenseCategoryBreakdownItem {
  categoryId: string;
  categoryName: string;
  categoryStatus: "active" | "archived";
  expenseCount: number;
  netTotal: ExactMoneyValue;
  taxTotal: ExactMoneyValue;
  totalAmount: ExactMoneyValue;
  paidAmount: ExactMoneyValue;
  unpaidAmount: ExactMoneyValue;
}

export interface ExpenseReportRow {
  id: string;
  expenseNumber: string;
  expenseDate: string;
  title: string;
  payeeName: string | null;
  categoryId: string;
  categoryName: string;
  categoryStatus: "active" | "archived";
  paymentStatus: "paid" | "unpaid";
  paymentMethod: PaymentMethodKind | null;
  netAmount: ExactMoneyValue;
  taxAmount: ExactMoneyValue;
  totalAmount: ExactMoneyValue;
  isReplacementCorrection: boolean;
}

export interface ExpenseAnalyticsReport {
  currency: string;
  timezone: string;
  fromDate: string;
  toDate: string;
  granularity: AnalyticsGranularity;
  summary: ExpenseAnalyticsSummary;
  trendSeries: ExpenseTrendPoint[];
  categoryBreakdown: ExpenseCategoryBreakdownItem[];
  rows: ExpenseReportRow[];
  totalCount: number;
  page: number;
  pageSize: number;
}

export interface InventoryReportSnapshot {
  asOfDate: string;
  totalTrackedProducts: number;
  inStockCount: number;
  lowStockCount: number;
  outOfStockCount: number;
  totalOnHandUnits: string;
  valuation: DashboardInventoryValuation | null;
}

export interface InventoryMovementByTypeItem {
  movementType:
    | "initial"
    | "restock"
    | "adjustment"
    | "damage"
    | "loss"
    | "internal_use"
    | "sale"
    | "return";
  movementCount: number;
  stockInUnits: string;
  stockOutUnits: string;
}

export interface InventoryMovementTrendPoint {
  bucketKey: string;
  bucketLabel: string;
  movementCount: number;
  stockInUnits: string;
  stockOutUnits: string;
}

export interface InventoryMovementSummary {
  movementCount: number;
  stockInUnits: string;
  stockOutUnits: string;
  byType: InventoryMovementByTypeItem[];
  trendSeries: InventoryMovementTrendPoint[];
}

export interface InventoryReportRow {
  productId: string;
  name: string;
  sku: string;
  productStatus: "active" | "inactive" | "archived";
  categoryName: string;
  unitOfMeasure: string;
  quantity: string;
  reorderPoint: string | null;
  stockStatus: "in_stock" | "low_stock" | "out_of_stock";
  costPrice: ExactMoneyValue | null;
  lineValuation: ExactMoneyValue | null;
}

export interface InventoryAnalyticsReport {
  currency: string;
  timezone: string;
  fromDate: string;
  toDate: string;
  granularity: AnalyticsGranularity;
  snapshot: InventoryReportSnapshot;
  movementSummary: InventoryMovementSummary | null;
  lowStockPriorityRows: LowStockAlertItem[];
  valuationRows: InventoryReportRow[];
  totalCount: number;
  page: number;
  pageSize: number;
}

export interface CustomerWalkInSummary {
  transactionCount: number;
  grossSales: ExactMoneyValue;
  returnsAmount: ExactMoneyValue;
  netPosSpend: ExactMoneyValue;
}

export interface CustomerAnalyticsSummary {
  totalActiveCustomers: number;
  newCustomers: number;
  activeBuyingCustomers: number;
  customerTransactionCount: number;
  avgOrdersPerBuyingCustomer: number;
  walkInSummary: CustomerWalkInSummary;
}

export interface TopCustomerRow {
  customerId: string;
  name: string;
  email: string | null;
  phone: string | null;
  status: "active" | "archived";
  orderCount: number;
  grossSpend: ExactMoneyValue;
  returnsAmount: ExactMoneyValue;
  netPosSpend: ExactMoneyValue;
  averageOrderValue: ExactMoneyValue;
  lastPurchaseAt: string | null;
  invoicedBilledTotal: ExactMoneyValue | null;
}

export interface CustomerAnalyticsReport {
  currency: string;
  timezone: string;
  fromDate: string;
  toDate: string;
  summary: CustomerAnalyticsSummary;
  rows: TopCustomerRow[];
  totalCount: number;
  page: number;
  pageSize: number;
}

export interface ProfitabilitySummary {
  costedPosNetRevenueExTax: ExactMoneyValue;
  posCogs: ExactMoneyValue;
  posGrossProfit: ExactMoneyValue;
  posGrossMarginPct: number | null;
  uncostedSalesCount: number;
  uncostedReturnsCount: number;
  uncostedRevenue: ExactMoneyValue;
}

export interface ProfitabilityTrendPoint {
  bucketKey: string;
  bucketLabel: string;
  costedRevenueExTax: ExactMoneyValue;
  posCogs: ExactMoneyValue;
  posGrossProfit: ExactMoneyValue;
}

export interface ProfitabilityCategoryBreakdownItem {
  categoryId: string;
  categoryName: string;
  categoryStatus: "active" | "archived";
  costedRevenueExTax: ExactMoneyValue;
  posCogs: ExactMoneyValue;
  posGrossProfit: ExactMoneyValue;
  grossMarginPct: number | null;
}

export interface ProductProfitabilityRow {
  productId: string;
  name: string;
  sku: string;
  productStatus: "active" | "inactive" | "archived";
  categoryName: string;
  costedNetQuantity: string;
  costedRevenueExTax: ExactMoneyValue;
  posCogs: ExactMoneyValue;
  posGrossProfit: ExactMoneyValue;
  grossMarginPct: number | null;
  uncostedLineCount: number;
}

export interface PosProfitabilityReport {
  currency: string;
  timezone: string;
  fromDate: string;
  toDate: string;
  granularity: AnalyticsGranularity;
  summary: ProfitabilitySummary;
  separateOperatingExpensesTotal: ExactMoneyValue | null;
  trendSeries: ProfitabilityTrendPoint[];
  categoryBreakdown: ProfitabilityCategoryBreakdownItem[];
  rows: ProductProfitabilityRow[];
  totalCount: number;
  page: number;
  pageSize: number;
}

export interface ExportColumnDefinition {
  key: string;
  label: string;
  type: "text" | "money" | "quantity" | "number" | "date" | "percent";
}

export interface ExportReportDataset {
  reportKey: AnalyticsReportKey;
  organizationName: string;
  currency: string;
  timezone: string;
  fromDate: string;
  toDate: string;
  asOfDate: string;
  totalCount: number;
  columns: ExportColumnDefinition[];
  summaryTotals: Record<string, unknown>;
  rows: Array<Record<string, unknown>>;
}

export interface ExportReportRequest {
  reportKey: AnalyticsReportKey;
  format: AnalyticsExportFormat;
  fromDate: string;
  toDate: string;
  granularity?: AnalyticsGranularity;
  sortBy?: string;
  sortDir?: "asc" | "desc";
  filters?: Record<string, unknown>;
}
