import { z } from "zod";
import {
  getOrgLocalDateString,
  isStrictCalendarDate,
} from "@/lib/invoices/financial-calc";
import { shiftCalendarDate } from "@/lib/expenses/summary-helpers";
import type { AnalyticsPeriodPreset } from "@/types/analytics";

export const MAX_ANALYTICS_SPAN_DAYS = 731;
export const MAX_DAILY_BUCKET_DAYS = 366;
export const MAX_CSV_EXPORT_ROWS = 10_000;
export const DEFAULT_REPORT_PAGE_SIZE = 20;
export const MAX_REPORT_PAGE_SIZE = 100;

export const ANALYTICS_PERIOD_PRESETS = [
  "today",
  "last_7_days",
  "this_month",
  "last_30_days",
  "this_year",
  "custom",
] as const;

export const ANALYTICS_GRANULARITIES = ["daily", "weekly", "monthly"] as const;

export const ANALYTICS_REPORT_KEYS = [
  "sales",
  "revenue",
  "expenses",
  "inventory",
  "customers",
  "profitability",
  "executive_summary",
] as const;

export const ANALYTICS_EXPORT_FORMATS = ["csv", "pdf"] as const;

export const PAYMENT_METHOD_FILTER_VALUES = [
  "cash",
  "card",
  "bank_transfer",
  "other",
] as const;

export const SALES_SORT_FIELDS = [
  "created_at",
  "amount",
  "number",
  "status",
] as const;

export const REVENUE_SORT_FIELDS = [
  "due_date",
  "issue_date",
  "outstanding_balance",
  "total_amount",
  "invoice_number",
] as const;

export const EXPENSE_SORT_FIELDS = [
  "expense_date",
  "total_amount",
  "expense_number",
  "payment_status",
] as const;

export const INVENTORY_SORT_FIELDS = [
  "quantity",
  "name",
  "line_valuation",
  "stock_status",
] as const;

export const CUSTOMER_SORT_FIELDS = [
  "net_spend",
  "order_count",
  "last_purchase_at",
  "name",
] as const;

export const PROFITABILITY_SORT_FIELDS = [
  "gross_profit",
  "costed_revenue",
  "pos_cogs",
  "name",
] as const;

export const strictCalendarDateSchema = z
  .string()
  .trim()
  .refine((val) => isStrictCalendarDate(val), {
    message: "Date must be a valid YYYY-MM-DD calendar date.",
  });

export const analyticsPeriodPresetSchema = z.enum(ANALYTICS_PERIOD_PRESETS);
export const granularitySchema = z.enum(ANALYTICS_GRANULARITIES);
export const reportKeySchema = z.enum(ANALYTICS_REPORT_KEYS);
export const exportFormatSchema = z.enum(ANALYTICS_EXPORT_FORMATS);
export const sortDirSchema = z.enum(["asc", "desc"]);

export const salesSortBySchema = z.enum(SALES_SORT_FIELDS);
export const revenueSortBySchema = z.enum(REVENUE_SORT_FIELDS);
export const expenseSortBySchema = z.enum(EXPENSE_SORT_FIELDS);
export const inventorySortBySchema = z.enum(INVENTORY_SORT_FIELDS);
export const customerSortBySchema = z.enum(CUSTOMER_SORT_FIELDS);
export const profitabilitySortBySchema = z.enum(PROFITABILITY_SORT_FIELDS);

export const categoryFilterSchema = z.union([
  z.literal("uncategorized"),
  z.string().uuid(),
]);

export function computeInclusiveCalendarDays(
  fromDate: string,
  toDate: string
): number {
  if (!isStrictCalendarDate(fromDate) || !isStrictCalendarDate(toDate)) {
    throw new Error("Invalid calendar date supplied for span computation.");
  }
  const [fy, fm, fd] = fromDate.split("-").map((s) => Number.parseInt(s, 10));
  const [ty, tm, td] = toDate.split("-").map((s) => Number.parseInt(s, 10));
  const fromUtc = Date.UTC(fy!, fm! - 1, fd!);
  const toUtc = Date.UTC(ty!, tm! - 1, td!);
  return Math.floor((toUtc - fromUtc) / 86_400_000) + 1;
}

