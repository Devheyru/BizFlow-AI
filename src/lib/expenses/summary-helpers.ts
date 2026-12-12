import { getOrgLocalDateString, isStrictCalendarDate } from "@/lib/invoices/financial-calc";

export type SummaryDatePreset = "today" | "this_month" | "last_30_days" | "this_year";

export interface SummaryDateRange {
  fromDate: string;
  toDate: string;
}

/**
 * Adds or subtracts whole calendar days from a validated `YYYY-MM-DD` string
 * using pure UTC calendar arithmetic (immune to browser/server local DST offsets).
 */
export function shiftCalendarDate(isoDate: string, deltaDays: number): string {
  if (!isStrictCalendarDate(isoDate)) {
    throw new Error(`Invalid calendar date: ${isoDate}`);
  }
  const parts = isoDate.split("-");
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);

  const utcMs = Date.UTC(year, month - 1, day + deltaDays);
  const dt = new Date(utcMs);
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Default operational summary period: Month-to-Date in the organization's authoritative timezone.
 */
export function resolveDefaultSummaryDateRange(
  orgTimezone?: string | null,
  now: Date = new Date()
): SummaryDateRange {
  const orgToday = getOrgLocalDateString(orgTimezone, now);
  return {
    fromDate: `${orgToday.slice(0, 7)}-01`,
    toDate: orgToday,
  };
}

/**
 * Computes preset inclusive date ranges anchored strictly to `orgToday` in the organization's timezone.
 */
export function getSummaryDatePresetRange(
  preset: SummaryDatePreset,
  orgTimezone?: string | null,
  now: Date = new Date()
): SummaryDateRange {
  const orgToday = getOrgLocalDateString(orgTimezone, now);
  switch (preset) {
    case "today":
      return { fromDate: orgToday, toDate: orgToday };
    case "this_month":
      return { fromDate: `${orgToday.slice(0, 7)}-01`, toDate: orgToday };
    case "last_30_days":
      return { fromDate: shiftCalendarDate(orgToday, -29), toDate: orgToday };
    case "this_year":
      return { fromDate: `${orgToday.slice(0, 4)}-01-01`, toDate: orgToday };
  }
}

/**
 * Resolves initial `[fromDate, toDate]` from URL search parameters if either was supplied,
 * falling back cleanly to Month-to-Date in the organization's timezone when absent.
 */
export function resolveInitialSummaryDateRange(
  summaryFromParam: string | undefined,
  summaryToParam: string | undefined,
  orgTimezone?: string | null,
  now: Date = new Date()
): SummaryDateRange {
  const defaults = resolveDefaultSummaryDateRange(orgTimezone, now);
  if (summaryFromParam === undefined && summaryToParam === undefined) {
    return defaults;
  }
  return {
    fromDate: summaryFromParam ?? defaults.fromDate,
    toDate: summaryToParam ?? defaults.toDate,
  };
}
