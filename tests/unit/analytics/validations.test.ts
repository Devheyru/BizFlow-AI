import { describe, expect, it } from "vitest";
import {
  MAX_ANALYTICS_SPAN_DAYS,
  MAX_DAILY_BUCKET_DAYS,
  analyticsDateRangeSchema,
  computeInclusiveCalendarDays,
  customerReportQuerySchema,
  dashboardOverviewQuerySchema,
  expenseReportQuerySchema,
  exportQuerySchema,
  inventoryReportQuerySchema,
  profitabilityReportQuerySchema,
  reportPaginationSchema,
  resolveAnalyticsDatePresetRange,
  resolveAutoGranularity,
  revenueReportQuerySchema,
  salesReportQuerySchema,
} from "@/lib/validations/analytics";

describe("Feature 007 Analytics Zod Validations & Date Bounds (T016)", () => {
  describe("calendar date & span bounds", () => {
    it("accepts inclusive 731-day span and rejects 732-day span", () => {
      expect(computeInclusiveCalendarDays("2025-01-01", "2027-01-01")).toBe(731);
      const valid = analyticsDateRangeSchema.safeParse({
        fromDate: "2025-01-01",
        toDate: "2027-01-01",
      });
      expect(valid.success).toBe(true);

      expect(computeInclusiveCalendarDays("2025-01-01", "2027-01-02")).toBe(732);
      const overMax = analyticsDateRangeSchema.safeParse({
        fromDate: "2025-01-01",
        toDate: "2027-01-02",
      });
      expect(overMax.success).toBe(false);
      if (!overMax.success) {
        expect(overMax.error.issues[0]?.message).toContain(String(MAX_ANALYTICS_SPAN_DAYS));
      }
    });

    it("rejects impossible calendar dates and reversed bounds", () => {
      const invalidLeap = dashboardOverviewQuerySchema.safeParse({
        fromDate: "2025-02-29",
        toDate: "2025-03-01",
      });
      expect(invalidLeap.success).toBe(false);

      const reversed = dashboardOverviewQuerySchema.safeParse({
        fromDate: "2026-06-15",
        toDate: "2026-06-14",
      });
      expect(reversed.success).toBe(false);
    });

    it("enforces daily bucket <= 366 days while allowing weekly/monthly up to 731 days", () => {
      // Non-leap 366 inclusive days: 2025-01-01 .. 2026-01-01
      const okDaily = salesReportQuerySchema.safeParse({
        fromDate: "2025-01-01",
        toDate: "2026-01-01",
        granularity: "daily",
      });
      expect(okDaily.success).toBe(true);

      const overDaily = salesReportQuerySchema.safeParse({
        fromDate: "2025-01-01",
        toDate: "2026-01-02",
        granularity: "daily",
      });
      expect(overDaily.success).toBe(false);
      if (!overDaily.success) {
        expect(overDaily.error.issues[0]?.message).toContain(String(MAX_DAILY_BUCKET_DAYS));
      }

      const okWeekly = salesReportQuerySchema.safeParse({
        fromDate: "2025-01-01",
        toDate: "2026-12-31",
        granularity: "weekly",
      });
      expect(okWeekly.success).toBe(true);
    });

    it("resolves auto-granularity thresholds cleanly (<=31 daily, 32-180 weekly, >180 monthly)", () => {
      expect(resolveAutoGranularity("2026-01-01", "2026-01-31")).toBe("daily");
      expect(resolveAutoGranularity("2026-01-01", "2026-02-01")).toBe("weekly");
      expect(resolveAutoGranularity("2026-01-01", "2026-06-29")).toBe("weekly");
      expect(resolveAutoGranularity("2026-01-01", "2026-06-30")).toBe("monthly");
    });

    it("computes organization-timezone period presets without UTC date drift", () => {
      // 2026-03-09T03:30:00Z is still 2026-03-08 23:30 EDT in America/New_York
      // and already 2026-03-09 12:30 JST in Asia/Tokyo.
      const instant = new Date("2026-03-09T03:30:00.000Z");

      expect(resolveAnalyticsDatePresetRange("today", "America/New_York", undefined, undefined, instant)).toEqual({
        fromDate: "2026-03-08",
        toDate: "2026-03-08",
      });
      expect(resolveAnalyticsDatePresetRange("today", "Asia/Tokyo", undefined, undefined, instant)).toEqual({
        fromDate: "2026-03-09",
        toDate: "2026-03-09",
      });
      expect(resolveAnalyticsDatePresetRange("this_month", "America/New_York", undefined, undefined, instant)).toEqual({
        fromDate: "2026-03-01",
        toDate: "2026-03-08",
      });
      expect(resolveAnalyticsDatePresetRange("last_7_days", "America/New_York", undefined, undefined, instant)).toEqual({
        fromDate: "2026-03-02",
        toDate: "2026-03-08",
      });
      expect(resolveAnalyticsDatePresetRange("this_year", "Asia/Tokyo", undefined, undefined, instant)).toEqual({
        fromDate: "2026-01-01",
        toDate: "2026-03-09",
      });
    });
  });

  describe("pagination, allowlisted sort columns, and report filters", () => {
    it("enforces page >= 1 and 1 <= pageSize <= 100", () => {
      expect(reportPaginationSchema.parse({ page: "2", pageSize: "100" })).toEqual({
        page: 2,
        pageSize: 100,
      });
      expect(reportPaginationSchema.safeParse({ page: 0, pageSize: 20 }).success).toBe(false);
      expect(reportPaginationSchema.safeParse({ page: 1, pageSize: 101 }).success).toBe(false);
    });

    it("rejects SQL-injection sortBy strings across every report query schema", () => {
      const badSort = "created_at DESC; DROP TABLE sales;--";
      expect(
        salesReportQuerySchema.safeParse({ fromDate: "2026-03-01", toDate: "2026-03-31", sortBy: badSort }).success
      ).toBe(false);
      expect(
        revenueReportQuerySchema.safeParse({ fromDate: "2026-03-01", toDate: "2026-03-31", sortBy: badSort }).success
      ).toBe(false);
      expect(
        expenseReportQuerySchema.safeParse({ fromDate: "2026-03-01", toDate: "2026-03-31", sortBy: badSort }).success
      ).toBe(false);
      expect(
        inventoryReportQuerySchema.safeParse({ fromDate: "2026-03-01", toDate: "2026-03-31", sortBy: badSort }).success
      ).toBe(false);
      expect(
        customerReportQuerySchema.safeParse({ fromDate: "2026-03-01", toDate: "2026-03-31", sortBy: badSort }).success
      ).toBe(false);
      expect(
        profitabilityReportQuerySchema.safeParse({ fromDate: "2026-03-01", toDate: "2026-03-31", sortBy: badSort }).success
      ).toBe(false);
    });

    it("validates export query parameters including categoryId union ('uncategorized' | UUID)", () => {
      const okUncat = exportQuerySchema.safeParse({
        reportKey: "sales",
        format: "csv",
        fromDate: "2026-03-01",
        toDate: "2026-03-31",
        categoryId: "uncategorized",
      });
      expect(okUncat.success).toBe(true);

      const badCat = exportQuerySchema.safeParse({
        reportKey: "sales",
        format: "pdf",
        fromDate: "2026-03-01",
        toDate: "2026-03-31",
        categoryId: "not-a-uuid",
      });
      expect(badCat.success).toBe(false);
    });
  });
});