export function resolveAutoGranularity(
  fromDate: string,
  toDate: string
): "daily" | "weekly" | "monthly" {
  const days = computeInclusiveCalendarDays(fromDate, toDate);
  if (days <= 31) return "daily";
  if (days <= 180) return "weekly";
  return "monthly";
}

function validateDateRangeIssue(
  data: { fromDate: string; toDate: string; granularity?: "daily" | "weekly" | "monthly" },
  ctx: z.RefinementCtx
): void {
  if (!isStrictCalendarDate(data.fromDate) || !isStrictCalendarDate(data.toDate)) {
    return;
  }
  if (data.toDate < data.fromDate) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["toDate"],
      message: "End date must be on or after start date.",
    });
    return;
  }
  const spanDays = computeInclusiveCalendarDays(data.fromDate, data.toDate);
  if (spanDays > MAX_ANALYTICS_SPAN_DAYS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["toDate"],
      message: `Date range cannot exceed ${MAX_ANALYTICS_SPAN_DAYS} days.`,
    });
    return;
  }
  if (data.granularity === "daily" && spanDays > MAX_DAILY_BUCKET_DAYS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["granularity"],
      message: `Daily granularity supports at most ${MAX_DAILY_BUCKET_DAYS} days; select weekly or monthly granularity.`,
    });
  }
}

export const analyticsDateRangeSchema = z
  .object({
    fromDate: strictCalendarDateSchema,
    toDate: strictCalendarDateSchema,
  })
  .superRefine((data, ctx) => validateDateRangeIssue(data, ctx));

export const reportPaginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_REPORT_PAGE_SIZE)
    .default(DEFAULT_REPORT_PAGE_SIZE),
});

export const dashboardOverviewQuerySchema = z
  .object({
    fromDate: strictCalendarDateSchema,
    toDate: strictCalendarDateSchema,
    periodPreset: analyticsPeriodPresetSchema.optional(),
  })
  .superRefine((data, ctx) => validateDateRangeIssue(data, ctx));

export const salesReportQuerySchema = z
  .object({
    fromDate: strictCalendarDateSchema,
    toDate: strictCalendarDateSchema,
    granularity: granularitySchema.default("daily"),
    categoryId: categoryFilterSchema.optional(),
    paymentMethod: z.enum(PAYMENT_METHOD_FILTER_VALUES).optional(),
    cashierId: z.string().uuid().optional(),
    status: z.enum(["completed", "partially_returned", "returned", "voided"]).optional(),
    sortBy: salesSortBySchema.default("created_at"),
    sortDir: sortDirSchema.default("desc"),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(MAX_REPORT_PAGE_SIZE).default(DEFAULT_REPORT_PAGE_SIZE),
  })
  .superRefine((data, ctx) => validateDateRangeIssue(data, ctx));

export const revenueReportQuerySchema = z
  .object({
    fromDate: strictCalendarDateSchema,
    toDate: strictCalendarDateSchema,
    granularity: granularitySchema.default("daily"),
    sortBy: revenueSortBySchema.default("due_date"),
    sortDir: sortDirSchema.default("asc"),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(MAX_REPORT_PAGE_SIZE).default(DEFAULT_REPORT_PAGE_SIZE),
  })
  .superRefine((data, ctx) => validateDateRangeIssue(data, ctx));

export const expenseReportQuerySchema = z
  .object({
    fromDate: strictCalendarDateSchema,
    toDate: strictCalendarDateSchema,
    granularity: granularitySchema.default("daily"),
    categoryId: z.string().uuid().optional(),
    paymentStatus: z.enum(["paid", "unpaid"]).optional(),
    sortBy: expenseSortBySchema.default("expense_date"),
    sortDir: sortDirSchema.default("desc"),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(MAX_REPORT_PAGE_SIZE).default(DEFAULT_REPORT_PAGE_SIZE),
  })
  .superRefine((data, ctx) => validateDateRangeIssue(data, ctx));

export const inventoryReportQuerySchema = z
  .object({
    fromDate: strictCalendarDateSchema,
    toDate: strictCalendarDateSchema,
    granularity: granularitySchema.default("daily"),
    includeArchived: z.boolean().default(false),
    stockStatus: z.enum(["in_stock", "low_stock", "out_of_stock"]).optional(),
    categoryId: categoryFilterSchema.optional(),
    sortBy: inventorySortBySchema.default("quantity"),
    sortDir: sortDirSchema.default("asc"),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(MAX_REPORT_PAGE_SIZE).default(DEFAULT_REPORT_PAGE_SIZE),
  })
  .superRefine((data, ctx) => validateDateRangeIssue(data, ctx));

export const customerReportQuerySchema = z
  .object({
    fromDate: strictCalendarDateSchema,
    toDate: strictCalendarDateSchema,
    sortBy: customerSortBySchema.default("net_spend"),
    sortDir: sortDirSchema.default("desc"),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(MAX_REPORT_PAGE_SIZE).default(DEFAULT_REPORT_PAGE_SIZE),
  })
  .superRefine((data, ctx) => validateDateRangeIssue(data, ctx));

export const profitabilityReportQuerySchema = z
  .object({
    fromDate: strictCalendarDateSchema,
    toDate: strictCalendarDateSchema,
    granularity: granularitySchema.default("daily"),
    categoryId: categoryFilterSchema.optional(),
    sortBy: profitabilitySortBySchema.default("gross_profit"),
    sortDir: sortDirSchema.default("desc"),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(MAX_REPORT_PAGE_SIZE).default(DEFAULT_REPORT_PAGE_SIZE),
  })
  .superRefine((data, ctx) => validateDateRangeIssue(data, ctx));

export const exportQuerySchema = z
  .object({
    reportKey: reportKeySchema,
    format: exportFormatSchema,
    fromDate: strictCalendarDateSchema,
    toDate: strictCalendarDateSchema,
    granularity: granularitySchema.default("daily"),
    sortBy: z.string().trim().max(40).optional(),
    sortDir: sortDirSchema.default("desc"),
    categoryId: categoryFilterSchema.optional(),
    paymentMethod: z.enum(PAYMENT_METHOD_FILTER_VALUES).optional(),
    cashierId: z.string().uuid().optional(),
    status: z.enum(["completed", "partially_returned", "returned", "voided"]).optional(),
    paymentStatus: z.enum(["paid", "unpaid"]).optional(),
    stockStatus: z.enum(["in_stock", "low_stock", "out_of_stock"]).optional(),
    includeArchived: z.boolean().optional(),
  })
  .superRefine((data, ctx) => validateDateRangeIssue(data, ctx));

/**
 * Computes inclusive `[fromDate, toDate]` calendar bounds strictly in `organizations.timezone`.
 */
export function resolveAnalyticsDatePresetRange(
  preset: AnalyticsPeriodPreset,
  orgTimezone?: string | null,
  customFrom?: string,
  customTo?: string,
  now: Date = new Date()
): { fromDate: string; toDate: string } {
  const orgToday = getOrgLocalDateString(orgTimezone, now);
  switch (preset) {
    case "today":
      return { fromDate: orgToday, toDate: orgToday };
    case "last_7_days":
      return { fromDate: shiftCalendarDate(orgToday, -6), toDate: orgToday };
    case "this_month":
      return { fromDate: `${orgToday.slice(0, 7)}-01`, toDate: orgToday };
    case "last_30_days":
      return { fromDate: shiftCalendarDate(orgToday, -29), toDate: orgToday };
    case "this_year":
      return { fromDate: `${orgToday.slice(0, 4)}-01-01`, toDate: orgToday };
    case "custom":
      return {
        fromDate:
          customFrom && isStrictCalendarDate(customFrom)
            ? customFrom
            : `${orgToday.slice(0, 7)}-01`,
        toDate:
          customTo && isStrictCalendarDate(customTo) ? customTo : orgToday,
      };
  }
}

export type DashboardOverviewQueryInput = z.input<typeof dashboardOverviewQuerySchema>;
export type SalesReportQueryInput = z.input<typeof salesReportQuerySchema>;
export type RevenueReportQueryInput = z.input<typeof revenueReportQuerySchema>;
export type ExpenseReportQueryInput = z.input<typeof expenseReportQuerySchema>;
export type InventoryReportQueryInput = z.input<typeof inventoryReportQuerySchema>;
export type CustomerReportQueryInput = z.input<typeof customerReportQuerySchema>;
export type ProfitabilityReportQueryInput = z.input<typeof profitabilityReportQuerySchema>;
export type ExportQueryInput = z.input<typeof exportQuerySchema>;
